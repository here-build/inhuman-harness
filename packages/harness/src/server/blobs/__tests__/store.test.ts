/* eslint-disable security/detect-non-literal-fs-filename -- temp dirs */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseStoredBlob } from "@inhuman.tools/harness-model";
import { readBlob, runWithBlobReader } from "@inhuman.tools/harness-provider-sdk";
import { externalizePrior, runWithBlobWriter } from "@inhuman.tools/turn/tool-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BlobBucketSync } from "../bucket.js";
import { FsBlobBucket } from "../fs-bucket.js";
import { BlobStore } from "../store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "blob-store-"));
  roots.push(root);
  return root;
}

const BIG = "a line of prior text\n".repeat(500);

function withStore<T>(store: BlobStore, fn: () => T): T {
  return runWithBlobWriter(store.write, () => runWithBlobReader(store.readBytes, fn));
}

/** The hash the document would name for this prior text, put through the bound writer port. */
function stampedSha256(text: string): string {
  const stamp = externalizePrior(text);
  const blob = parseStoredBlob("priorBlobJson" in stamp ? stamp.priorBlobJson : null);
  if (blob === null) throw new Error("the prior stayed inline");
  return blob.sha256;
}

describe("blob store", () => {
  it("reads nothing outside an active store context", () => {
    expect({
      port: readBlob("0".repeat(64)),
      stamp: externalizePrior(BIG),
    }).toEqual({ port: null, stamp: { priorContent: BIG } });
  });

  it("binds the writer and the reader to one bucket under the kernel root via ALS", () => {
    const root = tempRoot();
    const store = new BlobStore(new FsBlobBucket(root));
    const bytes = Buffer.from(BIG, "utf8");
    const { sha256, port, sync, mime } = withStore(store, () => {
      const hash = stampedSha256(BIG);
      return {
        sha256: hash,
        port: Buffer.from(readBlob(hash) ?? []).toString("utf8") === BIG,
        sync: Buffer.from(store.readSync(hash)?.bytes ?? []).toString("utf8") === BIG,
        mime: store.readSync(hash)?.mime,
      };
    });
    expect(sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect({
      file: statSync(join(root, "blobs", "sha256", sha256.slice(0, 2), sha256)).size,
      port,
      sync,
      mime,
    }).toEqual({ file: bytes.byteLength, port: true, sync: true, mime: "text/plain" });
  });

  it("leaves a small prior inline and writes nothing", () => {
    const root = tempRoot();
    const store = new BlobStore(new FsBlobBucket(root));
    const stamp = withStore(store, () => externalizePrior("short"));
    expect({ stamp, bucket: existsSync(join(root, "blobs")) }).toEqual({
      stamp: { priorContent: "short" },
      bucket: false,
    });
  });

  it("an unknown hash is null through both doors", () => {
    const store = new BlobStore(new FsBlobBucket(tempRoot()));
    const res = withStore(store, () => ({
      sync: store.readSync("f".repeat(64)),
      port: readBlob("f".repeat(64)),
    }));
    expect(res).toEqual({ sync: null, port: null });
  });

  it("a malformed hash is null through both doors, not an error", () => {
    const store = new BlobStore(new FsBlobBucket(tempRoot()));
    const bad = ["", "../../etc/passwd", "F".repeat(64), "f".repeat(63)];
    const res = withStore(store, () => bad.map((sha) => [store.readSync(sha), readBlob(sha)]));
    expect(res).toEqual(bad.map(() => [null, null]));
  });

  it("separate store instances isolate roots cleanly", () => {
    const storeA = new BlobStore(new FsBlobBucket(tempRoot()));
    const storeB = new BlobStore(new FsBlobBucket(tempRoot()));
    const sha256 = withStore(storeA, () => stampedSha256(BIG));
    const inB = withStore(storeB, () => ({
      beforeSync: storeB.readSync(sha256),
      beforePort: readBlob(sha256),
      again: stampedSha256(BIG),
      afterSync: storeB.readSync(sha256) !== null,
    }));
    expect(inB).toEqual({ beforeSync: null, beforePort: null, again: sha256, afterSync: true });
  });

  it("names a body by what the bucket recorded, and sniffs only when it recorded nothing", () => {
    const bodies = new Map<string, { bytes: Uint8Array; mime: string | null }>();
    const bucket: BlobBucketSync = {
      putSync: (bytes, mime) => {
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        bodies.set(`sha256/${sha256}`, { bytes, mime: null });
        return { sha256, bytes: bytes.byteLength, mime };
      },
      getSync: (key) => bodies.get(key)?.bytes ?? null,
      headSync: (key) => {
        const body = bodies.get(key);
        return body === undefined ? null : { bytes: body.bytes.byteLength, mime: body.mime };
      },
    };
    const store = new BlobStore(bucket, { ownsBucket: false });
    const sha256 = withStore(store, () => stampedSha256(BIG));
    const unrecorded = store.readSync(sha256)?.mime;
    const body = bodies.get(`sha256/${sha256}`);
    if (body !== undefined) body.mime = "text/x-diff";
    expect({ unrecorded, recorded: store.readSync(sha256)?.mime }).toEqual({
      unrecorded: "text/plain",
      recorded: "text/x-diff",
    });
  });

  it("a binary body is named octet-stream", () => {
    const root = tempRoot();
    const store = new BlobStore(new FsBlobBucket(root));
    const { sha256 } = new FsBlobBucket(root).putSync(
      Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]),
      "image/png",
    );
    expect(store.readSync(sha256)?.mime).toBe("application/octet-stream");
  });

  it("a bucket that refuses the put leaves the prior inline and says so", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const store = new BlobStore(
      {
        putSync: () => {
          throw new Error("ENOSPC: no space left on device");
        },
        getSync: () => null,
        headSync: () => null,
      },
      { ownsBucket: false },
    );
    const stamp = withStore(store, () => externalizePrior(BIG));
    const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect({
      inline: "priorContent" in stamp && stamp.priorContent === BIG,
      logged: logged.includes("blob bucket refused a put"),
    }).toEqual({
      inline: true,
      logged: true,
    });
  });
});
