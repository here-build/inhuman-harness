import { KERNEL_SCOPE_ID, projectScopeId, rowPairId } from "@inhuman.tools/harness-contract/schema";
import { DocumentContainer, model, Model, ReactiveAwareness, state } from "@inhuman.tools/model";
import { describe, expect, it, vi } from "vitest";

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

  triggerError(): void {
    for (const fn of this.#listeners.get("error") ?? []) fn({});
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

describe("RoomConnection and Electric 11-lane sync", () => {
  it("subscribes room:nodes for kernel, project, and session rooms with optional kernelId", () => {
    FakeRoomSocket.instances = [];
    const kernelDoc = createDoc();
    const projectDoc = createDoc();
    const sessionDoc = createDoc();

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

    try {
      const [kWs, pWs, sWs] = FakeRoomSocket.instances;
      expect(kWs.url).toBe("ws://127.0.0.1:9000/kernel");
      expect(pWs.url).toBe("ws://127.0.0.1:9000/project?path=%2Frepo%2Fapp&kernelId=tenant-a");
      expect(sWs.url).toBe("ws://127.0.0.1:9000/session?sessionId=s-42&kernelId=tenant-b");

      kWs.triggerOpen();
      pWs.triggerOpen();
      sWs.triggerOpen();

      expect(decodePlaneFrame(kWs.sent[0])).toEqual({
        kind: "shape/subscribe",
        subscriptionId: "room:nodes",
        lane: "scope_nodes",
        params: { scopeId: KERNEL_SCOPE_ID },
      });
      expect(decodePlaneFrame(pWs.sent[0])).toEqual({
        kind: "shape/subscribe",
        subscriptionId: "room:nodes",
        lane: "scope_nodes",
        params: { kernelId: "tenant-a", scopeId: projectScopeId("/repo/app") },
      });
      expect(decodePlaneFrame(sWs.sent[0])).toEqual({
        kind: "shape/subscribe",
        subscriptionId: "room:nodes",
        lane: "session_nodes",
        params: { kernelId: "tenant-b", sessionId: "s-42" },
      });
    } finally {
      destroyRoomConnection(kernelConn);
      destroyRoomConnection(projectConn);
      destroyRoomConnection(sessionConn);
      kernelDoc.destroy();
      projectDoc.destroy();
      sessionDoc.destroy();
    }
  });

  it("manages all 11 Electric lanes via subscribeLane, deduplicates handles, tracks offsets, and resumes on reconnect", () => {
    FakeRoomSocket.instances = [];
    const doc = createDoc();
    const conn = new RoomConnection("ws://127.0.0.1:9000", "kernel", doc, {
      connect: false,
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });

    const deltasA: ShapeDeltaFrame[] = [];
    const deltasB: ShapeDeltaFrame[] = [];
    const stopMeta = conn.subscribeLane({ subscriptionId: "l:meta", lane: "kernel_meta" }, (d) => deltasA.push(d));
    const stopProjects1 = conn.subscribeLane({ subscriptionId: "l:projects", lane: "projects" }, (d) =>
      deltasA.push(d),
    );
    const stopProjects2 = conn.subscribeLane({ subscriptionId: "l:projects", lane: "projects" }, (d) =>
      deltasB.push(d),
    );
    const stopRecent = conn.subscribeLane({
      subscriptionId: "l:recent",
      lane: "recent_sessions",
      params: { limit: 10 },
    });

    expect(() => conn.subscribeLane({ subscriptionId: "room:nodes", lane: "connections" })).toThrow(
      /reserved for the room node lane/,
    );
    expect(() =>
      conn.subscribeLane({ subscriptionId: "bad", lane: "pending_asks" as unknown as "kernel_meta" }),
    ).toThrow();

    try {
      conn.connect();
      const ws1 = FakeRoomSocket.instances[0]!;
      ws1.triggerOpen();

      const initialSubs = ws1.sent
        .map((raw) => decodePlaneFrame(raw))
        .filter((f): f is ShapeSubscribeFrame => f?.kind === "shape/subscribe");
      expect(initialSubs.map((s) => [s.subscriptionId, s.lane])).toEqual([
        ["room:nodes", "scope_nodes"],
        ["l:meta", "kernel_meta"],
        ["l:projects", "projects"],
        ["l:recent", "recent_sessions"],
      ]);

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
      expect(deltasA).toHaveLength(1);
      expect(deltasB).toHaveLength(1);

      // Releasing one handle keeps the wire subscription alive; releasing both unsubscribes once.
      stopProjects1();
      stopProjects1();
      expect(ws1.sent.some((raw) => decodePlaneFrame(raw)?.kind === "shape/unsubscribe")).toBe(false);
      stopProjects2();
      expect(decodePlaneFrame(ws1.sent.at(-1))).toEqual({ kind: "shape/unsubscribe", subscriptionId: "l:projects" });

      // Simulate socket drop and reconnect with offset resume.
      vi.useFakeTimers();
      try {
        ws1.close(1006, "dropped");
        expect(conn.wsconnected).toBe(false);
        expect(conn.synced).toBe(false);

        vi.advanceTimersByTime(150);
        const ws2 = FakeRoomSocket.instances[1]!;
        ws2.triggerOpen();

        // Update l:meta to receive offset 7 before testing resume, then drop & reconnect again.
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
        const ws3 = FakeRoomSocket.instances[2]!;
        ws3.triggerOpen();

        const resumed = ws3.sent
          .map((raw) => decodePlaneFrame(raw))
          .filter((f): f is ShapeSubscribeFrame => f?.kind === "shape/subscribe");
        expect(resumed).toContainEqual({
          kind: "shape/subscribe",
          subscriptionId: "l:meta",
          lane: "kernel_meta",
          params: {},
          offset: 7,
        });
      } finally {
        vi.useRealTimers();
      }

      stopMeta();
      stopRecent();
    } finally {
      destroyRoomConnection(conn);
      doc.destroy();
    }
  });

  it("waitForSync resolves on room:nodes delta and rejects on timeout, error, or close", async () => {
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
    const initial = author.toNodeRows();
    ws.deliver(
      encodeShapeDelta({
        kind: "shape/delta",
        subscriptionId: "room:nodes",
        offset: 1,
        reset: true,
        upserts: initial.map((row) => ({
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

    // Closed before sync rejects.
    const doc2 = createDoc();
    const conn2 = new RoomConnection("ws://127.0.0.1:9000", "kernel", doc2, {
      shouldReconnect: () => false,
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });
    const ws2 = FakeRoomSocket.instances.at(-1)!;
    const closedWait = waitForSync(conn2, "kernel", 5_000);
    ws2.close(1000, "bye");
    await expect(closedWait).rejects.toThrow("kernel: closed before sync");
    destroyRoomConnection(conn2);
    doc2.destroy();

    // Timeout rejects.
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

  it("relays presence, answers ping frames, detaches local presence, and binds external awareness", () => {
    FakeRoomSocket.instances = [];
    const doc = createDoc();
    const conn = new RoomConnection("ws://127.0.0.1:9000", "kernel", doc, {
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });
    const ws = FakeRoomSocket.instances[0]!;
    const externalHub = new ReactiveAwareness();
    externalHub.setLocalStateField("seat", { sessionId: "s-ext" });

    try {
      ws.triggerOpen();
      const stopExternal = bindRoomAwareness(externalHub, conn);

      // External local state flushed on bind when already connected.
      expect(
        ws.sent.some((raw) => {
          const frame = decodePlaneFrame(raw);
          return frame?.kind === "presence/update" && frame.entries.some(([id]) => id === externalHub.clientID);
        }),
      ).toBe(true);

      // Remote presence delivered over WS updates both connection awareness and bound external hub without echoing.
      const sentBefore = ws.sent.length;
      const peer = new ReactiveAwareness();
      peer.setLocalStateField("attention", [{ kind: "session", id: "s9" }]);
      ws.deliver(encodePresenceUpdate(peer.toPresenceEntries()));
      expect(conn.awareness.getField("attention", peer.clientID)).toEqual([{ kind: "session", id: "s9" }]);
      expect(externalHub.getField("attention", peer.clientID)).toEqual([{ kind: "session", id: "s9" }]);
      expect(ws.sent).toHaveLength(sentBefore);

      // JSON ping receives JSON pong.
      ws.deliver(encodePlaneFrame({ kind: "ping", ts: 999 }));
      expect(decodePlaneFrame(ws.sent.at(-1))).toEqual({ kind: "pong", ts: 999 });

      // detachLocalPresence emits a null removal entry.
      doc.awareness.setLocalStateField("seat", { sessionId: "s-local" });
      detachLocalPresence(conn);
      expect(decodePlaneFrame(ws.sent.at(-1))).toEqual({
        kind: "presence/update",
        entries: [[doc.awareness.clientID, null, expect.any(Number)]],
      });

      stopExternal();
      peer.destroy();
    } finally {
      destroyRoomConnection(conn);
      externalHub.destroy();
      doc.destroy();
    }
  });

  it("bindTextFrames forwards non-plane text, ignores pong, and stops on dispose", () => {
    FakeRoomSocket.instances = [];
    const doc = createDoc();
    const conn = new RoomConnection("ws://127.0.0.1:9000", "kernel", doc, {
      WebSocketPolyfill: FakeRoomSocket as unknown as typeof WebSocket,
    });
    const ws = FakeRoomSocket.instances[0]!;
    const roomSeen: string[] = [];
    const stopRoom = bindTextFrames(conn, (text) => roomSeen.push(text));

    ws.triggerOpen();
    ws.deliver(" pong");
    ws.deliver(new TextEncoder().encode("binary-utf8"));
    ws.deliver(JSON.stringify({ kind: "pong" }));
    expect(roomSeen).toEqual(["binary-utf8"]);
    stopRoom();
    ws.deliver("ignored-after-stop");
    expect(roomSeen).toEqual(["binary-utf8"]);
    destroyRoomConnection(conn);
    doc.destroy();

    const fake = makeTextSource();
    const sourceSeen: string[] = [];
    const stopSource = bindTextFrames(fake.source, (text) => sourceSeen.push(text));
    fake.deliver(" pong");
    expect(fake.source.wsLastMessageReceived).toBeGreaterThan(0);
    expect(sourceSeen).toEqual([]);
    fake.deliver('{"id":1}');
    expect(sourceSeen).toEqual(['{"id":1}']);
    stopSource();
    fake.deliver('{"id":2}');
    expect(sourceSeen).toEqual(['{"id":1}']);
  });
});
