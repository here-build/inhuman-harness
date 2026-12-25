import {
  handleChunked,
  isBatchSentinel,
  RESET_SENTINEL,
  sendChunked,
  type ChunkedMessageData,
} from "@inhuman.tools/chunked-websocket";
import type { PlaneWireFrame, PresenceEntryTuple, ShapeSubscribeFrame } from "@inhuman.tools/harness-contract/schema";
import {
  decodePlaneFrame,
  decodePlaneRecord,
  encodePlaneFrame,
  encodePresenceState,
  encodePresenceUpdate,
} from "@inhuman.tools/harness-peer";
import { ReactiveAwareness, type PresenceEntry } from "@inhuman.tools/model";
import type { ShapeSource } from "@inhuman.tools/scope-plane";
import { WebSocket, type RawData } from "ws";

export const PLANE_PING_MS = 10_000;
export const PRESENCE_COALESCE_MS = 50;
const OPEN = 1;
const REMOTE_PRESENCE_ORIGIN = { kind: "remote-presence" } as const;

export interface PlaneSocket {
  sendText(text: string): void;
  close(code: number, reason: string): void;
  onText(handler: (text: string) => void): void;
  onClose(handler: () => void): void;
}

export type Pingable = {
  readyState: number;
  ping(): void;
  on(event: "close", listener: () => void): unknown;
};

