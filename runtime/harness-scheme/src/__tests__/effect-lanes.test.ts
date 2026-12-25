import type { CatalogEntry } from "@inhuman.tools/turn/catalog";
import { describe, expect, it } from "vitest";

import { effectLaneOf, isReadOnlyShellCommand, laneTaintedError } from "../effect-lanes.js";

function mcpEntry(connectionKey: string, serverToolName: string, cls: CatalogEntry["class"]): CatalogEntry {
  return {
    wireName: `mcp__${connectionKey}__${serverToolName}`,
    description: `${connectionKey}/${serverToolName}`,
    parameters: { type: "object", properties: {} },
    class: cls,
    source: { kind: "connection", connectionKey, serverToolName },
  };
}

function pluginEntry(pluginName: string, wireName: string, cls: CatalogEntry["class"]): CatalogEntry {
  return {
    wireName,
    description: wireName,
    parameters: { type: "object", properties: {} },
    class: cls,
    source: { kind: "pack", pluginName },
  };
}

describe("isReadOnlyShellCommand", () => {
  it.each([
    "ls -la",
    "pwd",
    "cat README.md | head -n 20",
    "rg 'foo' src 2>/dev/null | wc -l",
    "git status",
    "git -C ../arrival log -n 5 --oneline",
    "git diff HEAD~1",
    "git branch -a --show-current",
    "git tag -l 'v*'",
    "git remote -v",
    "git config --get user.name",
    "find src -maxdepth 2 -name '*.ts'",
    "sort package.json | uniq",
    "ls -la 2>&1 && cat package.json",
    "FOO=bar env | grep FOO",
  ])("classifies read-only shell command as read-only: %s", (cmd) => {
    expect(isReadOnlyShellCommand(cmd)).toBe(true);
  });

  it.each([
    "",
    "   ",
    "rm -rf dist",
    "echo hi > out.txt",
    "cat a.txt >> b.txt",
    "find . -delete",
    "find . -exec rm {} +",
    "git commit -m 'msg'",
    "git checkout main",
    "git branch new-feature",
    "git tag v1.0.0",
    "git -c core.pager=evil status",
    "git config user.name Evil",
    "ls $(whoami)",
    "ls `id`",
    'echo "$(rm -rf /)"',
    "pnpm test",
    "node script.js",
    "sort -o out.txt in.txt",
    "sed -i 's/a/b/' f.txt",
    "awk '{print}' f.txt",
    "ls &",
    "(ls)",
    "ls 'unterminated",
  ])("classifies mutating or ambiguous shell command as non-read-only: %s", (cmd) => {
    expect(isReadOnlyShellCommand(cmd)).toBe(false);
  });
});

describe("effectLaneOf", () => {
  it("returns null for read-only built-ins, read-only shell, read-only MCP, and read/meta plugins", () => {
    expect(effectLaneOf("read_file", undefined, { path: "a.ts" })).toBeNull();
    expect(effectLaneOf("list_dir", undefined, { path: "." })).toBeNull();
    expect(effectLaneOf("grep", undefined, { pattern: "x" })).toBeNull();
    expect(effectLaneOf("glob", undefined, { pattern: "*.ts" })).toBeNull();
    expect(effectLaneOf("fff_search", undefined, { query: "env" })).toBeNull();
    expect(effectLaneOf("web_search", undefined, { query: "x" })).toBeNull();
    expect(effectLaneOf("shell", undefined, { command: "git status" })).toBeNull();
    expect(effectLaneOf("mcp__github__list_issues", mcpEntry("github", "list_issues", "read"), {})).toBeNull();
    expect(effectLaneOf("update_metadata", pluginEntry("metadata", "update_metadata", "meta"), {})).toBeNull();
  });

  it("isolates local workspace, per-MCP-server, and per-plugin mutating lanes", () => {
    expect(effectLaneOf("edit_file", undefined, { path: "a.ts" })?.id).toBe("local");
    expect(effectLaneOf("write_file", undefined, { path: "a.ts" })?.id).toBe("local");
    expect(effectLaneOf("shell", undefined, { command: "pnpm test" })?.id).toBe("local");
    expect(effectLaneOf("mcp__github__create_issue", mcpEntry("github", "create_issue", "write"), {})?.id).toBe(
      "mcp:github",
    );
    // Even if an MCP server labels a mutating verb as class "read", the name floor vetoes it.
    expect(effectLaneOf("mcp__github__delete_issue", mcpEntry("github", "delete_issue", "read"), {})?.id).toBe(
      "mcp:github",
    );
    expect(effectLaneOf("mcp__linear__update_issue", mcpEntry("linear", "update_issue", "write"), {})?.id).toBe(
      "mcp:linear",
    );
    expect(effectLaneOf("task__start", pluginEntry("tasks", "task__start", "effect"), {})?.id).toBe("plugin:tasks");
  });

  it("formats a clear skipped-execution error message", () => {
    const err = laneTaintedError("write_file", {
      tool: "edit_file",
      label: "local workspace (files/shell)",
    });
    expect(err.message).toContain("write_file was not executed");
    expect(err.message).toContain("edit_file");
    expect(err.message).toContain("local workspace (files/shell)");
  });
});
