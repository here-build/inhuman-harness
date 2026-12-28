import type { SessionRowInsert, UiSlotRowInsert } from "@inhuman.tools/harness-contract/schema";
import {
  CommitDiffShapeSource,
  createLocalShapeTransport,
  createReadonlyPlane,
  reconcileProjection,
} from "../../index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSharedPgliteKvStore } from "../pglite-driver.js";
import type { PostgresKvStore } from "../postgres-kv-store.js";

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for PGlite projection update");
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

function makeUiSlotRow(
  sessionId: string,
  slotId: UiSlotRowInsert["slotId"],
  ownerId: string,
  nodeJson: string,
  revision = 1,
): UiSlotRowInsert {
  return {
    id: `${sessionId}:${slotId}:${ownerId}`,
    sessionId,
    slotId,
    ownerId,
    revision,
    nodeJson,
    updatedAtMs: 1000 + revision,
  };
}

describe("PGlite PostgresKvStore -> CommitDiffShapeSource -> createReadonlyPlane -> reconcileProjection", () => {
  let store: PostgresKvStore;
  let hub: CommitDiffShapeSource;

  beforeEach(async () => {
    store = await createSharedPgliteKvStore("pglite_readonly_plane");
    hub = new CommitDiffShapeSource(store);
  });

  afterEach(async () => {
    hub[Symbol.dispose]();
    await store.close();
  });

  it("drives fine-grained readonly plane projections and reconciler side effects end to end", async () => {
    const plane = createReadonlyPlane(createLocalShapeTransport(hub), { graceMs: 50, recentSessionsLimit: 20 });
    const slotEvents: string[] = [];
    const activeEvents: string[] = [];
    let progressDesiredRuns = 0;

    const progressHandle = reconcileProjection(
      () => {
        progressDesiredRuns += 1;
        const map = new Map<string, string>();
        for (const row of plane.uiSlots("s-1").by("slotId", "turn_progress")) {
          map.set(row.id, row.nodeJson);
        }
        return map;
      },
      {
        onAdd: (key, nodeJson) => slotEvents.push(`add:${key}:${nodeJson}`),
        onUpdate: (key, next, prev) => slotEvents.push(`update:${key}:${prev}->${next}`),
        onRemove: (key, prev) => slotEvents.push(`remove:${key}:${prev}`),
      },
    );

    const activeHandle = reconcileProjection(
      () => {
        const map = new Map<string, string>();
        for (const row of plane.activeSessions.list) {
          map.set(row.sessionId, row.title);
        }
        return map;
      },
      {
        onAdd: (id, title) => activeEvents.push(`add:${id}:${title}`),
        onUpdate: (id, next, prev) => activeEvents.push(`update:${id}:${prev}->${next}`),
        onRemove: (id, prev) => activeEvents.push(`remove:${id}:${prev}`),
      },
    );

    await store.set("sessions", makeSessionRow("s-1", { title: "Session One", running: false, lastActiveAtMs: 1000 }));
    await Promise.all([plane.uiSlots("s-1").ready(), plane.activeSessions.ready()]);
    const runsAfterReady = progressDesiredRuns;

    // Insert unrelated statusline_left slot: turn_progress reconciler must NOT re-evaluate.
    await store.set("ui_slots", makeUiSlotRow("s-1", "statusline_left", "todo", '{"open":2}', 1));
    await waitFor(() => plane.uiSlots("s-1").get("s-1:statusline_left:todo")?.revision === 1);
    expect(progressDesiredRuns).toBe(runsAfterReady);
    expect(slotEvents).toEqual([]);

    // Insert, update, and delete turn_progress slot.
    await store.set("ui_slots", makeUiSlotRow("s-1", "turn_progress", "core", '{"step":1}', 1));
    await waitFor(() => slotEvents.length === 1);
    expect(slotEvents).toEqual(['add:s-1:turn_progress:core:{"step":1}']);

    await store.set("ui_slots", makeUiSlotRow("s-1", "turn_progress", "core", '{"step":2}', 2));
    await waitFor(() => slotEvents.length === 2);
    expect(slotEvents).toEqual([
      'add:s-1:turn_progress:core:{"step":1}',
      'update:s-1:turn_progress:core:{"step":1}->{"step":2}',
    ]);

    // Active sessions combined with pending_approvals flow through reconcileProjection.
    await store.set("sessions", makeSessionRow("s-1", { title: "Session One", running: true, lastActiveAtMs: 2000 }));
    await waitFor(() => activeEvents.length === 1);
    expect(activeEvents).toEqual(["add:s-1:Session One"]);

    await store.set(
      "sessions",
      makeSessionRow("s-1", { title: "Session One Renamed", running: true, lastActiveAtMs: 2001 }),
    );
    await waitFor(() => activeEvents.length === 2);
    expect(activeEvents).toEqual(["add:s-1:Session One", "update:s-1:Session One->Session One Renamed"]);

    await store.set(
      "sessions",
      makeSessionRow("s-1", { title: "Session One Renamed", running: false, lastActiveAtMs: 2002 }),
    );
    await waitFor(() => activeEvents.length === 3);
    expect(activeEvents).toEqual([
      "add:s-1:Session One",
      "update:s-1:Session One->Session One Renamed",
      "remove:s-1:Session One Renamed",
    ]);

    // Cleanup emits LIFO removals for remaining active entries.
    progressHandle[Symbol.dispose]();
    activeHandle[Symbol.dispose]();
    expect(slotEvents).toEqual([
      'add:s-1:turn_progress:core:{"step":1}',
      'update:s-1:turn_progress:core:{"step":1}->{"step":2}',
      'remove:s-1:turn_progress:core:{"step":2}',
    ]);

    plane[Symbol.dispose]();
    expect(hub.subscriptionCount).toBe(0);
  });
});
