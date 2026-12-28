import { describe, expect, it } from "vitest";

import {
  effectLaneOf,
  isReadOnlyShellCommand,
  laneClaimOf,
  LaneScheduler,
  laneTaintedError,
  type LaneClaim,
  type LaneClaimFacts,
  type LaneToolEntry,
} from "../call-order.js";
import { McpToolExpectation } from "../expectations/McpToolExpectation.js";
import { WebSearchExpectation } from "../expectations/WebSearchExpectation.js";
import { AgentCallJob } from "../jobs/AgentCallJob.js";
import { MCPToolJob } from "../jobs/MCPToolJob.js";
import { ProgrammaticJob } from "../jobs/ProgrammaticJob.js";
import { SystemToolJob } from "../jobs/SystemToolJob.js";
import { WebSearchToolJob } from "../jobs/WebSearchToolJob.js";

const REMOTE = new Set(["github", "linear"]);
const ENTRIES: Record<string, LaneToolEntry> = {
  mcp__github__get_issue: { class: "read" },
  mcp__github__list_issues: { class: "read" },
  mcp__github__create_issue: { class: "write" },
  mcp__linear__get_issue: { class: "read" },
  mcp__linear__create_issue: { class: "write" },
  mcp__local__get_file: { class: "read" },
  mcp__local__write_file: { class: "write" },
  task__start: { class: "effect", source: { kind: "pack", pluginName: "tasks" } },
  task__update: { class: "effect", source: { kind: "pack", pluginName: "tasks" } },
  goal__set: { class: "effect", source: { kind: "pack", pluginName: "goal" } },
};

const facts: LaneClaimFacts = {
  entryClass: (name) => ENTRIES[name]?.class,
  entryOf: (name) => ENTRIES[name],
  remoteMcp: (key) => REMOTE.has(key),
  root: "/repo",
};

const system = (name: string, args?: Record<string, unknown>) =>
  new SystemToolJob({ toolCallId: name, name, ...(args == null ? {} : { argsJson: JSON.stringify(args) }) });

function mcp(connectionKey: string, serverToolName: string): MCPToolJob {
  return new MCPToolJob({
    toolCallId: `${connectionKey}/${serverToolName}`,
    name: `mcp__${connectionKey}__${serverToolName}`,
    connectionKey,
    serverToolName,
    expectation: new McpToolExpectation({ connectionId: connectionKey }),
  });
}

describe("isReadOnlyShellCommand", () => {
  it.each(["ls -la", "git status", "rg 'foo' src 2>/dev/null | wc -l", "git -C ../x diff HEAD~1"])(
    "classifies read-only shell: %s",
    (cmd) => expect(isReadOnlyShellCommand(cmd)).toBe(true),
  );

  it.each(["", "rm -rf dist", "echo hi > out.txt", "git commit -m 'msg'", "pnpm test", "ls $(whoami)"])(
    "classifies mutating or ambiguous shell: %s",
    (cmd) => expect(isReadOnlyShellCommand(cmd)).toBe(false),
  );
});

