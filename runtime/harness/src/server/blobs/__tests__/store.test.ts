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
  vi.restoreAllMocks();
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

function stampedSha256(text: string): string {
  const stamp = externalizePrior(text);
  const blob = parseStoredBlob("priorBlobJson" in stamp ? stamp.priorBlobJson : null);
  if (blob === null) throw new Error("the prior stayed inline");
  return blob.sha256;
}

describe("blob store", () => {
  it("handles ALS scoping, inline threshold, FsBlobBucket round-trip, multi-store isolation, and put-refusal inline fallback", () => {
    const outsideAls = { port: readBlob("0".repeat(64)), stamp: externalizePrior(BIG) };

    const smallRoot = tempRoot();
    const smallStore = new BlobStore(new FsBlobBucket(smallRoot));
    const smallStamp = withStore(smallStore, () => externalizePrior("short"));
    const smallCreatedDir = existsSync(join(smallRoot, "blobs"));

    const rootA = tempRoot();
    const storeA = new BlobStore(new FsBlobBucket(rootA));
    const bytes = Buffer.from(BIG, "utf8");
    const inA = withStore(storeA, () => {
      const sha256 = stampedSha256(BIG);
      return {
        sha256,
        port: Buffer.from(readBlob(sha256) ?? []).toString("utf8") === BIG,
        sync: Buffer.from(storeA.readSync(sha256)?.bytes ?? []).toString("utf8") === BIG,
        mime: storeA.readSync(sha256)?.mime,
      };
    });

    const storeB = new BlobStore(new FsBlobBucket(tempRoot()));
    const inB = withStore(storeB, () => ({
      beforeSync: storeB.readSync(inA.sha256),
      beforePort: readBlob(inA.sha256),
      again: stampedSha256(BIG),
      afterSync: storeB.readSync(inA.sha256) !== null,
    }));

    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const refusingStore = new BlobStore(
      {
        putSync: () => {
          throw new Error("ENOSPC: no space left on device");
        },
        getSync: () => null,
        headSync: () => null,
      },
      { ownsBucket: false },
    );
    const fallbackStamp = withStore(refusingStore, () => externalizePrior(BIG));
    const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");

    expect({
      outsideAls,
      small: { stamp: smallStamp, bucketExists: smallCreatedDir },
      inA: {
        shaMatches: inA.sha256 === createHash("sha256").update(bytes).digest("hex"),
        fileSize: statSync(join(rootA, "blobs", "sha256", inA.sha256.slice(0, 2), inA.sha256)).size,
        port: inA.port,
        sync: inA.sync,
        mime: inA.mime,
      },
      inB,
      refusal: {
        inline: "priorContent" in fallbackStamp && fallbackStamp.priorContent === BIG,
        logged: logged.includes("blob bucket refused a put"),
      },
    }).toEqual({
      outsideAls: { port: null, stamp: { priorContent: BIG } },
      small: { stamp: { priorContent: "short" }, bucketExists: false },
      inA: { shaMatches: true, fileSize: bytes.byteLength, port: true, sync: true, mime: "text/plain" },
      inB: { beforeSync: null, beforePort: null, again: inA.sha256, afterSync: true },
      refusal: { inline: true, logged: true },
    });
  });

  it("rejects unknown/malformed hashes as null and prefers recorded MIME over sniffing (binary -> octet-stream)", () => {
    const fsRoot = tempRoot();
    const fsStore = new BlobStore(new FsBlobBucket(fsRoot));
    const badHashes = ["f".repeat(64), "", "../../etc/passwd", "F".repeat(64), "f".repeat(63)];
    const badResults = withStore(fsStore, () => badHashes.map((sha) => [fsStore.readSync(sha), readBlob(sha)]));

    const { sha256: binarySha } = new FsBlobBucket(fsRoot).putSync(
      Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]),
      "image/png",
    );
    const binaryMime = fsStore.readSync(binarySha)?.mime;

    const bodies = new Map<string, { bytes: Uint8Array; mime: string | null }>();
    const customBucket: BlobBucketSync = {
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
    const customStore = new BlobStore(customBucket, { ownsBucket: false });
    const textSha = withStore(customStore, () => stampedSha256(BIG));
    const unrecordedMime = customStore.readSync(textSha)?.mime;
    const body = bodies.get(`sha256/${textSha}`);
    if (body !== undefined) body.mime = "text/x-diff";
    const recordedMime = customStore.readSync(textSha)?.mime;

    expect({ badResults, binaryMime, unrecordedMime, recordedMime }).toEqual({
      badResults: badHashes.map(() => [null, null]),
      binaryMime: "application/octet-stream",
      unrecordedMime: "text/plain",
      recordedMime: "text/x-diff",
    });
  });
});
