import { randomBytes } from "node:crypto";

import { SessionTurn } from "@inhuman.tools/harness-model";
import { type AsyncSecretsStoreBackend, MemoryKvStore } from "@inhuman.tools/scope-plane";
import { when } from "mobx";
import sharp from "sharp";
import { describe, expect, it, onTestFinished } from "vitest";

import { DbStateStore, type OwnerParts } from "#harness/extensions/index.js";

import { createKernelTestClients } from "./rpc-test-helper.js";
import { AsyncCachedBlobBucket, MemoryAsyncBlobBucket } from "../blobs/async-cached-bucket.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { MultiKernelRegistry } from "../multi-kernel-registry.js";
import { EncryptedSecretsVault } from "../secrets-encrypted.js";
import { MemorySecretsVault } from "../secrets.js";
import { attachScriptedModel, modelOf, scriptedConnectionId } from "../testkit/scripted-model.js";

describe("Wave 1B #23 durability: blob flush/warm, visual persistence, fail-loudly queues, and boundTenant cleanup", () => {
  it("flushes AsyncCachedBlobBucket write-behind uploads during KernelDaemon[Symbol.asyncDispose] for both ownsBlobs true and false", async () => {
    const results: Record<string, { putStarted: boolean; disposedBeforeRelease: boolean; persisted: string | null }> =
      {};
    for (const ownsBlobs of [true, false] as const) {
      let releasePut: () => void = () => undefined;
      let putStarted = false;
      const remoteInner = new MemoryAsyncBlobBucket();
      const gatedRemote = {
        put: async (bytes: Uint8Array, mime: string) => {
          putStarted = true;
          await new Promise<void>((resolve) => {
            releasePut = resolve;
          });
          return remoteInner.put(bytes, mime);
        },
        get: (key: string) => remoteInner.get(key),
        head: (key: string) => remoteInner.head(key),
        delete: (key: string) => remoteInner.delete(key),
        list: (opts?: { readonly after?: string; readonly limit?: number }) => remoteInner.list(opts),
      };
      const cache = new AsyncCachedBlobBucket({ remote: gatedRemote, maxCacheBytes: 1024 });
      const db = new MemoryKvStore();
      onTestFinished(() => db.close());

      const kernel = new KernelDaemon({
        contour: "server",
        kernelId: `blob-flush-${ownsBlobs}`,
        db,
        ownsDb: false,
        blobBucket: cache,
        ownsBlobs,
        secrets: new MemorySecretsVault(),
        ownsSecrets: true,
      });
      await kernel.ready;

      const payload = Buffer.from(`hello-blob-${ownsBlobs}`, "utf8");
      const ref = kernel.blobs.write(payload, "text/plain");

      let disposed = false;
      const disposePromise = (async () => {
        await kernel[Symbol.asyncDispose]();
        disposed = true;
      })();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const disposedBeforeRelease = disposed;

      releasePut();
      await disposePromise;

      const persisted = await remoteInner.get(`sha256/${ref.sha256}`);
      results[String(ownsBlobs)] = {
        putStarted,
        disposedBeforeRelease,
        persisted: persisted === null ? null : Buffer.from(persisted).toString("utf8"),
      };
    }

    expect(results).toEqual({
      true: { putStarted: true, disposedBeforeRelease: false, persisted: "hello-blob-true" },
      false: { putStarted: true, disposedBeforeRelease: false, persisted: "hello-blob-false" },
    });
  });

  it("persists server visuals across MultiKernelRegistry.evict via BlobBackedVisualStore + warm on acquireSession", async () => {
    const db = new MemoryKvStore();
    onTestFinished(() => db.close());
    const remote = new MemoryAsyncBlobBucket();
    const buckets: AsyncCachedBlobBucket[] = [];

    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      idleEvictMs: 0,
      createSecretsVault: () => new MemorySecretsVault(),
      createBlobBucket: () => {
        const bucket = new AsyncCachedBlobBucket({ remote, maxCacheBytes: 1024 * 1024 });
        buckets.push(bucket);
        return bucket;
      },
    });
    onTestFinished(() => registry[Symbol.asyncDispose]());

    const pngBytes = await sharp({
      create: { width: 2, height: 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const lease1 = await registry.acquire("tenant-vis");
    const k1 = lease1.kernel;
    const clients1 = createKernelTestClients(k1);
    onTestFinished(() => clients1.dispose());
    const proj1 = k1.project("/virtual/vis-ws");
    await proj1.ready;
    const sess1 = await proj1.session("sess-vis-1");
    attachScriptedModel(k1, sess1);
    await clients1.runtime.sessions.patchSettings({
      sessionId: "sess-vis-1",
      connectionId: scriptedConnectionId(),
      model: "vision-model",
    });
    modelOf(sess1).reply({ text: "nice picture" });

    await clients1.runtime.turns.start({
      sessionId: "sess-vis-1",
      prompt: "inspect this",
      visuals: [{ mime: "image/png", bytesBase64: pngBytes.toString("base64") }],
    });
    const turn = sess1.root.head;
    if (!(turn instanceof SessionTurn)) throw new TypeError("expected SessionTurn");
    await when(() => turn.reducerExited, { timeout: 4_000 });
    const visualId = turn.visuals[0]?.id;
    if (typeof visualId !== "string") throw new TypeError("expected persisted visual id");

    await sess1.park();
    await k1.flushSession(sess1.doc, { force: true });
    lease1[Symbol.dispose]();
    const evicted = await registry.evict("tenant-vis");
    const remoteSizeAfterEvict = remote.size;

    const lease2 = await registry.acquire("tenant-vis");
    const k2 = lease2.kernel;
    const restored = await k2.acquireSession("sess-vis-1");
    const warmedMatch = Buffer.from(k2.visuals.read("sess-vis-1", visualId) ?? []).equals(pngBytes);

    buckets.at(-1)?.[Symbol.dispose]();
    const freshRemoteCache = new AsyncCachedBlobBucket({ remote, maxCacheBytes: 1024 * 1024 });
    const lease3Kernel = new KernelDaemon({
      contour: "server",
      kernelId: "tenant-vis",
      db,
      ownsDb: false,
      blobBucket: freshRemoteCache,
      ownsBlobs: true,
      secrets: new MemorySecretsVault(),
      ownsSecrets: true,
    });
    const clients3 = createKernelTestClients(lease3Kernel);
    onTestFinished(() => {
      clients3.dispose();
      return lease3Kernel[Symbol.asyncDispose]();
    });
    await lease3Kernel.ready;
    const p3 = lease3Kernel.project("/virtual/vis-ws");
    await p3.ready;
    await p3.session("sess-vis-1");
    const fetched = await clients3.fetchAsset(`/assets/sessions/sess-vis-1/visuals/${visualId}`);
    lease2[Symbol.dispose]();

    expect({
      evicted,
      remoteHasVisual: remoteSizeAfterEvict >= 1,
      restored: restored !== undefined,
      warmedMatch,
      httpStatus: fetched.status,
      httpBytesMatch: Buffer.from(await fetched.arrayBuffer()).equals(pngBytes),
    }).toEqual({
      evicted: true,
      remoteHasVisual: true,
      restored: true,
      warmedMatch: true,
      httpStatus: 200,
      httpBytesMatch: true,
    });
  });

  it("propagates async write errors from EncryptedSecretsVault.flush/asyncDispose and DbStateStore.flush", async () => {
    let backendClosed = false;
    const failingSecretsBackend: AsyncSecretsStoreBackend = {
      async getRecord() {
        return undefined;
      },
      async listConnectionIds() {
        return [];
      },
      async listRecords() {
        return [];
      },
      async putRecord() {
        throw new Error("secrets DB write failed");
      },
      async deleteRecord() {
        throw new Error("secrets DB delete failed");
      },
      async [Symbol.asyncDispose]() {
        backendClosed = true;
      },
    };

    const vault = new EncryptedSecretsVault({
      backend: failingSecretsBackend,
      tenantId: "t-err",
      kernelId: "k-err",
      keyRing: { activeKid: "k1", keys: { k1: randomBytes(32) } },
      ownsBackend: true,
    });
    await vault.warm();
    vault.writeConnectionSecrets("c1", { apiKey: "secret-1" });
    await expect(vault.flush()).rejects.toThrow(/secrets DB write failed/);

    vault.writeConnectionSecrets("c2", { apiKey: "secret-2" });
    await expect(vault[Symbol.asyncDispose]()).rejects.toThrow(/secrets DB write failed/);

    const backingDb = new MemoryKvStore();
    onTestFinished(() => backingDb.close());
    const failingDb = {
      ...backingDb,
      scan: backingDb.scan.bind(backingDb),
      set: async () => {
        throw new Error("plugin_state_logs write failed");
      },
    };
    const stateStore = new DbStateStore({
      db: failingDb as unknown as MemoryKvStore,
      kernelId: "k-err",
      sessionRoot: () => undefined,
    });
    const owner: OwnerParts = { plugin: "memo", scope: "global", scopeId: "kernel", namespace: "ns" };
    stateStore.save(owner, []);
    await expect(stateStore.flush()).rejects.toThrow(/plugin_state_logs write failed/);
    await expect(stateStore.flush()).resolves.toBeUndefined();
    expect(backendClosed).toBe(true);
  });

  it("clears tenant bindings in MultiKernelRegistry.evict while blocking cross-tenant impostors (#23)", async () => {
    const db = new MemoryKvStore();
    onTestFinished(() => db.close());
    const registry = new MultiKernelRegistry({ db, ownsDb: false });
    onTestFinished(() => registry[Symbol.asyncDispose]());

    const bindInitial = registry.bindTenant("k-1", "tenant-a");
    const bindRepeat = registry.bindTenant("k-1", "tenant-a");
    const bindImpostor = registry.bindTenant("k-1", "tenant-b");
    const boundBeforeEvict = registry.hasBoundTenant("k-1");

    const lease = await registry.acquire("k-1");
    lease[Symbol.dispose]();
    const evicted = await registry.evict("k-1");
    expect({
      bindInitial,
      bindRepeat,
      bindImpostor,
      boundBeforeEvict,
      evicted,
      boundAfterEvict: registry.hasBoundTenant("k-1"),
    }).toEqual({
      bindInitial: true,
      bindRepeat: true,
      bindImpostor: false,
      boundBeforeEvict: true,
      evicted: true,
      boundAfterEvict: false,
    });
  });

  it("bounds KernelDaemon[Symbol.asyncDispose] by shutdownDeadlineMs when blob upload and secrets write hang forever", async () => {
    const neverResolves = new Promise<never>(() => undefined);
    const hungRemote = {
      put: () => neverResolves,
      get: async () => null,
      head: async () => null,
      delete: async () => undefined,
      list: async () => ({ keys: [], next: null }),
    };
    const hungBlobCache = new AsyncCachedBlobBucket({ remote: hungRemote, maxCacheBytes: 1024 });
    const hungSecretsBackend: AsyncSecretsStoreBackend = {
      async getRecord() {
        return undefined;
      },
      async listConnectionIds() {
        return [];
      },
      async listRecords() {
        return [];
      },
      putRecord: () => neverResolves,
      deleteRecord: () => neverResolves,
      async [Symbol.asyncDispose]() {
        return undefined;
      },
    };
    const hungVault = new EncryptedSecretsVault({
      backend: hungSecretsBackend,
      tenantId: "t-hang",
      kernelId: "k-hang",
      keyRing: { activeKid: "k1", keys: { k1: randomBytes(32) } },
      ownsBackend: true,
    });
    await hungVault.warm();

    const db = new MemoryKvStore();
    onTestFinished(() => db.close());
    const kernel = new KernelDaemon({
      contour: "server",
      kernelId: "k-hang",
      db,
      ownsDb: false,
      blobBucket: hungBlobCache,
      ownsBlobs: true,
      secrets: hungVault,
      ownsSecrets: true,
      shutdownDeadlineMs: 80,
    });
    await kernel.ready;

    kernel.blobs.write(Buffer.from("hung-s3-blob"), "text/plain");
    kernel.secrets.writeConnectionSecrets("c-hang", { apiKey: "hung-pg-secret" });

    const startedAt = Date.now();
    await kernel[Symbol.asyncDispose]();
    const elapsedMs = Date.now() - startedAt;

    expect({
      disposed: kernel.disposed,
      boundedByDeadline: elapsedMs < 1_500,
      blobCacheCleared: hungBlobCache.cacheBytes,
    }).toEqual({
      disposed: true,
      boundedByDeadline: true,
      blobCacheCleared: 0,
    });
  });
});
