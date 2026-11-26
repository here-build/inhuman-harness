import { describe, expect, it } from "vitest";

import { parsePythonLiteralStrict } from "../normalizer/python-literal.js";

/** Narrowing helper — every accept-path assertion needs `value` visible without repeating the
 *  `ok === true` guard at each call site. */
function ok(s: string): unknown {
  const outcome = parsePythonLiteralStrict(s);
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error("unreachable");
  expect(outcome.format).toBe("python-literal");
  return outcome.value;
}

function refused(s: string): string {
  const outcome = parsePythonLiteralStrict(s);
  expect(outcome.ok).toBe(false);
  if (outcome.ok) throw new Error("unreachable");
  return outcome.reason;
}

describe("parsePythonLiteralStrict — accept", () => {
  it("parses a flat dict with mixed value types (required fixture)", () => {
    expect(ok("{'a': 1, 'b': 'two', 'c': True, 'd': None}")).toEqual({
      a: 1,
      b: "two",
      c: true,
      d: null,
    });
  });

  it("parses a list of dicts (required fixture)", () => {
    expect(ok("[{'k': 'v'}, {'k': 'w'}]")).toEqual([{ k: "v" }, { k: "w" }]);
  });

  it("parses a dict nested three levels deep", () => {
    expect(ok("{'a': {'b': {'c': 1}}}")).toEqual({ a: { b: { c: 1 } } });
  });

  it(String.raw`parses string escapes: \' \" \\ \n \t`, () => {
    expect(ok(String.raw`{'s': 'it\'s'}`)).toEqual({ s: "it's" });
    expect(ok(String.raw`{"s": "line\nbreak\ttab\\slash\"quote"}`)).toEqual({
      s: 'line\nbreak\ttab\\slash"quote',
    });
  });

  it("parses the airflow-realistic shape (str(dict) response)", () => {
    expect(ok("{'dag_id': 'x', 'is_paused': False, 'tags': []}")).toEqual({
      dag_id: "x",
      is_paused: false,
      tags: [],
    });
  });

  it("parses negative ints, floats, and exponent notation", () => {
    expect(ok("{'x': -3.5, 'y': 2.1e10, 'z': -4E-2}")).toEqual({
      x: -3.5,
      y: 2.1e10,
      z: -4e-2,
    });
  });

  it("tolerates whitespace around tokens", () => {
    expect(ok("  {  'a'  :  1  ,  'b'  :  [ 1 , 2 ]  }  ")).toEqual({ a: 1, b: [1, 2] });
  });

  it("accepts an empty dict and an empty list at the top level", () => {
    expect(ok("{}")).toEqual({});
    expect(ok("[]")).toEqual([]);
  });

  // --- JSON-overlap decision -------------------------------------------------------------
  // Some inputs are simultaneously valid JSON and valid Python-literal syntax: a
  // double-quoted string and a bare number read identically in both grammars, with no
  // ambiguity to resolve. This parser ACCEPTS that overlap rather than adding detection
  // logic to refuse something harmless (see module header for the full rationale). It does
  // NOT accept JSON's lowercase true/false/null spelling, because that spelling is not part
  // of the Python grammar at all (`str(dict)` never emits it) — that half is covered under
  // "refuse" below.
  it("accepts input that is simultaneously valid JSON (double quotes, no python-only tokens)", () => {
    expect(ok('{"a": 1, "b": "two"}')).toEqual({ a: 1, b: "two" });
  });

  it(String.raw`parses extended escapes: \r \b \f \v \0 \xNN \uXXXX \UXXXXXXXX`, () => {
    expect(ok(String.raw`{'ctrl': 'a\rb\bc\fd\ve\0f'}`)).toEqual({
      ctrl: "a\rb\bc\fd\ve\0f",
    });
    expect(ok(String.raw`{'hex': '\x41\x00\xff'}`)).toEqual({
      hex: "A\0\u00ff",
    });
    expect(ok(String.raw`{'uni': '\u00e9\u2603\U0001F600'}`)).toEqual({
      uni: "é☃😀",
    });
    expect(ok(String.raw`{'surrogate': '\uD83D\uDE00'}`)).toEqual({
      surrogate: "😀",
    });
    expect(ok(String.raw`{'k\u005f1': 'v\r\n'}`)).toEqual({
      k_1: "v\r\n",
    });
  });

  it("parses trailing commas in non-empty dicts and lists (including nested)", () => {
    expect(ok("[1,]")).toEqual([1]);
    expect(ok("[1, 2, ]")).toEqual([1, 2]);
    expect(ok("{'a': 1,}")).toEqual({ a: 1 });
    expect(ok("{'a': [1, 2,], 'b': {'c': 3,},}")).toEqual({
      a: [1, 2],
      b: { c: 3 },
    });
  });

  it("parses unary + and - numeric literals", () => {
    expect(ok("{'pos': +42, 'neg': -42, 'pf': +3.5, 'pe': +1.5e2, 'ne': -2.5E-1}")).toEqual({
      pos: 42,
      neg: -42,
      pf: 3.5,
      pe: 150,
      ne: -0.25,
    });
  });

  it("handles __proto__ key safely as an own property without polluting Object.prototype", () => {
    const parsed = ok("{'__proto__': {'polluted': True}, 'x': 1}") as Record<string, unknown>;
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(parsed, "__proto__")?.value).toEqual({ polluted: true });
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("parses deeply nested structures iteratively without overflowing the call stack", () => {
    const depth = 15_000;
    const nested = `${"[".repeat(depth)}1${"]".repeat(depth)}`;
    const outcome = parsePythonLiteralStrict(nested);
    expect(outcome.ok).toBe(true);
  });
});

describe("parsePythonLiteralStrict — refuse", () => {
  it("refuses a bare top-level scalar: None / True / 123 / string", () => {
    expect(refused("None")).toMatch(/top-level scalar/i);
    expect(refused("True")).toMatch(/top-level scalar/i);
    expect(refused("123")).toMatch(/top-level scalar/i);
    expect(refused("'hello'")).toMatch(/top-level scalar/i);
  });

  it("refuses a tuple at the top level and recursively at any depth (including 1-element trailing-comma tuples)", () => {
    expect(refused("(1, 2)")).toMatch(/tuple/i);
    expect(refused("(1,)")).toMatch(/tuple/i);
    expect(refused("{'a': (1, 2)}")).toMatch(/tuple/i);
    expect(refused("{'a': (1,)}")).toMatch(/tuple/i);
    expect(refused("[1, (2, 3)]")).toMatch(/tuple/i);
    expect(refused("[(1,)]")).toMatch(/tuple/i);
  });

  it("refuses a set at the top level and recursively at any depth (distinct from empty dict)", () => {
    expect(refused("{1, 2}")).toMatch(/set/i);
    expect(refused("{1,}")).toMatch(/set/i);
    expect(refused("{'a': {1, 2}}")).toMatch(/set/i);
    // Sanity: {} must NOT be mistaken for a set — it's Python's empty dict.
    expect(ok("{}")).toEqual({});
  });

  it("refuses malformed commas (empty comma-only or double commas)", () => {
    expect(refused("[,]")).toMatch(/unexpected|malformed/i);
    expect(refused("{,}")).toMatch(/unexpected|malformed/i);
    expect(refused("[1,, 2]")).toMatch(/unexpected|malformed/i);
    expect(refused("{'a': 1,, 'b': 2}")).toMatch(/unexpected|malformed/i);
  });

  it("refuses invalid/truncated/out-of-range string escapes", () => {
    expect(refused(String.raw`{'a': '\x1'}`)).toMatch(/escape/i);
    expect(refused(String.raw`{'a': '\xZZ'}`)).toMatch(/escape/i);
    expect(refused(String.raw`{'a': '\u123'}`)).toMatch(/escape/i);
    expect(refused(String.raw`{'a': '\U1234567'}`)).toMatch(/escape/i);
    expect(refused(String.raw`{'a': '\U00110000'}`)).toMatch(/escape/i);
    expect(refused(String.raw`{'a': '\012'}`)).toMatch(/escape/i);
    expect(refused(String.raw`{'a': '\q'}`)).toMatch(/escape/i);
  });

  it("refuses malformed unary numbers and unsupported numeric syntax (complex, hex, leading zero, underscore)", () => {
    expect(refused("{'a': +}")).toMatch(/number/i);
    expect(refused("{'a': ++5}")).toMatch(/number/i);
    expect(refused("{'a': +-5}")).toMatch(/number/i);
    expect(refused("{'a': +True}")).toMatch(/number/i);
    expect(refused("{'a': 012}")).toMatch(/leading zero/i);
    expect(refused("{'a': 1j}")).toMatch(/number/i);
    expect(refused("{'a': 0x10}")).toMatch(/number/i);
    expect(refused("{'a': 1_000}")).toMatch(/number/i);
  });

  it("refuses unsupported Python syntax safely without eval", () => {
    expect(refused("[x for x in range(3)]")).toMatch(/unrecognized|expected/i);
    expect(refused("{'a': lambda x: x}")).toMatch(/unrecognized/i);
    expect(refused("{'a': __import__('os').system('id')}")).toMatch(/repr|constructor/i);
    expect(refused("# comment\n{'a': 1}")).toMatch(/unexpected/i);
    expect(refused("{'a': ...}")).toMatch(/unexpected/i);
    expect(refused("[".repeat(50_000))).toMatch(/end of input/i);
  });

  it("refuses non-string dict keys, including nested", () => {
    expect(refused("{1: 2}")).toMatch(/non-string.*key/i);
    expect(refused("{'a': {2: 3}}")).toMatch(/non-string.*key/i);
    expect(refused("{True: 'x'}")).toMatch(/non-string.*key/i);
  });

  it("refuses a datetime constructor repr", () => {
    expect(refused("{'a': datetime.datetime(2024, 9, 26)}")).toMatch(/repr|constructor/i);
  });

  it("refuses an object-repr leak", () => {
    expect(refused('<git.Actor "Matt">')).toMatch(/repr/i);
  });

  it("refuses bytes literals and f-strings", () => {
    expect(refused("b'hello'")).toMatch(/bytes|prefix/i);
    expect(refused("{'a': f'{x}'}")).toMatch(/f-string|prefix/i);
  });

  it("refuses trailing garbage after the literal", () => {
    expect(refused("{'a': 1} garbage")).toMatch(/trailing/i);
  });

  it("refuses empty input", () => {
    expect(refused("")).toMatch(/empty/i);
    expect(refused("   ")).toMatch(/empty/i);
  });

  // --- JSON-overlap decision, refuse half ------------------------------------------------
  it("refuses JSON's lowercase true/false/null spelling and points at the JSON parser", () => {
    expect(refused('{"a": true}')).toMatch(/json/i);
    expect(refused('{"a": false}')).toMatch(/json/i);
    expect(refused('{"a": null}')).toMatch(/json/i);
  });
});
