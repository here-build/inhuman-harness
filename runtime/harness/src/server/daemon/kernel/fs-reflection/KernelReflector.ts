import { DisposableClass } from "@inhuman.tools/harness-commons";
import type { KernelRoot } from "@inhuman.tools/harness-model";
import { reaction, type IReactionDisposer } from "mobx";

import { openDriverRegistry, type DriverRegistry } from "#harness/connections/index.js";

import { reflectKernel } from "./reflectKernel.js";
import { watchPaths } from "./WatchPaths.js";
import { PRODUCT_PROVIDERS } from "../../../composition.js";
import { FileSetWatcher } from "../../fs/watchFiles.js";

/**
 * Reflect kernel configuration files into the kernel root, and keep it in sync.
 *
 * The watched set is derived from configuration — `compact.scm` and friends are
 * not hardcoded; they are whatever `config.json` (or a default) points at. So
 * the paths are recomputed by a mobx reaction over the very state the reflector
 * writes: an operator edits `config.json`, the file watcher fires, the reflector
 * re-reads it, the reaction sees the new strategy paths, and the watcher set
 * follows. No `watcher.add()` on every event, no stale paths.
 */
export class KernelReflector extends DisposableClass {
  readonly ready: Promise<void>;
  readonly #watcher: FileSetWatcher;
  readonly #disposeReaction: IReactionDisposer;

  constructor(
    readonly path: string,
    readonly root: KernelRoot,
    readonly registry: DriverRegistry = openDriverRegistry(PRODUCT_PROVIDERS),
    private readonly onReflect?: () => void,
  ) {
    super();
    reflectKernel(path, root, registry);
    this.#watcher = new FileSetWatcher([], () => {
      if (this.disposed) return;
      reflectKernel(path, root, registry);
      this.onReflect?.();
    });
    this.ready = Promise.resolve();
    this.#disposeReaction = reaction(
      () => watchPaths(path, root),
      (paths) => this.#watcher.set(paths),
      { fireImmediately: true },
    );
  }

  protected override dispose(): void {
    this.#disposeReaction();
    this.#watcher[Symbol.dispose]();
  }
}
