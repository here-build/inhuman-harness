import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { invariant } from "@inhuman.tools/error-with-invariant";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyFuzzyEdit } from "../fuzzy-match.js";
import { DIST_TOOLS, asToolResult } from "../index.js";

async function runTool(name: string, args: Record<string, unknown>, root: string) {
  const tool = DIST_TOOLS.find((entry) => entry.name === name);
  invariant(tool !== undefined, `no tool for ${name}`);
  return asToolResult(await tool.execute(args, { root }));
}

describe("applyFuzzyEdit (4-stage cascading fuzzy matcher)", () => {
  it("Stage 1: exact literal match preserves $ sequences and enforces uniqueness", () => {
    const res = applyFuzzyEdit("const x = 1;\nconst y = 2;\n", "const x = 1;", "const x = '$&';");
    expect(res).toEqual({
      ok: true,
      content: "const x = '$&';\nconst y = 2;\n",
      occurrences: 1,
      stage: "exact",
    });

    const ambiguous = applyFuzzyEdit("foo\nbar\nfoo\n", "foo", "baz", false);
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.reason).toBe("ambiguous");
      expect(ambiguous.occurrences).toBe(2);
      expect(ambiguous.stage).toBe("exact");
    }

    const all = applyFuzzyEdit("foo\nbar\nfoo\n", "foo", "baz", true);
    expect(all).toEqual({
      ok: true,
      content: "baz\nbar\nbaz\n",
      occurrences: 2,
      stage: "exact",
    });
  });

  it("Stage 2: CRLF-normalized match preserves original file line endings", () => {
    const crlfFile = "line1\r\nline2\r\nline3\r\n";
    const res = applyFuzzyEdit(crlfFile, "line1\nline2", "alpha\nbeta");
    expect(res).toEqual({
      ok: true,
      content: "alpha\r\nbeta\r\nline3\r\n",
      occurrences: 1,
      stage: "crlf",
    });

    // LF file edited with CRLF old/new preserves LF.
    const lfFile = "line1\nline2\nline3\n";
    const resLf = applyFuzzyEdit(lfFile, "line1\r\nline2", "alpha\r\nbeta");
    expect(resLf).toEqual({
      ok: true,
      content: "alpha\nbeta\nline3\n",
      occurrences: 1,
      stage: "crlf",
    });

    // Ambiguity rejected in CRLF stage.
    const crlfDup = "a\r\nb\r\na\r\nb\r\n";
    const amb = applyFuzzyEdit(crlfDup, "a\nb", "x\ny", false);
    expect(amb.ok).toBe(false);
    if (!amb.ok) {
      expect(amb.reason).toBe("ambiguous");
      expect(amb.occurrences).toBe(2);
      expect(amb.stage).toBe("crlf");
    }
  });

  it("Stage 3: line-trimmed trailing-whitespace match handles trailing spaces and tabs", () => {
    const content = "function greet() {   \n  return 'hi';\t\t\n}\n";
    const res = applyFuzzyEdit(
      content,
      "function greet() {\n  return 'hi';\n}",
      "function greet() {\n  return 'hello';\n}",
    );
    expect(res).toEqual({
      ok: true,
      content: "function greet() {\n  return 'hello';\n}\n",
      occurrences: 1,
      stage: "trimmed",
    });

    // Ambiguity rejected in trimmed stage (multi-line so exact substring does not match).
    const dup = "const a = 1;  \nconst b = 2;\n---\nconst a = 1;\t\nconst b = 2;\n";
    const amb = applyFuzzyEdit(dup, "const a = 1;\nconst b = 2;", "const a = 9;\nconst b = 2;", false);
    expect(amb.ok).toBe(false);
    if (!amb.ok) {
      expect(amb.reason).toBe("ambiguous");
      expect(amb.occurrences).toBe(2);
      expect(amb.stage).toBe("trimmed");
    }
  });

  it("Stage 4: uniform-indentation-shifted block match shifts newString by the same indent delta", () => {
    const content = [
      "class Demo {",
      "  run() {",
      "    if (ok) {",
      "      doWork();",
      "",
      "      finish();",
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");

    // oldString is dedented by 4 spaces relative to the file.
    const oldBlock = ["if (ok) {", "  doWork();", "", "  finish();", "}"].join("\n");
    const newBlock = ["if (ok) {", "  doFastWork();", "", "  finish();", "}"].join("\n");

    const res = applyFuzzyEdit(content, oldBlock, newBlock);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.stage).toBe("indent");
      expect(res.occurrences).toBe(1);
      expect(res.content).toBe(
        [
          "class Demo {",
          "  run() {",
          "    if (ok) {",
          "      doFastWork();",
          "",
          "      finish();",
          "    }",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    }

    // Reverse: oldString is MORE indented than the file (negative delta).
    const shallow = "if (ready) {\n  go();\n}\n";
    const deepOld = "    if (ready) {\n      go();\n    }";
    const deepNew = "    if (ready) {\n      goNow();\n    }";
    const resNeg = applyFuzzyEdit(shallow, deepOld, deepNew);
    expect(resNeg).toEqual({
      ok: true,
      content: "if (ready) {\n  goNow();\n}\n",
      occurrences: 1,
      stage: "indent",
    });

    // Non-uniform indent delta MUST NOT match.
    const nonUniform = "  if (ok) {\n      doWork();\n  }\n";
    const bad = applyFuzzyEdit(nonUniform, "if (ok) {\n  doWork();\n}", "if (ok) {\n  nope();\n}");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.reason).toBe("not_found");
    }

    // Ambiguity rejected in indent stage.
    const dupIndented = "  foo();\n  bar();\n    foo();\n    bar();\n";
    const amb = applyFuzzyEdit(dupIndented, "foo();\nbar();", "baz();", false);
    expect(amb.ok).toBe(false);
    if (!amb.ok) {
      expect(amb.reason).toBe("ambiguous");
      expect(amb.occurrences).toBe(2);
      expect(amb.stage).toBe("indent");
    }
  });
});

