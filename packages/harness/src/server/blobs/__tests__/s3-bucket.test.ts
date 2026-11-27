import { createHash } from "node:crypto";
import { createServer } from "node:http";

import { describe, expect, it, onTestFinished } from "vitest";

import { AsyncCachedBlobBucket, MemoryAsyncBlobBucket } from "../async-cached-bucket.js";
import { blobKeyOf, type BlobBucket } from "../bucket.js";
import { S3BlobBucket } from "../s3-bucket.js";

function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type StoredObject = {
  readonly body: Uint8Array;
  readonly mime: string;
};

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function createFakeS3Fetch() {
  const objects = new Map<string, StoredObject>();
  const requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly authorization: string | null;
    readonly amzDate: string | null;
  }> = [];

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    requests.push({
      method: req.method,
      url: url.toString(),
      authorization: req.headers.get("authorization"),
      amzDate: req.headers.get("x-amz-date"),
    });

    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const objectKey = parts.slice(1).map(decodeURIComponent).join("/");

    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const startAfter = url.searchParams.get("start-after") ?? "";
      const maxKeysRaw = Number(url.searchParams.get("max-keys") ?? "1000");
      const maxKeys = Number.isFinite(maxKeysRaw) && maxKeysRaw >= 1 ? Math.floor(maxKeysRaw) : 1000;
      const matching = [...objects.keys()]
        .filter((key) => key.startsWith(prefix) && (startAfter === "" || key > startAfter))
        .sort();
      const page = matching.slice(0, maxKeys);
      const truncated = matching.length > maxKeys;
      const contentsXml = page.map((key) => `<Contents><Key>${escapeXml(key)}</Key></Contents>`).join("");
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(parts[0] ?? "")}</Name><IsTruncated>${truncated ? "true" : "false"}</IsTruncated>${contentsXml}</ListBucketResult>`;
      return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
    }

    if (req.method === "PUT") {
      const body = new Uint8Array(await req.arrayBuffer());
      const mime = req.headers.get("content-type") ?? "application/octet-stream";
      objects.set(objectKey, { body, mime });
      return new Response(null, { status: 200 });
    }

    if (req.method === "GET") {
      const hit = objects.get(objectKey);
      if (hit === undefined) return new Response(null, { status: 404 });
      return new Response(Buffer.from(hit.body), {
        status: 200,
        headers: {
          "content-type": hit.mime,
          "content-length": String(hit.body.byteLength),
        },
      });
    }

    if (req.method === "HEAD") {
      const hit = objects.get(objectKey);
      if (hit === undefined) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: {
          "content-type": hit.mime,
          "content-length": String(hit.body.byteLength),
        },
      });
    }

    if (req.method === "DELETE") {
      objects.delete(objectKey);
      return new Response(null, { status: 204 });
    }

    return new Response(null, { status: 405 });
  };

  return { fetchImpl, objects, requests };
}

describe("S3BlobBucket", () => {
  it("signs SigV4 requests and supports put/get/head/delete with hash verification", async () => {
    const fake = createFakeS3Fetch();
    const bucket = new S3BlobBucket({
      bucket: "harness-blobs",
      endpoint: "https://r2.example.invalid",
      region: "auto",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      prefix: "tenant-1",
      fetch: fake.fetchImpl,
    });

    const bytes = new TextEncoder().encode("s3 blob payload");
    const ref = await bucket.put(bytes, "image/png");
    expect(ref).toEqual({ sha256: sha256Of(bytes), bytes: bytes.byteLength, mime: "image/png" });
    const key = blobKeyOf(ref.sha256);

    expect(fake.requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(fake.requests[0]?.amzDate).toMatch(/^\d{8}T\d{6}Z$/);
    expect(fake.objects.has(`tenant-1/${key}`)).toBe(true);

    const fetched = await bucket.get(key);
    expect(Buffer.from(fetched ?? []).toString("utf8")).toBe("s3 blob payload");
    expect(await bucket.head(key)).toEqual({ bytes: bytes.byteLength, mime: "image/png" });

    // Corrupted remote body reads back as null.
    fake.objects.set(`tenant-1/${key}`, { body: Buffer.from("tampered!"), mime: "image/png" });
    expect(await bucket.get(key)).toBeNull();

    // Missing and invalid keys read as null; invalid delete throws RangeError.
    expect(await bucket.get("not-a-key")).toBeNull();
    expect(await bucket.head("sha256/0000")).toBeNull();
    await expect(bucket.delete("bad-key")).rejects.toThrow(RangeError);

    await bucket.delete(key);
    await bucket.delete(key);
    expect(await bucket.head(key)).toBeNull();
  });

  it("paginates ListObjectsV2 XML including single-item <Contents> and pairs cleanly with AsyncCachedBlobBucket", async () => {
    const fake = createFakeS3Fetch();
    const s3 = new S3BlobBucket({
      bucket: "harness-blobs",
      endpoint: "https://s3.example.invalid",
      region: "us-east-1",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
      prefix: "/env/prod/",
      fetch: fake.fetchImpl,
    });

    const refs = await Promise.all([
      s3.put(Buffer.from("one"), "text/plain"),
      s3.put(Buffer.from("two"), "text/plain"),
      s3.put(Buffer.from("three"), "text/plain"),
    ]);
    const sorted = refs.map((r) => blobKeyOf(r.sha256)).sort();

    // limit=1 exercises single-<Contents> XML parsing via fast-xml-parser isArray config.
    const collected: string[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await s3.list({ limit: 1, ...(after === undefined ? {} : { after }) });
      collected.push(...page.keys);
      if (page.next === null) break;
      after = page.next;
    }
    expect(collected).toEqual(sorted);

    // Works seamlessly behind AsyncCachedBlobBucket.
    const cached = new AsyncCachedBlobBucket({ remote: s3, maxCacheBytes: 4096 });
    const added = cached.putSync(Buffer.from("cached-image"), "image/webp");
    await cached.flush();
    expect(Buffer.from((await s3.get(blobKeyOf(added.sha256))) ?? []).toString("utf8")).toBe("cached-image");
    await cached[Symbol.asyncDispose]();
  });

  it("propagates HTTP 403/500 errors and formats virtual-hosted URLs when forcePathStyle is false", async () => {
    const seenUrls: string[] = [];
    const errorFetch: typeof globalThis.fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      seenUrls.push(req.url);
      if (req.method === "PUT") return new Response("denied", { status: 403 });
      return new Response("boom", { status: 500 });
    };

    const bucket = new S3BlobBucket({
      bucket: "my-bucket",
      endpoint: "https://s3.us-east-1.amazonaws.com",
      region: "us-east-1",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      forcePathStyle: false,
      fetch: errorFetch,
    });

    const payload = Buffer.from("host-style-check");
    const key = blobKeyOf(sha256Of(payload));
    await expect(bucket.put(payload, "text/plain")).rejects.toThrow("HTTP 403");
    await expect(bucket.get(key)).rejects.toThrow("HTTP 500");
    await expect(bucket.head(key)).rejects.toThrow("HTTP 500");
    await expect(bucket.list()).rejects.toThrow("HTTP 500");
    await expect(bucket.delete(key)).rejects.toThrow("HTTP 500");

    expect(new URL(seenUrls[0]!).hostname).toBe("my-bucket.s3.us-east-1.amazonaws.com");
    expect(new URL(seenUrls[0]!).pathname).toBe(`/${key}`);
  });

  it("keeps failed dirty blobs pinned across flush() retries until remote recovers, then uploads and evicts clean LRU", async () => {
    const backing = new MemoryAsyncBlobBucket();
    let remoteHealthy = false;
    let putAttempts = 0;

    const flakyRemote: BlobBucket = {
      async put(bytes, mime) {
        putAttempts += 1;
        if (!remoteHealthy) {
          throw new Error(`simulated S3 outage #${putAttempts}`);
        }
        return backing.put(bytes, mime);
      },
      get: (key) => backing.get(key),
      head: (key) => backing.head(key),
      delete: (key) => backing.delete(key),
      list: (opts) => backing.list(opts),
    };

    // maxCacheBytes: 0 forces eviction as soon as an entry becomes clean.
    const cached = new AsyncCachedBlobBucket({ remote: flakyRemote, maxCacheBytes: 0 });
    const bytes = Buffer.from("must-survive-transient-s3-outage");
    const ref = cached.putSync(bytes, "text/plain");
    const key = blobKeyOf(ref.sha256);

    // 1st flush reports initial failure and keeps dirty blob pinned in RAM.
    await expect(cached.flush()).rejects.toThrow("simulated S3 outage");
    expect({
      dirtyAfterFirstFail: cached.dirtyCount,
      cachedLocally: Buffer.from(cached.getSync(key) ?? []).toString("utf8"),
      remotePresent: (await backing.get(key)) !== null,
    }).toEqual({
      dirtyAfterFirstFail: 1,
      cachedLocally: "must-survive-transient-s3-outage",
      remotePresent: false,
    });

    // 2nd flush while S3 is still down MUST retry and reject (never silently succeed while dirty).
    await expect(cached.flush()).rejects.toThrow("simulated S3 outage");
    expect(cached.dirtyCount).toBe(1);

    // 3rd flush after S3 recovers retries upload, persists to remote, clears dirty flag, and evicts clean LRU.
    remoteHealthy = true;
    await cached.flush();
    expect({
      putAttempts,
      dirtyAfterRecovery: cached.dirtyCount,
      cacheBytesAfterEvict: cached.cacheBytes,
      remoteBody: Buffer.from((await backing.get(key)) ?? []).toString("utf8"),
    }).toEqual({
      putAttempts: 3,
      dirtyAfterRecovery: 0,
      cacheBytesAfterEvict: 0,
      remoteBody: "must-survive-transient-s3-outage",
    });

    await cached[Symbol.asyncDispose]();
    backing[Symbol.dispose]();
  });

  it("pins dirty blobs against mutation, enforces clean LRU maxCacheBytes on flush, and warms cold caches", async () => {
    const remote = new MemoryAsyncBlobBucket();
    const gate = Promise.withResolvers<void>();
    const gatedRemote: BlobBucket = {
      async put(bytes, mime) {
        await gate.promise;
        return await remote.put(bytes, mime);
      },
      get: (key) => remote.get(key),
      head: (key) => remote.head(key),
      delete: (key) => remote.delete(key),
      list: (options) => remote.list(options),
    };

    const cache = new AsyncCachedBlobBucket({ remote: gatedRemote, maxCacheBytes: 100 });
    const b1 = new Uint8Array(60).fill(1);
    const b2 = new Uint8Array(60).fill(2);
    const b3 = new Uint8Array(60).fill(3);
    const r1 = cache.putSync(b1, "application/octet-stream");
    b1[0] = (b1[0] ?? 1) ^ 0xff;
    const r2 = cache.putSync(b2, "application/octet-stream");
    const r3 = cache.putSync(b3, "application/octet-stream");

    const k1 = blobKeyOf(r1.sha256);
    const k2 = blobKeyOf(r2.sha256);
    const k3 = blobKeyOf(r3.sha256);
    const whileDirty = {
      dirtyCount: cache.dirtyCount,
      cacheBytes: cache.cacheBytes,
      bytes: [cache.getSync(k1)?.[0], cache.getSync(k2)?.[0], cache.getSync(k3)?.[0]],
    };

    gate.resolve();
    await cache.flush();
    const afterFlush = {
      dirtyCount: cache.dirtyCount,
      cacheBytes: cache.cacheBytes,
      remoteSize: remote.size,
      bytes: [cache.getSync(k1), cache.getSync(k2), cache.getSync(k3)?.[0]],
    };

    const cold = new AsyncCachedBlobBucket({ remote, maxCacheBytes: 100 });
    const coldBeforeWarm = cold.getSync(k1);
    await cold.warm([k1]);
    const coldAfterWarm = cold.getSync(k1)?.[0];

    await cache[Symbol.asyncDispose]();
    cold[Symbol.dispose]();
    remote[Symbol.dispose]();

    expect({ whileDirty, afterFlush, coldBeforeWarm, coldAfterWarm }).toEqual({
      whileDirty: { dirtyCount: 3, cacheBytes: 180, bytes: [1, 2, 3] },
      afterFlush: { dirtyCount: 0, cacheBytes: 60, remoteSize: 3, bytes: [null, null, 3] },
      coldBeforeWarm: null,
      coldAfterWarm: 1,
    });
  });

  it("sends PUT over real globalThis.fetch with wire Content-Length computed by Fetch (Node 22 + undici@8 safe)", async () => {
    const wireRequests: Array<{
      readonly method: string | undefined;
      readonly contentLength: string | undefined;
      readonly authorization: string | undefined;
      readonly bytes: Buffer;
    }> = [];
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        wireRequests.push({
          method: req.method,
          contentLength: req.headers["content-length"],
          authorization: req.headers.authorization,
          bytes: Buffer.concat(chunks),
        });
        res.writeHead(200);
        res.end();
      });
    });
    await new Promise<void>((resolve) => {
      srv.listen(0, "127.0.0.1", () => resolve());
    });
    onTestFinished(() => new Promise<void>((resolve) => srv.close(() => resolve())));

    const addr = srv.address();
    if (addr === null || typeof addr === "string") throw new Error("expected TCP address");

    // Ensure undici@8 globalDispatcher wrapper is loaded in the same process before default fetch PUT.
    await import("#harness/providers/http-agent.js");

    const bucket = new S3BlobBucket({
      bucket: "harness-blobs",
      endpoint: `http://127.0.0.1:${addr.port}`,
      region: "us-east-1",
      accessKeyId: "test-ak",
      secretAccessKey: "test-sk",
      prefix: "node22-repro",
      forcePathStyle: true,
    });

    const payload = new Uint8Array([10, 20, 30, 40, 50]);
    const ref = await bucket.put(payload, "application/octet-stream");
    expect(ref.bytes).toBe(5);
    expect(wireRequests).toHaveLength(1);
    expect(wireRequests[0]?.method).toBe("PUT");
    expect(wireRequests[0]?.contentLength).toBe("5");
    expect(wireRequests[0]?.authorization).not.toContain("SignedHeaders=content-length");
    expect(wireRequests[0]?.bytes).toEqual(Buffer.from(payload));
  });
});
