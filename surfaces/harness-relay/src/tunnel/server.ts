/**
 * Server half of the reverse tunnel, adapted from here.build/inhuman/saas/reverse-tunnel/src/server.ts
 * (the owner relicenses it MIT). It is no longer a Durable Object of its own: MachineDO owns the
 * control socket and hands this class the frames. Calls live in memory only; the runtime does not
 * hibernate a DO with a request in flight.
 */
import { decodeChunk, decodeNodeFrame, encodeServerFrame, type CallId } from "./protocol.js";

/** Request headers worth sending to the machine. Everything else (cookies, x-relay-*, cf-*) stays here. */
const FORWARD = new Set([
  "accept",
  "accept-language",
  "cache-control",
  "content-type",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "range",
  "user-agent",
]);
/** Response headers the machine must not set on our origin. */
const DROP = new Set(["set-cookie", "set-cookie2", "connection", "keep-alive", "transfer-encoding", "upgrade"]);
const NULL_BODY = new Set([101, 204, 205, 304]);

/** No head within this long: the machine is wedged, not slow. */
export const HEAD_TIMEOUT_MS = 30_000;
/** High-water mark for the response body ReadableStream before backpressure queues chunks. */
const STREAM_HIGH_WATER_MARK_BYTES = 1024 * 1024;
/** Hard cap on queued response body bytes per in-flight call to protect 128 MiB DO isolates. */
const MAX_BUFFERED_STREAM_BYTES = 8 * 1024 * 1024;
/** 32,766 = 3 * 10,922: under 32 KiB for apply(), exact multiple of 3 so btoa() emits no mid-stream '=' padding. */
const BASE64_CHUNK_BYTES = 32_766;

interface Pending {
  stream: ReadableStream<Uint8Array>;
  controller: ReadableStreamDefaultController<Uint8Array>;
  resolveHead(res: Response): void;
  rejectHead(err: Error): void;
  headSettled: boolean;
  isHead: boolean;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
  queue: Uint8Array[];
  queueHead: number;
  queuedBytes: number;
  ended: boolean;
}

function encodeBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const maybeToBase64 = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof maybeToBase64 === "function") {
    return maybeToBase64.call(bytes);
  }
  const maybeBuffer = (
    globalThis as {
      Buffer?: {
        from(
          arrayBuffer: ArrayBufferLike,
          byteOffset?: number,
          length?: number,
        ): { toString(encoding: "base64"): string };
      };
    }
  ).Buffer;
  if (typeof maybeBuffer?.from === "function") {
    return maybeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  if (bytes.byteLength <= BASE64_CHUNK_BYTES) {
    return btoa(String.fromCharCode.apply(null, bytes as unknown as number[]));
  }
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(i, Math.min(i + BASE64_CHUNK_BYTES, bytes.byteLength));
    parts.push(btoa(String.fromCharCode.apply(null, slice as unknown as number[])));
  }
  return parts.join("");
}

export class TunnelServer {
  private readonly pending = new Map<CallId, Pending>();
  private nextId = 1;

  /** `send` writes one text frame to the control socket and throws if it is gone. */
  constructor(private readonly send: (frame: string) => void) {}

  get inflight(): number {
    return this.pending.size;
  }

