import { describe, expect, it } from "vitest";

import { parseToonStrict } from "../normalizer/toon.js";

describe("parseToonStrict — canonical tabular array", () => {
  it("decodes a tabular array field into an array of records", () => {
    const input = "users[2]{id,name}:\n  1,Alice\n  2,Bob";
    const result = parseToonStrict(input);
    expect(result).toEqual({
      ok: true,
      format: "toon",
      value: {
        users: [
          { id: 1, name: "Alice" },
          { id: 2, name: "Bob" },
        ],
      },
    });
  });
});

describe("parseToonStrict — hard gate 1: declared [N] must equal actual row count", () => {
  it("refuses when [N] declares more rows than are present (truncation gate)", () => {
    const input = "users[3]{id,name}:\n  1,Alice\n  2,Bob";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/declared length \[3\]/);
      expect(result.reason).toMatch(/actual row count 2/);
    }
  });

  it("refuses when [N] declares fewer rows than are present", () => {
    const input = "users[1]{id,name}:\n  1,Alice\n  2,Bob";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/declared length \[1\]/);
      expect(result.reason).toMatch(/actual row count|found more/);
    }
  });
});

describe("parseToonStrict — hard gate 2: row arity must equal header arity", () => {
  it("refuses a row with too many fields", () => {
    const input = "users[2]{id,name}:\n  1,Alice,extra\n  2,Bob";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/row arity mismatch/);
      expect(result.reason).toMatch(/line 2/);
    }
  });

  it("refuses a row with too few fields", () => {
    const input = "users[2]{id,name}:\n  1\n  2,Bob";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/row arity mismatch/);
    }
  });
});

describe("parseToonStrict — hard gate 3: whole-string parse, no partial salvage", () => {
  it("refuses when content trails after a fully-consumed root-level array", () => {
    const input = "[1]{id,name}:\n  1,Alice\nnot part of the table";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/trailing content/);
    }
  });

  it("refuses orphaned indented content not attached to a header", () => {
    const input = "hello: world\n  stray indented line";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
  });
});

describe("parseToonStrict — hard gate 4: refuse non-TOON prose, Markdown, JSON, and Python literals", () => {
  it("refuses plain prose", () => {
    const input = "The quick brown fox jumps over the lazy dog and keeps on running.";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
  });

  it("refuses a markdown table", () => {
    const input = "| Header1 | Header2 |\n| --- | --- |\n| Val1 | Val2 |";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
  });

  it("refuses markdown headings, bullet lists, and reference links", () => {
    expect(parseToonStrict("# Heading\nitems[2]: a,b").ok).toBe(false);
    expect(parseToonStrict("- alpha\n- beta").ok).toBe(false);
    expect(parseToonStrict("[1]: https://example.com").ok).toBe(false);
    expect(parseToonStrict("See [1]: details").ok).toBe(false);
  });

  it("refuses JSON objects, arrays, and bare primitives", () => {
    expect(parseToonStrict('{"a": 1}').ok).toBe(false);
    expect(parseToonStrict('{"users[1]": [1]}').ok).toBe(false);
    expect(parseToonStrict("[1, 2, 3]").ok).toBe(false);
    expect(parseToonStrict("[]").ok).toBe(false);
    expect(parseToonStrict("{}").ok).toBe(false);
    expect(parseToonStrict("42").ok).toBe(false);
    expect(parseToonStrict("true").ok).toBe(false);
  });

  it("refuses Python dict and list literals so detectParse cascade reaches python-literal", () => {
    expect(parseToonStrict("{'a': 1, 'b': 'two'}").ok).toBe(false);
    expect(parseToonStrict("['alpha', 'beta']").ok).toBe(false);
  });

  it("refuses empty and whitespace-only input", () => {
    expect(parseToonStrict("").ok).toBe(false);
    expect(parseToonStrict("   \n   ").ok).toBe(false);
  });
});

describe("parseToonStrict — scope decision: scalar-only ('YAML-lookalike') documents are refused", () => {
  it("refuses a scalar-only key:value document even though the spec would accept it", () => {
    const input = "key: value\nother: thing";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/no tabular\/array construct/);
    }
  });

  it("refuses a nested scalar-only key:value document without any TOON array construct", () => {
    const input = "a:\n  b:\n    c: 1";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/no tabular\/array construct/);
    }
  });
});

describe("parseToonStrict — quoting: values containing the delimiter or escapes are preserved", () => {
  it("preserves a comma inside a quoted tabular cell", () => {
    const input = 'items[1]{note}:\n  "a, b, and more"';
    const result = parseToonStrict(input);
    expect(result).toEqual({
      ok: true,
      format: "toon",
      value: { items: [{ note: "a, b, and more" }] },
    });
  });

  it("preserves escaped quotes, backslashes, and \\uXXXX inside quoted fields", () => {
    const input = String.raw`note: "she said \"hi\"\tand left\\ \u00e9"`;
    const withEvidence = `${input}\nitems[1]{x}:\n  1`;
    const result = parseToonStrict(withEvidence);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect((result.value as { note: string }).note).toBe('she said "hi"\tand left\\ é');
    }
  });
});

