import * as wasmBindings from "../wasm/harness_core_wasm.js";

export type HarnessCoreWasmApi = typeof wasmBindings;
export type { InitInput, SyncInitInput } from "../wasm/harness_core_wasm.js";

interface NodeFsLike {
  readFileSync(path: URL | string): Uint8Array;
}

interface NodeProcessLike {
  versions?: { readonly node?: string };
  getBuiltinModule?: (id: string) => unknown;
}

const loaderState: {
  initialized: boolean;
  initPromise: Promise<HarnessCoreWasmApi> | null;
} = {
  initialized: false,
  initPromise: null,
};

function isNodeFsLike(value: unknown): value is NodeFsLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "readFileSync" in value &&
    typeof (value as { readFileSync?: unknown }).readFileSync === "function"
  );
}

function getNodeProcess(): NodeProcessLike | undefined {
  if (typeof globalThis !== "object" || !("process" in globalThis)) {
    return undefined;
  }
  const value = (globalThis as { process?: unknown }).process;
  if (typeof value !== "object" || value === null) return undefined;
  return value as NodeProcessLike;
}

function wasmAssetUrl(): URL {
  return new URL("../wasm/harness_core_wasm_bg.wasm", import.meta.url);
}

function tryNodeSyncInit(): boolean {
  if (loaderState.initialized) return true;
  const proc = getNodeProcess();
  if (!proc?.versions?.node || typeof proc.getBuiltinModule !== "function") {
    return false;
  }
  try {
    // Load Node's `fs` via getBuiltinModule so browser and workerd bundles stay free of node:fs imports.
    const fsMod = proc.getBuiltinModule("node:fs");
    if (!isNodeFsLike(fsMod)) return false;
    const url = wasmAssetUrl();
    const fsPath =
      url.protocol === "file:"
        ? url
        : url.pathname.startsWith("/@fs/")
          ? decodeURIComponent(url.pathname.slice(4))
          : null;
    if (fsPath === null) return false;
    const rawBytes = fsMod.readFileSync(fsPath);
    // Copy into a realm-local Uint8Array so jsdom/vm realms accept the buffer in WebAssembly.Module.
    const bytes = new Uint8Array(rawBytes);
    wasmBindings.initSync({ module: bytes });
    loaderState.initialized = true;
    return true;
  } catch {
    return false;
  }
}

/** Synchronously initialize the harness-core Wasm module from a precompiled `WebAssembly.Module` or bytes. */
export function initHarnessCoreWasmSync(moduleOrBytes: wasmBindings.SyncInitInput): HarnessCoreWasmApi {
  if (!loaderState.initialized) {
    wasmBindings.initSync({ module: moduleOrBytes });
    loaderState.initialized = true;
  }
  return wasmBindings;
}

/** Asynchronously initialize the harness-core Wasm module (Browser main thread, Worker, SharedWorker). */
export async function initHarnessCoreWasm(input?: wasmBindings.InitInput): Promise<HarnessCoreWasmApi> {
  if (loaderState.initialized) return wasmBindings;
  if (tryNodeSyncInit()) return wasmBindings;
  if (loaderState.initPromise !== null) return loaderState.initPromise;

  const promise = (async () => {
    try {
      const source = input ?? wasmAssetUrl();
      await wasmBindings.default({ module_or_path: source });
      loaderState.initialized = true;
      return wasmBindings;
    } catch (error) {
      loaderState.initPromise = null;
      throw error;
    }
  })();

  loaderState.initPromise = promise;
  return promise;
}

/** Returns `true` when the harness-core Wasm module is ready (auto-initializes synchronously on Node >=22). */
export function isHarnessCoreWasmReady(): boolean {
  return loaderState.initialized || tryNodeSyncInit();
}

export function requireHarnessCoreWasmSync(): HarnessCoreWasmApi {
  if (loaderState.initialized || tryNodeSyncInit()) {
    return wasmBindings;
  }
  throw new Error(
    "@inhuman.tools/harness-core Wasm module is not initialized. Call initHarnessCoreWasm() or initHarnessCoreWasmSync() before invoking synchronous entrypoints in non-Node runtimes.",
  );
}
