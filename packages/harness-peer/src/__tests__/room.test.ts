import { KERNEL_SCOPE_ID, projectScopeId, rowPairId } from "@inhuman.tools/harness-contract/schema";
import { DocumentContainer, model, Model, ReactiveAwareness, state } from "@inhuman.tools/model";
import { describe, expect, it, vi } from "vitest";

import { bindAwareness, encodeLocalAwarenessFrame, forwardAwareness, ingestAwareness } from "../awareness.js";
import { createDoc } from "../doc.js";
import {
  decodePlaneFrame,
  encodePlaneFrame,
  encodePresenceUpdate,
  encodeShapeDelta,
  type ShapeDeltaFrame,
  type ShapeSubscribeFrame,
} from "../frames.js";
import { bindRoomAwareness } from "../plane.js";
import {
  bindTextFrames,
  destroyRoomConnection,
  detachLocalPresence,
  RoomConnection,
  waitForSync,
  type TextFrameSource,
} from "../room.js";

@model("test:room:root")
class RoomTestRoot extends Model {
  @state accessor label = "";
}

class FakeRoomSocket {
  static instances: FakeRoomSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  readonly sent: string[] = [];
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(readonly url: string) {
    FakeRoomSocket.instances.push(this);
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

  close(code = 1000, reason = "closed"): void {
    this.readyState = 3;
    for (const fn of this.#listeners.get("close") ?? []) fn({ code, reason });
  }

  triggerOpen(): void {
    this.readyState = 1;
    for (const fn of this.#listeners.get("open") ?? []) fn({});
  }

  deliver(data: unknown): void {
    for (const fn of this.#listeners.get("message") ?? []) fn({ data });
  }
}

function makeTextSource(): {
  readonly source: TextFrameSource & { emit(event: string, payload?: unknown): void };
  readonly deliver: (text: string) => void;
} {
  const handlers = new Map<string, Set<(payload?: unknown) => void>>();
  const listeners: Array<(event: { data: unknown }) => void> = [];
  const source: TextFrameSource & { emit(event: string, payload?: unknown): void } = {
    ws: {
      readyState: 1,
      send: () => undefined,
      addEventListener: (_type, fn) => {
        listeners.push(fn);
      },
    },
    wsLastMessageReceived: 0,
    on(event, fn) {
      let set = handlers.get(event);
      if (set === undefined) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(fn);
    },
    off(event, fn) {
      handlers.get(event)?.delete(fn);
    },
    emit(event, payload) {
      for (const fn of handlers.get(event) ?? []) fn(payload);
    },
  };
  return {
    source,
    deliver: (text) => {
      for (const fn of listeners) fn({ data: text });
    },
  };
}

describe("RoomConnection, Electric lanes, and awareness plane", () => {
  it("subscribes room:nodes per room kind, deduplicates subscribeLane handles, and resumes offsets on reconnect", () => {
    FakeRoomSocket.instances = [];
    const kernelDoc = createDoc();
    const projectDoc = createDoc();
    const sessionDoc = createDoc();
    const laneDoc = createDoc();

    const kernelConn = new RoomConnection("ws://127.0.0.1:9000/", "kernel", kernelDoc, {
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });
    const projectConn = new RoomConnection("ws://127.0.0.1:9000", "project", projectDoc, {
      params: { path: "/repo/app", kernelId: "tenant-a" },
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });
    const sessionConn = new RoomConnection("ws://127.0.0.1:9000", "session", sessionDoc, {
      params: { sessionId: "s-42", kernelId: "tenant-b" },
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });
    const laneConn = new RoomConnection("ws://127.0.0.1:9000", "kernel", laneDoc, {
      connect: false,
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });

    try {
      const [kWs, pWs, sWs] = FakeRoomSocket.instances;
      kWs.triggerOpen();
      pWs.triggerOpen();
      sWs.triggerOpen();

      const deltasA: ShapeDeltaFrame[] = [];
      const deltasB: ShapeDeltaFrame[] = [];
      const stopMeta = laneConn.subscribeLane({ subscriptionId: "l:meta", lane: "kernel_meta" }, (d) =>
        deltasA.push(d),
      );
      const stopProjects1 = laneConn.subscribeLane({ subscriptionId: "l:projects", lane: "projects" }, (d) =>
        deltasA.push(d),
      );
      const stopProjects2 = laneConn.subscribeLane({ subscriptionId: "l:projects", lane: "projects" }, (d) =>
        deltasB.push(d),
      );
      const stopRecent = laneConn.subscribeLane({
        subscriptionId: "l:recent",
        lane: "recent_sessions",
        params: { limit: 10 },
      });

      expect(() => laneConn.subscribeLane({ subscriptionId: "room:nodes", lane: "connections" })).toThrow(
        /reserved for the room node lane/,
      );
      expect(() =>
        laneConn.subscribeLane({ subscriptionId: "bad", lane: "pending_asks" as unknown as "kernel_meta" }),
      ).toThrow();

      laneConn.connect();
      const ws1 = FakeRoomSocket.instances[3]!;
      ws1.triggerOpen();
      const initialSubs = ws1.sent
        .map((raw) => decodePlaneFrame(raw))
        .filter((f): f is ShapeSubscribeFrame => f?.kind === "shape/subscribe")
        .map((s) => [s.subscriptionId, s.lane]);

      ws1.deliver(
        encodeShapeDelta({
          kind: "shape/delta",
          subscriptionId: "l:projects",
          offset: 12,
          reset: true,
          upserts: [{ projectId: "p1", title: "App" }],
          deletes: [],
        }),
      );
      const deltaCounts = [deltasA.length, deltasB.length];

      stopProjects1();
      stopProjects1();
      const unsubAfterFirstStop = ws1.sent.some((raw) => decodePlaneFrame(raw)?.kind === "shape/unsubscribe");
      stopProjects2();
      const unsubAfterSecondStop = decodePlaneFrame(ws1.sent.at(-1));

      let disconnectedState = { wsconnected: true, synced: true };
      let resumedSubs: ShapeSubscribeFrame[] = [];
      vi.useFakeTimers();
      try {
        ws1.close(1006, "dropped");
        disconnectedState = { wsconnected: laneConn.wsconnected, synced: laneConn.synced };
        vi.advanceTimersByTime(150);
        const ws2 = FakeRoomSocket.instances[4]!;
        ws2.triggerOpen();
        ws2.deliver(
          encodeShapeDelta({
            kind: "shape/delta",
            subscriptionId: "l:meta",
            offset: 7,
            reset: true,
            upserts: [{ id: "local" }],
            deletes: [],
          }),
        );
        ws2.close(1006, "dropped-2");
        vi.advanceTimersByTime(250);
        const ws3 = FakeRoomSocket.instances[5]!;
        ws3.triggerOpen();
        resumedSubs = ws3.sent
          .map((raw) => decodePlaneFrame(raw))
          .filter((f): f is ShapeSubscribeFrame => f?.kind === "shape/subscribe");
      } finally {
        vi.useRealTimers();
      }
      stopMeta();
      stopRecent();

      expect({
        urls: [kWs.url, pWs.url, sWs.url],
        roomNodeSubs: [decodePlaneFrame(kWs.sent[0]), decodePlaneFrame(pWs.sent[0]), decodePlaneFrame(sWs.sent[0])],
        initialSubs,
        deltaCounts,
        unsubAfterFirstStop,
        unsubAfterSecondStop,
        disconnectedState,
        resumedMeta: resumedSubs.find((s) => s.subscriptionId === "l:meta"),
      }).toEqual({
        urls: [
          "ws://127.0.0.1:9000/kernel",
          "ws://127.0.0.1:9000/project?path=%2Frepo%2Fapp&kernelId=tenant-a",
          "ws://127.0.0.1:9000/session?sessionId=s-42&kernelId=tenant-b",
        ],
        roomNodeSubs: [
          {
            kind: "shape/subscribe",
            subscriptionId: "room:nodes",
            lane: "scope_nodes",
            params: { scopeId: KERNEL_SCOPE_ID },
          },
          {
            kind: "shape/subscribe",
            subscriptionId: "room:nodes",
            lane: "scope_nodes",
            params: { kernelId: "tenant-a", scopeId: projectScopeId("/repo/app") },
          },
          {
            kind: "shape/subscribe",
            subscriptionId: "room:nodes",
            lane: "session_nodes",
            params: { kernelId: "tenant-b", sessionId: "s-42" },
          },
        ],
        initialSubs: [
          ["room:nodes", "scope_nodes"],
          ["l:meta", "kernel_meta"],
          ["l:projects", "projects"],
          ["l:recent", "recent_sessions"],
        ],
        deltaCounts: [1, 1],
        unsubAfterFirstStop: false,
        unsubAfterSecondStop: { kind: "shape/unsubscribe", subscriptionId: "l:projects" },
        disconnectedState: { wsconnected: false, synced: false },
        resumedMeta: { kind: "shape/subscribe", subscriptionId: "l:meta", lane: "kernel_meta", params: {}, offset: 7 },
      });
    } finally {
      destroyRoomConnection(kernelConn);
      destroyRoomConnection(projectConn);
      destroyRoomConnection(sessionConn);
      destroyRoomConnection(laneConn);
      kernelDoc.destroy();
      projectDoc.destroy();
      sessionDoc.destroy();
      laneDoc.destroy();
    }
  });

  it("waitForSync resolves on room:nodes delta and rejects on close before sync or timeout", async () => {
    FakeRoomSocket.instances = [];
    const author = new DocumentContainer(new RoomTestRoot({ label: "hi" }));
    const replica = new DocumentContainer(new RoomTestRoot());
    const conn = new RoomConnection("ws://127.0.0.1:9000", "session", replica, {
      params: { sessionId: "s1" },
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });
    const ws = FakeRoomSocket.instances[0]!;
    const syncPromise = waitForSync(conn, "session", 5_000);
    ws.triggerOpen();
    ws.deliver(
      encodeShapeDelta({
        kind: "shape/delta",
        subscriptionId: "room:nodes",
        offset: 1,
        reset: true,
        upserts: author.toNodeRows().map((row) => ({
          id: rowPairId("s1", row.uuid),
          sessionId: "s1",
          nodeId: row.uuid,
          isRoot: row.uuid === author.root.uuid,
          tag: row.tag,
          revision: author.revision,
          rowJson: JSON.stringify(row),
        })),
        deletes: [],
      }),
    );
    await expect(syncPromise).resolves.toBeUndefined();
    expect(replica.root.label).toBe("hi");
    await expect(waitForSync(conn, "session")).resolves.toBeUndefined();
    destroyRoomConnection(conn);
    author.destroy();
    replica.destroy();

    const doc2 = createDoc();
    const conn2 = new RoomConnection("ws://127.0.0.1:9000", "kernel", doc2, {
      shouldReconnect: () => false,
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });
    const closedWait = waitForSync(conn2, "kernel", 5_000);
    FakeRoomSocket.instances.at(-1)!.close(1000, "bye");
    await expect(closedWait).rejects.toThrow("kernel: closed before sync");
    destroyRoomConnection(conn2);
    doc2.destroy();

    vi.useFakeTimers();
    try {
      const doc3 = createDoc();
      const conn3 = new RoomConnection("ws://127.0.0.1:9000", "kernel", doc3, {
        WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
      });
      const timeoutWait = waitForSync(conn3, "kernel", 50);
      vi.advanceTimersByTime(50);
      await expect(timeoutWait).rejects.toThrow(/kernel: sync timeout/);
      destroyRoomConnection(conn3);
      doc3.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("relays awareness without echo, flushes local occupancy on reconnect, detaches local presence, and filters bindTextFrames", () => {
    // 1. Awareness forward/ingest/bind + reconnect local occupancy flush.
    const author = new ReactiveAwareness();
    const replica = new ReactiveAwareness();
    const outbound: string[] = [];
    const echoed: string[] = [];
    const stopAuthor = forwardAwareness(author, (frame) => outbound.push(frame));
    const stopReplica = forwardAwareness(replica, (frame) => echoed.push(frame));
    author.setLocalStateField("role:expectation:live", { text: "hello ", thought: "" });
    for (const frame of outbound) ingestAwareness(replica, frame);

    const bindAuthor = new ReactiveAwareness();
    const bindReplica = new ReactiveAwareness();
    const fromAuthor: string[] = [];
    const stopBindAuthor = forwardAwareness(bindAuthor, (frame) => fromAuthor.push(frame));
    bindAuthor.setLocalStateField("role:expectation:live", { text: "hi", thought: "hmm" });
    const fromReplica: string[] = [];
    let deliverBind: (frame: string) => void = () => undefined;
    const stopBind = bindAwareness(bindReplica, {
      send: (frame) => fromReplica.push(frame),
      subscribe(handler) {
        deliverBind = handler;
        return () => {
          deliverBind = () => undefined;
        };
      },
    });
    for (const frame of fromAuthor) deliverBind(frame);
    const bindEcho = [...fromReplica];
    bindReplica.setLocalStateField("attention", []);

    const flushAuthor = new ReactiveAwareness();
    const flushReplica = new ReactiveAwareness();
    flushAuthor.setLocalStateField("attention", [{ kind: "connection", id: "work" }]);
    flushAuthor.setLocalStateField("seat", { sessionId: "s1" });
    const flushFrame = encodeLocalAwarenessFrame(flushAuthor);
    if (flushFrame !== null) ingestAwareness(flushReplica, flushFrame);

    // 2. RoomConnection presence relay, external awareness binding, JSON ping/pong, detachLocalPresence, and bindTextFrames.
    FakeRoomSocket.instances = [];
    const doc = createDoc();
    const conn = new RoomConnection("ws://127.0.0.1:9000", "kernel", doc, {
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });
    const ws = FakeRoomSocket.instances[0]!;
    const externalHub = new ReactiveAwareness();
    externalHub.setLocalStateField("seat", { sessionId: "s-ext" });
    const peer = new ReactiveAwareness();

    const roomTextSeen: string[] = [];
    const stopRoomText = bindTextFrames(conn, (text) => roomTextSeen.push(text));
    const fakeSource = makeTextSource();
    const sourceTextSeen: string[] = [];
    const stopSourceText = bindTextFrames(fakeSource.source, (text) => sourceTextSeen.push(text));

    try {
      ws.triggerOpen();
      const stopExternal = bindRoomAwareness(externalHub, conn);
      const flushedExternalOnBind = ws.sent.some((raw) => {
        const frame = decodePlaneFrame(raw);
        return frame?.kind === "presence/update" && frame.entries.some(([id]) => id === externalHub.clientID);
      });

      const sentBeforePeer = ws.sent.length;
      peer.setLocalStateField("attention", [{ kind: "session", id: "s9" }]);
      ws.deliver(encodePresenceUpdate(peer.toPresenceEntries()));
      const echoedPeerUpdate = ws.sent.length !== sentBeforePeer;

      ws.deliver(encodePlaneFrame({ kind: "ping", ts: 999 }));
      const pongReply = decodePlaneFrame(ws.sent.at(-1));

      doc.awareness.setLocalStateField("seat", { sessionId: "s-local" });
      detachLocalPresence(conn);
      const detachFrame = decodePlaneFrame(ws.sent.at(-1));

      ws.deliver(" pong");
      ws.deliver(new TextEncoder().encode("binary-utf8"));
      ws.deliver(JSON.stringify({ kind: "pong" }));
      stopRoomText();
      ws.deliver("ignored-after-stop");

      fakeSource.deliver(" pong");
      const pongUpdatedTimestamp = fakeSource.source.wsLastMessageReceived > 0;
      fakeSource.deliver('{"id":1}');
      stopSourceText();
      fakeSource.deliver('{"id":2}');
      stopExternal();

      expect({
        awarenessPlane: {
          replica: replica.getField("role:expectation:live", author.clientID),
          echoed,
          inbound: bindReplica.getField("role:expectation:live", bindAuthor.clientID),
          bindEcho,
          localOut: fromReplica.length > 0,
          flushedAttention: flushReplica.getField("attention", flushAuthor.clientID),
          flushedSeat: flushReplica.getField("seat", flushAuthor.clientID),
        },
        roomPresence: {
          flushedExternalOnBind,
          connAttention: conn.awareness.getField("attention", peer.clientID),
          externalAttention: externalHub.getField("attention", peer.clientID),
          echoedPeerUpdate,
          pongReply,
          detachFrame,
        },
        textFrames: {
          roomTextSeen,
          pongUpdatedTimestamp,
          sourceTextSeen,
        },
      }).toEqual({
        awarenessPlane: {
          replica: { text: "hello ", thought: "" },
          echoed: [],
          inbound: { text: "hi", thought: "hmm" },
          bindEcho: [],
          localOut: true,
          flushedAttention: [{ kind: "connection", id: "work" }],
          flushedSeat: { sessionId: "s1" },
        },
        roomPresence: {
          flushedExternalOnBind: true,
          connAttention: [{ kind: "session", id: "s9" }],
          externalAttention: [{ kind: "session", id: "s9" }],
          echoedPeerUpdate: false,
          pongReply: { kind: "pong", ts: 999 },
          detachFrame: { kind: "presence/update", entries: [[doc.awareness.clientID, null, expect.any(Number)]] },
        },
        textFrames: {
          roomTextSeen: ["binary-utf8"],
          pongUpdatedTimestamp: true,
          sourceTextSeen: ['{"id":1}'],
        },
      });
    } finally {
      stopAuthor();
      stopReplica();
      stopBindAuthor();
      stopBind();
      author.destroy();
      replica.destroy();
      bindAuthor.destroy();
      bindReplica.destroy();
      flushAuthor.destroy();
      flushReplica.destroy();
      destroyRoomConnection(conn);
      externalHub.destroy();
      peer.destroy();
      doc.destroy();
    }
  });
});
