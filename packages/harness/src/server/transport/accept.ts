import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import type { WebSocketServer } from "ws";

import { type PlaneSocket, type PlaneTextConsumer, wrapWebSocket } from "./plane.js";

export type AcceptOptions = {
  readonly remote?: boolean;
  readonly client?: boolean;
};

export type PlaneAttachFn = (
  plane: PlaneSocket,
  connectionId: string,
) => PlaneTextConsumer | ((text: string) => boolean) | void;

function wantsChunkedOutbound(requestUrl: string | undefined): boolean {
  if (!requestUrl) return false;
  try {
    return new URL(requestUrl, "http://localhost").searchParams.get("chunked") === "1";
  } catch {
    return false;
  }
}

/**
 * Pure WebSocket upgrade handler for Electric LiveShape lanes, presence, and keepalives.
 * Zero RPC dispatch runs on WebSocket sockets — all commands go over HTTP oRPC v2.
 */
export function acceptPlane(
  socket: Duplex,
  request: IncomingMessage,
  head: Buffer,
  wss: WebSocketServer,
  attach: PlaneAttachFn,
  onClose?: (connectionId: string) => void,
): void {
  if (socket.destroyed) return;
  const chunkOutbound = wantsChunkedOutbound(request.url);
  wss.handleUpgrade(request, socket, head, (ws) => {
    const plane = wrapWebSocket(ws, { chunkOutbound });
    const connectionId = randomUUID();
    const consumePlane = attach(plane, connectionId);
    const consumePlaneRecord =
      consumePlane !== undefined && "consumeRecord" in consumePlane ? consumePlane.consumeRecord : undefined;
    plane.onClose(() => {
      onClose?.(connectionId);
    });
    plane.onText((text) => {
      if (text === " ping") {
        plane.sendText(" pong");
        return;
      }
      if (text === " pong") {
        return;
      }
      const trimmed = text.trim();
      if (trimmed.length === 0) return;
      if (trimmed[0] === "{") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return;
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
        const record = parsed as Record<string, unknown>;
        if (typeof record.kind === "string") {
          if (consumePlaneRecord !== undefined) {
            consumePlaneRecord(record);
          } else {
            consumePlane?.(text);
          }
          return;
        }
        if (consumePlaneRecord === undefined) {
          consumePlane?.(text);
        }
        return;
      }
      if (consumePlaneRecord === undefined) {
        consumePlane?.(text);
      }
    });
  });
}
