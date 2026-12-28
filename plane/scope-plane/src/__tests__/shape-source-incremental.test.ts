import type { SessionRowInsert, ShapeDeltaFrame } from "@inhuman.tools/harness-contract/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryKvStore } from "../kv-store.js";
import { CommitDiffShapeSource } from "../shape-source.js";

function makeSession(sessionId: string, overrides: Partial<SessionRowInsert> = {}): SessionRowInsert {
  return {
    sessionId,
    title: `Session ${sessionId}`,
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

describe("CommitDiffShapeSource incremental list-lane updates", () => {
  let store: MemoryKvStore;
  let hub: CommitDiffShapeSource;

  beforeEach(() => {
    store = new MemoryKvStore();
    hub = new CommitDiffShapeSource(store);
  });

  afterEach(async () => {
    hub[Symbol.dispose]();
    await store.close();
  });

  it("updates single-table list lanes incrementally without re-running evaluateLane()", async () => {
    await store.set("projects", { projectId: "p1", title: "Alpha", updatedAtMs: 10 });
    await store.set("ui_slots", {
      id: "s1:left:todo",
      sessionId: "s1",
      slotId: "statusline_left",
      ownerId: "todo",
      revision: 1,
      nodeJson: '{"label":"1"}',
      updatedAtMs: 10,
    });

    const evalSpy = vi.spyOn(hub, "evaluateLane");
    const projectDeltas: ShapeDeltaFrame[] = [];
    const slotDeltas: ShapeDeltaFrame[] = [];

    hub.subscribe({ kind: "shape/subscribe", subscriptionId: "sub-p", lane: "projects", params: {} }, (d) =>
      projectDeltas.push(d),
    );
    hub.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-u",
        lane: "ui_slots",
        params: { sessionId: "s1", slotId: "statusline_left" },
      },
      (d) => slotDeltas.push(d),
    );

    await vi.waitFor(() => {
      expect(projectDeltas).toHaveLength(1);
      expect(slotDeltas).toHaveLength(1);
    });
    expect(evalSpy).toHaveBeenCalledTimes(2);
    evalSpy.mockClear();

    // Upsert + update + delete in projects -> all handled in memory with 0 evaluateLane calls.
    await store.set("projects", { projectId: "p2", title: "Beta", updatedAtMs: 20 });
    await store.set("projects", { projectId: "p1", title: "Alpha v2", updatedAtMs: 30 });
    await store.delete("projects", "p2");

    // Upsert non-matching ui_slot (different slotId) + matching update + delete -> 0 evaluateLane calls.
    await store.set("ui_slots", {
      id: "s1:right:todo",
      sessionId: "s1",
      slotId: "statusline_right",
      ownerId: "todo",
      revision: 1,
      nodeJson: '{"label":"ignored"}',
      updatedAtMs: 20,
    });
    await store.set("ui_slots", {
      id: "s1:left:todo",
      sessionId: "s1",
      slotId: "statusline_left",
      ownerId: "todo",
      revision: 2,
      nodeJson: '{"label":"2"}',
      updatedAtMs: 25,
    });
    await store.delete("ui_slots", "s1:left:todo");

    expect(evalSpy).toHaveBeenCalledTimes(0);
    expect(projectDeltas.slice(1)).toMatchObject([
      { upserts: [expect.objectContaining({ projectId: "p2", title: "Beta" })], deletes: [], reset: false },
      { upserts: [expect.objectContaining({ projectId: "p1", title: "Alpha v2" })], deletes: [], reset: false },
      { upserts: [], deletes: ["p2"], reset: false },
    ]);
    expect(slotDeltas.slice(1)).toMatchObject([
      { upserts: [expect.objectContaining({ id: "s1:left:todo", revision: 2 })], deletes: [], reset: false },
      { upserts: [], deletes: ["s1:left:todo"], reset: false },
    ]);
  });

  it("maintains unbounded project-scoped recent_sessions incrementally with zero evaluateLane rescans", async () => {
    await store.setMany("sessions", [
      makeSession("s1", { projectId: "p1", lastActiveAtMs: 100 }),
      makeSession("s2", { projectId: "p1", lastActiveAtMs: 200 }),
      makeSession("s-other", { projectId: "p2", lastActiveAtMs: 300 }),
    ]);

    const evalSpy = vi.spyOn(hub, "evaluateLane");
    const deltas: ShapeDeltaFrame[] = [];
    hub.subscribe(
      { kind: "shape/subscribe", subscriptionId: "sub-recent", lane: "recent_sessions", params: { projectId: "p1" } },
      (d) => deltas.push(d),
    );

    await vi.waitFor(() => expect(deltas).toHaveLength(1));
    expect(deltas[0]?.upserts.map((r) => r.sessionId)).toEqual(["s2", "s1"]);
    evalSpy.mockClear();

    // 1. Update matching session -> 0 evaluateLane calls.
    await store.set("sessions", makeSession("s2", { projectId: "p1", title: "Updated s2", lastActiveAtMs: 500 }));
    expect(evalSpy).toHaveBeenCalledTimes(0);
    expect(deltas.at(-1)).toMatchObject({
      upserts: [expect.objectContaining({ sessionId: "s2", title: "Updated s2" })],
      deletes: [],
      reset: false,
    });

    // 2. Insert session in another project -> ignored, 0 evaluateLane calls.
    const countBeforeOther = deltas.length;
    await store.set("sessions", makeSession("s-p2-new", { projectId: "p2", lastActiveAtMs: 600 }));
    expect(evalSpy).toHaveBeenCalledTimes(0);
    expect(deltas).toHaveLength(countBeforeOther);

    // 3. Insert matching session -> emitted incrementally, 0 evaluateLane calls.
    await store.set("sessions", makeSession("s3", { projectId: "p1", lastActiveAtMs: 700 }));
    expect(evalSpy).toHaveBeenCalledTimes(0);
    expect(deltas.at(-1)).toMatchObject({
      upserts: [expect.objectContaining({ sessionId: "s3" })],
      deletes: [],
      reset: false,
    });

    // 4. Archive & delete matching sessions -> evicted incrementally, 0 evaluateLane calls.
    await store.set("sessions", makeSession("s2", { projectId: "p1", lastActiveAtMs: 500, archivedAtMs: 999 }));
    expect(evalSpy).toHaveBeenCalledTimes(0);
    expect(deltas.at(-1)?.deletes).toEqual(["s2"]);

    await store.delete("sessions", "s3");
    expect(evalSpy).toHaveBeenCalledTimes(0);
    expect(deltas.at(-1)?.deletes).toEqual(["s3"]);
  });

  it("filters archivedAtMs === null in active_sessions and updates running sessions incrementally", async () => {
    await store.setMany("sessions", [
      makeSession("s-run", { running: true, lastActiveAtMs: 200 }),
      makeSession("s-arch", { running: true, archivedAtMs: 500, lastActiveAtMs: 300 }),
    ]);

    const evalSpy = vi.spyOn(hub, "evaluateLane");
    const deltas: ShapeDeltaFrame[] = [];
    hub.subscribe({ kind: "shape/subscribe", subscriptionId: "sub-active", lane: "active_sessions", params: {} }, (d) =>
      deltas.push(d),
    );

    await vi.waitFor(() => expect(deltas).toHaveLength(1));
    expect(deltas[0]?.upserts.map((r) => r.sessionId)).toEqual(["s-run"]);
    evalSpy.mockClear();

    // Updating a running session stays incremental (0 evaluateLane calls).
    await store.set("sessions", makeSession("s-run", { running: true, title: "Still running", lastActiveAtMs: 400 }));
    expect(evalSpy).toHaveBeenCalledTimes(0);
    expect(deltas.at(-1)).toMatchObject({
      upserts: [expect.objectContaining({ sessionId: "s-run", title: "Still running" })],
      deletes: [],
    });

    // Archiving a running session removes it incrementally (0 evaluateLane calls).
    await store.set("sessions", makeSession("s-run", { running: true, archivedAtMs: 600, lastActiveAtMs: 400 }));
    expect(evalSpy).toHaveBeenCalledTimes(0);
    expect(deltas.at(-1)).toMatchObject({ upserts: [], deletes: ["s-run"] });
  });

  it("preserves multi-tenant isolation on incremental deletes with identical primary keys", async () => {
    await store.setMany("projects", [
      { projectId: "shared-pk", kernelId: "kernel-a", title: "A", updatedAtMs: 10 },
      { projectId: "shared-pk", kernelId: "kernel-b", title: "B", updatedAtMs: 10 },
    ]);

    const deltasA: ShapeDeltaFrame[] = [];
    hub.subscribe(
      { kind: "shape/subscribe", subscriptionId: "sub-a", lane: "projects", params: { kernelId: "kernel-a" } },
      (d) => deltasA.push(d),
    );
    await vi.waitFor(() => expect(deltasA).toHaveLength(1));

    await store.delete("projects", "shared-pk", { kernelId: "kernel-b" });
    expect(deltasA).toHaveLength(1);
  });
});
