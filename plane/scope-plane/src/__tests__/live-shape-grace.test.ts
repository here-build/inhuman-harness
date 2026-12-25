import type { SessionRowInsert } from "@inhuman.tools/harness-contract/schema";
import { autorun, makeAutoObservable } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryKvStore } from "../kv-store.js";
import { createLocalShapeTransport, LiveShape, type ShapeTransport } from "../live-shape.js";
import { CommitDiffShapeSource } from "../shape-source.js";

class SessionModel {
  sessionId = "";
  title = "";
  running = false;
  lastActiveAtMs = 0;

  constructor(row?: Record<string, unknown>) {
    makeAutoObservable(this);
    if (row) this.applyRow(row);
  }

  applyRow(row: Record<string, unknown>): void {
    this.sessionId = String(row["sessionId"] ?? "");
    this.title = String(row["title"] ?? "");
    this.running = row["running"] === true;
    this.lastActiveAtMs = Number(row["lastActiveAtMs"] ?? 0);
  }
}

class SessionListView {
  readonly #shape: LiveShape<string, Record<string, unknown>, SessionModel>;

  constructor(shape: LiveShape<string, Record<string, unknown>, SessionModel>) {
    this.#shape = shape;
    makeAutoObservable(this);
  }

  get ids(): readonly string[] {
    return this.#shape.list.map((s) => s.sessionId);
  }

  get runningTitles(): readonly string[] {
    return this.#shape.list.filter((s) => s.running).map((s) => s.title);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for LiveShape update");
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

describe("LiveShape MobX autorun and graceMs lifecycle", () => {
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

  it("tracks reactive updates via autorun() and makeAutoObservable() computed reads with bounded window sliding", async () => {
    const transport = createLocalShapeTransport(hub);
    const batch: SessionRowInsert[] = [];
    for (let i = 1; i <= 1000; i++) {
      const id = `sess-k-${String(i).padStart(4, "0")}`;
      batch.push(makeSessionRow(id, { lastActiveAtMs: i * 100, running: i === 1000 }));
    }
    await store.setMany("sessions", batch);

    const shape = new LiveShape("recent_sessions", { limit: 50 }, "sessionId", SessionModel, transport, {
      graceMs: 100,
    });
    const view = new SessionListView(shape);
    const snapshots: Array<{ count: number; runningTitles: readonly string[] }> = [];
    const stop = autorun(() => {
      snapshots.push({ count: view.ids.length, runningTitles: view.runningTitles });
    });
    await shape.ready();

    expect(shape.list).toHaveLength(50);
    expect(shape.rows.has("sess-k-1000")).toBe(true);
    expect(shape.rows.has("sess-k-0951")).toBe(true);
    expect(shape.rows.has("sess-k-0950")).toBe(false);
    expect(view.runningTitles).toEqual(["Title sess-k-1000"]);

    await store.set("sessions", makeSessionRow("sess-k-1001", { lastActiveAtMs: 200_000, running: true }));
    await waitFor(() => shape.rows.has("sess-k-1001"));
    expect(shape.rows.size).toBe(50);
    expect(shape.rows.has("sess-k-0951")).toBe(false);
    expect(view.runningTitles).toEqual(["Title sess-k-1000", "Title sess-k-1001"]);

    // In-place applyRow update propagates through makeAutoObservable fields to computed reads.
    await store.set(
      "sessions",
      makeSessionRow("sess-k-1001", { lastActiveAtMs: 200_000, running: true, title: "Renamed 1001" }),
    );
    await waitFor(() => view.runningTitles.includes("Renamed 1001"));
    expect(snapshots.at(-1)?.runningTitles).toEqual(["Title sess-k-1000", "Renamed 1001"]);

    stop();
    shape.dispose();
  });

  it("defers upstream teardown for graceMs, cancels teardown on re-observe, and disconnects after graceMs", async () => {
    const baseTransport = createLocalShapeTransport(hub);
    let subscribeCalls = 0;
    let unsubscribeCalls = 0;
    const spiedTransport: ShapeTransport = {
      subscribe(frame, onDelta) {
        subscribeCalls += 1;
        const unsub = baseTransport.subscribe(frame, onDelta);
        return () => {
          unsubscribeCalls += 1;
          unsub();
        };
      },
    };

    await store.set("sessions", makeSessionRow("sess-1", { lastActiveAtMs: 1000 }));

    const graceMs = 150;
    const shape = new LiveShape("recent_sessions", { limit: 10 }, "sessionId", SessionModel, spiedTransport, {
      graceMs,
    });
    const view = new SessionListView(shape);

    const stop1 = autorun(() => {
      void view.ids;
    });
    await shape.ready();
    expect(subscribeCalls).toBe(1);
    expect(unsubscribeCalls).toBe(0);
    expect(shape.isSubscribed).toBe(true);
    expect(hub.subscriptionCount).toBe(1);

    // Unsubscribe: must NOT tear down immediately before graceMs.
    stop1();
    expect(shape.isSubscribed).toBe(true);
    expect(hub.subscriptionCount).toBe(1);
    expect(unsubscribeCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(graceMs - 1);
    expect(shape.isSubscribed).toBe(true);
    expect(hub.subscriptionCount).toBe(1);
    expect(unsubscribeCalls).toBe(0);

    // Re-observe within graceMs: cancels teardown without re-subscribing upstream.
    const stop2 = autorun(() => {
      void view.ids;
    });
    await vi.advanceTimersByTimeAsync(graceMs * 2);
    expect(subscribeCalls).toBe(1);
    expect(unsubscribeCalls).toBe(0);
    expect(shape.isSubscribed).toBe(true);
    expect(hub.subscriptionCount).toBe(1);

    // Stop observing again and wait past graceMs: upstream disconnects cleanly.
    stop2();
    await vi.advanceTimersByTimeAsync(graceMs - 1);
    expect(shape.isSubscribed).toBe(true);
    expect(hub.subscriptionCount).toBe(1);
    expect(unsubscribeCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(shape.isSubscribed).toBe(false);
    expect(hub.subscriptionCount).toBe(0);
    expect(unsubscribeCalls).toBe(1);

    // Re-observing after disconnect re-subscribes cleanly and sees updates made while detached.
    await store.set("sessions", makeSessionRow("sess-2", { lastActiveAtMs: 2000 }));
    const stop3 = autorun(() => {
      void view.ids;
    });
    await waitFor(() => shape.rows.has("sess-2"));
    expect(subscribeCalls).toBe(2);
    expect(shape.isSubscribed).toBe(true);
    expect(hub.subscriptionCount).toBe(1);
    expect(view.ids).toEqual(["sess-2", "sess-1"]);

    stop3();
    shape.dispose();
    expect(shape.isSubscribed).toBe(false);
    expect(hub.subscriptionCount).toBe(0);
  });
});
