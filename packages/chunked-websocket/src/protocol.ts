/**
 * Wire-format primitives for transparent WebSocket message chunking.
 *
 * Application protocols (Yjs binary, JSON-RPC text, anything else) emit
 * normal binary or text messages; this layer transparently splits anything above
 * `CHUNK_MAX_SIZE` into multiple frames and reassembles on the far side.
 * The protocol does not inspect message content — purely a transport
 * concern.
 *
 * Adapted from `partykit/y-partykit/src/chunking.ts` (MIT, © 2023
 * PartyKit, Inc. — see THIRD-PARTY-NOTICES.md).
 * Behaviour preserved verbatim; protocol (sentinel string + JSON markers)
 * is compatible with partykit's for binary messages. The `kind` field in
 * batch markers is an addition; a marker without it means binary.
 *
 * Wire format:
 *   - Messages ≤ `CHUNK_MAX_SIZE` are sent unchunked (passthrough).
 *   - Larger messages are framed as:
 *       1. text frame: `y-pk-batch#{"id","type":"start","size","count","kind"}`
 *       2. N binary frames, each ≤ CHUNK_MAX_SIZE
 *       3. text frame: `y-pk-batch#{"id","type":"end","size","count","kind"}`
 *   - Receivers buffer between start/end markers and pass the reassembled
 *     message to the original receive handler. Mismatched id/size/count
 *     throws.
 *   - `kind` is "binary" (the reassembled buffer is delivered as is) or
 *     "text" (the chunks are UTF-8 bytes of a string; `size` counts
 *     bytes and the result is decoded back to a string). Absent means
 *     "binary".
 *
 * Text frames that are neither a batch marker nor the reset marker are
 * application messages and are delivered as strings.
 */

function invariant(cond: unknown, msg?: string): asserts cond {
  if (!cond) throw new Error(msg);
}

// Workerd's per-WebSocket-frame size limit is ~1 MiB. PartyKit uses
// 1_000_000 bytes; we match for protocol compatibility. Picking lower
// reduces per-large-message overhead trivially; picking higher will
// crash workerd with a 1009 protocol error.
export const CHUNK_MAX_SIZE = 1_000_000;
/** Default upper bound for a single reassembled chunked batch (32 MiB). */
export const DEFAULT_MAX_BATCH_BYTES = 32 * 1024 * 1024;
/** Default upper bound on chunks in a single batch. */
export const DEFAULT_MAX_BATCH_CHUNKS = 128;
/** Default timeout before an incomplete batch or drain state is cleared (30s). */
export const DEFAULT_BATCH_TTL_MS = 30_000;

const BATCH_SENTINEL = "y-pk-batch";
const BATCH_PREFIX = `${BATCH_SENTINEL}#`;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });

let nextBatchSeq = 0;

/** Monotonic + random batch id (unique without floating-point `.toString(36).slice(10)` collisions). */
export function createBatchId(): string {
  nextBatchSeq = (nextBatchSeq + 1) >>> 0;
  const suffix =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.floor(Math.random() * 0x1_0000_0000)
          .toString(16)
          .padStart(8, "0");
  return `${nextBatchSeq.toString(36)}-${suffix}`;
}

/**
 * Reset marker — text frame the server dispatches when it observes a
 * WebSocket it has no in-memory state for (fresh accept OR post-
 * hibernation wake). Tells the receiver to discard any in-flight batch
 * state and enter DRAIN mode: silently drop binary frames until the
 * next start marker arrives.
 *
 * Asymmetric in practice: server → client. Browser-side state is tied
 * to the WebSocket lifecycle (close = wrapper GC'd) so clients don't
 * need to notify the server. Mechanism is symmetric though — either
 * side could send it.
 */
export const RESET_SENTINEL = "y-pk-reset";

export type BatchKind = "text" | "binary";

interface BatchMarker {
  id: string;
  type: "start" | "end";
  size: number;
  count: number;
  /** Absent means "binary" (markers from older senders). */
  kind?: BatchKind;
}

