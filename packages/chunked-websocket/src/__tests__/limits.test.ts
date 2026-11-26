import { describe, expect, it, vi } from "vitest";

import { ChunkedDOTransport } from "../ChunkedDOTransport.js";
import {
  CHUNK_MAX_SIZE,
  createBatchId,
  handleChunked,
  isBatchSentinel,
  parseBatchMarker,
  RESET_SENTINEL,
} from "../protocol.js";

describe("chunked-websocket protocol hardening", () => {
  it("generates unique non-empty batch IDs", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 10_000; i++) {
      const id = createBatchId();
      expect(id.length).toBeGreaterThanOrEqual(10);
      ids.add(id);
    }
    expect(ids.size).toBe(10_000);
  });

  it("delivers plain text starting with y-pk-batch when no # follows", () => {
    const got: Array<ArrayBuffer | string> = [];
    const handler = handleChunked((d) => got.push(d));
    const line = "y-pk-batch without hash is user prose";
    expect(isBatchSentinel(line)).toBe(false);
    handler({ data: line });
    expect(got).toEqual([line]);
  });

  it("rejects malformed markers and out-of-bounds batch declarations", () => {
    expect(() => parseBatchMarker("y-pk-batch#{bad")).toThrow(/malformed/);
    expect(() => parseBatchMarker("y-pk-batch#null")).toThrow(/invalid batch marker/);
    expect(() =>
      parseBatchMarker(`y-pk-batch#${JSON.stringify({ id: "", type: "start", size: 10, count: 1 })}`),
    ).toThrow(/invalid batch marker id/);
    expect(() =>
      parseBatchMarker(`y-pk-batch#${JSON.stringify({ id: "a", type: "start", size: 10_000, count: 1 })}`, 5000, 10),
    ).toThrow(/invalid batch size/);
    expect(() =>
      parseBatchMarker(`y-pk-batch#${JSON.stringify({ id: "a", type: "start", size: 100, count: 20 })}`, 5000, 10),
    ).toThrow(/invalid batch count/);
    expect(() =>
      parseBatchMarker(
        `y-pk-batch#${JSON.stringify({ id: "a", type: "start", size: CHUNK_MAX_SIZE * 2 + 1, count: 2 })}`,
        CHUNK_MAX_SIZE * 10,
        10,
      ),
    ).toThrow(/exceeds chunk count capacity/);
  });

  it("rejects mid-batch chunk overflow before waiting for end", () => {
    const errors: Error[] = [];
    const got: Array<ArrayBuffer | string> = [];
    const handler = handleChunked((d) => got.push(d), {
      maxBatchBytes: 200,
      maxBatchChunks: 4,
      onError: (e) => errors.push(e),
    });

    handler({ data: `y-pk-batch#${JSON.stringify({ id: "b1", type: "start", size: 5, count: 1 })}` });
    handler({ data: new Uint8Array(6).buffer });
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/exceed declared batch bounds/);
    expect(got).toEqual([]);
  });

  it("rejects invalid UTF-8 bytes in text batches when fatal decoding fails", () => {
    const handler = handleChunked(() => {});
    handler({
      data: `y-pk-batch#${JSON.stringify({ id: "u1", type: "start", size: 2, count: 1, kind: "text" })}`,
    });
    handler({ data: new Uint8Array([0xff, 0xfe]).buffer });
    expect(() =>
      handler({
        data: `y-pk-batch#${JSON.stringify({ id: "u1", type: "end", size: 2, count: 1, kind: "text" })}`,
      }),
    ).toThrow(/invalid UTF-8/);
  });

  it("expires stalled batches and stale drain state after batchTtlMs", () => {
    let clock = 1_000;
    const errors: Error[] = [];
    const got: Array<ArrayBuffer | string> = [];
    const handler = handleChunked((d) => got.push(d), {
      batchTtlMs: 5_000,
      now: () => clock,
      onError: (e) => errors.push(e),
    });

    // Stalled batch times out cleanly when new unchunked message arrives after TTL.
    handler({
      data: `y-pk-batch#${JSON.stringify({ id: "t1", type: "start", size: 10, count: 2 })}`,
    });
    handler({ data: new Uint8Array([1, 2]).buffer });
    clock += 5_001;
    handler({ data: new Uint8Array([9, 8]).buffer });
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/timed out/);
    expect(got).toHaveLength(1);
    expect(new Uint8Array(got[0] as ArrayBuffer)).toEqual(new Uint8Array([9, 8]));

    // Orphan RESET_SENTINEL clears draining after TTL so unchunked binary is not stuck forever.
    handler({
      data: `y-pk-batch#${JSON.stringify({ id: "t2", type: "start", size: 10, count: 2 })}`,
    });
    handler({ data: RESET_SENTINEL });
    handler({ data: new Uint8Array([7]).buffer }); // dropped during drain
    expect(got).toHaveLength(1);
    clock += 5_001;
    handler({ data: new Uint8Array([3, 4]).buffer }); // delivered after TTL
    expect(got).toHaveLength(2);
    expect(new Uint8Array(got[1] as ArrayBuffer)).toEqual(new Uint8Array([3, 4]));
  });

  it("enforces shared in-flight byte budget lazily only when chunks arrive and releases on detach", () => {
    const errors: Array<{ ws: object; err: Error }> = [];
    const received: Array<ArrayBuffer | string> = [];
    const transport = new ChunkedDOTransport<{ readyState: number; send: (d: unknown) => void }>(
      (_ws, data) => received.push(data),
      {
        maxBatchBytes: 100,
        maxBatchChunks: 4,
        maxInFlightBytes: 100,
        onProtocolError: (ws, err) => errors.push({ ws, err }),
      },
    );

    const makeWs = () => ({ readyState: 1, send: vi.fn() });
    const ws1 = makeWs();
    const ws2 = makeWs();
    const ws3 = makeWs();

    // Bare start markers do NOT consume budget until chunks arrive.
    transport.onRawMessage(ws3, `y-pk-batch#${JSON.stringify({ id: "idle", type: "start", size: 90, count: 2 })}`);
    transport.onRawMessage(ws1, `y-pk-batch#${JSON.stringify({ id: "s1", type: "start", size: 80, count: 2 })}`);
    transport.onRawMessage(ws1, new Uint8Array(40).buffer); // reserves 80 bytes
    expect(errors).toHaveLength(0);

    // Second concurrent multi-chunk batch pushing over 100 bytes fails when first chunk arrives.
    transport.onRawMessage(ws2, `y-pk-batch#${JSON.stringify({ id: "s2", type: "start", size: 30, count: 2 })}`);
    transport.onRawMessage(ws2, new Uint8Array(15).buffer);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.err.message).toMatch(/budget exceeded/);

    // Detaching ws1 releases its 80-byte reservation.
    transport.detach(ws1);
    transport.onRawMessage(ws3, new Uint8Array(45).buffer);
    transport.onRawMessage(ws3, new Uint8Array(45).buffer);
    transport.onRawMessage(ws3, `y-pk-batch#${JSON.stringify({ id: "idle", type: "end", size: 90, count: 2 })}`);
    expect(received).toHaveLength(1);
    expect((received[0] as ArrayBuffer).byteLength).toBe(90);
  });

  it("does not throw dispatchReset when wrapped socket is already closing or closed", () => {
    const closingWs = {
      readyState: 2,
      send: vi.fn(() => {
        throw new Error("socket closing");
      }),
      close: vi.fn(),
    };
    const transport = new ChunkedDOTransport(() => {});
    transport.onRawMessage(closingWs as any, "hello");
    expect(closingWs.send).not.toHaveBeenCalled();
  });
});
