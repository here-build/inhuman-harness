import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { ChunkedWebSocket } from "@inhuman.tools/chunked-websocket";
import {
  decodePlaneFrame,
  encodePing,
  encodePresenceQuery,
  encodePresenceUpdate,
  encodeShapeSubscribe,
  encodeShapeUnsubscribe,
  type ShapeDeltaFrame,
} from "@inhuman.tools/harness-peer";
import { ReactiveAwareness } from "@inhuman.tools/model";
import { CommitDiffShapeSource, MemoryKvStore } from "@inhuman.tools/scope-plane";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import { acceptPlane } from "../accept.js";
import {
  attachPlane,
  keepPlaneAlive,
  PLANE_PING_MS,
  PRESENCE_COALESCE_MS,
  PresenceRoom,
  type PlaneSocket,
} from "../plane.js";

function createFakePlaneSocket(): {
  readonly socket: PlaneSocket;
  readonly sent: string[];
  readonly closed: Array<{ code: number; reason: string }>;
  deliver(text: string): void;
  closeNow(code?: number, reason?: string): void;
} {
  const sent: string[] = [];
  const closed: Array<{ code: number; reason: string }> = [];
  const textHandlers = new Set<(text: string) => void>();
  const closeHandlers = new Set<() => void>();
  const emitClose = (): void => {
    for (const handler of [...closeHandlers]) handler();
  };
  const socket: PlaneSocket = {
    sendText: (text) => {
      sent.push(text);
    },
    close: (code, reason) => {
      closed.push({ code, reason });
      emitClose();
    },
    onText: (handler) => {
      textHandlers.add(handler);
    },
    onClose: (handler) => {
      closeHandlers.add(handler);
    },
  };
  return {
    socket,
    sent,
    closed,
    deliver: (text) => {
      for (const handler of textHandlers) handler(text);
    },
    closeNow: (code = 1000, reason = "closed") => {
      closed.push({ code, reason });
      emitClose();
    },
  };
}

