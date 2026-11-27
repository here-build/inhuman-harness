import { describe, expect, it } from "vitest";

import { BLOB_FAILURE_MS, createBlobCache, decodeBlobText, sessionBlobAssetUrl } from "../blobs.js";

const sha = (n: number): string => n.toString(16).padStart(64, "0");
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

function fakeLoader() {
  const calls: Array<{ readonly sessionId: string; readonly sha256: string }> = [];
  const waiting = new Map<string, { resolve: (value: Uint8Array | null) => void; reject: (error: Error) => void }>();
  const loadBlob = (sessionId: string, sha256: string): Promise<Uint8Array | null> => {
    calls.push({ sessionId, sha256 });
    return new Promise((resolve, reject) => {
      waiting.set(sha256, { resolve, reject });
    });
  };
  return {
    calls,
    loadBlob,
    answer(hash: string, bytes: Uint8Array | null) {
      waiting.get(hash)?.resolve(bytes);
      waiting.delete(hash);
    },
    refuse(hash: string, message = "unknown blob") {
      waiting.get(hash)?.reject(new Error(message));
      waiting.delete(hash);
    },
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("createBlobCache", () => {
  it("formats asset URLs, decodes UTF-8/BOM/binary, dedupes loads, fetches via HTTP, and enforces LRU/oversize markers", async () => {
    const bomText = `\uFEFFhéllo wörld 😀\n`;
    const decodedTable = {
      bom: decodeBlobText(utf8(bomText), "text/plain; charset=utf-8") === bomText,
      empty: decodeBlobText(new Uint8Array([]), "text/plain"),
      pngBytes: decodeBlobText(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255])),
      invalidUtf8: decodeBlobText(Uint8Array.from([0xff, 0xfe])),
      binaryMime: decodeBlobText(utf8("AAAA"), "image/png"),
      json: decodeBlobText(utf8('{"ok":true}'), "application/json"),
    };

    // Deduped loader + binary non-text marker.
    const port = fakeLoader();
    const arrived: string[] = [];
    const cache = createBlobCache({ sessionId: "s1", loadBlob: port.loadBlob }, (hash) => arrived.push(hash));
    const beforePeek = cache.peek(sha(1));
    cache.want(sha(1));
    cache.want(sha(1));
    cache.want(sha(1));
    const hasWhileInflight = cache.has(sha(1));
    port.answer(sha(1), utf8("export const a = 1;\n"));
    cache.want(sha(2));
    port.answer(sha(2), Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    await settle();
    cache.want(sha(1));
    cache.want(sha(2));

    // HTTP fetch mode with dynamic sessionId, auth headers, and per-want session override.
    const httpRequests: Array<{ url: string; method: string; auth: string | null }> = [];
    let activeSession: string | null = "sess-1";
    const httpArrived: string[] = [];
    const httpCache = createBlobCache(
      {
        baseUrl: "http://127.0.0.1:4100",
        sessionId: () => activeSession,
        headers: () => ({ authorization: "Bearer token-123" }),
        fetch: async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const headers = new Headers(init?.headers);
          httpRequests.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
          if (url.endsWith(sha(1))) {
            return new Response(utf8("from-http"), {
              status: 200,
              headers: { "content-type": "text/plain; charset=utf-8" },
            });
          }
          if (url.endsWith(sha(2))) {
            return new Response(Uint8Array.from([0x41, 0x41, 0x41, 0x41]), {
              status: 200,
              headers: { "content-type": "image/png" },
            });
          }
          return new Response(JSON.stringify({ error: "unknown blob" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        },
      },
      (hash) => httpArrived.push(hash),
    );
    httpCache.want(sha(1));
    httpCache.want(sha(2));
    await settle();
    activeSession = null;
    httpCache.want(sha(3));
    const reqsWhileSessionNull = httpRequests.length;
    httpCache.want(sha(3), "sess-override");
    await settle();

    // LRU eviction + oversized blob stored as marker without evicting small entries.
    const lruPort = fakeLoader();
    const lruArrived: string[] = [];
    const lru = createBlobCache({ sessionId: "s1", loadBlob: lruPort.loadBlob }, (h) => lruArrived.push(h), {
      maxChars: 10,
    });
    lru.want(sha(1));
    lruPort.answer(sha(1), utf8("aaaa"));
    lru.want(sha(2));
    lruPort.answer(sha(2), utf8("bbbb"));
    await settle();
    const touchOne = lru.peek(sha(1));
    lru.want(sha(3));
    lruPort.answer(sha(3), utf8("cccc"));
    await settle();
    const afterEvict = { one: lru.peek(sha(1)), two: lru.peek(sha(2)), three: lru.peek(sha(3)), size: lru.size };
    lru.want(sha(2));
    lruPort.answer(sha(2), utf8("x".repeat(11)));
    await settle();
    lru.want(sha(2));

    expect({
      assetUrls: [sessionBlobAssetUrl("sess/1", sha(1), "http://127.0.0.1:4321/"), sessionBlobAssetUrl("s1", sha(2))],
      decodedTable,
      dedupAndBinary: {
        beforePeek,
        hasWhileInflight,
        calls: port.calls,
        text: cache.peek(sha(1)),
        binaryPeek: cache.peek(sha(2)),
        binaryHas: cache.has(sha(2)),
        size: cache.size,
        arrived,
      },
      http: {
        requests: httpRequests,
        reqsWhileSessionNull,
        text: httpCache.peek(sha(1)),
        binaryPeek: httpCache.peek(sha(2)),
        binaryHas: httpCache.has(sha(2)),
        missingHas: httpCache.has(sha(3)),
        arrived: httpArrived,
      },
      lru: {
        touchOne,
        afterEvict,
        oversizePeek: lru.peek(sha(2)),
        oversizeHas: lru.has(sha(2)),
        keptThree: lru.peek(sha(3)),
        callHashes: lruPort.calls.map((c) => c.sha256),
      },
    }).toEqual({
      assetUrls: [
        `http://127.0.0.1:4321/assets/sessions/sess%2F1/blobs/${sha(1)}`,
        `/assets/sessions/s1/blobs/${sha(2)}`,
      ],
      decodedTable: { bom: true, empty: "", pngBytes: null, invalidUtf8: null, binaryMime: null, json: '{"ok":true}' },
      dedupAndBinary: {
        beforePeek: null,
        hasWhileInflight: false,
        calls: [
          { sessionId: "s1", sha256: sha(1) },
          { sessionId: "s1", sha256: sha(2) },
        ],
        text: "export const a = 1;\n",
        binaryPeek: null,
        binaryHas: true,
        size: 2,
        arrived: [sha(1), sha(2)],
      },
      http: {
        requests: [
          {
            url: `http://127.0.0.1:4100/assets/sessions/sess-1/blobs/${sha(1)}`,
            method: "GET",
            auth: "Bearer token-123",
          },
          {
            url: `http://127.0.0.1:4100/assets/sessions/sess-1/blobs/${sha(2)}`,
            method: "GET",
            auth: "Bearer token-123",
          },
          {
            url: `http://127.0.0.1:4100/assets/sessions/sess-override/blobs/${sha(3)}`,
            method: "GET",
            auth: "Bearer token-123",
          },
        ],
        reqsWhileSessionNull: 2,
        text: "from-http",
        binaryPeek: null,
        binaryHas: true,
        missingHas: false,
        arrived: [sha(1), sha(2)],
      },
      lru: {
        touchOne: "aaaa",
        afterEvict: { one: "aaaa", two: null, three: "cccc", size: 2 },
        oversizePeek: null,
        oversizeHas: true,
        keptThree: "cccc",
        callHashes: [sha(1), sha(2), sha(3), sha(2)],
      },
    });
  });

  it("handles failure TTL retries, invalid inputs, sync/hook throws, and clear() while letting in-flight fetches land", async () => {
    // Invalid hashes & blank sessionId are ignored.
    const blankPort = fakeLoader();
    const blankCache = createBlobCache({ sessionId: "   ", loadBlob: blankPort.loadBlob }, () => undefined);
    blankCache.want("abc");
    blankCache.want(sha(0xabc).toUpperCase());
    blankCache.want("");
    blankCache.want(sha(1));

    // Failure TTL backoff + recovery.
    const failPort = fakeLoader();
    const failArrived: string[] = [];
    let clock = 1_000;
    const failCache = createBlobCache({ sessionId: "s1", loadBlob: failPort.loadBlob }, (h) => failArrived.push(h), {
      now: () => clock,
    });
    failCache.want(sha(3));
    failPort.answer(sha(3), null);
    await settle();
    clock += BLOB_FAILURE_MS - 1;
    failCache.want(sha(3));
    const callsBeforeTtl = failPort.calls.length;
    clock += 1;
    failCache.want(sha(3));
    failPort.refuse(sha(3), "temporary error");
    await settle();
    clock += BLOB_FAILURE_MS;
    failCache.want(sha(3));
    failPort.answer(sha(3), utf8("recovered"));
    await settle();

    // Sync loader throw + arrival hook throw.
    const syncThrowCache = createBlobCache(
      {
        sessionId: "s1",
        loadBlob: () => {
          throw new Error("network unavailable");
        },
      },
      () => {
        throw new Error("must not arrive");
      },
    );
    syncThrowCache.want(sha(4));
    const hookPort = fakeLoader();
    const hookThrowCache = createBlobCache({ sessionId: "s1", loadBlob: hookPort.loadBlob }, () => {
      throw new Error("repaint failed");
    });
    hookThrowCache.want(sha(1));
    hookPort.answer(sha(1), utf8("kept"));
    await settle();

    // clear() drops cache, forgets failure TTL, and lets an in-flight fetch still land.
    const clearPort = fakeLoader();
    const clearArrived: string[] = [];
    const clearCache = createBlobCache({ sessionId: "s1", loadBlob: clearPort.loadBlob }, (h) => clearArrived.push(h));
    clearCache.want(sha(1));
    clearPort.answer(sha(1), utf8("held"));
    clearCache.want(sha(2));
    clearPort.refuse(sha(2));
    clearCache.want(sha(3));
    await settle();
    const sizeBeforeClear = clearCache.size;
    clearCache.clear();
    const afterClear = { size: clearCache.size, one: clearCache.peek(sha(1)) };
    clearCache.want(sha(2));
    clearCache.want(sha(3));
    clearPort.answer(sha(3), utf8("late"));
    await settle();

    expect({
      blankCalls: blankPort.calls,
      failureTtl: {
        callsBeforeTtl,
        totalCalls: failPort.calls.length,
        recovered: failCache.peek(sha(3)),
        arrived: failArrived,
      },
      resilience: {
        syncThrow: { has: syncThrowCache.has(sha(4)), size: syncThrowCache.size },
        hookThrowKept: hookThrowCache.peek(sha(1)),
      },
      clear: {
        sizeBeforeClear,
        afterClear,
        retriedSha2Calls: clearPort.calls.filter((c) => c.sha256 === sha(2)).length,
        inflightSha3Calls: clearPort.calls.filter((c) => c.sha256 === sha(3)).length,
        lateLanded: clearCache.peek(sha(3)),
        arrived: clearArrived,
      },
    }).toEqual({
      blankCalls: [],
      failureTtl: { callsBeforeTtl: 1, totalCalls: 3, recovered: "recovered", arrived: [sha(3)] },
      resilience: { syncThrow: { has: false, size: 0 }, hookThrowKept: "kept" },
      clear: {
        sizeBeforeClear: 1,
        afterClear: { size: 0, one: null },
        retriedSha2Calls: 2,
        inflightSha3Calls: 1,
        lateLanded: "late",
        arrived: [sha(1), sha(3)],
      },
    });
  });
});
