import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const wasmUrl = new URL("../src/shell/syntax.wasm", import.meta.url);
const wasmPath = fileURLToPath(wasmUrl);
const bytes = readFileSync(wasmUrl);

if (bytes.byteLength === 0) {
  throw new Error(`syntax.wasm is empty: ${wasmPath}`);
}

const mod = new WebAssembly.Module(bytes);
const instance = new WebAssembly.Instance(mod, {});
const exports = instance.exports;

const requiredFunctions = [
  "qd_alloc",
  "qd_dealloc",
  "qd_result_ptr",
  "qd_result_len",
  "qd_highlight_lines",
  "qd_highlight_diff",
  "qd_guess_lang",
  "qd_detect_embeds",
];

if (!(exports.memory instanceof WebAssembly.Memory)) {
  throw new TypeError("syntax.wasm is missing WebAssembly.Memory export 'memory'");
}

for (const name of requiredFunctions) {
  if (typeof exports[name] !== "function") {
    throw new TypeError(`syntax.wasm is missing function export '${name}'`);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function withUtf8(text, fn) {
  const encoded = encoder.encode(text);
  const ptr = exports.qd_alloc(encoded.length);
  new Uint8Array(exports.memory.buffer, ptr, encoded.length).set(encoded);
  try {
    fn(ptr, encoded.length);
  } finally {
    exports.qd_dealloc(ptr, encoded.length);
  }
}

function readResult() {
  const len = exports.qd_result_len();
  if (len === 0) return "";
  const ptr = exports.qd_result_ptr();
  return decoder.decode(new Uint8Array(exports.memory.buffer, ptr, len));
}

withUtf8("#!/usr/bin/env python3\nprint(1)\n", (ptr, len) => {
  exports.qd_guess_lang(ptr, len);
});
const guessed = readResult();
if (guessed !== "python") {
  throw new Error(`syntax.wasm qd_guess_lang smoke check failed: expected "python", got ${JSON.stringify(guessed)}`);
}

withUtf8("const x = 1;", (codePtr, codeLen) => {
  withUtf8("ts", (langPtr, langLen) => {
    withUtf8("dark", (schemePtr, schemeLen) => {
      exports.qd_highlight_lines(codePtr, codeLen, langPtr, langLen, schemePtr, schemeLen);
    });
  });
});
const highlighted = JSON.parse(readResult());
if (!Array.isArray(highlighted) || highlighted.length === 0) {
  throw new Error(`syntax.wasm qd_highlight_lines smoke check failed: got ${JSON.stringify(highlighted)}`);
}

process.stdout.write(`Verified ${wasmPath} (${bytes.byteLength} bytes, ${requiredFunctions.length + 1} exports)\n`);
