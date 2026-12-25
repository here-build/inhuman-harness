import type { SessionRowInsert } from "@inhuman.tools/harness-contract/schema";
import { CommitDiffShapeSource, createLocalShapeTransport, LiveShape } from "@inhuman.tools/scope-plane";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSharedPgliteKvStore } from "../pglite-driver.js";
import type { PostgresKvStore } from "../postgres-kv-store.js";

class SessionModel {
  sessionId = "";
  title = "";
  running = false;
  lastActiveAtMs = 0;

  constructor(row?: Record<string, unknown>) {
    if (row) this.applyRow(row);
  }

  applyRow(row: Record<string, unknown>): void {
    this.sessionId = String(row["sessionId"] ?? "");
    this.title = String(row["title"] ?? "");
    this.running = row["running"] === true;
    this.lastActiveAtMs = Number(row["lastActiveAtMs"] ?? 0);
  }
}

class UiSlotModel {
  id = "";
  sessionId = "";
  slotId = "";
  ownerId = "";
  revision = 0;
  nodeJson = "";
  updatedAtMs = 0;

  constructor(row?: Record<string, unknown>) {
    if (row) this.applyRow(row);
  }

  applyRow(row: Record<string, unknown>): void {
    this.id = String(row["id"] ?? "");
    this.sessionId = String(row["sessionId"] ?? "");
    this.slotId = String(row["slotId"] ?? "");
    this.ownerId = String(row["ownerId"] ?? "");
    this.revision = Number(row["revision"] ?? 0);
    this.nodeJson = String(row["nodeJson"] ?? "");
    this.updatedAtMs = Number(row["updatedAtMs"] ?? 0);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for LiveShape update");
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function makeSessionRow(sessionId: string, overrides: Partial<SessionRowInsert> = {}): SessionRowInsert {
  return {
    sessionId,
    title: `Title ${sessionId}`,
    workspacePath: "/tmp/ws",
    mode: "assistant",
    permissionMode: "manual",
    running: false,
    depth: 0,
    revision: 1,
    createdAtMs: 1000,
    lastActiveAtMs: 1000,
    ...overrides,
  };
}

describe("PostgresKvStore (PGlite) + CommitDiffShapeSource + LiveShape", () => {
  let store: PostgresKvStore;
  let hub: CommitDiffShapeSource;

  beforeEach(async () => {
    store = await createSharedPgliteKvStore("pglite_live_shape");
    hub = new CommitDiffShapeSource(store);
  });

  afterEach(async () => {
    hub[Symbol.dispose]();
    await store.close();
  });

  it("handles 1,000 sessions with bounded window sliding and subscribe/reconnect lifecycle", async () => {
    const transport = createLocalShapeTransport(hub);
    const batch: SessionRowInsert[] = [];
    for (let i = 1; i <= 1000; i++) {
      const id = `sess-k-${String(i).padStart(4, "0")}`;
      batch.push(makeSessionRow(id, { lastActiveAtMs: i * 100 }));
    }
    await store.setMany("sessions", batch);

    const shape = new LiveShape("recent_sessions", { limit: 50 }, "sessionId", SessionModel, transport, {
      graceMs: 30,
    });
    const stop = shape.connect();
    await shape.ready();

    expect(shape.list).toHaveLength(50);
    expect(shape.rows.has("sess-k-1000")).toBe(true);
    expect(shape.rows.has("sess-k-0951")).toBe(true);
    expect(shape.rows.has("sess-k-0950")).toBe(false);

    await store.set("sessions", makeSessionRow("sess-k-1001", { lastActiveAtMs: 200_000 }));
    await waitFor(() => shape.rows.has("sess-k-1001"));
    expect(shape.rows.size).toBe(50);
    expect(shape.rows.has("sess-k-0951")).toBe(false);

    stop();
    await waitFor(() => !shape.isSubscribed && hub.subscriptionCount === 0);

    const stop2 = shape.connect();
    await shape.ready();
    expect(shape.isSubscribed).toBe(true);
    expect(hub.subscriptionCount).toBe(1);
    expect(shape.list).toHaveLength(50);
    stop2();
    shape.dispose();
  });

  it("supports child_sessions and active_sessions combined with pending_approvals", async () => {
    const transport = createLocalShapeTransport(hub);
    await store.setMany("sessions", [
      makeSessionRow("parent-1"),
      makeSessionRow("child-1", { parentSessionId: "parent-1", createdAtMs: 100 }),
      makeSessionRow("child-2", { parentSessionId: "parent-1", createdAtMs: 200 }),
    ]);

    const childShape = new LiveShape(
      "child_sessions",
      { parentSessionId: "parent-1" },
      "sessionId",
      SessionModel,
      transport,
    );
    const activeShape = new LiveShape("active_sessions", {}, "sessionId", SessionModel, transport);
    const stopChild = childShape.connect();
    const stopActive = activeShape.connect();
    await Promise.all([childShape.ready(), activeShape.ready()]);

    expect(childShape.list.map((r) => r.sessionId)).toEqual(["child-1", "child-2"]);
    expect(activeShape.list).toHaveLength(0);

    await store.set("pending_approvals", {
      approvalId: "ask-1",
      sessionId: "child-1",
      turnId: "t1",
      kind: "ask",
      object: "bash",
      summary: "approve",
      createdAtMs: 500,
    });
    await waitFor(() => activeShape.rows.has("child-1"));

    await store.delete("pending_approvals", "ask-1");
    await waitFor(() => !activeShape.rows.has("child-1"));

    stopChild();
    stopActive();
    childShape.dispose();
    activeShape.dispose();
  });

  it("streams ui_slots deltas filtered by sessionId and optional slotId", async () => {
    const transport = createLocalShapeTransport(hub);
    const allShape = new LiveShape("ui_slots", { sessionId: "s-ui" }, "id", UiSlotModel, transport);
    const leftShape = new LiveShape(
      "ui_slots",
      { sessionId: "s-ui", slotId: "statusline_left" },
      "id",
      UiSlotModel,
      transport,
    );
    const stopAll = allShape.connect();
    const stopLeft = leftShape.connect();
    await Promise.all([allShape.ready(), leftShape.ready()]);

    expect(allShape.list).toHaveLength(0);
    expect(leftShape.list).toHaveLength(0);

    await store.setMany("sessions", [makeSessionRow("s-ui"), makeSessionRow("other")]);
    await store.setMany("ui_slots", [
      {
        id: "s-ui:statusline_left:todo",
        sessionId: "s-ui",
        slotId: "statusline_left",
        ownerId: "todo",
        revision: 1,
        nodeJson: '{"type":"badge","label":"2 open"}',
        updatedAtMs: 1000,
      },
      {
        id: "s-ui:sidebar_panel:todo",
        sessionId: "s-ui",
        slotId: "sidebar_panel",
        ownerId: "todo",
        revision: 1,
        nodeJson: '{"type":"text","content":"panel"}',
        updatedAtMs: 1001,
      },
      {
        id: "other:statusline_left:todo",
        sessionId: "other",
        slotId: "statusline_left",
        ownerId: "todo",
        revision: 1,
        nodeJson: '{"type":"empty"}',
        updatedAtMs: 1002,
      },
    ]);

    await waitFor(() => allShape.rows.size === 2 && leftShape.rows.size === 1);
    expect(allShape.list.map((r) => r.id)).toEqual(["s-ui:sidebar_panel:todo", "s-ui:statusline_left:todo"]);
    expect(leftShape.list.map((r) => r.id)).toEqual(["s-ui:statusline_left:todo"]);

    await store.set("ui_slots", {
      id: "s-ui:statusline_left:todo",
      sessionId: "s-ui",
      slotId: "statusline_left",
      ownerId: "todo",
      revision: 2,
      nodeJson: '{"type":"badge","label":"1 open"}',
      updatedAtMs: 2000,
    });
    await waitFor(() => leftShape.rows.get("s-ui:statusline_left:todo")?.revision === 2);
    expect(leftShape.rows.get("s-ui:statusline_left:todo")?.nodeJson).toBe('{"type":"badge","label":"1 open"}');

    await store.delete("ui_slots", "s-ui:statusline_left:todo");
    await waitFor(() => !leftShape.rows.has("s-ui:statusline_left:todo") && allShape.rows.size === 1);

    stopAll();
    stopLeft();
    allShape.dispose();
    leftShape.dispose();
  });
});
