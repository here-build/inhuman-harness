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
  it("builds canonical HTTP session blob asset URLs", () => {
    expect(sessionBlobAssetUrl("sess/1", sha(1), "http://127.0.0.1:4321/")).toBe(
      `http://127.0.0.1:4321/assets/sessions/sess%2F1/blobs/${sha(1)}`,
    );
    expect(sessionBlobAssetUrl("s1", sha(2))).toBe(`/assets/sessions/s1/blobs/${sha(2)}`);
  });

  it("decodes UTF-8 preserving BOM and rejects NUL bytes, invalid UTF-8, and binary MIME types", () => {
    const bomText = `\uFEFFhéllo wörld 😀\n`;
    expect(decodeBlobText(utf8(bomText), "text/plain; charset=utf-8")).toBe(bomText);
    expect(decodeBlobText(new Uint8Array([]), "text/plain")).toBe("");
    expect(decodeBlobText(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]))).toBeNull();
    expect(decodeBlobText(Uint8Array.from([0xff, 0xfe]))).toBeNull();
    expect(decodeBlobText(utf8("AAAA"), "image/png")).toBeNull();
    expect(decodeBlobText(utf8('{"ok":true}'), "application/json")).toBe('{"ok":true}');
  });

  it("serves text after loadBlob resolves, asks once for concurrent wants, and calls onArrive once", async () => {
    const port = fakeLoader();
    const arrived: string[] = [];
    const cache = createBlobCache({ sessionId: "s1", loadBlob: port.loadBlob }, (hash) => arrived.push(hash));

    expect(cache.peek(sha(1))).toBeNull();
    cache.want(sha(1));
    cache.want(sha(1));
    cache.want(sha(1));
    expect(port.calls).toEqual([{ sessionId: "s1", sha256: sha(1) }]);
    expect(cache.has(sha(1))).toBe(false);

    port.answer(sha(1), utf8("export const a = 1;\n"));
    await settle();
    expect({ text: cache.peek(sha(1)), has: cache.has(sha(1)), size: cache.size, arrived }).toEqual({
      text: "export const a = 1;\n",
      has: true,
      size: 1,
      arrived: [sha(1)],
    });

    cache.want(sha(1));
    expect(port.calls).toHaveLength(1);
  });

  it("fetches immutable blobs over HTTP fetch with dynamic sessionId and headers", async () => {
    const requests: Array<{ url: string; method: string; auth: string | null }> = [];
    let activeSession: string | null = "sess-1";
    const arrived: string[] = [];

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      requests.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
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
    };

    const cache = createBlobCache(
      {
        baseUrl: "http://127.0.0.1:4100",
        sessionId: () => activeSession,
        fetch: mockFetch,
        headers: () => ({ authorization: "Bearer token-123" }),
      },
      (hash) => arrived.push(hash),
    );

    cache.want(sha(1));
    cache.want(sha(2));
    await settle();

    expect(requests).toEqual([
      { url: `http://127.0.0.1:4100/assets/sessions/sess-1/blobs/${sha(1)}`, method: "GET", auth: "Bearer token-123" },
      { url: `http://127.0.0.1:4100/assets/sessions/sess-1/blobs/${sha(2)}`, method: "GET", auth: "Bearer token-123" },
    ]);
    expect({
      text: cache.peek(sha(1)),
      binaryPeek: cache.peek(sha(2)),
      binaryHas: cache.has(sha(2)),
      arrived,
    }).toEqual({
      text: "from-http",
      binaryPeek: null,
      binaryHas: true,
      arrived: [sha(1), sha(2)],
    });

    activeSession = null;
    cache.want(sha(3));
    expect(requests).toHaveLength(2);

    cache.want(sha(3), "sess-override");
    await settle();
    expect(requests[2]?.url).toBe(`http://127.0.0.1:4100/assets/sessions/sess-override/blobs/${sha(3)}`);
    expect(cache.has(sha(3))).toBe(false);
  });

  it("holds a non-text blob as a marker: peek stays null and it is not asked for again", async () => {
    const port = fakeLoader();
    const arrived: string[] = [];
    const cache = createBlobCache({ sessionId: "s1", loadBlob: port.loadBlob }, (hash) => arrived.push(hash));

    cache.want(sha(2));
    port.answer(sha(2), Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    await settle();

    expect({ peek: cache.peek(sha(2)), has: cache.has(sha(2)), arrived }).toEqual({
      peek: null,
      has: true,
      arrived: [sha(2)],
    });
    cache.want(sha(2));
    expect(port.calls).toHaveLength(1);
  });

  it("remembers null/failed fetches for BLOB_FAILURE_MS, then retries", async () => {
    const port = fakeLoader();
    const arrived: string[] = [];
    let clock = 1_000;
    const cache = createBlobCache({ sessionId: "s1", loadBlob: port.loadBlob }, (hash) => arrived.push(hash), {
      now: () => clock,
    });

    cache.want(sha(3));
    port.answer(sha(3), null);
    await settle();
    expect({ peek: cache.peek(sha(3)), has: cache.has(sha(3)), arrived }).toEqual({
      peek: null,
      has: false,
      arrived: [],
    });

    clock += BLOB_FAILURE_MS - 1;
    cache.want(sha(3));
    expect(port.calls).toHaveLength(1);

    clock += 1;
    cache.want(sha(3));
    expect(port.calls).toHaveLength(2);
    port.refuse(sha(3), "temporary error");
    await settle();
    expect(cache.has(sha(3))).toBe(false);

    clock += BLOB_FAILURE_MS;
    cache.want(sha(3));
    expect(port.calls).toHaveLength(3);
    port.answer(sha(3), utf8("recovered"));
    await settle();
    expect({ peek: cache.peek(sha(3)), arrived }).toEqual({ peek: "recovered", arrived: [sha(3)] });
  });

  it("treats synchronous loader errors as failures without crashing want", async () => {
    const throwing = createBlobCache(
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
    expect(() => throwing.want(sha(4))).not.toThrow();
    await settle();
    expect({ has: throwing.has(sha(4)), size: throwing.size }).toEqual({ has: false, size: 0 });
  });

  it("ignores invalid hashes and blank/missing sessionId", () => {
    const port = fakeLoader();
    const cache = createBlobCache({ sessionId: "   ", loadBlob: port.loadBlob }, () => undefined);
    cache.want("abc");
    cache.want(sha(0xabc).toUpperCase());
    cache.want("");
    cache.want(sha(1));
    expect(port.calls).toEqual([]);
  });

  it("drops the least recently used text past the budget", async () => {
    const port = fakeLoader();
    const cache = createBlobCache({ sessionId: "s1", loadBlob: port.loadBlob }, () => undefined, { maxChars: 10 });
    for (const [n, text] of [
      [1, "aaaa"],
      [2, "bbbb"],
    ] as const) {
      cache.want(sha(n));
      port.answer(sha(n), utf8(text));
    }
    await settle();

    expect(cache.peek(sha(1))).toBe("aaaa");
    cache.want(sha(3));
    port.answer(sha(3), utf8("cccc"));
    await settle();
    expect({ one: cache.peek(sha(1)), two: cache.peek(sha(2)), three: cache.peek(sha(3)), size: cache.size }).toEqual({
      one: "aaaa",
      two: null,
      three: "cccc",
      size: 2,
    });

    cache.want(sha(2));
    expect(port.calls.map((call) => call.sha256)).toEqual([sha(1), sha(2), sha(3), sha(2)]);
  });

  it("holds text larger than maxChars as a marker and keeps existing entries", async () => {
    const port = fakeLoader();
    const arrived: string[] = [];
    const cache = createBlobCache({ sessionId: "s1", loadBlob: port.loadBlob }, (hash) => arrived.push(hash), {
      maxChars: 10,
    });
    cache.want(sha(1));
    port.answer(sha(1), utf8("small"));
    cache.want(sha(2));
    port.answer(sha(2), utf8("x".repeat(11)));
    await settle();
    expect({ small: cache.peek(sha(1)), huge: cache.peek(sha(2)), hugeHeld: cache.has(sha(2)), arrived }).toEqual({
      small: "small",
      huge: null,
      hugeHeld: true,
      arrived: [sha(1), sha(2)],
    });
    cache.want(sha(2));
    expect(port.calls).toHaveLength(2);
  });

  it("clear drops what is held, forgets failures, and lets a fetch already on the wire land", async () => {
    const port = fakeLoader();
    const arrived: string[] = [];
    const cache = createBlobCache({ sessionId: "s1", loadBlob: port.loadBlob }, (hash) => arrived.push(hash));
    cache.want(sha(1));
    port.answer(sha(1), utf8("held"));
    cache.want(sha(2));
    port.refuse(sha(2));
    cache.want(sha(3));
    await settle();
    expect(cache.size).toBe(1);

    cache.clear();
    expect({ size: cache.size, one: cache.peek(sha(1)) }).toEqual({ size: 0, one: null });

    cache.want(sha(2));
    expect(port.calls.filter((call) => call.sha256 === sha(2))).toHaveLength(2);

    cache.want(sha(3));
    expect(port.calls.filter((call) => call.sha256 === sha(3))).toHaveLength(1);
    port.answer(sha(3), utf8("late"));
    await settle();
    expect({ three: cache.peek(sha(3)), arrived }).toEqual({ three: "late", arrived: [sha(1), sha(3)] });
  });

  it("keeps the text when the arrival hook throws", async () => {
    const port = fakeLoader();
    const cache = createBlobCache({ sessionId: "s1", loadBlob: port.loadBlob }, () => {
      throw new Error("repaint failed");
    });
    cache.want(sha(1));
    port.answer(sha(1), utf8("kept"));
    await settle();
    expect(cache.peek(sha(1))).toBe("kept");
  });
});