describe("parseToonStrict — official TOON nested objects", () => {
  it("decodes a one-level nested object block alongside a tabular array", () => {
    const input = "context:\n  location: Boulder\n  season: spring\nusers[1]{id}:\n  1";
    const result = parseToonStrict(input);
    expect(result).toEqual({
      ok: true,
      format: "toon",
      value: {
        context: { location: "Boulder", season: "spring" },
        users: [{ id: 1 }],
      },
    });
  });

  it("decodes multi-level nested objects and arrays inside nested objects", () => {
    const input = "a:\n  b:\n    c: 1\n  tags[2]: x,y\nusers[1]{id}:\n  1";
    const result = parseToonStrict(input);
    expect(result).toEqual({
      ok: true,
      format: "toon",
      value: {
        a: {
          b: { c: 1 },
          tags: ["x", "y"],
        },
        users: [{ id: 1 }],
      },
    });
  });

  it("decodes nested tabular field groups and keyed tabular objects", () => {
    const input = "users[2]{id,meta{role,active}}:\n  1,admin,true\n  2,guest,false";
    expect(parseToonStrict(input)).toEqual({
      ok: true,
      format: "toon",
      value: {
        users: [
          { id: 1, meta: { role: "admin", active: true } },
          { id: 2, meta: { role: "guest", active: false } },
        ],
      },
    });

    const keyed = "metrics[2:]{p50,p99}:\n  get: 10,45\n  post: 22,90";
    expect(parseToonStrict(keyed)).toEqual({
      ok: true,
      format: "toon",
      value: {
        metrics: {
          get: { p50: 10, p99: 45 },
          post: { p50: 22, p99: 90 },
        },
      },
    });
  });
});

describe("parseToonStrict — root-level, inline primitive, and expanded list-style arrays", () => {
  it("decodes a root-level tabular array with no wrapping key", () => {
    const input = "[2]{id,name}:\n  1,Alice\n  2,Bob";
    const result = parseToonStrict(input);
    expect(result).toEqual({
      ok: true,
      format: "toon",
      value: [
        { id: 1, name: "Alice" },
        { id: 2, name: "Bob" },
      ],
    });
  });

  it("decodes an inline primitive array field and root inline primitive array", () => {
    expect(parseToonStrict("tags[3]: red,green,blue")).toEqual({
      ok: true,
      format: "toon",
      value: { tags: ["red", "green", "blue"] },
    });

    expect(parseToonStrict("[5]: 1,-2.5,true,false,null")).toEqual({
      ok: true,
      format: "toon",
      value: [1, -2.5, true, false, null],
    });
  });

  it("refuses an inline primitive array whose declared count doesn't match", () => {
    const input = "tags[3]: red,green";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/declared length \[3\]/);
    }
  });

  it("decodes official '- ' expanded list-style arrays (primitives and nested objects)", () => {
    expect(parseToonStrict("tags[2]:\n  - red\n  - green")).toEqual({
      ok: true,
      format: "toon",
      value: { tags: ["red", "green"] },
    });

    const nestedList =
      "orders[2]:\n  - id: 101\n    customer:\n      name: Alice\n      vip: true\n  - id: 102\n    customer:\n      name: Bob\n      vip: false";
    expect(parseToonStrict(nestedList)).toEqual({
      ok: true,
      format: "toon",
      value: {
        orders: [
          { id: 101, customer: { name: "Alice", vip: true } },
          { id: 102, customer: { name: "Bob", vip: false } },
        ],
      },
    });
  });

  it("refuses expanded list-style array when declared count mismatches", () => {
    const result = parseToonStrict("tags[3]:\n  - red\n  - green");
    expect(result.ok).toBe(false);
  });
});

describe("parseToonStrict — alternate delimiters", () => {
  it("decodes a tab-delimited tabular array", () => {
    const input = "users[2\t]{id\tname}:\n  1\tAlice\n  2\tBob";
    const result = parseToonStrict(input);
    expect(result).toEqual({
      ok: true,
      format: "toon",
      value: {
        users: [
          { id: 1, name: "Alice" },
          { id: 2, name: "Bob" },
        ],
      },
    });
  });

  it("decodes a pipe-delimited tabular array", () => {
    const input = "users[2|]{id|name}:\n  1|Alice\n  2|Bob";
    const result = parseToonStrict(input);
    expect(result).toEqual({
      ok: true,
      format: "toon",
      value: {
        users: [
          { id: 1, name: "Alice" },
          { id: 2, name: "Bob" },
        ],
      },
    });
  });
});

describe("parseToonStrict — duplicate keys are refused", () => {
  it("refuses a duplicate top-level key", () => {
    const input = "a: 1\na: 2\nusers[1]{id}:\n  1";
    const result = parseToonStrict(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/duplicate key/);
    }
  });
});

describe("parseToonStrict — scalar type decoding", () => {
  it("decodes bare true/false/null/number tokens by type", () => {
    const input = "flags[1]{a,b,c,d}:\n  true,false,null,3.5";
    const result = parseToonStrict(input);
    expect(result).toEqual({
      ok: true,
      format: "toon",
      value: { flags: [{ a: true, b: false, c: null, d: 3.5 }] },
    });
  });

  it("keeps a quoted numeric-looking string as a string, not a number", () => {
    const input = 'codes[1]{zip}:\n  "0123"';
    const result = parseToonStrict(input);
    expect(result).toEqual({
      ok: true,
      format: "toon",
      value: { codes: [{ zip: "0123" }] },
    });
  });
});