/**
 * Minimal `WebSocket.send` shape. Both workerd's and the browser's
 * `WebSocket` are assignable to this. Typed loosely so callers don't
 * need to cast — the receiver only ever passes `Uint8Array` (binary
 * frame, payload), `ArrayBuffer`, or `string` (sentinel marker).
 */
export interface SendCapableSocket {
  send(data: any): void;
}

/** Minimal incoming-message shape — `{ data }`, where data is binary or string. */
export type ChunkedMessageData = ArrayBufferLike | ArrayBufferView | string;
export interface ChunkedMessageEvent {
  data: ChunkedMessageData;
}

export interface HandleChunkedOptions {
  readonly maxBatchBytes?: number;
  readonly maxBatchChunks?: number;
  readonly batchTtlMs?: number;
  readonly onError?: (error: Error) => void;
  /** Reserves `bytes` in a shared transport budget, returning a release callback or `null` if full. */
  readonly reserveBytes?: (bytes: number) => (() => void) | null;
  readonly now?: () => number;
}

let warnedAboutLargeMessage = false;

/**
 * Sends a binary or text message, splitting into chunks if it exceeds
 * `CHUNK_MAX_SIZE` bytes (UTF-8 for text). Small messages pass through
 * without extra copies; short strings go out as plain text frames.
 */
export function sendChunked(data: ArrayBufferLike | ArrayBufferView | string, ws: SendCapableSocket): void {
  let kind: BatchKind = "binary";
  let sourceView: Uint8Array;

  if (typeof data === "string") {
    // UTF-8 takes at most 3 bytes per UTF-16 code unit.
    if (data.length * 3 <= CHUNK_MAX_SIZE) {
      ws.send(data);
      return;
    }
    const bytes = TEXT_ENCODER.encode(data);
    if (bytes.byteLength <= CHUNK_MAX_SIZE) {
      ws.send(data);
      return;
    }
    kind = "text";
    sourceView = bytes;
  } else if (ArrayBuffer.isView(data)) {
    sourceView = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } else {
    sourceView = new Uint8Array(data);
  }

  if (sourceView.byteLength <= CHUNK_MAX_SIZE) {
    // Workerd's WebSocket.send rejects SharedArrayBuffer and views over it.
    if (sourceView.buffer instanceof ArrayBuffer) {
      ws.send(sourceView);
    } else {
      const copy = new Uint8Array(sourceView.byteLength);
      copy.set(sourceView);
      ws.send(copy);
    }
    return;
  }

  if (!warnedAboutLargeMessage) {
    console.warn(
      "[chunked-websocket]",
      `Message size exceeds ${CHUNK_MAX_SIZE / 1_000_000} MB — splitting into chunks.`,
      `Message size: ${(sourceView.byteLength / 1000 / 1000).toFixed(1)} MB`,
    );
    warnedAboutLargeMessage = true;
  }

  const id = createBatchId();
  const totalBytes = sourceView.byteLength;
  const chunks = Math.ceil(totalBytes / CHUNK_MAX_SIZE);

  ws.send(serializeBatchMarker({ id, type: "start", size: totalBytes, count: chunks, kind }));

  let sentSize = 0;
  let sentChunks = 0;
  for (let i = 0; i < chunks; i++) {
    const start = CHUNK_MAX_SIZE * i;
    const end = Math.min(CHUNK_MAX_SIZE * (i + 1), totalBytes);
    const chunkBuffer = sourceView.slice(start, end).buffer;
    ws.send(chunkBuffer);
    sentChunks += 1;
    sentSize += chunkBuffer.byteLength;
  }

  ws.send(serializeBatchMarker({ id, type: "end", size: sentSize, count: sentChunks, kind }));
}

/**
 * Handler returned by `handleChunked` — callable for each inbound frame,
 * with `reset()` (drops in-flight batch state and enters DRAIN mode when a batch
 * is active) and `dispose()` (releases any reserved buffer memory immediately).
 */
export type ChunkedReceiveHandler = ((event: ChunkedMessageEvent) => void) & {
  reset(): void;
  dispose(): void;
};

