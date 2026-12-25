import { beforeEach, describe, expect, it } from "vitest";

import { parseJsonArgsBody } from "../coerce.js";
import { ensureBuiltins, normalizeMessage } from "../index.js";
import { resetRegistryForTests } from "./reset-registry.js";
import { drop, end, expectSequence, runStream } from "./stream-harness.js";

describe("coerce / parseJsonArgsBody (jsonrepair)", () => {
  beforeEach(() => {
    resetRegistryForTests();
    ensureBuiltins();
  });

  it("repairs Python booleans and None", () => {
    const r = normalizeMessage(
      `<tool_call>\n{'name': 'set_flags', 'arguments': {'ok': True, 'bad': False, 'empty': None}}\n</tool_call>`,
      { dialect: "hermes" },
    );
    expect(r.tool_calls).toHaveLength(1);
    expect(r.meta.partial).toEqual([]);
    expect(JSON.parse(r.tool_calls[0]!.function.arguments)).toEqual({
      ok: true,
      bad: false,
      empty: null,
    });
  });

  it("preserves apostrophes inside single-quoted objects without corrupting double-quoted strings", () => {
    const r = normalizeMessage(
      `<tool_call>\n{'name': 'say', 'arguments': {'msg': "don't stop, it isn't broken"}}\n</tool_call>`,
      { dialect: "hermes" },
    );
    expect(r.tool_calls).toHaveLength(1);
    expect(r.meta.partial).toEqual([]);
    expect(JSON.parse(r.tool_calls[0]!.function.arguments)).toEqual({
      msg: "don't stop, it isn't broken",
    });
  });

  it("preserves apostrophes in escaped single-quoted strings and multiple double-quoted strings", () => {
    const escapedSingle = parseJsonArgsBody(
      String.raw`{'name': 'say', 'arguments': {'msg': 'don\'t stop, it isn\'t broken'}}`,
    );
    expect(escapedSingle).not.toBeNull();
    expect(JSON.parse(escapedSingle!.arguments)).toEqual({
      msg: "don't stop, it isn't broken",
    });

    const multiApostrophes = normalizeMessage(
      `<tool_call>\n{"name": "say", "arguments": {"a": "don't", "b": "isn't", }}\n</tool_call>`,
      { dialect: "hermes" },
    );
    expect(multiApostrophes.tool_calls).toHaveLength(1);
    expect(JSON.parse(multiApostrophes.tool_calls[0]!.function.arguments)).toEqual({
      a: "don't",
      b: "isn't",
    });
  });

  it("preserves Python literals and commas inside string values when repairing dirty outer JSON", () => {
    const r = normalizeMessage(
      `<tool_call>\n{"name": "write_file", "arguments": {"path": "a.py", "content": "if True: return None # a, } b", "a": "don't", "b": "isn't", }}\n</tool_call>`,
      { dialect: "hermes" },
    );
    expect(r.tool_calls).toHaveLength(1);
    expect(JSON.parse(r.tool_calls[0]!.function.arguments)).toEqual({
      path: "a.py",
      content: "if True: return None # a, } b",
      a: "don't",
      b: "isn't",
    });
  });

  it("repairs trailing comma with whitespace before closing brace", () => {
    const r = normalizeMessage(`<tool_call>\n{"name": "ping", "arguments": {"a": 1, }}\n</tool_call>`, {
      dialect: "hermes",
    });
    expect(r.tool_calls).toHaveLength(1);
    expect(r.meta.partial).toEqual([]);
    expect(JSON.parse(r.tool_calls[0]!.function.arguments)).toEqual({ a: 1 });
  });

  it("repairs unquoted keys in object body", () => {
    const r = normalizeMessage(`<tool_call>\n{name: "ping", arguments: {a: 1, }}\n</tool_call>`, {
      dialect: "hermes",
    });
    expect(r.tool_calls).toHaveLength(1);
    expect(JSON.parse(r.tool_calls[0]!.function.arguments)).toEqual({ a: 1 });
  });

  it("handles double-encoded and dirty stringified arguments", () => {
    const cleanDouble = normalizeMessage(`<tool_call>\n{"name": "ping", "arguments": "{\\"a\\": 1}"}\n</tool_call>`, {
      dialect: "hermes",
    });
    expect(cleanDouble.tool_calls).toHaveLength(1);
    expect(JSON.parse(cleanDouble.tool_calls[0]!.function.arguments)).toEqual({ a: 1 });

    const dirtyStringArgs = normalizeMessage(
      `<tool_call>\n{"name": "ping", "arguments": "{'ok': True, 'bad': False, 'empty': None, }"}\n</tool_call>`,
      { dialect: "hermes" },
    );
    expect(dirtyStringArgs.tool_calls).toHaveLength(1);
    expect(JSON.parse(dirtyStringArgs.tool_calls[0]!.function.arguments)).toEqual({
      ok: true,
      bad: false,
      empty: null,
    });

    const tripleNested = parseJsonArgsBody(
      JSON.stringify(JSON.stringify({ name: "ping", arguments: JSON.stringify({ a: 1 }) })),
    );
    expect(tripleNested).toEqual({ name: "ping", arguments: '{"a":1}' });
  });

  it("still drops non-JSON stringified arguments instead of treating them as JSON string literals", () => {
    const r = normalizeMessage(`<tool_call>{"name":"a","arguments":"not json"}</tool_call>`, { dialect: "hermes" });
    expect(r.tool_calls).toHaveLength(0);
    expect(r.meta.dropped.some((d) => d.reason === "unparseable_args")).toBe(true);
  });

  describe("truncated JSON and meta.partial preservation", () => {
    it("flags meta.partial for unclosed tool_call with valid or dirty complete JSON", () => {
      const cleanUnclosed = normalizeMessage(`<tool_call>\n{"name": "run", "arguments": {"cmd": "ls"}}`, {
        dialect: "hermes",
      });
      expect(cleanUnclosed.tool_calls).toHaveLength(1);
      expect(cleanUnclosed.meta.partial).toEqual([0]);
      expect(cleanUnclosed.tool_calls[0]!.function.arguments).toBe("{}");

      const dirtyUnclosed = normalizeMessage(`<tool_call>\n{'name': 'run', 'arguments': {'cmd': 'ls', 'ok': True, }}`, {
        dialect: "hermes",
      });
      expect(dirtyUnclosed.tool_calls).toHaveLength(1);
      expect(dirtyUnclosed.meta.partial).toEqual([0]);
      expect(dirtyUnclosed.tool_calls[0]!.function.arguments).toBe("{}");

      const longcatUnclosed = normalizeMessage(`<longcat_tool_call>\n{'name': 'run', 'arguments': {'ok': True, }}`, {
        dialect: "longcat",
      });
      expect(longcatUnclosed.tool_calls).toHaveLength(1);
      expect(longcatUnclosed.meta.partial).toEqual([0]);
      expect(longcatUnclosed.tool_calls[0]!.function.arguments).toBe("{}");
    });

    it("stream flags partial:true for unclosed tool_call with repaired dirty JSON", async () => {
      const events = await runStream(["Look:\n<tool_call>\n", "{'name': 'get_weather', 'arguments': {'ok': True, }}"], {
        dialect: "hermes",
      });
      expectSequence(events, [drop("truncated", { name: "get_weather" }), end("get_weather", {}, { partial: true })]);
    });

    it("does not silently repair truncated/unclosed JSON into an executable tool call", () => {
      expect(parseJsonArgsBody('{"name": "run", "arguments": {"cmd": "ls"')).toBeNull();
      expect(parseJsonArgsBody('{"name": "run", "arguments": {"cmd": "ls"}')).toBeNull();
      expect(parseJsonArgsBody('{"name": "run", "arguments": "{\\"cmd\\": \\"ls"}')).toBeNull();

      const closedTagTruncated = normalizeMessage(`<tool_call>{"name":"run","arguments":{"cmd":"ls"</tool_call>`, {
        dialect: "hermes",
      });
      expect(closedTagTruncated.tool_calls).toHaveLength(0);
      expect(closedTagTruncated.meta.dropped.some((d) => d.reason === "unparseable_args")).toBe(true);

      const closedTagDoubleEncodedTruncated = normalizeMessage(
        `<tool_call>{"name":"run","arguments":"{\\"cmd\\":\\"ls"}</tool_call>`,
        { dialect: "hermes" },
      );
      expect(closedTagDoubleEncodedTruncated.tool_calls).toHaveLength(0);
      expect(closedTagDoubleEncodedTruncated.meta.dropped.some((d) => d.reason === "unparseable_args")).toBe(true);
    });
  });
});
