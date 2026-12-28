import type { SessionRow } from "@inhuman.tools/harness-contract";
import { expect, it } from "vitest";

import { resumeCompletionsFromGlances } from "../completion-command.js";
import { formatResumeCompletion, listResumeCompletions, resumeCompletionsFromRows } from "../resume-complete.js";

const sessions = {
  live: { title: "auth refactor", lastMessageAt: 30 },
  old: { title: "docs", lastMessageAt: 5 },
  fresh: { title: "fix login", lastMessageAt: 20 },
  blank: { title: "", lastMessageAt: 10 },
};

it("lists resume rows, omits workers, filters, and formats", () => {
  const listed = listResumeCompletions({
    sessions,
    occupied: new Set(["live"]),
  });
  const omitted = listResumeCompletions({
    sessions: {
      ...sessions,
      worker: { title: "reviewer", lastMessageAt: 40, recipeScope: "session" },
      ask: { title: "check the diff", lastMessageAt: 50, oneShot: true },
    },
    occupied: new Set(),
  });
  expect({
    listed: listed.map((row) => `${row.id}:${row.occupied ? "used" : "orphaned"}`),
    formatUsed: formatResumeCompletion(listed[0]!),
    formatBlank: formatResumeCompletion(listed[2]!),
    omitted: omitted.map((row) => row.id),
    filterId: listResumeCompletions({ sessions, occupied: new Set(), prefix: "LIVE" }).map((row) => row.id),
    filterTitle: listResumeCompletions({ sessions, occupied: new Set(), prefix: "login" }).map((row) => row.id),
    sanitized: formatResumeCompletion({
      id: "s1",
      title: "a:b\tc",
      lastMessageAt: 1,
      occupied: false,
    }),
  }).toEqual({
    listed: ["live:used", "fresh:orphaned", "blank:orphaned", "old:orphaned"],
    formatUsed: "live\tauth refactor · used",
    formatBlank: "blank\tblank · orphaned",
    omitted: ["live", "fresh", "blank", "old"],
    filterId: ["live"],
    filterTitle: ["fresh"],
    sanitized: "s1\ta b c · orphaned",
  });
});

it("forwards recipeScope and oneShot when projecting kernel glances (#16)", () => {
  const rows = resumeCompletionsFromGlances({
    glances: {
      human: { title: "main chat", lastMessageAt: 50, recipeScope: "", oneShot: false },
      worker: { title: "subagent", lastMessageAt: 90, recipeScope: "session", oneShot: false },
      oneshot: { title: "quick eval", lastMessageAt: 80, recipeScope: "", oneShot: true },
      missing: undefined,
    },
    occupied: new Set(["human"]),
  });
  expect(rows.map((row) => row.id)).toEqual(["human"]);
});

it("projects Electric recent_sessions rows and skips workers and archived sessions", () => {
  const row = (over: Partial<SessionRow> & Pick<SessionRow, "sessionId">): SessionRow => ({
    kernelId: "local",
    projectId: "p1",
    title: "",
    workspacePath: "/p1",
    mode: "agentic",
    permissionMode: "manual",
    running: false,
    headTurnId: "",
    parentSessionId: null,
    parentCallId: null,
    depth: 0,
    revision: 1,
    createdAtMs: 1,
    lastActiveAtMs: 10,
    archivedAtMs: null,
    pendingApprovalCount: 0,
    isActive: false,
    ...over,
  });

  const rows = resumeCompletionsFromRows({
    rows: [
      row({ sessionId: "conv-1", title: "main chat", lastActiveAtMs: 50 }),
      row({ sessionId: "worker-1", title: "subagent", lastActiveAtMs: 90, parentSessionId: "conv-1" }),
      row({ sessionId: "archived-1", title: "old", lastActiveAtMs: 80, archivedAtMs: 100 }),
    ],
    occupied: new Set(["conv-1"]),
  });
  expect(rows).toEqual([{ id: "conv-1", title: "main chat", lastMessageAt: 50, occupied: true }]);
});
