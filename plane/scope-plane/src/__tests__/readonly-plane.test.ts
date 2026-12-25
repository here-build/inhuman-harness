import type { SessionRowInsert, UiSlotRowInsert } from "@inhuman.tools/harness-contract/schema";
import { autorun, computed, observable, runInAction } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryKvStore } from "../kv-store.js";
import { createLocalShapeTransport, LiveShape, type ShapeTransport } from "../live-shape.js";
import { createReadonlyPlane, reconcileProjection } from "../readonly-plane.js";
import { CommitDiffShapeSource } from "../shape-source.js";

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for reactive condition");
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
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
  overrides: Partial<UiSlotRowInsert> = {},
): UiSlotRowInsert {
  return {
    id: `${sessionId}:${slotId}:${ownerId}`,
    sessionId,
    slotId,
    ownerId,
    revision: 1,
    nodeJson,
    updatedAtMs: 1000,
    ...overrides,
  };
}

describe("LiveShape fine-grained tracking, ReadonlyHarnessPlane, and reconcileProjection", () => {
  let store: MemoryKvStore;
  let hub: CommitDiffShapeSource;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    store = new MemoryKvStore();
    hub = new CommitDiffShapeSource(store);
  });

  afterEach(async () => {
    vi.useRealTimers();
    hub[Symbol.dispose]();
    await store.close();
  });

  it("isolates per-key MobX tracking so mutating row B causes zero recomputations for row A", () => {
    const shape = new LiveShape<string, { id: string; value: number }>((row) => row.id);
    const proj = shape.asReadonly();

    shape.applyFrame({
      offset: 1,
      reset: true,
      upserts: [
        { id: "row-A", value: 1 },
        { id: "row-B", value: 10 },
      ],
      deletes: [],
    });

    let computeACount = 0;
    const rowAValue = computed(() => {
      computeACount += 1;
      return proj.get("row-A")?.value;
    });

    let futureCount = 0;
    const futureValue = computed(() => {
      futureCount += 1;
      return proj.get("row-future")?.value;
    });

    const stop = autorun(() => {
      void rowAValue.get();
      void futureValue.get();
    });

    expect(computeACount).toBe(1);
    expect(futureCount).toBe(1);
    expect(rowAValue.get()).toBe(1);
    expect(futureValue.get()).toBeUndefined();

    // Update row B and insert row C: row A and row-future must NOT recompute.
    shape.applyFrame({
      offset: 2,
      upserts: [
        { id: "row-B", value: 20 },
        { id: "row-C", value: 30 },
      ],
      deletes: [],
    });
    expect(computeACount).toBe(1);
    expect(futureCount).toBe(1);

    // Delete row B: still 0 recomputations for row A and row-future.
    shape.applyFrame({
      offset: 3,
      upserts: [],
      deletes: ["row-B"],
    });
    expect(computeACount).toBe(1);
    expect(futureCount).toBe(1);

    // Update row A: exactly 1 recomputation for row A, 0 for row-future.
    shape.applyFrame({
      offset: 4,
      upserts: [{ id: "row-A", value: 2 }],
      deletes: [],
    });
    expect(computeACount).toBe(2);
    expect(rowAValue.get()).toBe(2);
    expect(futureCount).toBe(1);

    // Insert row-future: exactly 1 recomputation for row-future, 0 for row A.
    shape.applyFrame({
      offset: 5,
      upserts: [{ id: "row-future", value: 99 }],
      deletes: [],
    });
    expect(computeACount).toBe(2);
    expect(futureCount).toBe(2);
    expect(futureValue.get()).toBe(99);

    stop();
    shape.dispose();
  });

  it("isolates secondary indexes so unrelated buckets cause zero recomputations while matching bucket updates recompute once", () => {
    const shape = new LiveShape<
      string,
      { id: string; slotId: string; ownerId: string; tags?: string[]; nodeJson: string },
      { id: string; slotId: string; ownerId: string; tags?: string[]; nodeJson: string },
      "slotId" | "tag"
    >((row) => row.id, {
      indexes: {
        slotId: (row) => row.slotId,
        tag: (row) => row.tags,
      },
    });
    const proj = shape.asReadonly();

    let progressRuns = 0;
    const progressNodes = computed(() => {
      progressRuns += 1;
      return proj.by("slotId", "turn_progress").map((row) => row.nodeJson);
    });

    let tagRuns = 0;
    const hotTagIds = computed(() => {
      tagRuns += 1;
      return proj.by("tag", "hot").map((row) => row.id);
    });

    const stop = autorun(() => {
      void progressNodes.get();
      void hotTagIds.get();
    });

    // Subscribed before any matching row exists.
    expect(progressRuns).toBe(1);
    expect(progressNodes.get()).toEqual([]);
    expect(tagRuns).toBe(1);
    expect(hotTagIds.get()).toEqual([]);

    // Insert statusline_left row: turn_progress and tag:hot must NOT recompute.
    shape.applyFrame({
      offset: 1,
      upserts: [{ id: "s1:statusline_left:a", slotId: "statusline_left", ownerId: "a", nodeJson: "left-1" }],
      deletes: [],
    });
    expect(progressRuns).toBe(1);
    expect(tagRuns).toBe(1);

    // Update statusline_left row: still 0 recomputations.
    shape.applyFrame({
      offset: 2,
      upserts: [{ id: "s1:statusline_left:a", slotId: "statusline_left", ownerId: "a", nodeJson: "left-2" }],
      deletes: [],
    });
    expect(progressRuns).toBe(1);
    expect(tagRuns).toBe(1);

    // Insert turn_progress row with deduped multi-value tags: each recomputes exactly once.
    shape.applyFrame({
      offset: 3,
      upserts: [
        {
          id: "s1:turn_progress:core",
          slotId: "turn_progress",
          ownerId: "core",
          tags: ["hot", "hot", "live"],
          nodeJson: "step-1",
        },
      ],
      deletes: [],
    });
    expect(progressRuns).toBe(2);
    expect(progressNodes.get()).toEqual(["step-1"]);
    expect(tagRuns).toBe(2);
    expect(hotTagIds.get()).toEqual(["s1:turn_progress:core"]);

    // Update turn_progress row in same bucket: progress recomputes once, tag bucket also sees updated item read.
    shape.applyFrame({
      offset: 4,
      upserts: [
        {
          id: "s1:turn_progress:core",
          slotId: "turn_progress",
          ownerId: "core",
          tags: ["hot", "live"],
          nodeJson: "step-2",
        },
      ],
      deletes: [],
    });
    expect(progressRuns).toBe(3);
    expect(progressNodes.get()).toEqual(["step-2"]);

    // Delete turn_progress row: progress recomputes once and returns [].
    shape.applyFrame({
      offset: 5,
      upserts: [],
      deletes: ["s1:turn_progress:core"],
    });
    expect(progressRuns).toBe(4);
    expect(progressNodes.get()).toEqual([]);
    expect(hotTagIds.get()).toEqual([]);

    stop();
    shape.dispose();
  });

  it("exposes a cached frozen strictly read-only facade with no mutation or lifecycle methods", () => {
    const shape = new LiveShape<string, { id: string; label: string }>((row) => row.id);
    const facade1 = shape.asReadonly();
    const facade2 = shape.asReadonly();

    expect(facade1).toBe(facade2);
    expect(Object.isFrozen(facade1)).toBe(true);
    expect(Object.isFrozen(facade1.rows)).toBe(true);

    const record = facade1 as unknown as Record<string, unknown>;
    expect(record.applyDelta).toBeUndefined();
    expect(record.applyFrame).toBeUndefined();
    expect(record.reportError).toBeUndefined();
    expect(record.connect).toBeUndefined();
    expect(record.dispose).toBeUndefined();
    expect(record.subscriptionId).toBeUndefined();
    expect(record.isSubscribed).toBeUndefined();

    const rowsRecord = facade1.rows as unknown as Record<string, unknown>;
    expect(rowsRecord.set).toBeUndefined();
    expect(rowsRecord.delete).toBeUndefined();
    expect(rowsRecord.clear).toBeUndefined();
    expect(() => {
      rowsRecord.set = () => undefined;
    }).toThrow(TypeError);

    shape.applyFrame({
      offset: 7,
      reset: true,
      upserts: [{ id: "k1", label: "hello" }],
      deletes: [],
    });
    expect(facade1.size).toBe(1);
    expect(facade1.offset).toBe(7);
    expect(facade1.synced).toBe(true);
    expect(facade1.upToDate).toBe(true);
    expect(facade1.error).toBeNull();
    expect(facade1.has("k1")).toBe(true);
    expect(facade1.get("k1")).toEqual({ id: "k1", label: "hello" });
    expect(facade1.rows.get("k1")).toEqual({ id: "k1", label: "hello" });
    expect(facade1.list).toEqual([{ id: "k1", label: "hello" }]);

    shape.reportError(new Error("boom"));
    expect(facade1.error?.message).toBe("boom");
    shape.dispose();
  });

  it("lazily subscribes and applies graceMs unsubscribe across static and parameterized plane projections", async () => {
    const baseTransport = createLocalShapeTransport(hub);
    const activeByLane = new Map<string, number>();
    let subscribeCalls = 0;
    let unsubscribeCalls = 0;

    const spiedTransport: ShapeTransport = {
      subscribe(frame, onDelta) {
        subscribeCalls += 1;
        activeByLane.set(frame.lane, (activeByLane.get(frame.lane) ?? 0) + 1);
        const unsub = baseTransport.subscribe(frame, onDelta);
        return () => {
          unsubscribeCalls += 1;
          activeByLane.set(frame.lane, (activeByLane.get(frame.lane) ?? 1) - 1);
          unsub();
        };
      },
    };

    await store.setMany("sessions", [
      makeSessionRow("parent-1", { lastActiveAtMs: 1000 }),
      makeSessionRow("child-1", { parentSessionId: "parent-1", createdAtMs: 100, lastActiveAtMs: 1100 }),
    ]);
    await store.setMany("ui_slots", [
      makeUiSlotRow("parent-1", "statusline_left", "todo", '{"label":"left"}'),
      makeUiSlotRow("parent-1", "turn_progress", "core", '{"step":1}'),
    ]);

    const plane = createReadonlyPlane(spiedTransport, { graceMs: 120, recentSessionsLimit: 25 });
    // Default connectAll: false => zero subscriptions until observed.
    expect(subscribeCalls).toBe(0);
    expect(plane.uiSlots("parent-1")).toBe(plane.uiSlots("parent-1"));
    expect(plane.childSessions("parent-1")).toBe(plane.childSessions("parent-1"));
    expect(subscribeCalls).toBe(0);

    let progressRuns = 0;
    const progressSlot = computed(() => {
      progressRuns += 1;
      return plane
        .uiSlots("parent-1")
        .by("slotId", "turn_progress")
        .map((row) => row.nodeJson);
    });

    const stopUi = autorun(() => {
      void progressSlot.get();
    });
    const stopChildren = autorun(() => {
      void plane.childSessions("parent-1").list;
    });

    await Promise.all([plane.uiSlots("parent-1").ready(), plane.childSessions("parent-1").ready()]);
    expect(subscribeCalls).toBe(2);
    expect(activeByLane.get("ui_slots")).toBe(1);
    expect(activeByLane.get("child_sessions")).toBe(1);
    expect(progressSlot.get()).toEqual(['{"step":1}']);
    expect(plane.childSessions("parent-1").list.map((s) => s.sessionId)).toEqual(["child-1"]);

    // Updating statusline_left in the store must not recompute turn_progress computed.
    const runsAfterSync = progressRuns;
    await store.set("ui_slots", makeUiSlotRow("parent-1", "statusline_left", "todo", '{"label":"left-2"}'));
    await waitFor(
      () => plane.uiSlots("parent-1").get("parent-1:statusline_left:todo")?.nodeJson === '{"label":"left-2"}',
    );
    expect(progressRuns).toBe(runsAfterSync);

    // Updating turn_progress recomputes exactly once.
    await store.set("ui_slots", makeUiSlotRow("parent-1", "turn_progress", "core", '{"step":2}'));
    await waitFor(() => progressSlot.get()[0] === '{"step":2}');
    expect(progressRuns).toBe(runsAfterSync + 1);

    // Unobserve ui_slots: stays alive until graceMs elapses.
    stopUi();
    await vi.advanceTimersByTimeAsync(119);
    expect(unsubscribeCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(unsubscribeCalls).toBe(1);
    expect(activeByLane.get("ui_slots")).toBe(0);
    expect(activeByLane.get("child_sessions")).toBe(1);

    stopChildren();
    plane[Symbol.dispose]();
    expect(hub.subscriptionCount).toBe(0);
    expect(() => plane.uiSlots("after-dispose")).toThrow();
    expect(() => plane.childSessions("after-dispose")).toThrow();
  });

  it("reconciles desired maps with onAdd, onUpdate, fallback replace, custom equals, idempotency, and LIFO dispose", () => {
    const desired = observable.map<string, { rev: number; label: string }>([
      ["a", { rev: 1, label: "A1" }],
      ["b", { rev: 1, label: "B1" }],
    ]);
    const events: string[] = [];

    const handle = reconcileProjection(
      () => desired,
      {
        onAdd: (key, spec) => events.push(`add:${key}:${spec.label}`),
        onUpdate: (key, next, prev) => events.push(`update:${key}:${prev.label}->${next.label}`),
        onRemove: (key, prev) => events.push(`remove:${key}:${prev.label}`),
      },
      { equals: (prev, next) => prev.rev === next.rev && prev.label === next.label },
    );

    expect(events).toEqual(["add:a:A1", "add:b:B1"]);

    // Structurally equal replacement triggers zero handler calls.
    runInAction(() => {
      desired.set("a", { rev: 1, label: "A1" });
    });
    expect(events).toEqual(["add:a:A1", "add:b:B1"]);

    // Update a, remove b, add c.
    runInAction(() => {
      desired.set("a", { rev: 2, label: "A2" });
      desired.delete("b");
      desired.set("c", { rev: 1, label: "C1" });
    });
    expect(events).toEqual(["add:a:A1", "add:b:B1", "remove:b:B1", "update:a:A1->A2", "add:c:C1"]);

    // LIFO teardown on Symbol.dispose.
    handle[Symbol.dispose]();
    expect(events).toEqual([
      "add:a:A1",
      "add:b:B1",
      "remove:b:B1",
      "update:a:A1->A2",
      "add:c:C1",
      "remove:c:C1",
      "remove:a:A2",
    ]);

    // Further mutations after dispose are ignored.
    runInAction(() => {
      desired.set("d", { rev: 1, label: "D1" });
    });
    expect(events).toHaveLength(7);

    // Without onUpdate, spec changes emit remove then add (and move key to tail for LIFO).
    const replaceEvents: string[] = [];
    const desired2 = observable.map<string, number>([
      ["x", 1],
      ["y", 1],
    ]);
    const handle2 = reconcileProjection(() => desired2, {
      onAdd: (key, spec) => replaceEvents.push(`add:${key}:${spec}`),
      onRemove: (key, prev) => replaceEvents.push(`remove:${key}:${prev}`),
    });
    runInAction(() => {
      desired2.set("x", 2);
    });
    handle2.dispose();
    expect(replaceEvents).toEqual(["add:x:1", "add:y:1", "remove:x:1", "add:x:2", "remove:x:2", "remove:y:1"]);
  });
});
