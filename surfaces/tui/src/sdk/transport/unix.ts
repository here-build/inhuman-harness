import type { IncomingMessage } from "node:http";

import { destroyRoomConnection, detachLocalPresence, RoomConnection, waitForSync } from "@inhuman.tools/harness-peer";
import type { DocumentContainer } from "@inhuman.tools/model";
import { WebSocket } from "ws";

import { readDaemonTokenForSocket } from "@inhuman.tools/harness-commons/paths";

/** Valid room targets for WebSocket upgrades. Session creation is HTTP oRPC `runtime.sessions.create`. */
export type UnixRoomName = "kernel" | "project" | "session";

/** Typed pure-WS plane upgrade target matching server `classifyPublicUpgrade`. */
export type HarnessTarget =
  | { readonly host: "kernel" }
  | { readonly host: "project"; readonly path: string }
  | { readonly host: "session"; readonly sessionId: string; readonly path?: string };

/** Build the WebSocket upgrade path (with query) for a target, e.g. `/session?sessionId=s1`. */
export function harnessUpgradePath(target: HarnessTarget): string {
  switch (target.host) {
    case "kernel":
      return "/kernel";
    case "project": {
      const query = new URLSearchParams();
      query.set("path", target.path);
      return `/project?${query.toString()}`;
    }
    case "session": {
      const query = new URLSearchParams();
      query.set("sessionId", target.sessionId);
      if (target.path !== undefined && target.path !== "") {
        query.set("path", target.path);
      }
      return `/session?${query.toString()}`;
    }
  }
}

/** HTTP upgrade refused this room (sessionId-only unknown is 404). */
export class RoomNotFound extends Error {
  readonly status: number;
  constructor(room: string, status: number) {
    super(`${room}: not found`);
    this.name = "RoomNotFound";
    this.status = status;
  }
}

/** Build a WebSocket constructor for `ws+unix://` that injects the daemon bearer token and status hook (#03). */
export function authorizedUnixWebSocket(socketPath: string, onHttpStatus?: (status: number) => void, token?: string) {
  return function UnixWebSocket(url: string, protocols?: string | string[]) {
    const resolvedToken = token ?? readDaemonTokenForSocket(socketPath);
    const wsOptions =
      resolvedToken !== undefined && resolvedToken !== ""
        ? { headers: { authorization: `Bearer ${resolvedToken}` } }
        : undefined;
    const socket =
      protocols !== undefined
        ? new WebSocket(url, protocols, wsOptions)
        : wsOptions !== undefined
          ? new WebSocket(url, wsOptions)
          : new WebSocket(url);
    if (onHttpStatus !== undefined) {
      socket.on("unexpected-response", (_req: IncomingMessage, res: IncomingMessage) => {
        onHttpStatus(res.statusCode ?? 0);
        res.resume();
        socket.terminate();
      });
    }
    return socket;
  };
}

export type OpenUnixRoomOptions = {
  /** Default true. Restore / probe must be false so a 404 does not retry. */
  readonly reconnect?: boolean;
  /** Caps `waitForSync` (or WS open when `subscribeRoomNodes: false`). Unset + reconnect has no cap; unset + no reconnect is 60s. */
  readonly syncTimeoutMs?: number;
  /** Optional explicit bearer token; defaults to reading `<root>/daemon.token`. */
  readonly token?: string;
  /** Default true. False skips subscribing to room node lanes while keeping awareness and explicit lanes live. */
  readonly subscribeRoomNodes?: boolean;
};

function waitForConnected(connection: RoomConnection, room: string, timeoutMs?: number): Promise<void> {
  if (connection.wsconnected) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      connection.off("status", onStatus);
      connection.off("closed", onClosed);
    };
    const onStatus = (event: { readonly status: string }): void => {
      if (settled || event.status !== "connected") return;
      settled = true;
      cleanup();
      resolve();
    };
    const onClosed = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${room}: connection closed before connecting`));
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`${room}: connect timeout`));
      }, timeoutMs);
    }
    connection.on("status", onStatus);
    connection.on("closed", onClosed);
  });
}

function validateUnixRoomTarget(room: UnixRoomName, params: Record<string, string>): void {
  switch (room) {
    case "kernel":
      return;
    case "project": {
      const path = Object.hasOwn(params, "path") ? params.path.trim() : "";
      if (path === "") {
        throw new Error("openUnixRoom(project): path is required");
      }
      return;
    }
    case "session": {
      const sessionId = Object.hasOwn(params, "sessionId") ? params.sessionId.trim() : "";
      if (sessionId === "") {
        throw new Error("openUnixRoom(session): sessionId is required");
      }
      return;
    }
    default: {
      const exhaustive: never = room;
      throw new Error(`openUnixRoom: unsupported room target "${String(exhaustive)}"`);
    }
  }
}

/**
 * One pure Electric LiveShape + presence room over `ws+unix://`.
 * Caller owns the doc; spawning the daemon and creating sessions via HTTP oRPC happen before this dial.
 */
export async function openUnixRoom(
  socketPath: string,
  room: UnixRoomName,
  params: Record<string, string>,
  doc: DocumentContainer<any, any>,
  options?: OpenUnixRoomOptions,
): Promise<RoomConnection> {
  validateUnixRoomTarget(room, params);
  let httpStatus = 0;
  const reconnect = options?.reconnect !== false;
  let rejectEarly: (error: Error) => void = () => undefined;
  const earlyReject = new Promise<never>((_resolve, reject) => {
    rejectEarly = reject;
  });
  const subscribeRoomNodes = options?.subscribeRoomNodes !== false;
  const connection = new RoomConnection(`ws+unix://${socketPath}:`, room, doc, {
    WebSocketPolyfill: authorizedUnixWebSocket(
      socketPath,
      (status) => {
        httpStatus = status;
        if (status === 404) rejectEarly(new RoomNotFound(room, status));
        else if (status === 401) rejectEarly(new Error(`${room}: unauthorized (HTTP 401; check daemon.token)`));
      },
      options?.token,
    ) as unknown as typeof globalThis.WebSocket,
    params,
    shouldReconnect: reconnect ? undefined : () => false,
    ...(options?.subscribeRoomNodes === undefined ? {} : { subscribeRoomNodes: options.subscribeRoomNodes }),
  });
  detachLocalPresence(connection);
  if (subscribeRoomNodes ? connection.synced : connection.wsconnected) return connection;
  try {
    const syncTimeoutMs = options?.syncTimeoutMs ?? (reconnect ? undefined : 60_000);
    const readyPromise = subscribeRoomNodes
      ? waitForSync(connection, room, syncTimeoutMs)
      : waitForConnected(connection, room, syncTimeoutMs);
    await Promise.race([readyPromise, earlyReject]);
  } catch (error) {
    destroyRoomConnection(connection);
    if (httpStatus === 404 || error instanceof RoomNotFound) {
      throw error instanceof RoomNotFound ? error : new RoomNotFound(room, httpStatus);
    }
    if (httpStatus === 401) {
      throw new Error(`${room}: unauthorized (HTTP 401; check daemon.token)`);
    }
    throw error;
  }
  return connection;
}

export { detachLocalPresence } from "@inhuman.tools/harness-peer";
