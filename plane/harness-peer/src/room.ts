/**
 * Room lifecycle helpers over a {@link RoomConnection}. No `node:`, no `ws`.
 */
import { RoomConnection } from "./provider.js";

export function detachLocalPresence(connection: RoomConnection): void {
  connection.awareness.setLocalState(null);
}

export function destroyRoomConnection(connection: RoomConnection): void {
  connection.destroy();
}

function extractWsErrorDetail(event: unknown): string {
  if (event instanceof Error) return event.message;
  if (event != null && typeof event === "object") {
    if ("error" in event && event.error instanceof Error) return event.error.message;
    if ("message" in event && typeof event.message === "string") return event.message;
  }
  return "";
}

export function waitForSync(connection: RoomConnection, room: string, timeoutMs?: number): Promise<void> {
  if (connection.synced) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error): void => {
      if (timer !== undefined) clearTimeout(timer);
      connection.off("sync", onSync);
      connection.off("closed", onClosed);
      connection.off("connection-error", onError);
      if (error === undefined) resolve();
      else reject(error);
    };
    if (timeoutMs != null && timeoutMs > 0) {
      timer = setTimeout(() => {
        const ws = connection.ws;
        finish(
          new Error(
            `${room}: sync timeout connected=${String(connection.wsconnected)} state=${String(ws?.readyState ?? "none")}`,
          ),
        );
      }, timeoutMs);
    }
    const onSync = (state: boolean): void => {
      if (state) finish();
    };
    const onClosed = (): void => finish(new Error(`${room}: closed before sync`));
    const onError = (event?: unknown): void => {
      const detail = extractWsErrorDetail(event);
      if (/\b401\b/.test(detail)) {
        finish(new Error(`${room}: unauthorized (HTTP 401; check daemon.token)`));
        return;
      }
      finish(new Error(detail !== "" ? `${room}: websocket error (${detail})` : `${room}: websocket error`));
    };
    connection.on("sync", onSync);
    connection.on("closed", onClosed);
    connection.on("connection-error", onError);
  });
}

export type TextFrameSource = {
  ws: {
    readonly readyState: number;
    send(text: string): void;
    addEventListener(type: "message", fn: (event: { data: unknown }) => void): void;
  } | null;
  wsLastMessageReceived: number;
  on(event: string, fn: (...args: any[]) => void): void;
  off?(event: string, fn: (...args: any[]) => void): void;
};

export function bindTextFrames(
  connection: RoomConnection | TextFrameSource,
  onText: (text: string) => void,
): () => void {
  if (connection instanceof RoomConnection) {
    const handler = (text: string): void => {
      onText(text);
    };
    connection.on("text", handler);
    return () => connection.off("text", handler);
  }

  let stopped = false;
  let bound: unknown = null;
  const listen = (): void => {
    if (stopped) return;
    const ws = connection.ws;
    if (ws == null || ws === bound) return;
    bound = ws;
    ws.addEventListener("message", (event) => {
      if (stopped || typeof event.data !== "string") return;
      connection.wsLastMessageReceived = Date.now();
      if (event.data === " pong") return;
      onText(event.data);
    });
  };
  listen();
  const onStatus = (event: { status: string }): void => {
    if (event.status === "connected") listen();
  };
  connection.on("status", onStatus);
  return () => {
    stopped = true;
    connection.off?.("status", onStatus);
  };
}

export {
  type LaneSubscribeRequest,
  type OptionalParamsLane,
  type RoomConnectionOptions,
  RoomConnection,
} from "./provider.js";
