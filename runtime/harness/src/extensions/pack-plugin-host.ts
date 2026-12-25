/**
 * Kernel-lifetime loader for JS `plugin.json` `plugins[]` contributions on the
 * `"local"` contour. Server contours disable dynamic `import()` and rely on
 * host-registered `runtimePlugins`.
 */
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { DisposableClass } from "@inhuman.tools/harness-commons";
import type { KernelRoot, PluginProjectionRegistry } from "@inhuman.tools/harness-model";
import type { InhumanPlugin } from "@inhuman.tools/plugin-sdk";

import { jailedInside } from "./jail.js";
import { HOST_PLUGINS } from "../server/system-plugins/index.js";
import { applyPackPlugins, clearProjectedJsPluginSpecs } from "../server/toolkit/actor.js";
import type { KernelToolCatalog } from "../server/toolkit/tool-table.js";

export type PackPluginRow = {
  readonly pluginName: string;
  readonly enabled: boolean;
  readonly rootPath: string;
  readonly modules: readonly string[];
};

export type PackPluginOps = {
  readonly catalog: KernelToolCatalog;
  readonly kernelRoot: string;
  /** Kernel image for `PluginSpec` projection. Catalog-only hosts omit this. */
  readonly kernel?: KernelRoot;
  readonly projections?: PluginProjectionRegistry;
  readonly runtimePlugins?: Readonly<Record<string, InhumanPlugin>>;
  /** Enables dynamic `import()` of jailed plugin modules. Defaults to true; KernelDaemon passes false on `"server"`. */
  readonly allowDynamicImport?: boolean;
  readonly onError?: (pluginName: string, error: unknown) => void;
  readonly onProblems?: (problems: ReadonlyMap<string, readonly string[]>) => void;
};

export class PackPluginCatalogHost extends DisposableClass {
  readonly #catalog: KernelToolCatalog;
  readonly #kernel?: KernelRoot;
  readonly #projections?: PluginProjectionRegistry;
  readonly #runtimePlugins?: Readonly<Record<string, InhumanPlugin>>;
  readonly #allowDynamicImport: boolean;
  readonly #onError?: (pluginName: string, error: unknown) => void;
  readonly #onProblems?: (problems: ReadonlyMap<string, readonly string[]>) => void;
  #syncChain: Promise<void> = Promise.resolve();
  #lastSignature: string | null = null;

  constructor(ops: PackPluginOps) {
    super();
    this.#catalog = ops.catalog;
    this.#kernel = ops.kernel;
    this.#projections = ops.projections;
    this.#runtimePlugins = ops.runtimePlugins;
    this.#allowDynamicImport = ops.allowDynamicImport ?? true;
    this.#onError = ops.onError;
    this.#onProblems = ops.onProblems;
  }

  async sync(rows: readonly PackPluginRow[]): Promise<void> {
    const next = this.#syncChain.then(
      () => this.#syncNow(rows),
      () => this.#syncNow(rows),
    );
    this.#syncChain = next.catch(() => undefined);
    return next;
  }

  async flush(): Promise<void> {
    await this.#syncChain;
  }

  async #syncNow(rows: readonly PackPluginRow[]): Promise<void> {
    if (this.disposed || !this.#allowDynamicImport) return;
    const active = rows
      .filter((row) => row.enabled && row.modules.length > 0)
      .map((row) => ({
        pluginName: row.pluginName,
        rootPath: row.rootPath,
        modules: [...row.modules],
      }));
    const signature = JSON.stringify(active);
    if (this.#lastSignature === signature) return;

    const problems = new Map<string, string[]>();
    const recordProblem = (pluginName: string, error: unknown): void => {
      const msg = error instanceof Error ? error.message : String(error);
      const list = problems.get(pluginName);
      if (list === undefined) problems.set(pluginName, [msg]);
      else list.push(msg);
      this.#onError?.(pluginName, error);
    };

    const loaded: Array<{ readonly pluginName: string; readonly module: unknown }> = [];
    for (const row of active) {
      if (this.disposed) return;
      for (const spec of row.modules) {
        const resolved = jailedInside(row.rootPath, spec);
        if (resolved === null) {
          recordProblem(row.pluginName, new Error(`package escape: ${spec}`));
          continue;
        }
        // Plugin module path is jail-verified inside plugin root.
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        if (!existsSync(resolved)) {
          recordProblem(row.pluginName, new Error(`missing module: ${spec}`));
          continue;
        }
        try {
          const imported = (await import(pathToFileURL(resolved).href)) as { default?: unknown };
          loaded.push({
            pluginName: row.pluginName,
            module: imported.default ?? imported,
          });
        } catch (error) {
          recordProblem(row.pluginName, error);
        }
      }
    }

    if (this.disposed) return;
    const report = await applyPackPlugins(this.#catalog, loaded, this.#kernel, this.#projections, this.#runtimePlugins);
    if (this.disposed) return;
    for (const [pluginName, messages] of report.pluginErrors) {
      for (const message of messages) {
        recordProblem(pluginName, new Error(message));
      }
    }
    this.#lastSignature = signature;
    this.#onProblems?.(problems);
  }

  protected override dispose(): void {
    this.#lastSignature = null;
    if (!this.#catalog.disposed) {
      this.#catalog.replacePack([]);
      this.#catalog.replacePackInstalledRecords([]);
    }
    if (this.#kernel != null) clearProjectedJsPluginSpecs(this.#kernel);
    this.#projections?.install({
      ...HOST_PLUGINS,
      ...this.#runtimePlugins,
    });
    this.#onProblems?.(new Map());
  }
}
