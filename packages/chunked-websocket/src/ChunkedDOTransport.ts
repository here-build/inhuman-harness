/**
 * Per-DO chunking transport — a callback-shaped convenience over
 * `ChunkedWebSocket`'s server-wrap mode.
 *
 * Cloudflare's DO Hibernation API delivers WebSocket frames to a DO
 * via `webSocketMessage(ws, msg)` callbacks, not via EventTarget
 * subscriptions. This class hides the per-WebSocket bookkeeping (lazy
 * wrapper creation, `feed(...)` dispatch, `'message'` listener wiring)
 * behind a two-method surface — `onRawMessage` and `send` — so the DO
 * can stay focused on application logic.
 *
 * If you'd rather drive the wrappers directly (one `ChunkedWebSocket`
 * per raw socket, EventTarget API), skip this class and instantiate
 * `new ChunkedWebSocket(rawWs)` per accepted WebSocket. The transport
 * just maintains the `Map<rawWs, ChunkedWebSocket>` for you.
 *
 * Usage:
 *
 *     // In your DO class:
 *     private readonly transport = new ChunkedDOTransport(
 *       (ws, data) => this.processAppMessage(ws, data),
 *     );
 *
 *     async webSocketMessage(ws: WebSocket, msg: ArrayBuffer | string) {
 *       this.transport.onRawMessage(ws, msg);
 *     }
 *
 *     async webSocketClose(ws: WebSocket) {
 *       this.transport.detach(ws);
 *     }
 *
 *     // To send (anywhere in the DO):
 *     this.transport.send(ws, anyArrayBuffer);
 */

import { ChunkedWebSocket, type RawWebSocketLike } from "./ChunkedWebSocket.js";
import type { ChunkedMessageData } from "./protocol.js";

type AppMessageHandler<W = WebSocket> = (ws: W, data: ArrayBuffer | string) => void;

const DEFAULT_MAX_IN_FLIGHT_BYTES = 64 * 1024 * 1024;

export interface ChunkedDOTransportOptions<W = WebSocket> {
  readonly maxBatchBytes?: number;
  readonly maxBatchChunks?: number;
  readonly batchTtlMs?: number;
  readonly maxInFlightBytes?: number;
  readonly onProtocolError?: (ws: W, error: Error) => void;
}

export class ChunkedDOTransport<W = WebSocket> {
  // `Map` rather than `WeakMap` because explicit `detach(ws)` is the
  // documented lifecycle hook (called from `webSocketClose`); we don't
  // want entries lingering until GC, and we want lookups to be cheap
  // even after a hibernation/wake cycle.
  private readonly wrappers = new Map<W, ChunkedWebSocket>();
  private inFlightBytes = 0;

  constructor(
    private readonly onAppMessage: AppMessageHandler<W>,
    private readonly options: ChunkedDOTransportOptions<W> = {},
  ) {}

  /**
   * Pass every raw WebSocket frame through this. Returns nothing — the
   * `onAppMessage` callback (provided to the constructor) is invoked
   * once per fully-reassembled message.
   */
  onRawMessage(ws: W, msg: ChunkedMessageData): void {
    this.wrap(ws).feed(msg);
  }

  /**
   * Send an application message (binary or string) over `ws`. Messages
   * above `CHUNK_MAX_SIZE` bytes are split automatically; smaller ones pass
   * through `ws.send()` directly.
   */
  send(ws: W, data: ArrayBufferLike | ArrayBufferView | string): void {
    this.wrap(ws).send(data);
  }

  /**
   * Drop chunking state for `ws`. Call from `webSocketClose` /
   * `webSocketError` so the per-WS wrapper closure and any reserved
   * batch budget can be freed immediately.
   */
  detach(ws: W): void {
    const existing = this.wrappers.get(ws);
    if (!existing) return;
    existing.dispose();
    this.wrappers.delete(ws);
  }

  private reserveBytes(bytes: number): (() => void) | null {
    const budget = this.options.maxInFlightBytes ?? DEFAULT_MAX_IN_FLIGHT_BYTES;
    if (this.inFlightBytes + bytes > budget) return null;
    this.inFlightBytes += bytes;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightBytes = Math.max(0, this.inFlightBytes - bytes);
    };
  }

  private wrap(ws: W): ChunkedWebSocket {
    let wrapper = this.wrappers.get(ws);
    if (!wrapper) {
      wrapper = new ChunkedWebSocket(ws as RawWebSocketLike, {
        maxBatchBytes: this.options.maxBatchBytes,
        maxBatchChunks: this.options.maxBatchChunks,
        batchTtlMs: this.options.batchTtlMs,
        reserveBytes: (bytes) => this.reserveBytes(bytes),
        ...(this.options.onProtocolError !== undefined
          ? { onError: (error: Error) => this.options.onProtocolError!(ws, error) }
          : {}),
      });
      // Bridge EventTarget → callback. Single shared callback target
      // for every reassembled message on this socket.
      wrapper.addEventListener("message", (e) => {
        // e is MessageEvent<ArrayBuffer | string> thanks to ChunkedWebSocketEventMap
        this.onAppMessage(ws, e.data);
      });
      this.wrappers.set(ws, wrapper);

      // Dispatch a reset marker so the peer drops any in-flight batch state
      // after DO wake / wrapper recreation.
      wrapper.dispatchReset();
    }
    return wrapper;
  }
}