describe("edit_file (fuzzy) and multi_edit (atomic) tools", () => {
  let root = "";

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "mr-fuzzy-")));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("edit_file applies fuzzy CRLF, trimmed, and uniform-indent edits end-to-end", async () => {
    const file = path.join(root, "sample.ts");
    writeFileSync(file, "export function f() {\r\n  const x = 1;  \r\n  return x;\r\n}\r\n");

    const res = await runTool(
      "edit_file",
      {
        path: "sample.ts",
        old_string: "const x = 1;\nreturn x;",
        new_string: "const x = 42;\nreturn x;",
      },
      root,
    );
    expect(res.ok).toBe(true);
    expect(res.text).toContain("via indent match");
    expect(readFileSync(file, "utf8")).toBe("export function f() {\r\n  const x = 42;\r\n  return x;\r\n}\r\n");
  });

  it("multi_edit applies multiple sequential edits atomically in a single write", async () => {
    const file = path.join(root, "app.ts");
    writeFileSync(file, "const a = 1;\nconst b = 2;\nconst c = a + b;\n");

    const res = await runTool(
      "multi_edit",
      {
        path: "app.ts",
        edits: [
          { old_string: "const a = 1;", new_string: "const a = 10;" },
          { old_string: "const b = 2;", new_string: "const b = 20;" },
          // Sequential: matches text already modified by earlier edits if needed.
          { old_string: "const a = 10;\nconst b = 20;", new_string: "const a = 100;\nconst b = 200;" },
        ],
      },
      root,
    );

    expect(res.ok).toBe(true);
    expect(res.text).toContain("3 edits");
    expect(readFileSync(file, "utf8")).toBe("const a = 100;\nconst b = 200;\nconst c = a + b;\n");
  });

  it("multi_edit rolls back completely when hunk #2 fails and reports exact hunk index and reason", async () => {
    const file = path.join(root, "atomic.ts");
    const original = "const first = 1;\nconst second = 2;\n";
    writeFileSync(file, original);

    const res = await runTool(
      "multi_edit",
      {
        path: "atomic.ts",
        edits: [
          { old_string: "const first = 1;", new_string: "const first = 999;" },
          { old_string: "DOES_NOT_EXIST", new_string: "boom" },
        ],
      },
      root,
    );

    expect(res.ok).toBe(false);
    expect(res.text).toContain("edit #2");
    expect(res.text).toContain("index 1");
    expect(res.text).toContain("No changes were written");
    // Atomic rollback: hunk #1 MUST NOT have been persisted to disk!
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  it("multi_edit rolls back when hunk #2 is ambiguous", async () => {
    const file = path.join(root, "dup.ts");
    const original = "const x = 1;\nlog();\nlog();\n";
    writeFileSync(file, original);

    const res = await runTool(
      "multi_edit",
      {
        path: "dup.ts",
        edits: [
          { old_string: "const x = 1;", new_string: "const x = 2;" },
          { old_string: "log();", new_string: "trace();" },
        ],
      },
      root,
    );

    expect(res.ok).toBe(false);
    expect(res.text).toContain("edit #2");
    expect(res.text).toContain("2 times");
    expect(readFileSync(file, "utf8")).toBe(original);
  });
});
