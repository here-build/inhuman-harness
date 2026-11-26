import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { createUnixSocketFetch } from "@inhuman.tools/rpc-core/node";
import { WebSocket } from "ws";

import { createHarnessClient, type HarnessClient, type HarnessClientOptions } from "./client.js";
import { HarnessClosedError } from "./errors.js";
import { harnessUpgradePath, type HarnessTarget } from "./transport.js";
import type { WebSocketLike } from "./websocket.js";

export interface UnixHarnessClientOptions {
  /** Absolute path of the daemon socket, `<root>/daemon.sock`. */
  readonly socketPath: string;
  /** Optional explicit bearer token; defaults to reading `<root>/daemon.token`. */
  readonly token?: string;
  /** Synthetic HTTP base URL or path prefix (defaults to `"http://localhost"`). */
  readonly baseUrl?: string | URL;
  readonly headers?: HarnessClientOptions["headers"];
  readonly interceptors?: HarnessClientOptions["interceptors"];
}

export interface UnixSocketOptions {
  /** Absolute path of the daemon socket, `<root>/daemon.sock`. */
  readonly socketPath: string;
  readonly target: HarnessTarget;
  /** Optional explicit bearer token; defaults to reading `<root>/daemon.token`. */
  readonly token?: string;
  /** Append `chunked=1` so the daemon chunks outbound WebSocket frames. */
  readonly chunked?: boolean;
}

const WS_OPEN = 1;

function readDaemonToken(socketPath: string): string | undefined {
  try {
    const raw = readFileSync(join(dirname(socketPath), "daemon.token"), "utf8").trim();
    return raw === "" ? undefined : raw;
  } catch {
    return undefined;
  }
}

/**
 * Create an HTTP oRPC v2 harness client speaking to the daemon over its UNIX domain socket.
 */
export function createUnixHarnessClient(options: UnixHarnessClientOptions): HarnessClient {
  const token = options.token ?? readDaemonToken(options.socketPath);
  return createHarnessClient({
    baseUrl: options.baseUrl ?? "http://localhost",
    ...(token === undefined ? {} : { token }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.interceptors === undefined ? {} : { interceptors: options.interceptors }),
    fetch: createUnixSocketFetch(options.socketPath, token),
  });
}

/**
 * Open a pure plane WebSocket (`ws+unix://`) to the daemon's unix socket from Node,
 * using the `ws` package (an optional peer dependency, loaded only from this entry point).
 */
export function connectUnixWebSocket(options: UnixSocketOptions): Promise<WebSocketLike> {
  const token = options.token ?? readDaemonToken(options.socketPath);
  const basePath = harnessUpgradePath(options.target);
  const upgradePath = options.chunked === true ? `${basePath}${basePath.includes("?") ? "&" : "?"}chunked=1` : basePath;
  const url = `ws+unix://${options.socketPath}:${upgradePath}`;
  const socket =
    token !== undefined && token !== ""
      ? new WebSocket(url, { headers: { authorization: `Bearer ${token}` } })
      : new WebSocket(url);

  return new Promise<WebSocketLike>((resolve, reject) => {
    if (socket.readyState === WS_OPEN) {
      resolve(socket as unknown as WebSocketLike);
      return;
    }
    const cleanup = (): void => {
      socket.off("open", onOpen);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onOpen = (): void => {
      cleanup();
      resolve(socket as unknown as WebSocketLike);
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(new HarnessClosedError("websocket failed to open", { cause: err }));
    };
    const onClose = (): void => {
      cleanup();
      reject(new HarnessClosedError("websocket closed before it opened"));
    };
    socket.once("open", onOpen);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}
