import { readFileSync } from "node:fs";

import { MAX_HIGHLIGHT_CHARS } from "@inhuman.tools/harness-ui/blocks/syntax";
import { autorun } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  canUseSyntaxWorker,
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

  it("returns null early for oversized diffs before touching cache, worker, or WASM", async () => {
    resetSyntaxWasmForTesting({ skipNodeSync: true });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const oversizedSingle = "a".repeat(MAX_HIGHLIGHT_CHARS + 1);
      expect(await wasmHighlightDiff(oversizedSingle, "b", "src/big.ts")).toBeNull();

      const halfPlusOne = "x".repeat(Math.floor(MAX_HIGHLIGHT_CHARS / 2) + 1);
      expect(await wasmHighlightDiff(halfPlusOne, halfPlusOne, "src/big.ts")).toBeNull();

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("keeps canUseSyntaxWorker enabled after main-thread wasmGuessLang loads WASM", async () => {
    resetSyntaxWasmForTesting({ skipNodeSync: true });
    const posted: unknown[] = [];
    class FakeWorker {
      #listeners = new Map<string, Array<(event: MessageEvent) => void>>();
      addEventListener(type: string, listener: (event: MessageEvent) => void): void {
        const list = this.#listeners.get(type) ?? [];
        list.push(listener);
        this.#listeners.set(type, list);
      }
      postMessage(msg: { id: number; op: string }): void {
        posted.push(msg);
        const listeners = this.#listeners.get("message") ?? [];
        for (const listener of listeners) {
          listener({ data: { id: msg.id, ok: true, result: [[{ text: "ok" }]] } } as MessageEvent);
        }
      }
      terminate(): void {}
    }

    const originalGetBuiltinModule = process.getBuiltinModule;
    vi.stubGlobal("window", {});
    vi.stubGlobal("Worker", FakeWorker);
    Object.defineProperty(process, "getBuiltinModule", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(canUseSyntaxWorker()).toBe(true);
      await initSyntaxWasm(precompiledModule);
      expect(wasmGuessLang("#!/usr/bin/env python3\nprint(1)\n")).toBe("python");
      expect(canUseSyntaxWorker()).toBe(true);

      const lines = await wasmHighlightLines("const x = 1;", "ts", "dark");
      expect(lines).toEqual([[{ text: "ok" }]]);
      expect(posted).toHaveLength(1);
    } finally {
      Object.defineProperty(process, "getBuiltinModule", {
        value: originalGetBuiltinModule,
        configurable: true,
        writable: true,
      });
      vi.unstubAllGlobals();
    }
  });
});
