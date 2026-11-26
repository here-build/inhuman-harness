import { rowPairId } from "@inhuman.tools/harness-contract/schema";
import { DocumentContainer, model, Model, state } from "@inhuman.tools/model";
import { describe, expect, it } from "vitest";

import { applyDocumentLaneDelta, ELECTRIC_LANE_PRIMARY_KEYS, isNodeLane } from "../doc.js";
import {
  applyNodeShapeDelta,
  decodePlaneFrame,
  decodePlaneRecord,
  encodePing,
  encodePong,
  encodePresenceQuery,
  encodePresenceState,
  encodePresenceUpdate,
  encodeShapeDelta,
  encodeShapeSubscribe,
  encodeShapeUnsubscribe,
  UPDATE_LANE_NAMES,
  type ShapeDeltaFrame,
  type ShapeSubscribeFrame,
} from "../frames.js";
import { RoomConnection } from "../provider.js";

@model("test:frames:child")
class FrameChild extends Model {
  @state accessor label = "";
}

@model("test:frames:root")
class FrameRoot extends Model {
  @state accessor k = "";
  @state.child accessor child: FrameChild | null = null;
}

class FakeWebSocket {
  static latest: FakeWebSocket | null = null;
  readyState = 1;
  sent: string[] = [];
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(readonly url: string) {
    FakeWebSocket.latest = this;
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    let set = this.#listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(fn);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  triggerOpen(): void {
    for (const fn of this.#listeners.get("open") ?? []) fn({});
  }

  deliver(text: string): void {
    for (const fn of this.#listeners.get("message") ?? []) fn({ data: text });
  }
}

describe("peer frames roundtrip", () => {
  it("converges separate replicas through camelCase SQLite and snake_case Electric node shape deltas", () => {
    const author = new DocumentContainer(new FrameRoot());
    const replica = new DocumentContainer(new FrameRoot());
    author.root.k = "v";
    const delta = author.takeNodeDelta();

    const wireText = encodeShapeDelta({
      kind: "shape/delta",
      subscriptionId: "room:nodes",
      offset: 1,
      reset: true,
      upserts: delta.upserts.map((row) => ({
        id: rowPairId("s1", row.uuid),
        sessionId: "s1",
        nodeId: row.uuid,
        isRoot: row.uuid === delta.rootId,
        tag: row.tag,
        revision: delta.revision,
        rowJson: JSON.stringify(row),
        updatedAtMs: 1_700_000_000_000,
      })),
      deletes: [],
    });
    const decoded = decodePlaneFrame(wireText);
    expect(decoded?.kind).toBe("shape/delta");
    applyNodeShapeDelta(replica, decoded as ShapeDeltaFrame);
    expect(replica.root.k).toBe("v");

    author.root.k = "v2";
    const electricReplica = new DocumentContainer(new FrameRoot());
    const full = author.toNodeRows();
    const applied = applyDocumentLaneDelta(electricReplica, "scope_nodes", {
      reset: true,
      upserts: full.map((row) => ({
        id: rowPairId("kernel", row.uuid),
        scope_id: "kernel",
        node_id: row.uuid,
        is_root: row.uuid === author.root.uuid,
        tag: row.tag,
        revision: author.revision,
        row_json: JSON.stringify(row),
      })),
      deletes: [],
    });
    expect(applied).toBe(true);
    expect(electricReplica.root.k).toBe("v2");
    expect(applyDocumentLaneDelta(electricReplica, "active_sessions", { upserts: [], deletes: [] })).toBe(false);

    author.destroy();
    replica.destroy();
    electricReplica.destroy();
  });

  it("presence, ping, and pong JSON frames roundtrip", () => {
    const updateFrame = encodePresenceUpdate([[7, { seat: { sessionId: "s1" } }, 2]], "kernel");
    const stateFrame = encodePresenceState([[7, null, 3]], "kernel");
    const queryFrame = encodePresenceQuery("kernel");
    expect(decodePlaneFrame(updateFrame)).toEqual({
      kind: "presence/update",
      room: "kernel",
      entries: [[7, { seat: { sessionId: "s1" } }, 2]],
    });
    expect(decodePlaneFrame(stateFrame)).toEqual({
      kind: "presence/state",
      room: "kernel",
      entries: [[7, null, 3]],
    });
    expect(decodePlaneFrame(queryFrame)).toEqual({
      kind: "presence/query",
      room: "kernel",
    });
    expect(decodePlaneFrame(encodePing(100))).toEqual({ kind: "ping", ts: 100 });
    expect(decodePlaneFrame(encodePong(200))).toEqual({ kind: "pong", ts: 200 });
  });

  it("roundtrips all 11 Electric lanes and rejects pending_asks and legacy WS-RPC frames", () => {
    expect(UPDATE_LANE_NAMES).toEqual([
      "kernel_meta",
      "projects",
      "connections",
      "scope_nodes",
      "session_nodes",
      "active_sessions",
      "recent_sessions",
      "child_sessions",
      "pending_approvals",
      "grants",
      "scm_resources",
    ]);

    const frames: readonly ShapeSubscribeFrame[] = [
      { kind: "shape/subscribe", subscriptionId: "sub-1", lane: "kernel_meta", params: {} },
      { kind: "shape/subscribe", subscriptionId: "sub-2", lane: "projects", params: {} },
      { kind: "shape/subscribe", subscriptionId: "sub-3", lane: "connections", params: {} },
      { kind: "shape/subscribe", subscriptionId: "sub-4", lane: "scope_nodes", params: { scopeId: "kernel" } },
      { kind: "shape/subscribe", subscriptionId: "sub-5", lane: "session_nodes", params: { sessionId: "s1" } },
      { kind: "shape/subscribe", subscriptionId: "sub-6", lane: "active_sessions", params: { projectId: "p1" } },
      { kind: "shape/subscribe", subscriptionId: "sub-7", lane: "recent_sessions", params: { limit: 25 } },
      { kind: "shape/subscribe", subscriptionId: "sub-8", lane: "child_sessions", params: { parentSessionId: "s1" } },
      { kind: "shape/subscribe", subscriptionId: "sub-9", lane: "pending_approvals", params: { sessionId: "s1" } },
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-10",
        lane: "grants",
        params: { scope: "session", sessionId: "s1" },
      },
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-11",
        lane: "scm_resources",
        params: { scope: "kernel", kind: "bot" },
      },
    ];

    for (const frame of frames) {
      expect(decodePlaneFrame(encodeShapeSubscribe(frame))).toEqual(frame);
      expect(ELECTRIC_LANE_PRIMARY_KEYS[frame.lane]).toBeTruthy();
      expect(isNodeLane(frame.lane)).toBe(frame.lane === "scope_nodes" || frame.lane === "session_nodes");
    }

    expect(decodePlaneFrame(encodeShapeUnsubscribe("sub-1"))).toEqual({
      kind: "shape/unsubscribe",
      subscriptionId: "sub-1",
    });

    expect(decodePlaneFrame("not-json")).toBeNull();
    expect(decodePlaneFrame(" ping")).toBeNull();
    expect(decodePlaneFrame(" pong")).toBeNull();
    expect(
      decodePlaneRecord({ kind: "shape/subscribe", subscriptionId: "x", lane: "pending_asks", params: {} }),
    ).toBeNull();
    expect(
      decodePlaneRecord({ kind: "stream/delta", sessionId: "s1", channel: "assistant", targetId: "c1", text: "hi" }),
    ).toBeNull();
    expect(decodePlaneRecord({ i: "1", p: { u: "/ping" } })).toBeNull();
    expect(decodePlaneRecord({ kind: "pong", ts: 42 })).toEqual({ kind: "pong", ts: 42 });
  });

  it("answers ' ping' with ' pong' and suppresses 'text' emission on plane frames", () => {
    const replica = new DocumentContainer(new FrameRoot());
    const conn = new RoomConnection("ws://127.0.0.1:9999", "session", replica, {
      params: { sessionId: "s1" },
      WebSocketPolyfill: FakeWebSocket as unknown as typeof WebSocket,
    });
    const ws = FakeWebSocket.latest;
    if (ws == null) throw new Error("expected socket");

    const textFrames: string[] = [];
    conn.on("text", (text: string) => textFrames.push(text));

    try {
      ws.triggerOpen();
      const sentBefore = ws.sent.length;
      ws.deliver(" ping");
      expect(ws.sent.slice(sentBefore)).toEqual([" pong"]);

      ws.deliver(encodePresenceQuery("kernel"));
      ws.deliver(JSON.stringify({ kind: "shape/subscribe", subscriptionId: "bad", lane: "pending_asks", params: {} }));
      ws.deliver(JSON.stringify({ custom: "notice" }));
      ws.deliver("plain-text");
      expect(textFrames).toEqual([JSON.stringify({ custom: "notice" }), "plain-text"]);
    } finally {
      conn.destroy();
      replica.destroy();
    }
  });

  it("resubscribes from offset 0 when an incremental room:nodes delta hits a missing child reference", () => {
    const author = new DocumentContainer(new FrameRoot());
    const replica = new DocumentContainer(new FrameRoot());
    const conn = new RoomConnection("ws://127.0.0.1:9999", "session", replica, {
      params: { sessionId: "s1" },
      WebSocketPolyfill: FakeWebSocket as unknown as typeof WebSocket,
    });
    const ws = FakeWebSocket.latest;
    if (ws == null) throw new Error("expected socket");

    const toWireRows = (rows: ReturnType<DocumentContainer<FrameRoot>["takeNodeDelta"]>["upserts"], revision: number) =>
      rows.map((row) => ({
        id: rowPairId("s1", row.uuid),
        sessionId: "s1",
        nodeId: row.uuid,
        isRoot: row.uuid === author.root.uuid,
        tag: row.tag,
        revision,
        rowJson: JSON.stringify(row),
        updatedAtMs: 1_700_000_000_000,
      }));

    try {
      ws.triggerOpen();
      const initial = author.takeNodeDelta();
      ws.deliver(
        encodeShapeDelta({
          kind: "shape/delta",
          subscriptionId: "room:nodes",
          offset: 5,
          reset: true,
          upserts: toWireRows(initial.upserts, initial.revision),
          deletes: [],
        }),
      );
      expect(conn.synced).toBe(true);

      author.root.child = new FrameChild({ label: "ok" });
      const next = author.takeNodeDelta();
      const rootOnly = next.upserts.filter((row) => row.uuid === author.root.uuid);
      expect(rootOnly).toHaveLength(1);

      const sentBefore = ws.sent.length;
      expect(() =>
        ws.deliver(
          encodeShapeDelta({
            kind: "shape/delta",
            subscriptionId: "room:nodes",
            offset: 6,
            reset: false,
            upserts: toWireRows(rootOnly, next.revision),
            deletes: [],
          }),
        ),
      ).not.toThrow();

      const resubscribeFrames = ws.sent
        .slice(sentBefore)
        .map((raw) => decodePlaneFrame(raw))
        .filter((frame) => frame?.kind === "shape/subscribe");
      expect(resubscribeFrames).toEqual([
        {
          kind: "shape/subscribe",
          subscriptionId: "room:nodes",
          lane: "session_nodes",
          params: { sessionId: "s1" },
        },
      ]);

      const fullRows = author.toNodeRows();
      ws.deliver(
        encodeShapeDelta({
          kind: "shape/delta",
          subscriptionId: "room:nodes",
          offset: 7,
          reset: true,
          upserts: toWireRows(fullRows, author.revision),
          deletes: [],
        }),
      );
      expect(replica.root.child?.label).toBe("ok");
    } finally {
      conn.destroy();
      author.destroy();
      replica.destroy();
    }
  });
});