/**
 * Wraps a receive callback to handle chunked messages safely with bounded
 * single-copy reassembly, TTL expiry, and optional shared memory reservation.
 */
export function handleChunked(
  receive: (data: ArrayBuffer | string) => void,
  options: HandleChunkedOptions = {},
): ChunkedReceiveHandler {
  const maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
  const maxBatchChunks = options.maxBatchChunks ?? DEFAULT_MAX_BATCH_CHUNKS;
  const batchTtlMs = options.batchTtlMs ?? DEFAULT_BATCH_TTL_MS;
  const now = options.now ?? (() => Date.now());

  let start: BatchMarker | undefined;
  let buffer: Uint8Array<ArrayBuffer> | undefined;
  let singleChunk: ArrayBuffer | undefined;
  let written = 0;
  let chunkCount = 0;
  let releaseReservation: (() => void) | undefined;
  let draining = false;
  let startedAt = 0;

  const clearBatch = (): void => {
    const rel = releaseReservation;
    releaseReservation = undefined;
    start = undefined;
    buffer = undefined;
    singleChunk = undefined;
    written = 0;
    chunkCount = 0;
    rel?.();
  };

  const fail = (error: Error): void => {
    clearBatch();
    if (options.onError) {
      options.onError(error);
      return;
    }
    throw error;
  };

  const reset = () => {
    const hadBatch = start !== undefined;
    clearBatch();
    if (hadBatch) {
      draining = true;
      startedAt = now();
    }
  };

  const dispose = () => {
    clearBatch();
    draining = false;
    startedAt = 0;
  };

  const handler = (message: ChunkedMessageEvent) => {
    const { data } = message;
    const ts = now();

    if (start !== undefined && ts - startedAt > batchTtlMs) {
      draining = false;
      fail(new Error(`chunked-websocket: batch timed out after ${batchTtlMs}ms`));
    } else if (draining && ts - startedAt > batchTtlMs) {
      draining = false;
    }

    if (typeof data === "string") {
      if (data === RESET_SENTINEL) {
        reset();
        return;
      }
      if (!isBatchSentinel(data)) {
        receive(data); // plain text application message.
        return;
      }

      let marker: BatchMarker;
      try {
        marker = parseBatchMarker(data, maxBatchBytes, maxBatchChunks);
      } catch (error) {
        const wasInBatch = start !== undefined;
        let isStartMarker = false;
        try {
          const parsed = JSON.parse(data.slice(BATCH_PREFIX.length)) as { type?: unknown };
          isStartMarker = parsed?.type === "start";
        } catch {
          /* malformed JSON sentinel */
        }
        clearBatch();
        if (wasInBatch || isStartMarker) {
          draining = true;
          startedAt = ts;
        }
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      if (marker.type === "start") {
        // Lazily allocate payload memory only when real chunks arrive.
        clearBatch();
        start = marker;
        draining = false;
        startedAt = ts;
        return;
      }

      // marker.type === "end"
      if (draining) {
        draining = false;
        return;
      }
      if (!start) return; // orphan end — ignore.

      let assembled: ArrayBuffer | string;
      try {
        assertEquality(start.id, marker.id, "batch id");
        assertEquality(start.count, marker.count, "batch counts");
        assertEquality(start.size, marker.size, "batch size");
        assertEquality(marker.count, chunkCount, "received chunk count");
        assertEquality(marker.size, written, "received chunk size");

        const payloadBuffer = start.count === 1 ? singleChunk! : buffer!.buffer;
        if (start.kind === "text") {
          try {
            assembled = TEXT_DECODER_FATAL.decode(new Uint8Array(payloadBuffer));
          } catch {
            throw new Error("chunked-websocket: invalid UTF-8 in text batch");
          }
        } else {
          assembled = payloadBuffer;
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      clearBatch();
      receive(assembled);
      return;
    }

    // Binary frame.
    if (draining) return; // discard — the batch this belongs to is stale.
    if (start !== undefined) {
      const view = asUint8View(data);
      if (view.byteLength === 0 || view.byteLength > CHUNK_MAX_SIZE) {
        clearBatch();
        draining = true;
        startedAt = ts;
        fail(new Error(`chunked-websocket: chunk size ${view.byteLength} out of bounds`));
        return;
      }
      if (chunkCount + 1 > start.count || written + view.byteLength > start.size) {
        clearBatch();
        draining = true;
        startedAt = ts;
        fail(new Error("chunked-websocket: received chunks exceed declared batch bounds"));
        return;
      }
      if (start.count === 1) {
        singleChunk = toExactArrayBuffer(data);
        written = view.byteLength;
        chunkCount = 1;
        return;
      }
      if (buffer === undefined) {
        if (options.reserveBytes) {
          const declaredSize = start.size;
          const release = options.reserveBytes(declaredSize);
          if (release === null) {
            clearBatch();
            draining = true;
            startedAt = ts;
            fail(new Error(`chunked-websocket: in-flight batch memory budget exceeded (${declaredSize} bytes)`));
            return;
          }
          releaseReservation = release;
        }
        buffer = new Uint8Array(start.size);
      }
      buffer.set(view, written);
      written += view.byteLength;
      chunkCount += 1;
      return;
    }

    // Passthrough — unchunked message.
    receive(toExactArrayBuffer(data));
  };

  (handler as ChunkedReceiveHandler).reset = reset;
  (handler as ChunkedReceiveHandler).dispose = dispose;
  return handler as ChunkedReceiveHandler;
}

function asUint8View(data: Exclude<ChunkedMessageData, string>): Uint8Array {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

function toExactArrayBuffer(data: Exclude<ChunkedMessageData, string>): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data;
  if (
    ArrayBuffer.isView(data) &&
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    return data.buffer;
  }
  const view = asUint8View(data);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

function assertEquality(expected: unknown, actual: unknown, label: string): void {
  invariant(
    expected === actual,
    `chunked-websocket: mismatching ${label} — expected ${String(expected)}, got ${String(actual)}`,
  );
}

export function isBatchSentinel(msg: ChunkedMessageData): msg is string {
  return typeof msg === "string" && msg.startsWith(BATCH_PREFIX);
}

function serializeBatchMarker(batch: BatchMarker): string {
  return `${BATCH_PREFIX}${JSON.stringify(batch)}`;
}

export function parseBatchMarker(
  msg: string,
  maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
  maxBatchChunks = DEFAULT_MAX_BATCH_CHUNKS,
): BatchMarker {
  invariant(isBatchSentinel(msg), `chunked-websocket: unexpected batch marker — ${msg}`);
  let raw: unknown;
  try {
    raw = JSON.parse(msg.slice(BATCH_PREFIX.length));
  } catch {
    throw new Error("chunked-websocket: malformed batch marker JSON");
  }
  invariant(typeof raw === "object" && raw !== null && !Array.isArray(raw), "chunked-websocket: invalid batch marker");
  const candidate = raw as Record<string, unknown>;
  const { id, type, size, count, kind } = candidate;
  invariant(typeof id === "string" && id.length > 0 && id.length <= 64, "chunked-websocket: invalid batch marker id");
  invariant(type === "start" || type === "end", `chunked-websocket: unexpected batch type — ${String(type)}`);
  invariant(
    kind === undefined || kind === "binary" || kind === "text",
    `chunked-websocket: invalid batch kind — ${String(kind)}`,
  );
  invariant(
    typeof size === "number" && Number.isSafeInteger(size) && size >= 1 && size <= maxBatchBytes,
    `chunked-websocket: invalid batch size — ${String(size)}`,
  );
  invariant(
    typeof count === "number" && Number.isSafeInteger(count) && count >= 1 && count <= maxBatchChunks,
    `chunked-websocket: invalid batch count — ${String(count)}`,
  );
  invariant(size <= count * CHUNK_MAX_SIZE, "chunked-websocket: declared batch size exceeds chunk count capacity");
  return { id, type, size, count, ...(kind !== undefined ? { kind } : {}) };
}
