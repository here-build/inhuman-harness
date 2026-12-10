// FAITHFULNESS — two guarantees about what crosses from an upstream tool into the program:
//   1. No silently rounded numbers: any recognizer whose parse would contain a non-finite
//      number or an integer beyond 2^53 refuses, so the raw text (every digit intact) crosses.
//   2. No silently dropped prose: a single text block holding prose + one structure crosses
//      as `{value, prefix?, suffix?}`, the same shell the block-level rule uses.

import { describe, expect, it } from "vitest";

import { detectParse } from "../normalizer/detect.js";
import { findUnsafeNumber, parseJsonStrict, parseNdjsonStrict } from "../normalizer/json.js";
import { parsePythonLiteralStrict } from "../normalizer/python-literal.js";
import { unwrapToolResult } from "../server.js";

const BIG = "12345678901234567890";
const one = (text: string) => ({ content: [{ type: "text", text }] });

describe("1. unsafe numbers are refused, never rounded", () => {
  it("findUnsafeNumber flags big integers and non-finite values, passes safe ones", () => {
    expect(findUnsafeNumber({ a: [1, 2, Number.MAX_SAFE_INTEGER] })).toBeUndefined();
    expect(findUnsafeNumber({ a: [1, JSON.parse(BIG)] })).toBe("$.a[1]");
    expect(findUnsafeNumber([Infinity])).toBe("$[0]");
    expect(findUnsafeNumber(0.1)).toBeUndefined();
  });

  it("single block: big-integer JSON stays the raw string, every digit intact", () => {
    expect(unwrapToolResult(one(BIG))).toBe(BIG);
    expect(unwrapToolResult(one(`{"balance":${BIG}}`))).toBe(`{"balance":${BIG}}`);
    expect(unwrapToolResult(one("[1e999]"))).toBe("[1e999]");
    expect(unwrapToolResult(one('{"balance":9007199254740991}'))).toEqual({ balance: 9007199254740991 });
  });

  it("every recognizer refuses: JSON, NDJSON, Python-literal, and the prose envelope", () => {
    expect(parseJsonStrict(`{"x":${BIG}}`).ok).toBe(false);
    expect(parseNdjsonStrict(`{"x":1}\n{"x":${BIG}}`).ok).toBe(false);
    expect(parsePythonLiteralStrict(`{'x': ${BIG}}`).ok).toBe(false);
    expect(detectParse(`[{'x': ${BIG}}, {'x': 2}]`).ok).toBe(false);
    const text = `Result:\n{"x":${BIG}}`;
    expect(unwrapToolResult(one(text))).toBe(text);
  });
});

describe("2. prose sharing a block with a structure stays visible", () => {
  it("prefix and suffix cross in the envelope; a bare structure still crosses bare", () => {
    expect(unwrapToolResult(one('WARNING: stale anchor\n{"a":1}'))).toEqual({
      value: { a: 1 },
      prefix: "WARNING: stale anchor\n",
    });
    expect(unwrapToolResult(one('{"a":1}\nexit code: 2'))).toEqual({ value: { a: 1 }, suffix: "\nexit code: 2" });
    expect(unwrapToolResult(one('{"a":1}'))).toEqual({ a: 1 });
  });

  it("the observed type still records only the inner value", () => {
    const seen: unknown[] = [];
    unwrapToolResult(one('WARNING\n{"a":1}'), undefined, (_f, v) => seen.push(v));
    expect(seen).toEqual([{ a: 1 }]);
  });
});
