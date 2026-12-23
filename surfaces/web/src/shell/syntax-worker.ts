import type { ColorScheme, HighlightLine } from "@inhuman.tools/harness-ui/blocks/syntax";

import type { DiffHighlightResult } from "./syntax-wasm.js";

export type SyntaxWorkerRequest =
  | {
      readonly id: number;
      readonly op: "highlight_lines";
      readonly code: string;
      readonly lang: string;
      readonly scheme: ColorScheme;
      readonly guess: boolean;
    }
  | {
      readonly id: number;
      readonly op: "highlight_diff";
      readonly oldText: string;
      readonly newText: string;
      readonly path: string;
    };

export type SyntaxWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly result: HighlightLine[] | DiffHighlightResult | null;
    }
  | {
      readonly id: number;
      readonly ok: false;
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

type WorkerScope = {
  addEventListener(type: "message", listener: (event: MessageEvent<SyntaxWorkerRequest>) => void): void;
  postMessage(message: SyntaxWorkerResponse): void;
};

const CACHE_NAME = "inhuman-syntax-wasm-v1";
const wasmUrl = new URL("syntax.wasm", import.meta.url);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let liveExports: SyntaxWasmExports | null = null;
let loadingPromise: Promise<SyntaxWasmExports | null> | null = null;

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
      // Fall through to direct fetch when Cache Storage is unavailable.
    }
  }
  return fetch(href);
}

async function instantiateWasm(url: URL): Promise<SyntaxWasmExports | null> {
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
    if (!isSyntaxWasmExports(instance.exports)) return null;
    liveExports = instance.exports;
    return liveExports;
  } catch {
    return null;
  }
}

function ensureWorkerWasm(): Promise<SyntaxWasmExports | null> {
  if (liveExports !== null) return Promise.resolve(liveExports);
  loadingPromise ??= instantiateWasm(wasmUrl).then(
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

function guessLang(wasm: SyntaxWasmExports, code: string): string | undefined {
  if (code.length === 0) return undefined;
  const span = writeUtf8(wasm, code);
  try {
    wasm.qd_guess_lang(span[0], span[1]);
    const out = readResultUtf8(wasm);
    return out === "" ? undefined : out;
  } finally {
    freeUtf8(wasm, span);
  }
}

function runHighlightLines(
  wasm: SyntaxWasmExports,
  code: string,
  lang: string,
  scheme: ColorScheme,
  guess: boolean,
): HighlightLine[] | null {
  let targetLang = lang;
  if (guess && (targetLang === "" || targetLang === "text")) {
    targetLang = guessLang(wasm, code) ?? "text";
  }
  if (targetLang === "" || targetLang === "text") return null;
  const codeSpan = writeUtf8(wasm, code);
  const langSpan = writeUtf8(wasm, targetLang);
  const schemeSpan = writeUtf8(wasm, scheme);
  try {
    wasm.qd_highlight_lines(codeSpan[0], codeSpan[1], langSpan[0], langSpan[1], schemeSpan[0], schemeSpan[1]);
    const json = readResultUtf8(wasm);
    if (json === "" || json === "null") return null;
    return JSON.parse(json) as HighlightLine[];
  } catch {
    return null;
  } finally {
    freeUtf8(wasm, codeSpan);
    freeUtf8(wasm, langSpan);
    freeUtf8(wasm, schemeSpan);
  }
}

function runHighlightDiff(
  wasm: SyntaxWasmExports,
  oldText: string,
  newText: string,
  path: string,
): DiffHighlightResult | null {
  const oldSpan = writeUtf8(wasm, oldText);
  const newSpan = writeUtf8(wasm, newText);
  const pathSpan = writeUtf8(wasm, path);
  try {
    wasm.qd_highlight_diff(oldSpan[0], oldSpan[1], newSpan[0], newSpan[1], pathSpan[0], pathSpan[1]);
    const json = readResultUtf8(wasm);
    if (json === "" || json === "null") return null;
    return JSON.parse(json) as DiffHighlightResult;
  } catch {
    return null;
  } finally {
    freeUtf8(wasm, oldSpan);
    freeUtf8(wasm, newSpan);
    freeUtf8(wasm, pathSpan);
  }
}

const scope = globalThis as unknown as WorkerScope;

void ensureWorkerWasm();

async function handleRequest(req: SyntaxWorkerRequest): Promise<void> {
  try {
    const wasm = await ensureWorkerWasm();
    if (wasm === null) {
      scope.postMessage({ id: req.id, ok: false });
      return;
    }
    const result =
      req.op === "highlight_lines"
        ? runHighlightLines(wasm, req.code, req.lang, req.scheme, req.guess)
        : runHighlightDiff(wasm, req.oldText, req.newText, req.path);
    scope.postMessage({ id: req.id, ok: true, result });
  } catch {
    scope.postMessage({ id: req.id, ok: false });
  }
}

scope.addEventListener("message", (event: MessageEvent<SyntaxWorkerRequest>) => {
  void handleRequest(event.data);
});