  /** Forward one HTTP request to the machine. `target` is the path after /m/<id>, with query. */
  async call(request: Request, target: string): Promise<Response> {
    if (request.signal.aborted) {
      return new Response("tunnel error: caller aborted", { status: 502 });
    }
    const method = request.method.toUpperCase();
    const isHead = method === "HEAD";
    let bodyBase64: string | undefined;
    if (method !== "GET" && !isHead && request.body !== null) {
      let buf: ArrayBuffer;
      try {
        buf = await request.arrayBuffer();
      } catch (error) {
        return new Response(`tunnel error: ${message(error)}`, { status: 502 });
      }
      // Signal may abort asynchronously while awaiting request.arrayBuffer() above.
      if ((request.signal as AbortSignal).aborted) {
        return new Response("tunnel error: caller aborted", { status: 502 });
      }
      if (buf.byteLength > 0) {
        bodyBase64 = encodeBase64(new Uint8Array(buf));
      }
    }

    const id = this.nextId++;
    if (this.nextId > 0xff_ff_ff_ff) this.nextId = 1;
    const headers: [string, string][] = [...request.headers].filter(([k]) => FORWARD.has(k.toLowerCase()));

    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          controller = c;
        },
        pull: () => this.drain(id),
        cancel: () => this.abort(id),
      },
      new ByteLengthQueuingStrategy({ highWaterMark: STREAM_HIGH_WATER_MARK_BYTES }),
    );
    const head = new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => this.abort(id, "machine did not answer"), HEAD_TIMEOUT_MS);
      this.pending.set(id, {
        stream,
        controller,
        resolveHead: resolve,
        rejectHead: reject,
        headSettled: false,
        isHead,
        timer,
        queue: [],
        queueHead: 0,
        queuedBytes: 0,
        ended: false,
      });
    });

    try {
      this.send(
        encodeServerFrame({
          t: "req",
          id,
          method,
          url: target,
          headers,
          ...(bodyBase64 === undefined ? {} : { bodyBase64 }),
        }),
      );
    } catch (error) {
      this.drop(id);
      return new Response(`tunnel send failed: ${message(error)}`, { status: 502 });
    }
    const onAbort = (): void => this.abort(id);
    request.signal.addEventListener("abort", onAbort, { once: true });
    const entry = this.pending.get(id);
    if (entry !== undefined) {
      entry.cleanupAbort = () => request.signal.removeEventListener("abort", onAbort);
    }
    try {
      return await head;
    } catch (error) {
      return new Response(`tunnel error: ${message(error)}`, { status: 502 });
    }
  }

  /** One text frame from the node. */
  onText(text: string): void {
    const frame = decodeNodeFrame(text);
    const p = this.pending.get(frame.id);
    if (p === undefined) return;
    switch (frame.t) {
      case "head": {
        if (p.headSettled) return;
        const headers = new Headers();
        for (const [k, v] of frame.headers) if (!DROP.has(k.toLowerCase())) headers.append(k, v);
        const bodyless = p.isHead || NULL_BODY.has(frame.status);
        let response: Response;
        try {
          response = new Response(bodyless ? null : p.stream, {
            status: frame.status,
            statusText: frame.statusText,
            headers,
          });
        } catch {
          // A status the Response constructor refuses (e.g. 1xx).
          this.fail(frame.id, new Error(`bad status ${frame.status}`));
          return;
        }
        p.headSettled = true;
        clearTimeout(p.timer);
        p.resolveHead(response);
        if (bodyless) this.finish(frame.id);
        break;
      }
      case "end":
        this.finish(frame.id);
        break;
      case "err":
        this.fail(frame.id, new Error(frame.message));
        break;
    }
  }

  /** One binary body chunk from the node. */
  onBinary(buf: ArrayBuffer): void {
    if (buf.byteLength < 4) return;
    const { id, bytes } = decodeChunk(buf);
    const p = this.pending.get(id);
    if (p === undefined || p.ended) return;
    if (p.queueHead === p.queue.length && (p.controller.desiredSize === null || p.controller.desiredSize > 0)) {
      try {
        p.controller.enqueue(bytes);
      } catch {
        // Stream already closed or cancelled.
      }
      return;
    }
    if (p.queuedBytes + bytes.byteLength > MAX_BUFFERED_STREAM_BYTES) {
      this.fail(id, new Error("response stream backpressure limit exceeded"));
      try {
        this.send(encodeServerFrame({ t: "cancel", id }));
      } catch {
        // Socket gone; the node cleans up on its own close.
      }
      return;
    }
    p.queue.push(bytes);
    p.queuedBytes += bytes.byteLength;
  }

  /** The control socket dropped: every call riding it fails. */
  failAll(reason: string): void {
    for (const [id, p] of this.pending) {
      if (!p.ended) this.fail(id, new Error(reason));
    }
  }

  private drain(id: CallId): void {
    const p = this.pending.get(id);
    if (p === undefined) return;
    while (p.queueHead < p.queue.length && (p.controller.desiredSize === null || p.controller.desiredSize > 0)) {
      const chunk = p.queue[p.queueHead++]!;
      p.queuedBytes -= chunk.byteLength;
      try {
        p.controller.enqueue(chunk);
      } catch {
        // Stream already closed or cancelled.
        this.drop(id);
        return;
      }
    }
    if (p.queueHead >= p.queue.length) {
      p.queue.length = 0;
      p.queueHead = 0;
      p.queuedBytes = 0;
      if (p.ended) {
        this.drop(id);
        try {
          p.controller.close();
        } catch {
          // Already closed.
        }
      }
    } else if (p.queueHead >= 64 && p.queueHead * 2 >= p.queue.length) {
      p.queue = p.queue.slice(p.queueHead);
      p.queueHead = 0;
    }
  }

  private finish(id: CallId): void {
    const p = this.pending.get(id);
    if (p === undefined) return;
    if (p.queueHead < p.queue.length) {
      p.ended = true;
      clearTimeout(p.timer);
      p.cleanupAbort?.();
      p.cleanupAbort = undefined;
      this.drain(id);
      return;
    }
    this.drop(id);
    try {
      p.controller.close();
    } catch {
      // Already closed.
    }
  }

  private fail(id: CallId, err: Error): void {
    const p = this.pending.get(id);
    if (p === undefined) return;
    this.drop(id);
    if (!p.headSettled) {
      p.headSettled = true;
      p.rejectHead(err);
      return;
    }
    try {
      p.controller.error(err);
    } catch {
      // Already closed.
    }
  }

  /** The caller went away (or the node stalled): tell the node, forget the call. */
  private abort(id: CallId, why = "caller aborted"): void {
    const p = this.pending.get(id);
    if (p === undefined) return;
    this.drop(id);
    if (!p.headSettled) {
      p.headSettled = true;
      p.rejectHead(new Error(why));
    }
    try {
      this.send(encodeServerFrame({ t: "cancel", id }));
    } catch {
      // Socket gone; the node cleans up on its own close.
    }
  }

  private drop(id: CallId): void {
    const p = this.pending.get(id);
    if (p !== undefined) {
      clearTimeout(p.timer);
      p.cleanupAbort?.();
      p.queue.length = 0;
      p.queueHead = 0;
      p.queuedBytes = 0;
    }
    this.pending.delete(id);
  }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
