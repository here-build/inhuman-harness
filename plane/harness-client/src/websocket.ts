import { ChunkedWebSocket, handleChunked, sendChunked } from "@inhuman.tools/chunked-websocket";

import { HarnessClosedError } from "./errors.js";
import type { Transport } from "./transport.js";

/**
 * The slice of the WHATWG `WebSocket` the transport uses. Browsers, React
 * Native, Node's global `WebSocket` and the `ws` package all satisfy it.
 */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType?: string;
  send(data: string): void;
  close(): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { readonly reason?: string }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: "open", listener: () => void): void;
}

const OPEN = 1;

/** Wrap an already open plane socket. Transparently handles chunked `y-pk-batch#` frames and `y-pk-reset`. */
export function webSocketTransport(socket: WebSocketLike): Transport {
  const messages = new Set<(text: string) => void>();
  const closes = new Set<(cause?: Error) => void>();
  let ended = false;
  const isChunked = socket instanceof ChunkedWebSocket;

  if (!isChunked && "binaryType" in socket) {
    try {
      socket.binaryType = "arraybuffer";
    } catch {
      // Some WebSocketLike implementations expose binaryType read-only.
    }
  }

  let receiveChunked: ReturnType<typeof handleChunked> | undefined;
  const end = (cause?: Error): void => {
    if (ended) return;
    ended = true;
    receiveChunked?.dispose();
    if (isChunked) socket.dispose();
    const pendingCloses = [...closes];
    messages.clear();
    closes.clear();
    for (const listener of pendingCloses) listener(cause);
  };

  if (isChunked) {
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      for (const listener of messages) listener(event.data);
    });
  } else {
    receiveChunked = handleChunked(
      (assembled) => {
        if (typeof assembled !== "string") return;
        for (const listener of messages) listener(assembled);
      },
      {
        onError: (err) => {
          end(err);
          try {
            socket.close();
          } catch {
            // Closing already.
          }
        },
      },
    );
    socket.addEventListener("message", (event) => {
      const { data } = event;
      if (typeof data === "string" || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        receiveChunked!({ data });
      }
    });
  }

  socket.addEventListener("close", (event) => {
    end(event.reason === undefined || event.reason === "" ? undefined : new Error(event.reason));
  });
  socket.addEventListener("error", () => {
    end(new Error("websocket error"));
  });
  return {
    send(text) {
      if (ended || socket.readyState !== OPEN) throw new HarnessClosedError("websocket is not open");
      if (isChunked) socket.send(text);
      else sendChunked(text, socket);
    },
    onMessage(listener) {
      messages.add(listener);
      return () => messages.delete(listener);
    },
    onClose(listener) {
      closes.add(listener);
      return () => closes.delete(listener);
    },
    close() {
      socket.close();
      end();
    },
  };
}

/** Resolve once an open plane socket is ready, reject if it fails to open. */
export function whenOpen(socket: WebSocketLike): Promise<Transport> {
  return new Promise<Transport>((resolve, reject) => {
    if (socket.readyState === OPEN) {
      resolve(webSocketTransport(socket));
      return;
    }
    const removable = socket as { removeEventListener?: (type: string, listener: () => void) => void };
    const cleanup = (): void => {
      removable.removeEventListener?.("open", onOpen);
      removable.removeEventListener?.("error", onError);
      removable.removeEventListener?.("close", onClose);
    };
    const onOpen = (): void => {
      cleanup();
      resolve(webSocketTransport(socket));
    };
    const onError = (): void => {
      cleanup();
      reject(new HarnessClosedError("websocket failed to open"));
    };
    const onClose = (): void => {
      cleanup();
      reject(new HarnessClosedError("websocket closed before it opened"));
    };
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
  });
}

function withChunkedParam(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.pathname.startsWith("/m/") || parsed.pathname.startsWith("/d/") || parsed.searchParams.has("chunked")) {
      return url;
    }
    parsed.searchParams.set("chunked", "1");
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * Connect to a pure plane WebSocket endpoint wrapped in chunked framing (browser, React Native, Node 22+).
 * `url` is the full upgrade URL, see `harnessUpgradeUrl`.
 */
export function connectWebSocket(url: string): Promise<Transport> {
  return whenOpen(new ChunkedWebSocket(withChunkedParam(url)) as unknown as WebSocketLike);
}