export function keepPlaneAlive(socket: Pingable, intervalMs = PLANE_PING_MS): void {
  const tick = (): void => {
    if (socket.readyState !== OPEN) return;
    try {
      socket.ping();
    } catch {
      // TOCTOU: socket can close between the OPEN check and ping.
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  socket.on("close", () => clearInterval(timer));
}

function rawDataToChunkInput(data: RawData, isBinary: boolean): ChunkedMessageData {
  if (!isBinary) {
    if (typeof data === "string") return data;
    if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
    return data instanceof ArrayBuffer ? Buffer.from(data).toString("utf8") : data.toString("utf8");
  }
  if (data instanceof ArrayBuffer) return data;
  return Array.isArray(data) ? Buffer.concat(data) : data;
}

export interface WrapWebSocketOptions {
  readonly chunkOutbound?: boolean;
}

export function wrapWebSocket(ws: WebSocket, options: WrapWebSocketOptions = {}): PlaneSocket {
  let closed = false;
  let chunkOutbound = options.chunkOutbound === true;
  const textListeners = new Set<(text: string) => void>();

  const sendRaw = (text: string): void => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    if (chunkOutbound) {
      sendChunked(text, ws);
      return;
    }
    ws.send(text);
  };

  const receiveChunked = handleChunked(
    (assembled) => {
      if (closed || typeof assembled !== "string") return;
      for (const listener of textListeners) listener(assembled);
    },
    {
      onError: () => {
        closed = true;
        try {
          ws.close(1009, "chunk protocol error");
        } catch {
          // Closing already.
        }
      },
    },
  );

  ws.on("message", (data, isBinary) => {
    if (closed) return;
    const chunkInput = rawDataToChunkInput(data, isBinary);
    if (typeof chunkInput === "string" && (chunkInput === RESET_SENTINEL || isBatchSentinel(chunkInput))) {
      chunkOutbound = true;
    }
    receiveChunked({ data: chunkInput });
  });

  ws.on("close", () => {
    closed = true;
    receiveChunked.dispose();
  });

  keepPlaneAlive({
    get readyState() {
      return closed ? 3 : ws.readyState;
    },
    ping: () => {
      ws.ping();
    },
    on: (event, listener) => {
      ws.on(event, listener);
    },
  });

  return {
    sendText: sendRaw,
    close: (code, reason) => {
      closed = true;
      receiveChunked.dispose();
      ws.close(code, reason);
    },
    onText: (handler) => {
      textListeners.add(handler);
    },
    onClose: (handler) => ws.on("close", handler),
  };
}

function hasClearedOrDeletedKey(
  prev: Record<string, unknown> | null | undefined,
  curr: Record<string, unknown> | null,
): boolean {
  if (curr === null) return true;
  if (prev != null) {
    for (const key of Object.keys(prev)) {
      if (!(key in curr)) return true;
      if (prev[key] !== null && curr[key] === null) return true;
    }
  }
  for (const [key, val] of Object.entries(curr)) {
    if (val === null && prev?.[key] !== null) return true;
  }
  return false;
}

export class PresenceRoom {
  readonly #hub: ReactiveAwareness;
  readonly #ownsHub: boolean;
  readonly #coalesceMs: number;
  readonly #sockets = new Set<PlaneSocket>();
  readonly #ownedClients = new Map<PlaneSocket, Set<number>>();
  readonly #pendingClients = new Set<number>();
  readonly #lastBroadcastStates = new Map<number, Record<string, unknown> | null>();
  #coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #stopForward: () => void;

  constructor(hub?: ReactiveAwareness, coalesceMs = PRESENCE_COALESCE_MS) {
    this.#ownsHub = hub === undefined;
    this.#hub = hub ?? new ReactiveAwareness();
    this.#coalesceMs = coalesceMs;
    const onLocalUpdate = (
      { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown,
    ): void => {
      if (origin === REMOTE_PRESENCE_ORIGIN) return;
      const changed = [...added, ...updated, ...removed];
      if (changed.length === 0 || this.#sockets.size === 0) return;

      if (this.#coalesceMs <= 0) {
        this.#broadcastClients(changed);
        return;
      }

      const isClearing = removed.length > 0 || this.#anyClientCleared(changed);

      if (isClearing) {
        for (const id of changed) this.#pendingClients.add(id);
        this.#clearCoalesceTimer();
        this.#flushPending();
        return;
      }

      if (this.#coalesceTimer === null) {
        // Leading edge: emit immediately with 0ms latency, then start cooldown window.
        this.#broadcastClients(changed);
        this.#armCoalesceTimer();
        return;
      }

      for (const id of changed) this.#pendingClients.add(id);
    };
    this.#hub.on("update", onLocalUpdate);
    this.#stopForward = () => {
      this.#hub.off("update", onLocalUpdate);
    };
  }

  #anyClientCleared(clients: readonly number[]): boolean {
    const states = this.#hub.getStates();
    for (const clientId of clients) {
      const prev = this.#lastBroadcastStates.get(clientId);
      const curr = states.get(clientId) ?? null;
      if (hasClearedOrDeletedKey(prev, curr)) return true;
    }
    return false;
  }

  #broadcastClients(clients: readonly number[]): void {
    if (clients.length === 0 || this.#sockets.size === 0) return;
    const entries = this.#hub.toPresenceEntries(clients);
    if (entries.length === 0) return;
    for (const [clientId, state] of entries) {
      if (state === null) {
        this.#lastBroadcastStates.delete(clientId);
      } else {
        this.#lastBroadcastStates.set(clientId, state);
      }
    }
    const frame = encodePresenceUpdate(entries);
    for (const peer of this.#sockets) {
      peer.sendText(frame);
    }
  }

  #flushPending(): void {
    if (this.#pendingClients.size === 0) return;
    const clients = [...this.#pendingClients];
    this.#pendingClients.clear();
    this.#broadcastClients(clients);
  }

  #armCoalesceTimer(): void {
    this.#clearCoalesceTimer();
    const timer = setTimeout(() => {
      this.#coalesceTimer = null;
      if (this.#pendingClients.size === 0 || this.#sockets.size === 0) {
        this.#pendingClients.clear();
        return;
      }
      this.#flushPending();
      this.#armCoalesceTimer();
    }, this.#coalesceMs);
    timer.unref?.();
    this.#coalesceTimer = timer;
  }

  #clearCoalesceTimer(): void {
    if (this.#coalesceTimer !== null) {
      clearTimeout(this.#coalesceTimer);
      this.#coalesceTimer = null;
    }
  }

  get hub(): ReactiveAwareness {
    return this.#hub;
  }

  get socketCount(): number {
    return this.#sockets.size;
  }

  join(socket: PlaneSocket): void {
    this.#sockets.add(socket);
    const owned = new Set<number>();
    this.#ownedClients.set(socket, owned);
    socket.onClose(() => {
      this.#sockets.delete(socket);
      this.#ownedClients.delete(socket);
      if (owned.size === 0) return;
      const removals: PresenceEntry[] = [];
      const states = this.#hub.getStates();
      for (const clientId of owned) {
        const meta = this.#hub.meta.get(clientId);
        if (!meta || !states.has(clientId)) continue;
        removals.push([clientId, null, meta.clock + 1]);
      }
      owned.clear();
      if (removals.length === 0) return;
      this.#hub.applyPresenceEntries(removals, REMOTE_PRESENCE_ORIGIN);
      if (this.#sockets.size === 0) return;
      const frame = encodePresenceUpdate(removals);
      for (const peer of this.#sockets) {
        peer.sendText(frame);
      }
    });
    const initial = this.#hub.toPresenceEntries();
    if (initial.length > 0) {
      socket.sendText(encodePresenceState(initial));
    }
  }

  replyState(socket: PlaneSocket): void {
    socket.sendText(encodePresenceState(this.#hub.toPresenceEntries()));
  }

  receiveUpdate(from: PlaneSocket, entries: readonly PresenceEntryTuple[]): void {
    if (entries.length === 0) return;
    const owned = this.#ownedClients.get(from);
    if (owned !== undefined) {
      for (const [clientId, state] of entries) {
        if (state === null) {
          owned.delete(clientId);
        } else {
          owned.add(clientId);
        }
      }
    }
    this.#hub.applyPresenceEntries(entries, REMOTE_PRESENCE_ORIGIN);
    const frame = encodePresenceUpdate(entries);
    for (const peer of this.#sockets) {
      if (peer !== from) {
        peer.sendText(frame);
      }
    }
  }

  broadcastText(text: string): void {
    for (const peer of this.#sockets) {
      peer.sendText(text);
    }
  }

  close(code = 1001, reason = "room closed"): void {
    this.#clearCoalesceTimer();
    this.#flushPending();
    this.#stopForward();
    this.#lastBroadcastStates.clear();
    const sockets = [...this.#sockets];
    this.#sockets.clear();
    this.#ownedClients.clear();
    for (const socket of sockets) {
      socket.close(code, reason);
    }
    if (this.#ownsHub) {
      this.#hub.destroy();
    }
  }
}

export interface AttachPlaneOptions {
  readonly socket: PlaneSocket;
  readonly connectionId: string;
  readonly laneHub?: ShapeSource;
  readonly room?: PresenceRoom;
  readonly authorizeSubscribe?: (frame: ShapeSubscribeFrame) => ShapeSubscribeFrame | null;
}

export type PlaneTextConsumer = ((text: string) => boolean) & {
  readonly consumeRecord?: (record: Record<string, unknown>) => boolean;
};

function dispatchPlaneFrame(options: AttachPlaneOptions, frame: PlaneWireFrame): boolean {
  const { socket, connectionId, laneHub, room, authorizeSubscribe } = options;
  switch (frame.kind) {
    case "ping":
      socket.sendText(encodePlaneFrame({ kind: "pong" }));
      return true;
    case "pong":
      return true;
    case "shape/subscribe": {
      const authorized = authorizeSubscribe !== undefined ? authorizeSubscribe(frame) : frame;
      if (authorized === null) {
        socket.close(1008, "forbidden kernel subscription");
        return false;
      }
      if (laneHub !== undefined) {
        laneHub.subscribe(
          authorized,
          (delta) => {
            socket.sendText(encodePlaneFrame(delta));
          },
          connectionId,
        );
      }
      return true;
    }
    case "shape/unsubscribe":
      laneHub?.unsubscribe(frame.subscriptionId, connectionId);
      return true;
    case "presence/query":
      if (room !== undefined) {
        room.replyState(socket);
      } else {
        socket.sendText(encodePresenceState([]));
      }
      return true;
    case "presence/update":
      room?.receiveUpdate(socket, frame.entries);
      return true;
    case "shape/delta":
    case "presence/state":
      return true;
  }
}

export function attachPlaneRecord(options: AttachPlaneOptions): (record: Record<string, unknown>) => boolean {
  const { socket, connectionId, laneHub, room } = options;
  room?.join(socket);
  socket.onClose(() => {
    laneHub?.unsubscribeClient(connectionId);
  });

  return (record: Record<string, unknown>): boolean => {
    const frame = decodePlaneRecord(record);
    if (frame === null) return false;
    return dispatchPlaneFrame(options, frame);
  };
}

export function attachPlane(options: AttachPlaneOptions): PlaneTextConsumer {
  const consumeRecord = attachPlaneRecord(options);
  const consumeText: PlaneTextConsumer = Object.assign(
    (text: string): boolean => {
      const frame = decodePlaneFrame(text);
      if (frame === null) return false;
      return dispatchPlaneFrame(options, frame);
    },
    { consumeRecord },
  );
  return consumeText;
}
