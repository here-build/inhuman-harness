import { mkdirSync } from "node:fs";

import { DisposableClass } from "@inhuman.tools/harness-commons";

import { FileSetWatcher } from "../fs/watchFiles.js";

export class BotsWatcher extends DisposableClass {
  readonly ready: Promise<void>;
  readonly #watcher: FileSetWatcher;

  constructor(
    readonly dir: string,
    onChange: () => void,
  ) {
    super();
    mkdirSync(dir, { recursive: true });
    this.#watcher = new FileSetWatcher([dir], onChange, {
      debounceMs: 120,
      // `~/.inhuman/bots` may be unreadable in some test sandboxes.
      ignorePermissionErrors: true,
    });
    this.ready = Promise.resolve();
  }

  protected override dispose(): void {
    this.#watcher[Symbol.dispose]();
  }
}
