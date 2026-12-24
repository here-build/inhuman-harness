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
  it("roundtrips all 12 Electric lanes + presence/ping/pong, rejects legacy frames, and converges camelCase/snake_case node deltas", () => {
    const author = new DocumentContainer(new FrameRoot());
    const replica = new DocumentContainer(new FrameRoot());
    const electricReplica = new DocumentContainer(new FrameRoot());
    try {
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
      applyNodeShapeDelta(replica, decoded as ShapeDeltaFrame);

      author.root.k = "v2";
      const full = author.toNodeRows();
      const electricApplied = applyDocumentLaneDelta(electricReplica, "scope_nodes", {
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
      const nonNodeApplied = applyDocumentLaneDelta(electricReplica, "active_sessions", { upserts: [], deletes: [] });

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
        {
          kind: "shape/subscribe",
          subscriptionId: "sub-12",
          lane: "ui_slots",
          params: { sessionId: "s1", slotId: "statusline_left" },
        },
      ];

      const laneMisses: string[] = [];
      for (const frame of frames) {
        const roundtripped = decodePlaneFrame(encodeShapeSubscribe(frame));
        if (JSON.stringify(roundtripped) !== JSON.stringify(frame)) laneMisses.push(`codec:${frame.lane}`);
        if (!ELECTRIC_LANE_PRIMARY_KEYS[frame.lane]) laneMisses.push(`pk:${frame.lane}`);
        if (isNodeLane(frame.lane) !== (frame.lane === "scope_nodes" || frame.lane === "session_nodes")) {
          laneMisses.push(`nodeLane:${frame.lane}`);
        }
      }

      expect({
        convergence: {
          decodedKind: decoded?.kind,
          camelReplica: replica.root.k,
          electricApplied,
          electricReplica: electricReplica.root.k,
          nonNodeApplied,
        },
        lanes: UPDATE_LANE_NAMES,
        laneMisses,
        controlFrames: {
          unsub: decodePlaneFrame(encodeShapeUnsubscribe("sub-1")),
          update: decodePlaneFrame(encodePresenceUpdate([[7, { seat: { sessionId: "s1" } }, 2]], "kernel")),
          state: decodePlaneFrame(encodePresenceState([[7, null, 3]], "kernel")),
          query: decodePlaneFrame(encodePresenceQuery("kernel")),
          ping: decodePlaneFrame(encodePing(100)),
          pong: decodePlaneFrame(encodePong(200)),
          pongRecord: decodePlaneRecord({ kind: "pong", ts: 42 }),
        },
        rejected: [
          decodePlaneFrame("not-json"),
          decodePlaneFrame(" ping"),
          decodePlaneFrame(" pong"),
          decodePlaneRecord({ kind: "shape/subscribe", subscriptionId: "x", lane: "pending_asks", params: {} }),
          decodePlaneRecord({
            kind: "stream/delta",
            sessionId: "s1",
            channel: "assistant",
            targetId: "c1",
            text: "hi",
          }),
          decodePlaneRecord({ i: "1", p: { u: "/ping" } }),
        ],
      }).toEqual({
        convergence: {
          decodedKind: "shape/delta",
          camelReplica: "v",
          electricApplied: true,
          electricReplica: "v2",
          nonNodeApplied: false,
        },
        lanes: [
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
          "ui_slots",
        ],
        laneMisses: [],
        controlFrames: {
          unsub: { kind: "shape/unsubscribe", subscriptionId: "sub-1" },
          update: { kind: "presence/update", room: "kernel", entries: [[7, { seat: { sessionId: "s1" } }, 2]] },
          state: { kind: "presence/state", room: "kernel", entries: [[7, null, 3]] },
          query: { kind: "presence/query", room: "kernel" },
          ping: { kind: "ping", ts: 100 },
          pong: { kind: "pong", ts: 200 },
          pongRecord: { kind: "pong", ts: 42 },
        },
        rejected: [null, null, null, null, null, null],
      });
    } finally {
      author.destroy();
      replica.destroy();
      electricReplica.destroy();
    }
  });

  it("answers ' ping', filters plane frames from 'text', and resubscribes from offset 0 on missing-child incremental delta", () => {
    const author = new DocumentContainer(new FrameRoot());
    const replica = new DocumentContainer(new FrameRoot());
    const conn = new RoomConnection("ws://127.0.0.1:9999", "session", replica, {
      params: { sessionId: "s1" },
      WebSocketPolyfill: FakeWebSocket as unknown as typeof WebSocket,
    });
    const ws = FakeWebSocket.latest;
    if (ws == null) throw new Error("expected socket");

    const textFrames: string[] = [];
    conn.on("text", (text: string) => textFrames.push(text));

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
      const sentBeforePing = ws.sent.length;
      ws.deliver(" ping");
      const pongReplies = ws.sent.slice(sentBeforePing);

      ws.deliver(encodePresenceQuery("kernel"));
      ws.deliver(JSON.stringify({ kind: "shape/subscribe", subscriptionId: "bad", lane: "pending_asks", params: {} }));
      ws.deliver(JSON.stringify({ custom: "notice" }));
      ws.deliver("plain-text");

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
      const syncedAfterReset = conn.synced;

      author.root.child = new FrameChild({ label: "ok" });
      const next = author.takeNodeDelta();
      const rootOnly = next.upserts.filter((row) => row.uuid === author.root.uuid);

      const sentBeforeMissingChild = ws.sent.length;
      ws.deliver(
        encodeShapeDelta({
          kind: "shape/delta",
          subscriptionId: "room:nodes",
          offset: 6,
          reset: false,
          upserts: toWireRows(rootOnly, next.revision),
          deletes: [],
        }),
      );
      const resubscribeFrames = ws.sent
        .slice(sentBeforeMissingChild)
        .map((raw) => decodePlaneFrame(raw))
        .filter((frame) => frame?.kind === "shape/subscribe");

      ws.deliver(
        encodeShapeDelta({
          kind: "shape/delta",
          subscriptionId: "room:nodes",
          offset: 7,
          reset: true,
          upserts: toWireRows(author.toNodeRows(), author.revision),
          deletes: [],
        }),
      );

      expect({
        pongReplies,
        textFrames,
        syncedAfterReset,
        rootOnlyCount: rootOnly.length,
        resubscribeFrames,
        recoveredChildLabel: replica.root.child?.label,
      }).toEqual({
        pongReplies: [" pong"],
        textFrames: [JSON.stringify({ custom: "notice" }), "plain-text"],
        syncedAfterReset: true,
        rootOnlyCount: 1,
        resubscribeFrames: [
          { kind: "shape/subscribe", subscriptionId: "room:nodes", lane: "session_nodes", params: { sessionId: "s1" } },
        ],
        recoveredChildLabel: "ok",
      });
    } finally {
      conn.destroy();
      author.destroy();
      replica.destroy();
    }
  });

  it("supports subscribeRoomNodes: false and routes relational lanes through asShapeTransport()", () => {
    const doc = new DocumentContainer(new FrameRoot());
    const conn = new RoomConnection("ws://127.0.0.1:9999", "session", doc, {
      params: { sessionId: "s1" },
      subscribeRoomNodes: false,
      WebSocketPolyfill: FakeWebSocket as unknown as typeof WebSocket,
    });
    const ws = FakeWebSocket.latest;
    if (ws == null) throw new Error("expected socket");

    const received: ShapeDeltaFrame[] = [];
    const transport = conn.asShapeTransport();
    const unsub = transport.subscribe(
      { kind: "shape/subscribe", subscriptionId: "sub-ui", lane: "ui_slots", params: { sessionId: "s1" } },
      (delta) => received.push(delta),
    );

    try {
      ws.triggerOpen();
      const openFrames = ws.sent.map((raw) => decodePlaneFrame(raw)).filter((frame) => frame !== null);
      expect(
        openFrames.some((frame) => frame.kind === "shape/subscribe" && frame.subscriptionId === "room:nodes"),
      ).toBe(false);
      expect(openFrames).toContainEqual({
        kind: "shape/subscribe",
        subscriptionId: "sub-ui",
        lane: "ui_slots",
        params: { sessionId: "s1" },
      });

      // Stray room:nodes deltas must be ignored in projection-only mode.
      const rootRow = doc.toNodeRows()[0]!;
      ws.deliver(
        encodeShapeDelta({
          kind: "shape/delta",
          subscriptionId: "room:nodes",
          offset: 1,
          reset: true,
          upserts: [
            {
              id: rowPairId("s1", doc.root.uuid),
              sessionId: "s1",
              nodeId: doc.root.uuid,
              isRoot: true,
              tag: rootRow.tag,
              revision: 2,
              rowJson: JSON.stringify({ ...rootRow, state: { k: "mutated" } }),
              updatedAtMs: 1_700_000_000_000,
            },
          ],
          deletes: [],
        }),
      );
      expect(conn.synced).toBe(false);
      expect(doc.root.k).toBe("");

      // Relational lane deltas route cleanly to the transport subscriber.
      const delta: ShapeDeltaFrame = {
        kind: "shape/delta",
        subscriptionId: "sub-ui",
        offset: 4,
        reset: true,
        upserts: [{ id: "s1:turn_progress:core", sessionId: "s1", slotId: "turn_progress", ownerId: "core" }],
        deletes: [],
      };
      ws.deliver(encodeShapeDelta(delta));
      expect(received).toEqual([delta]);

      const sentBeforeUnsub = ws.sent.length;
      unsub();
      const unsubFrames = ws.sent.slice(sentBeforeUnsub).map((raw) => decodePlaneFrame(raw));
      expect(unsubFrames).toEqual([{ kind: "shape/unsubscribe", subscriptionId: "sub-ui" }]);
    } finally {
      conn.destroy();
      doc.destroy();
    }
  });
});
