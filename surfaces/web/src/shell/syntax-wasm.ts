import { MAX_HIGHLIGHT_CHARS, type ColorScheme, type HighlightLine } from "@inhuman.tools/harness-ui/blocks/syntax";
import { observable, runInAction } from "mobx";

import type { SyntaxWorkerRequest, SyntaxWorkerResponse } from "./syntax-worker.js";

export type DiffTokenRun = {
  readonly text: string;
  readonly color?: string;
};

export type DiffHighlightResult = {
  readonly oldLines: readonly (readonly DiffTokenRun[])[];
  readonly newLines: readonly (readonly DiffTokenRun[])[];
};

type SyntaxWasmExports = {
  readonly memory: WebAssembly.Memory;
  qd_alloc(len: number): number;
  qd_dealloc(ptr: number, len: number): void;
  qd_result_ptr(): number;
  qd_result_len(): number;
  qd_highlight_lines(
    codePtr: number,
    codeLen: number,
    langPtr: number,
    langLen: number,
    schemePtr: number,
    schemeLen: number,
  ): number;
  qd_highlight_diff(
    oldPtr: number,
    oldLen: number,
    newPtr: number,
    newLen: number,
    pathPtr: number,
    pathLen: number,
  ): number;
  qd_guess_lang(codePtr: number, codeLen: number): number;
};

const CACHE_NAME = "inhuman-syntax-wasm-v1";
const LINES_CACHE_MAX = 256;
const DIFF_CACHE_MAX = 64;
const WORKER_FALLBACK = Symbol("syntax-worker-fallback");
const wasmUrl = new URL("syntax.wasm", import.meta.url);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let liveExports: SyntaxWasmExports | null = null;
let loadingPromise: Promise<SyntaxWasmExports | null> | null = null;
let skipNodeSync = false;
let syntaxWorker: Worker | null = null;
let workerDisabled = false;
let nextRequestId = 1;
const pendingWorkerRequests = new Map<
  number,
  (value: HighlightLine[] | DiffHighlightResult | null | typeof WORKER_FALLBACK) => void
>();
const linesCache = new Map<string, HighlightLine[] | null>();
const diffCache = new Map<string, DiffHighlightResult | null>();
const syntaxWasmReady = observable.box(false, { name: "syntaxWasmReady" });

function cacheGet<T>(
  cache: Map<string, T>,
  key: string,
): { readonly hit: true; readonly value: T } | { readonly hit: false } {
  if (!cache.has(key)) return { hit: false };
  const value = cache.get(key) as T;
  cache.delete(key);
  cache.set(key, value);
  return { hit: true, value };
}

function cacheSet<T>(cache: Map<string, T>, key: string, value: T, max: number): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function isBrowserRuntime(): boolean {
  return (
    typeof WebAssembly !== "undefined" &&
    typeof fetch === "function" &&
    (typeof process === "undefined" || typeof process.getBuiltinModule !== "function")
  );
}

export function canUseSyntaxWorker(): boolean {
  return (
    !workerDisabled &&
    typeof Worker === "function" &&
    typeof window !== "undefined" &&
    isBrowserRuntime()
  );
}

function failSyntaxWorker(): void {
  workerDisabled = true;
  if (syntaxWorker !== null) {
    try {
      syntaxWorker.terminate();
    } catch {
      // Ignore termination errors during teardown.
    }
    syntaxWorker = null;
  }
  for (const resolve of pendingWorkerRequests.values()) {
    resolve(WORKER_FALLBACK);
  }
  pendingWorkerRequests.clear();
}

