import { autorun } from "mobx";
import { afterEach, describe, expect, it } from "vitest";

import { type BlobAssetPort, bindBlobCache, blobs } from "../blob-cache.js";

const sha = (n: number): string => n.toString(16).padStart(64, "0");

/** A session HTTP asset port that answers only when the test says so. */
function fakePort(sessionId = "s1") {
  const calls: Array<{ url: string; method: string; auth: string | null }> = [];
  const waiting = new Map<string, (response: Response) => void>();
  const port: BlobAssetPort = {
    sessionId,
    headers: () => ({ authorization: "Bearer test-token" }),
    fetch: (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
      const sha256 = url.split("/").pop() ?? "";
      return new Promise((resolve) => {
        waiting.set(sha256, resolve);
      });
    },
  };
  return {
    calls,
    port,
    answer(hash: string, text: string) {
      waiting.get(hash)?.(
        new Response(new TextEncoder().encode(text), {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      );
      waiting.delete(hash);
    },
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

let release: (() => void) | null = null;
afterEach(() => {
  release?.();
  release = null;
});

describe("the web blob cache seat", () => {
  it("peeks null and asks for nothing until a dial seats a cache", () => {
    expect(blobs().peek(sha(1))).toBeNull();
    expect(() => blobs().want(sha(1))).not.toThrow();
  });

  it("fetches HTTP /assets/sessions/:sessionId/blobs/:sha256 on the bound port and serves the text after it lands", async () => {
    const mock = fakePort("sess-1");
    release = bindBlobCache(mock.port);
    blobs().want(sha(1));
    blobs().want(sha(1));
    expect(mock.calls).toEqual([
      {
        url: `/assets/sessions/sess-1/blobs/${sha(1)}`,
        method: "GET",
        auth: "Bearer test-token",
      },
    ]);
    expect(blobs().peek(sha(1))).toBeNull();
    mock.answer(sha(1), "const a = 1;\n");
    await settle();
    expect(blobs().peek(sha(1))).toBe("const a = 1;\n");
  });

  it("runs only what peeked a blob again when that blob lands, and again when a cache is seated", async () => {
    const mock = fakePort();
    const seen: Array<string | null> = [];
    const other: Array<string | null> = [];
    const stop = [
      autorun(() => {
        seen.push(blobs().peek(sha(1)));
      }),
      autorun(() => {
        other.push(blobs().peek(sha(2)));
      }),
    ];
    try {
      expect({ seen, other }).toEqual({ seen: [null], other: [null] });

      release = bindBlobCache(mock.port);
      expect({ seen, other }).toEqual({ seen: [null, null], other: [null, null] });

      blobs().want(sha(1));
      blobs().want(sha(2));
      mock.answer(sha(1), "one");
      await settle();
      expect({ seen, other }).toEqual({ seen: [null, null, "one"], other: [null, null] });

      mock.answer(sha(2), "two");
      await settle();
      expect({ seen, other }).toEqual({ seen: [null, null, "one"], other: [null, null, "two"] });
    } finally {
      for (const dispose of stop) dispose();
    }
  });

  it("a release clears the seat it made, and only that one", async () => {
    const first = fakePort();
    const second = fakePort();
    const releaseFirst = bindBlobCache(first.port);
    release = bindBlobCache(second.port);
    releaseFirst();
    blobs().want(sha(1));
    expect({ first: first.calls.length, second: second.calls.length }).toEqual({ first: 0, second: 1 });

    release();
    release = null;
    blobs().want(sha(2));
    expect(second.calls).toHaveLength(1);
    expect(blobs().peek(sha(1))).toBeNull();
  });

  it("null clears the seat", () => {
    const mock = fakePort();
    bindBlobCache(mock.port);
    bindBlobCache(null);
    blobs().want(sha(1));
    expect(mock.calls).toEqual([]);
  });
});
