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
import { attachPlane, PresenceRoom, type PlaneSocket } from "../plane.js";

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
    for (const handler of closeHandlers) handler();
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

  it("attachPlane handles shape/subscribe, live shape/delta, unsubscribe, presence, ping/pong, and rejects WS-RPC frames", async () => {
    const store = new MemoryKvStore();
    await store.set("projects", { projectId: "p1", title: "Alpha", updatedAtMs: 10 });
    const laneHub = new CommitDiffShapeSource(store);
    const room = new PresenceRoom();
    cleanups.push(async () => {
      laneHub[Symbol.dispose]();
      room.close(1000, "done");
      await store.close();
    });

    const a = createFakePlaneSocket();
    const b = createFakePlaneSocket();
    const consumeA = attachPlane({ socket: a.socket, connectionId: "conn-a", laneHub, room });
    const consumeB = attachPlane({ socket: b.socket, connectionId: "conn-b", laneHub, room });
    a.socket.onText(consumeA);
    b.socket.onText(consumeB);

    // Zero WS-RPC or legacy frame acceptance.
    expect(consumeA("not-json")).toBe(false);
    expect(consumeA('{"i":"1","p":{"u":"/ping","b":{"json":{}}}}')).toBe(false);
    expect(consumeA('{"jsonrpc":"2.0","id":1,"method":"eval"}')).toBe(false);
    expect(consumeA('{"kind":"rpc/request","id":"1"}')).toBe(false);
    expect(consumeA.consumeRecord?.({ i: "1", p: { u: "/ping" } })).toBe(false);
    expect(a.sent).toEqual([]);

    // Ping/pong and presence query.
    a.deliver(encodePing(42));
    a.deliver(encodePresenceQuery());
    expect(a.sent.map((text) => decodePlaneFrame(text)?.kind)).toEqual(["pong", "presence/state"]);

    // Presence update relays to peer without echoing to sender.
    const peerAwareness = new ReactiveAwareness();
    peerAwareness.setLocalStateField("cursor", { line: 3 });
    const beforeA = a.sent.length;
    const beforeB = b.sent.length;
    a.deliver(encodePresenceUpdate(peerAwareness.toPresenceEntries()));
    peerAwareness.destroy();
    expect(a.sent.length).toBe(beforeA);
    expect(b.sent.length).toBe(beforeB + 1);
    expect(decodePlaneFrame(b.sent.at(-1))?.kind).toBe("presence/update");

    // Subscribe receives initial reset delta + incremental commit delta, then stops after unsubscribe.
    a.deliver(
      encodeShapeSubscribe({ kind: "shape/subscribe", subscriptionId: "sub-proj", lane: "projects", params: {} }),
    );
    await vi.waitFor(() => {
      const deltas = a.sent
        .map((text) => decodePlaneFrame(text))
        .filter((frame): frame is ShapeDeltaFrame => frame?.kind === "shape/delta");
      expect(deltas.length).toBeGreaterThanOrEqual(1);
    });

    const initialDelta = a.sent
      .map((text) => decodePlaneFrame(text))
      .find((frame): frame is ShapeDeltaFrame => frame?.kind === "shape/delta");
    expect(initialDelta).toMatchObject({
      kind: "shape/delta",
      subscriptionId: "sub-proj",
      reset: true,
      deletes: [],
      upserts: [expect.objectContaining({ projectId: "p1", title: "Alpha" })],
    });

    await store.set("projects", { projectId: "p2", title: "Beta", updatedAtMs: 20 });
    await vi.waitFor(() => {
      const deltas = a.sent
        .map((text) => decodePlaneFrame(text))
        .filter((frame): frame is ShapeDeltaFrame => frame?.kind === "shape/delta");
      expect(deltas).toHaveLength(2);
    });

    a.deliver(encodeShapeUnsubscribe("sub-proj"));
    expect(laneHub.hasSubscription("sub-proj", "conn-a")).toBe(false);
    await store.set("projects", { projectId: "p3", title: "Gamma", updatedAtMs: 30 });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const finalDeltas = a.sent
      .map((text) => decodePlaneFrame(text))
      .filter((frame): frame is ShapeDeltaFrame => frame?.kind === "shape/delta");
    expect(finalDeltas).toHaveLength(2);

    // authorizeSubscribe returning null closes the socket with 1008.
    const unauthorized = createFakePlaneSocket();
    const consumeUnauthorized = attachPlane({
      socket: unauthorized.socket,
      connectionId: "conn-denied",
      laneHub,
      authorizeSubscribe: () => null,
    });
    unauthorized.socket.onText(consumeUnauthorized);
    expect(
      consumeUnauthorized(
        encodeShapeSubscribe({ kind: "shape/subscribe", subscriptionId: "sub-denied", lane: "projects", params: {} }),
      ),
    ).toBe(false);
    expect(unauthorized.closed).toEqual([{ code: 1008, reason: "forbidden kernel subscription" }]);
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
      // Legacy text ping/pong keepalive.
      ws.send(" ping");
      await vi.waitFor(() => {
        expect(received).toContain(" pong");
      });

      // Single JSON.parse inside acceptPlane -> consumeRecord for presence/query.
      const beforePresence = parseSpy.mock.calls.length;
      ws.send(encodePresenceQuery());
      await vi.waitFor(() => {
        expect(received.some((msg) => msg.includes('"kind":"presence/state"'))).toBe(true);
      });
      expect(parseSpy.mock.calls.length - beforePresence).toBe(1);

      // WS-RPC & legacy frames produce zero replies and keep the connection open.
      const beforeIgnored = received.length;
      ws.send("not-json");
      ws.send('{"i":"1","p":{"u":"/ping","b":{"json":{}}}}');
      ws.send('{"jsonrpc":"2.0","id":1,"method":"eval"}');
      ws.send('{"kind":"eval","expr":"(+ 1 1)"}');
      ws.send(encodePing(99));
      await vi.waitFor(() => {
        expect(received.slice(beforeIgnored).some((msg) => msg.includes('"kind":"pong"'))).toBe(true);
      });
      expect(received.slice(beforeIgnored).map((msg) => decodePlaneFrame(msg)?.kind)).toEqual(["pong"]);

      // LiveShape subscribe + live update over WS.
      const beforeSubscribe = parseSpy.mock.calls.length;
      ws.send(encodeShapeSubscribe({ kind: "shape/subscribe", subscriptionId: "sub-1", lane: "projects", params: {} }));
      await vi.waitFor(() => {
        expect(received.some((msg) => msg.includes('"kind":"shape/delta"'))).toBe(true);
      });
      expect(parseSpy.mock.calls.length - beforeSubscribe).toBe(1);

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
      expect(delta).toBeDefined();
      expect(delta?.upserts[0]?.title).toBe(bigTitle);
    });
  });
});
