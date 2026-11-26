import { readFileSync } from "node:fs";

import { autorun } from "mobx";
import { afterEach, describe, expect, it } from "vitest";

import {
  initSyntaxWasm,
  isSyntaxWasmReady,
  resetSyntaxWasmForTesting,
  wasmGuessLang,
  wasmHighlightDiff,
  wasmHighlightLines,
} from "../syntax-wasm.js";

const wasmBytes = readFileSync(new URL("../syntax.wasm", import.meta.url));
const precompiledModule = new WebAssembly.Module(wasmBytes);

describe("syntax-wasm", () => {
  afterEach(() => {
    resetSyntaxWasmForTesting();
  });

  it("tracks readiness reactively across cold start and precompiled initialization", async () => {
    resetSyntaxWasmForTesting({ skipNodeSync: true });
    expect(isSyntaxWasmReady()).toBe(false);
    expect(wasmGuessLang("#!/usr/bin/env python3\nprint(1)\n")).toBeUndefined();

    const observed: Array<string | undefined> = [];
    const dispose = autorun(() => {
      observed.push(wasmGuessLang("#!/usr/bin/env python3\nprint(1)\n"));
    });

    try {
      expect(observed).toEqual([undefined]);

      const exports = await initSyntaxWasm(precompiledModule);
      expect(exports).not.toBeNull();
      expect(isSyntaxWasmReady()).toBe(true);
      expect(observed).toEqual([undefined, "python"]);
    } finally {
      dispose();
    }
  });

  it("highlights code lines and diffs using the rebuilt syntax.wasm module", async () => {
    const lines = await wasmHighlightLines("const x: number = 1;", "ts", "dark");
    expect(lines).not.toBeNull();
    expect(lines?.length).toBe(1);
    expect(lines?.[0]?.map((token) => token.text).join("")).toBe("const x: number = 1;");
    expect(lines?.[0]?.some((token) => token.color !== undefined)).toBe(true);

    const diff = await wasmHighlightDiff("const x = 1;\n", "const x = 2;\n", "src/index.ts");
    expect(diff).not.toBeNull();
    expect(diff?.oldLines.length).toBeGreaterThan(0);
    expect(diff?.newLines.length).toBeGreaterThan(0);
  });
});
