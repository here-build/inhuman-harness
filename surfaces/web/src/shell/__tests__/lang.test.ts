import { langFromPath, resolveLang } from "@inhuman.tools/harness-ui/blocks/lang";
import { describe, expect, it } from "vitest";

import { wasmGuessLang as guessLang } from "../syntax-wasm.js";

describe("language ids", () => {
  it("maps tape aliases onto shiki languages", () => {
    expect(resolveLang("ts")).toBe("typescript");
    expect(resolveLang("mjs")).toBe("javascript");
    expect(resolveLang("scheme")).toBe("scm");
    expect(resolveLang("arrival")).toBe("scm");
    expect(resolveLang("shell")).toBe("bash");
    expect(resolveLang("")).toBe("text");
  });

  it("reads a grammar from the path", () => {
    expect(langFromPath("src/hook.scm")).toBe("scm");
    expect(langFromPath("src/view.tsx")).toBe("tsx");
    expect(langFromPath("Dockerfile")).toBe("docker");
    expect(langFromPath("Makefile")).toBe("makefile");
    expect(langFromPath("changes.diff")).toBe("diff");
    expect(langFromPath("README")).toBeUndefined();
  });

  it("guesses an untagged fence and refuses a weak signal", () => {
    expect(guessLang("#!/usr/bin/env python3\nprint(1)\n")).toBe("python");
    expect(guessLang("interface Box {\n  value: string;\n}\n")).toBe("typescript");
    expect(guessLang("hello there\n")).toBeUndefined();
  });
});