function ensureSyntaxWorker(): Worker | null {
  if (!canUseSyntaxWorker()) return null;
  if (syntaxWorker !== null) return syntaxWorker;
  try {
    const worker = new Worker(new URL("syntax-worker.ts", import.meta.url), { type: "module" });
    worker.addEventListener("message", (event: MessageEvent<SyntaxWorkerResponse>) => {
      const reply = event.data;
      const resolve = pendingWorkerRequests.get(reply.id);
      if (resolve === undefined) return;
      pendingWorkerRequests.delete(reply.id);
      resolve(reply.ok ? reply.result : WORKER_FALLBACK);
    });
    worker.addEventListener("error", () => {
      failSyntaxWorker();
    });
    worker.addEventListener("messageerror", () => {
      failSyntaxWorker();
    });
    syntaxWorker = worker;
    return worker;
  } catch {
    failSyntaxWorker();
    return null;
  }
}

function requestSyntaxWorker<T extends HighlightLine[] | DiffHighlightResult>(
  request:
    | Omit<Extract<SyntaxWorkerRequest, { op: "highlight_lines" }>, "id">
    | Omit<Extract<SyntaxWorkerRequest, { op: "highlight_diff" }>, "id">,
): Promise<T | null | typeof WORKER_FALLBACK> {
  const worker = ensureSyntaxWorker();
  if (worker === null) return Promise.resolve(WORKER_FALLBACK);
  const id = nextRequestId++;
  return new Promise((resolve) => {
    pendingWorkerRequests.set(id, (value) => {
      resolve(value as T | null | typeof WORKER_FALLBACK);
    });
    try {
      worker.postMessage({ ...request, id });
    } catch {
      pendingWorkerRequests.delete(id);
      failSyntaxWorker();
      resolve(WORKER_FALLBACK);
    }
  });
}

function activateExports(exports: SyntaxWasmExports): SyntaxWasmExports {
  liveExports = exports;
  if (!syntaxWasmReady.get()) {
    runInAction(() => {
      syntaxWasmReady.set(true);
    });
  }
  return exports;
}

export function isSyntaxWasmReady(): boolean {
  return syntaxWasmReady.get();
}

export function resetSyntaxWasmForTesting(options?: { readonly skipNodeSync?: boolean }): void {
  liveExports = null;
  loadingPromise = null;
  skipNodeSync = options?.skipNodeSync ?? false;
  if (syntaxWorker !== null) {
    try {
      syntaxWorker.terminate();
    } catch {
      // Ignore termination errors during test reset.
    }
    syntaxWorker = null;
  }
  workerDisabled = false;
  for (const resolve of pendingWorkerRequests.values()) {
    resolve(WORKER_FALLBACK);
  }
  pendingWorkerRequests.clear();
  linesCache.clear();
  diffCache.clear();
  runInAction(() => {
    syntaxWasmReady.set(false);
  });
}

function isSyntaxWasmExports(exports: WebAssembly.Exports): exports is SyntaxWasmExports {
  return (
    exports.memory instanceof WebAssembly.Memory &&
    typeof exports.qd_alloc === "function" &&
    typeof exports.qd_dealloc === "function" &&
    typeof exports.qd_result_ptr === "function" &&
    typeof exports.qd_result_len === "function" &&
    typeof exports.qd_highlight_lines === "function" &&
    typeof exports.qd_highlight_diff === "function" &&
    typeof exports.qd_guess_lang === "function"
  );
}

