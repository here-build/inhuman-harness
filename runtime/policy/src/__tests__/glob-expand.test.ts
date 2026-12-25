import { describe, expect, it } from "vitest";

import { defaultPolicy } from "../bind.js";
import { expandBraces } from "../glob-expand.js";

describe("expandBraces", () => {
  it("keeps plain and empty words intact", () => {
    expect(expandBraces("")).toEqual({ words: [""], overflow: false });
    expect(expandBraces("src/main.ts")).toEqual({ words: ["src/main.ts"], overflow: false });
    expect(expandBraces("a{b}c")).toEqual({ words: ["a{b}c"], overflow: false });
    expect(expandBraces("${HOME}/.env")).toEqual({ words: ["${HOME}/.env"], overflow: false });
    expect(expandBraces("a\\{b,c\\}")).toEqual({ words: ["a{b,c}"], overflow: false });
  });

  it("expands flat, cartesian, range, and nested braces", () => {
    expect(expandBraces(".e{nv,x}")).toEqual({ words: [".env", ".ex"], overflow: false });
    expect(expandBraces("a{1..3}")).toEqual({ words: ["a1", "a2", "a3"], overflow: false });
    expect(expandBraces("{01..03}")).toEqual({ words: ["01", "02", "03"], overflow: false });
    expect(expandBraces("{a,b}{c,d}")).toEqual({ words: ["ac", "ad", "bc", "bd"], overflow: false });
    expect(expandBraces("{a,{b,c}}")).toEqual({ words: ["a", "b", "c"], overflow: false });
    expect(expandBraces("src/{a,b/{c,d}}.ts")).toEqual({
      words: ["src/a.ts", "src/b/c.ts", "src/b/d.ts"],
      overflow: false,
    });
    expect(expandBraces("x{{a,b}}y")).toEqual({ words: ["x{a}y", "x{b}y"], overflow: false });
  });

  it("enforces exact expansion cap and overflows safely on pathological inputs", () => {
    expect(expandBraces("a{1..2}", 2)).toEqual({ words: ["a1", "a2"], overflow: false });
    expect(expandBraces("a{1..3}", 2)).toEqual({ words: [], overflow: true });
    expect(expandBraces("plain", 0)).toEqual({ words: [], overflow: true });
    expect(expandBraces("plain", Number.NaN)).toEqual({ words: [], overflow: true });

    expect(expandBraces("{1..256}").words).toHaveLength(256);
    expect(expandBraces("{1..257}")).toEqual({ words: [], overflow: true });
    expect(expandBraces("{1..100000}")).toEqual({ words: [], overflow: true });
    expect(expandBraces("{a,b}".repeat(20))).toEqual({ words: [], overflow: true });
    expect(expandBraces(`${"{".repeat(100)}a,b${"}".repeat(100)}`)).toEqual({ words: [], overflow: true });
    expect(expandBraces(`{a}${"}".repeat(100)},z}`)).toEqual({ words: [], overflow: true });
    expect(expandBraces(`${"a".repeat(25_000)}{1..250}`)).toEqual({ words: [], overflow: true });
  });

  it("blocks nested braces reaching sensitive files in policy evaluation", () => {
    expect(defaultPolicy.bash("cat {.env,{.ssh/id_rsa,src/a.ts}}")).toBe("block");
    expect(defaultPolicy.bash("cat src/{a.ts,{b.ts,.env}}")).toBe("block");
  });
});