describe("WebSocket LiveShape + presence plane transport", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
  });

  async function startPlaneServer(options: {
    readonly store?: MemoryKvStore;
    readonly room?: PresenceRoom;
    readonly onClose?: (connectionId: string) => void;
    readonly maxPayload?: number;
  }) {
    const store = options.store ?? new MemoryKvStore();
    const laneHub = new CommitDiffShapeSource(store);
    const room = options.room ?? new PresenceRoom();
    const server = createServer();
    const wss = new WebSocketServer({
      noServer: true,
      ...(options.maxPayload ? { maxPayload: options.maxPayload } : {}),
    });
    server.on("upgrade", (req, socket, head) => {
      acceptPlane(
        socket,
        req,
        head,
        wss,
        (plane, connectionId) => attachPlane({ socket: plane, connectionId, laneHub, room }),
        options.onClose,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          laneHub[Symbol.dispose]();
          room.close(1000, "done");
          for (const ws of wss.clients) ws.terminate();
          wss.close(() => server.close(() => resolve()));
        }),
    );
    const port = (server.address() as AddressInfo).port;
    return { port, store, laneHub, room };
  }

  it("attachPlane handles keepPlaneAlive, shape/subscribe/unsubscribe, hub presence relay + disconnect cleanup, and rejects WS-RPC", async () => {
    // RFC 6455 keep-alive timer fires once per interval and stops cleanly on socket close.
    vi.useFakeTimers();
    let keepAlivePings = 0;
    try {
      let onClose = (): void => undefined;
      keepPlaneAlive(
        {
          readyState: 1,
          ping: () => {
            keepAlivePings += 1;
          },
          on: (_event: "close", listener: () => void) => {
            onClose = listener;
          },
        },
        PLANE_PING_MS,
      );
      vi.advanceTimersByTime(PLANE_PING_MS);
      onClose();
      vi.advanceTimersByTime(PLANE_PING_MS);
    } finally {
      vi.useRealTimers();
    }

    const store = new MemoryKvStore();
    await store.set("projects", { projectId: "p1", title: "Alpha", updatedAtMs: 10 });
    const laneHub = new CommitDiffShapeSource(store);
    const hub = new ReactiveAwareness();
    const room = new PresenceRoom(hub);
    cleanups.push(async () => {
      laneHub[Symbol.dispose]();
      room.close(1000, "done");
      hub.destroy();
      await store.close();
    });

    const a = createFakePlaneSocket();
    const b = createFakePlaneSocket();
    const consumeA = attachPlane({ socket: a.socket, connectionId: "conn-a", laneHub, room });
    const consumeB = attachPlane({ socket: b.socket, connectionId: "conn-b", laneHub, room });
    a.socket.onText(consumeA);
    b.socket.onText(consumeB);

    // Zero WS-RPC or legacy frame acceptance.
    const rejectedFrames = [
      consumeA("not-json"),
      consumeA('{"i":"1","p":{"u":"/ping","b":{"json":{}}}}'),
      consumeA('{"jsonrpc":"2.0","id":1,"method":"eval"}'),
      consumeA('{"kind":"rpc/request","id":"1"}'),
      consumeA.consumeRecord?.({ i: "1", p: { u: "/ping" } }),
    ];
    expect({ keepAlivePings, rejectedFrames, sentBeforeValid: a.sent }).toEqual({
      keepAlivePings: 1,
      rejectedFrames: [false, false, false, false, false],
      sentBeforeValid: [],
    });

    // Ping/pong, presence query, hub broadcast, peer relay without sender echo, and disconnect null-state cleanup.
    a.deliver(encodePing(42));
    a.deliver(encodePresenceQuery());
    const pingAndQueryKinds = a.sent.map((text) => decodePlaneFrame(text)?.kind);

    hub.setLocalStateField("role:expectation:live", { text: "stream", thought: "" });
    const peerAwareness = new ReactiveAwareness();
    peerAwareness.setLocalStateField("cursor", { line: 3 });
    const beforeA = a.sent.length;
    const beforeB = b.sent.length;
    a.deliver(encodePresenceUpdate(peerAwareness.toPresenceEntries()));
    peerAwareness.destroy();
    expect({
      pingAndQueryKinds,
      hubBroadcastToA: a.sent.some((text) => decodePlaneFrame(text)?.kind === "presence/update"),
      hubBroadcastToB: b.sent.some((text) => decodePlaneFrame(text)?.kind === "presence/update"),
      senderEchoed: a.sent.length !== beforeA,
      relayedToPeer: b.sent.length === beforeB + 1 && decodePlaneFrame(b.sent.at(-1))?.kind === "presence/update",
    }).toEqual({
      pingAndQueryKinds: ["pong", "presence/state"],
      hubBroadcastToA: true,
      hubBroadcastToB: true,
      senderEchoed: false,
      relayedToPeer: true,
    });

    // Subscribe receives initial reset delta + incremental commit delta, then stops after unsubscribe.
    a.deliver(
      encodeShapeSubscribe({ kind: "shape/subscribe", subscriptionId: "sub-proj", lane: "projects", params: {} }),
    );
    const shapeDeltas = () =>
      a.sent
        .map((text) => decodePlaneFrame(text))
        .filter((frame): frame is ShapeDeltaFrame => frame?.kind === "shape/delta");
    await vi.waitFor(() => {
      expect(shapeDeltas().length).toBeGreaterThanOrEqual(1);
    });
    expect(shapeDeltas()[0]).toMatchObject({
      kind: "shape/delta",
      subscriptionId: "sub-proj",
      reset: true,
      deletes: [],
      upserts: [expect.objectContaining({ projectId: "p1", title: "Alpha" })],
    });

    await store.set("projects", { projectId: "p2", title: "Beta", updatedAtMs: 20 });
    await vi.waitFor(() => {
      expect(shapeDeltas()).toHaveLength(2);
    });

    a.deliver(encodeShapeUnsubscribe("sub-proj"));
    await store.set("projects", { projectId: "p3", title: "Gamma", updatedAtMs: 30 });
    await new Promise((resolve) => setTimeout(resolve, 25));

    a.closeNow();
    const peerSawDisconnectCleanup = b.sent.some((text) => {
      const parsed = decodePlaneFrame(text);
      return parsed?.kind === "presence/update" && parsed.entries.some(([, state]) => state === null);
    });

    // authorizeSubscribe returning null closes the socket with 1008.
    const unauthorized = createFakePlaneSocket();
    const consumeUnauthorized = attachPlane({
      socket: unauthorized.socket,
      connectionId: "conn-denied",
      laneHub,
      authorizeSubscribe: () => null,
    });
    unauthorized.socket.onText(consumeUnauthorized);
    const deniedAccepted = consumeUnauthorized(
      encodeShapeSubscribe({ kind: "shape/subscribe", subscriptionId: "sub-denied", lane: "projects", params: {} }),
    );
    expect({
      stillSubscribed: laneHub.hasSubscription("sub-proj", "conn-a"),
      deltaCountAfterUnsub: shapeDeltas().length,
      peerSawDisconnectCleanup,
      deniedAccepted,
      deniedClose: unauthorized.closed,
    }).toEqual({
      stillSubscribed: false,
      deltaCountAfterUnsub: 2,
      peerSawDisconnectCleanup: true,
      deniedAccepted: false,
      deniedClose: [{ code: 1008, reason: "forbidden kernel subscription" }],
    });
  });

  it("acceptPlane + attachPlane answers keepalives, single-parses plane frames, relays deltas, and ignores WS-RPC", async () => {
    const store = new MemoryKvStore();
    await store.set("projects", { projectId: "p1", title: "Initial", updatedAtMs: 1 });
    cleanups.push(() => store.close());

    const closedIds: string[] = [];
    const { port, laneHub } = await startPlaneServer({
      store,
      onClose: (connectionId) => {
        closedIds.push(connectionId);
      },
    });

    const ws = new ChunkedWebSocket(`ws://127.0.0.1:${port}/kernel`);
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()));

    const received: string[] = [];
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        received.push(event.data);
      }
    });

    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      ws.send(" ping");
      await vi.waitFor(() => {
        expect(received).toContain(" pong");
      });

      const beforePresence = parseSpy.mock.calls.length;
      ws.send(encodePresenceQuery());
      await vi.waitFor(() => {
        expect(received.some((msg) => msg.includes('"kind":"presence/state"'))).toBe(true);
      });
      const presenceParses = parseSpy.mock.calls.length - beforePresence;

      const beforeIgnored = received.length;
      ws.send("not-json");
      ws.send('{"i":"1","p":{"u":"/ping","b":{"json":{}}}}');
      ws.send('{"jsonrpc":"2.0","id":1,"method":"eval"}');
      ws.send('{"kind":"eval","expr":"(+ 1 1)"}');
      ws.send(encodePing(99));
      await vi.waitFor(() => {
        expect(received.slice(beforeIgnored).some((msg) => msg.includes('"kind":"pong"'))).toBe(true);
      });
      const ignoredReplyKinds = received.slice(beforeIgnored).map((msg) => decodePlaneFrame(msg)?.kind);

      const beforeSubscribe = parseSpy.mock.calls.length;
      ws.send(encodeShapeSubscribe({ kind: "shape/subscribe", subscriptionId: "sub-1", lane: "projects", params: {} }));
      await vi.waitFor(() => {
        expect(received.some((msg) => msg.includes('"kind":"shape/delta"'))).toBe(true);
      });
      const subscribeParses = parseSpy.mock.calls.length - beforeSubscribe;

      await store.set("projects", { projectId: "p2", title: "LiveUpdate", updatedAtMs: 2 });
      await vi.waitFor(() => {
        const deltas = received
          .map((msg) => decodePlaneFrame(msg))
          .filter((frame): frame is ShapeDeltaFrame => frame?.kind === "shape/delta");
        expect(deltas).toHaveLength(2);
        expect(deltas[1]?.upserts).toEqual([expect.objectContaining({ projectId: "p2", title: "LiveUpdate" })]);
      });

      ws.close();
      await vi.waitFor(() => {
        expect(closedIds).toHaveLength(1);
        expect(laneHub.subscriptionCount).toBe(0);
      });

      expect({ presenceParses, subscribeParses, ignoredReplyKinds }).toEqual({
        presenceParses: 1,
        subscribeParses: 1,
        ignoredReplyKinds: ["pong"],
      });
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("delivers >1.5 MB shape/delta frames symmetrically over ChunkedWebSocket with ?chunked=1", async () => {
    const store = new MemoryKvStore();
    const bigTitle = `${"a".repeat(800_000)}|${"é".repeat(500_000)}`;
    await store.set("projects", { projectId: "p-big", title: bigTitle, updatedAtMs: 1 });
    cleanups.push(() => store.close());

    const { port } = await startPlaneServer({
      store,
      maxPayload: 32 * 1024 * 1024,
    });

    const ws = new ChunkedWebSocket(`ws://127.0.0.1:${port}/kernel?chunked=1`);
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()));

    const received: string[] = [];
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        received.push(event.data);
      }
    });

    ws.send(encodeShapeSubscribe({ kind: "shape/subscribe", subscriptionId: "sub-big", lane: "projects", params: {} }));
    await vi.waitFor(() => {
      const delta = received
        .map((msg) => decodePlaneFrame(msg))
        .find((frame): frame is ShapeDeltaFrame => frame?.kind === "shape/delta");
      expect(delta?.upserts[0]?.title).toBe(bigTitle);
    });
  });

  it("coalesces rapid PresenceRoom updates at 50ms with 0ms leading edge and immediate flush on clear/close", () => {
    vi.useFakeTimers();
    try {
      const hub = new ReactiveAwareness();
      const room = new PresenceRoom(hub, PRESENCE_COALESCE_MS);
      const peer = createFakePlaneSocket();
      room.join(peer.socket);

      const updates = () =>
        peer.sent
          .map((text) => decodePlaneFrame(text))
          .filter((frame) => frame?.kind === "presence/update");

      // 1. Leading edge: first token broadcasts immediately with 0ms latency.
      hub.setLocalStateField("role:expectation:live", { text: "H", thought: "" });
      expect(updates()).toHaveLength(1);
      expect(updates()[0]?.entries[0]?.[1]).toEqual({ "role:expectation:live": { text: "H", thought: "" } });

      // 2. Rapid deltas within 50ms coalesce into a single trailing broadcast.
      vi.advanceTimersByTime(10);
      hub.setLocalStateField("role:expectation:live", { text: "He", thought: "" });
      vi.advanceTimersByTime(10);
      hub.setLocalStateField("role:expectation:live", { text: "Hel", thought: "" });
      vi.advanceTimersByTime(10);
      hub.setLocalStateField("role:expectation:live", { text: "Hello", thought: "" });
      expect(updates()).toHaveLength(1);

      vi.advanceTimersByTime(PRESENCE_COALESCE_MS - 30);
      expect(updates()).toHaveLength(2);
      expect(updates()[1]?.entries[0]?.[1]).toEqual({ "role:expectation:live": { text: "Hello", thought: "" } });

      // 3. Idle cooldown expires without redundant broadcasts; next update is leading-edge again.
      vi.advanceTimersByTime(PRESENCE_COALESCE_MS);
      expect(updates()).toHaveLength(2);

      hub.setLocalStateField("role:expectation:live", { text: "Next", thought: "" });
      expect(updates()).toHaveLength(3);

      // 4. Clearing a key during active cooldown flushes immediately (0ms).
      vi.advanceTimersByTime(5);
      hub.setLocalStateField("role:expectation:live", { text: "Next...", thought: "" });
      expect(updates()).toHaveLength(3);
      hub.clearLane("role:expectation:live");
      expect(updates()).toHaveLength(4);
      expect(updates()[3]?.entries[0]?.[1]).toEqual({});

      // 5. Setting a key to null during active cooldown also flushes immediately.
      hub.setLocalStateField("shell-tails", { out: "ls" });
      expect(updates()).toHaveLength(5);
      vi.advanceTimersByTime(5);
      hub.setLocalStateField("shell-tails", { out: "ls -la" });
      expect(updates()).toHaveLength(5);
      hub.setLocalStateField("shell-tails", null);
      expect(updates()).toHaveLength(6);
      expect(updates()[5]?.entries[0]?.[1]).toEqual({ "shell-tails": null });

      // 6. room.close() flushes pending coalesced deltas before closing sockets.
      hub.setLocalStateField("role:expectation:live", { text: "A", thought: "" });
      expect(updates()).toHaveLength(7);
      vi.advanceTimersByTime(5);
      hub.setLocalStateField("role:expectation:live", { text: "AB", thought: "" });
      expect(updates()).toHaveLength(7);

      room.close(1000, "done");
      expect(updates()).toHaveLength(8);
      expect(updates()[7]?.entries[0]?.[1]).toEqual({
        "shell-tails": null,
        "role:expectation:live": { text: "AB", thought: "" },
      });
      expect(peer.closed).toEqual([{ code: 1000, reason: "done" }]);

      hub.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