describe("unified lane claims & LaneScheduler", () => {
  it("runs disjoint writes and read-only shell in parallel", () => {
    const writeA = system("write_file", { path: "src/a.ts" });
    const writeB = system("write_file", { path: "src/b.ts" });
    const roShell = system("shell", { command: "git status" });
    const scheduler = new LaneScheduler();
    const d1 = scheduler.acquire(laneClaimOf(writeA, facts), Promise.withResolvers<void>().promise);
    const d2 = scheduler.acquire(laneClaimOf(writeB, facts), Promise.withResolvers<void>().promise);
    const d3 = scheduler.acquire(laneClaimOf(roShell, facts), Promise.withResolvers<void>().promise);
    expect([d1.length, d2.length, d3.length]).toEqual([0, 0, 0]);
  });

  it("serializes overlapping reads/writes and mutating shell root barrier", () => {
    const writeA = system("write_file", { path: "src/a.ts" });
    const editA = system("edit_file", { path: "/repo/src/./x/../a.ts" });
    const readA = system("read_file", { path: "src/a.ts" });
    const grepSrc = system("grep", { path: "src", pattern: "x" });
    const listSibling = system("list_dir", { path: "srcs" });
    const shell = system("shell", { command: "pnpm test" });
    const readAfterShell = system("read_file", { path: "src/b.ts" });

    const scheduler = new LaneScheduler();
    const pWrite = Promise.withResolvers<void>();
    const pEdit = Promise.withResolvers<void>();
    const pRead = Promise.withResolvers<void>();
    const pGrep = Promise.withResolvers<void>();
    const pList = Promise.withResolvers<void>();
    const pShell = Promise.withResolvers<void>();

    expect(scheduler.acquire(laneClaimOf(writeA, facts), pWrite.promise)).toEqual([]);
    expect(scheduler.acquire(laneClaimOf(editA, facts), pEdit.promise)).toEqual([pWrite.promise]);
    expect(scheduler.acquire(laneClaimOf(readA, facts), pRead.promise)).toEqual([pWrite.promise, pEdit.promise]);
    expect(scheduler.acquire(laneClaimOf(grepSrc, facts), pGrep.promise)).toEqual([pWrite.promise, pEdit.promise]);
    expect(scheduler.acquire(laneClaimOf(listSibling, facts), pList.promise)).toEqual([]);
    expect(scheduler.acquire(laneClaimOf(shell, facts), pShell.promise)).toEqual([
      pWrite.promise,
      pEdit.promise,
      pRead.promise,
      pGrep.promise,
      pList.promise,
    ]);
    expect(scheduler.acquire(laneClaimOf(readAfterShell, facts), Promise.withResolvers<void>().promise)).toEqual([
      pShell.promise,
    ]);
  });

  function claimsOverlap(a: LaneClaim, b: LaneClaim): boolean {
    const scheduler = new LaneScheduler();
    scheduler.acquire(a, Promise.withResolvers<void>().promise);
    return scheduler.acquire(b, Promise.withResolvers<void>().promise).length > 0;
  }

  it("serializes unknown local tools, local MCP, and Scheme programs on local root barrier", () => {
    const shell = system("shell", { command: "touch a" });
    const localMcp = mcp("local", "get_file");
    const program = new ProgrammaticJob({ toolName: "scheme_repl" });
    const odd = system("frobnicate");
    for (const job of [localMcp, program, odd]) {
      const a = laneClaimOf(shell, facts)!;
      const b = laneClaimOf(job, facts)!;
      expect(a.scope).toEqual(["local"]);
      expect(b.scope).toEqual(["local"]);
      expect(claimsOverlap(a, b)).toBe(true);
    }
  });

  it("handles per-server remote MCP read/write rules and name floor veto", () => {
    ENTRIES.mcp__github__delete_issue = { class: "read" };
    const r1 = laneClaimOf(mcp("github", "get_issue"), facts)!;
    const r2 = laneClaimOf(mcp("github", "list_issues"), facts)!;
    const w1 = laneClaimOf(mcp("github", "create_issue"), facts)!;
    const del = laneClaimOf(mcp("github", "delete_issue"), facts)!;
    const other = laneClaimOf(mcp("linear", "create_issue"), facts)!;
    expect(claimsOverlap(r1, r2)).toBe(false);
    expect(claimsOverlap(r1, w1)).toBe(true);
    expect(claimsOverlap(w1, del)).toBe(true);
    expect(claimsOverlap(w1, other)).toBe(false);
    expect(del.readOnly).toBe(false);
  });

  it("serializes mutations within plugin:<name> and keeps unrelated plugins disjoint", () => {
    const t1 = laneClaimOf(system("task__start"), facts)!;
    const t2 = laneClaimOf(system("task__update"), facts)!;
    const g1 = laneClaimOf(system("goal__set"), facts)!;
    expect(t1.lane.id).toBe("plugin:tasks");
    expect(claimsOverlap(t1, t2)).toBe(true);
    expect(claimsOverlap(t1, g1)).toBe(false);
  });

  it("leaves web, agent calls, and completed calls free", () => {
    const search = new WebSearchToolJob({
      toolCallId: "w",
      name: "web_search",
      expectation: new WebSearchExpectation({ connectionId: "web_search" }),
    });
    const agent = new AgentCallJob({ toolCallId: "a", name: "agent__ask" });
    const done = new SystemToolJob({ toolCallId: "d", name: "shell", completed: true });
    expect(laneClaimOf(search, facts)).toBeNull();
    expect(laneClaimOf(agent, facts)).toBeNull();
    expect(laneClaimOf(done, facts)).toBeNull();
  });

  it("taints subsequent mutations on the failed lane while reads continue unaffected", () => {
    const write = laneClaimOf(system("write_file", { path: "a.ts" }), facts)!;
    const edit = laneClaimOf(system("edit_file", { path: "b.ts" }), facts)!;
    const read = laneClaimOf(system("read_file", { path: "a.ts" }), facts)!;
    const otherPlugin = laneClaimOf(system("task__start"), facts)!;
    const scheduler = new LaneScheduler();
    const heard: string[] = [];
    const unsub = scheduler.onTaint(edit, (prior) => heard.push(prior.tool));
    scheduler.markTainted(read, "read_file");
    expect(scheduler.taintOf(edit)).toBeNull();
    scheduler.markTainted(write, "write_file");
    expect(scheduler.taintOf(edit)).toEqual({ tool: "write_file", label: "local workspace (files/shell)" });
    expect(scheduler.taintOf(read)).toBeNull();
    expect(scheduler.taintOf(otherPlugin)).toBeNull();
    expect(heard).toEqual(["write_file"]);
    unsub();
  });

  it("keeps effectLaneOf and laneTaintedError shared with scheme_repl", () => {
    expect(effectLaneOf("shell", undefined, { command: "git status" })).toBeNull();
    expect(effectLaneOf("write_file", undefined, { path: "a.ts" })?.id).toBe("local");
    expect(laneTaintedError("write_file", { tool: "edit_file", label: "local" }).message).toContain(
      "write_file was not executed",
    );
  });
});