function syncExports(): SyntaxWasmExports | null {
  if (liveExports !== null) return liveExports;
  if (!skipNodeSync && typeof process !== "undefined" && typeof process.getBuiltinModule === "function") {
    try {
      const fs = process.getBuiltinModule("node:fs");
      const nodeUrl = new URL(["syntax", "wasm"].join("."), import.meta.url);
      const bytes = fs.readFileSync(nodeUrl);
      const mod = new WebAssembly.Module(bytes);
      const instance = new WebAssembly.Instance(mod, {});
      if (isSyntaxWasmExports(instance.exports)) {
        return activateExports(instance.exports);
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function fetchCachedWasm(url: URL): Promise<Response> {
  const href = url.href;
  const storage = typeof globalThis.caches === "object" ? globalThis.caches : undefined;
  if (storage !== undefined) {
    try {
      const cache = await storage.open(CACHE_NAME);
      const hit = await cache.match(href);
      if (hit !== undefined) return hit;
      const response = await fetch(href);
      if (response.ok) {
        await cache.put(href, response.clone());
      }
      return response;
    } catch {
      // Fall through to direct fetch when Cache Storage is unavailable (e.g. opaque origins).
    }
  }
  return fetch(href);
}

function currentLiveExports(): SyntaxWasmExports | null {
  return liveExports;
}

async function instantiateBrowserWasm(url: URL): Promise<SyntaxWasmExports | null> {
  if (liveExports !== null) return liveExports;
  try {
    const response = await fetchCachedWasm(url);
    if (!response.ok) return null;
    let instance: WebAssembly.Instance;
    if (typeof WebAssembly.instantiateStreaming === "function") {
      try {
        const streamed = await WebAssembly.instantiateStreaming(response.clone(), {});
        instance = streamed.instance;
      } catch {
        const bytes = await response.arrayBuffer();
        const instantiated = await WebAssembly.instantiate(bytes, {});
        instance = instantiated.instance;
      }
    } else {
      const bytes = await response.arrayBuffer();
      const instantiated = await WebAssembly.instantiate(bytes, {});
      instance = instantiated.instance;
    }
    const existing = currentLiveExports();
    if (existing !== null) return existing;
    if (!isSyntaxWasmExports(instance.exports)) return null;
    return activateExports(instance.exports);
  } catch {
    return null;
  }
}

export function ensureSyntaxWasm(): Promise<SyntaxWasmExports | null> {
  const loaded = syncExports();
  if (loaded !== null) return Promise.resolve(loaded);
  loadingPromise ??= instantiateBrowserWasm(wasmUrl).then(
    (exports) => {
      if (exports === null) loadingPromise = null;
      return exports;
    },
    () => {
      loadingPromise = null;
      return null;
    },
  );
  return loadingPromise;
}

export async function initSyntaxWasm(
  source?: WebAssembly.Module | ArrayBuffer | ArrayBufferView<ArrayBuffer>,
): Promise<SyntaxWasmExports | null> {
  if (source === undefined) return ensureSyntaxWasm();
  try {
    let instance: WebAssembly.Instance;
    if (source instanceof WebAssembly.Module) {
      instance = await WebAssembly.instantiate(source, {});
    } else {
      const instantiated = await WebAssembly.instantiate(source, {});
      instance = instantiated.instance;
    }
    if (!isSyntaxWasmExports(instance.exports)) return null;
    loadingPromise = null;
    return activateExports(instance.exports);
  } catch {
    return null;
  }
}

if (isBrowserRuntime()) {
  if (canUseSyntaxWorker()) {
    ensureSyntaxWorker();
  } else {
    void ensureSyntaxWasm();
  }
}

function writeUtf8(wasm: SyntaxWasmExports, text: string): readonly [number, number] {
  if (text.length === 0) return [0, 0];
  const bytes = encoder.encode(text);
  if (bytes.length === 0) return [0, 0];
  const ptr = wasm.qd_alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  return [ptr, bytes.length];
}

function freeUtf8(wasm: SyntaxWasmExports, [ptr, len]: readonly [number, number]): void {
  if (len > 0) wasm.qd_dealloc(ptr, len);
}

function readResultUtf8(wasm: SyntaxWasmExports): string {
  const len = wasm.qd_result_len();
  if (len === 0) return "";
  const ptr = wasm.qd_result_ptr();
  return decoder.decode(new Uint8Array(wasm.memory.buffer, ptr, len));
}

export function wasmGuessLang(code: string): string | undefined {
  if (code.length === 0) return undefined;
  const wasm = syncExports();
  const ready = syntaxWasmReady.get();
  if (!ready || wasm === null) {
    if (typeof WebAssembly !== "undefined" && typeof fetch === "function") {
      void ensureSyntaxWasm();
    }
    return undefined;
  }
  const span = writeUtf8(wasm, code);
  try {
    wasm.qd_guess_lang(span[0], span[1]);
    const out = readResultUtf8(wasm);
    return out === "" ? undefined : out;
  } finally {
    freeUtf8(wasm, span);
  }
}

export async function wasmHighlightLines(
  code: string,
  lang: string,
  scheme: ColorScheme,
  guess = false,
): Promise<HighlightLine[] | null> {
  if (code.length === 0 || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const cacheKey = `${scheme}\0${guess ? "1" : "0"}\0${lang}\0${code}`;
  const cached = cacheGet(linesCache, cacheKey);
  if (cached.hit) return cached.value;

  if (canUseSyntaxWorker()) {
    const workerResult = await requestSyntaxWorker<HighlightLine[]>({
      op: "highlight_lines",
      code,
      lang,
      scheme,
      guess,
    });
    if (workerResult !== WORKER_FALLBACK) {
      cacheSet(linesCache, cacheKey, workerResult, LINES_CACHE_MAX);
      return workerResult;
    }
  }

  const wasm = await ensureSyntaxWasm();
  if (wasm === null) return null;
  let targetLang = lang;
  if (guess && (targetLang === "" || targetLang === "text")) {
    targetLang = wasmGuessLang(code) ?? "text";
  }
  if (targetLang === "" || targetLang === "text") return null;
  const codeSpan = writeUtf8(wasm, code);
  const langSpan = writeUtf8(wasm, targetLang);
  const schemeSpan = writeUtf8(wasm, scheme);
  try {
    wasm.qd_highlight_lines(codeSpan[0], codeSpan[1], langSpan[0], langSpan[1], schemeSpan[0], schemeSpan[1]);
    const json = readResultUtf8(wasm);
    if (json === "" || json === "null") {
      cacheSet(linesCache, cacheKey, null, LINES_CACHE_MAX);
      return null;
    }
    const parsed = JSON.parse(json) as HighlightLine[];
    cacheSet(linesCache, cacheKey, parsed, LINES_CACHE_MAX);
    return parsed;
  } catch {
    return null;
  } finally {
    freeUtf8(wasm, codeSpan);
    freeUtf8(wasm, langSpan);
    freeUtf8(wasm, schemeSpan);
  }
}

export async function wasmHighlightDiff(
  oldText: string,
  newText: string,
  path: string,
): Promise<DiffHighlightResult | null> {
  if (
    path === "" ||
    (oldText.length === 0 && newText.length === 0) ||
    oldText.length + newText.length > MAX_HIGHLIGHT_CHARS
  ) {
    return null;
  }
  const cacheKey = `${path}\0${oldText.length}\0${oldText}\0${newText}`;
  const cached = cacheGet(diffCache, cacheKey);
  if (cached.hit) return cached.value;

  if (canUseSyntaxWorker()) {
    const workerResult = await requestSyntaxWorker<DiffHighlightResult>({
      op: "highlight_diff",
      oldText,
      newText,
      path,
    });
    if (workerResult !== WORKER_FALLBACK) {
      cacheSet(diffCache, cacheKey, workerResult, DIFF_CACHE_MAX);
      return workerResult;
    }
  }

  const wasm = await ensureSyntaxWasm();
  if (wasm === null) return null;
  const oldSpan = writeUtf8(wasm, oldText);
  const newSpan = writeUtf8(wasm, newText);
  const pathSpan = writeUtf8(wasm, path);
  try {
    wasm.qd_highlight_diff(oldSpan[0], oldSpan[1], newSpan[0], newSpan[1], pathSpan[0], pathSpan[1]);
    const json = readResultUtf8(wasm);
    if (json === "" || json === "null") {
      cacheSet(diffCache, cacheKey, null, DIFF_CACHE_MAX);
      return null;
    }
    const parsed = JSON.parse(json) as DiffHighlightResult;
    cacheSet(diffCache, cacheKey, parsed, DIFF_CACHE_MAX);
    return parsed;
  } catch {
    return null;
  } finally {
    freeUtf8(wasm, oldSpan);
    freeUtf8(wasm, newSpan);
    freeUtf8(wasm, pathSpan);
  }
}
