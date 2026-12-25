import { existsSync } from "node:fs";

import { KERNEL_SCOPE_ID, type ShapeDeltaFrame } from "@inhuman.tools/harness-contract";
import { grantLabel, type GrantRow } from "@inhuman.tools/harness-model";
import { readBlob, readVisual } from "@inhuman.tools/harness-provider-sdk";
import { CommitDiffShapeSource, MemoryKvStore, UpdateLaneHub } from "@inhuman.tools/scope-plane";
import { createSharedPgliteKvStore } from "@inhuman.tools/scope-plane-postgres/pglite";
import { runInAction } from "mobx";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { DbStateStore, jsonToVal, type OwnerParts } from "#harness/extensions/index.js";

import { createKernelTestClients, createTestExtraRpcPlanes, isRpcContractError } from "./rpc-test-helper.js";
import { MemoryBlobBucket } from "../blobs/memory-bucket.js";
import { vacuumDatabaseBlobs } from "../blobs/vacuum.js";
import { MultiKernelRegistry } from "../multi-kernel-registry.js";
import { createPortableHarnessServer } from "../portable-server.js";
import { MemorySecretsVault } from "../secrets.js";

function makeGlobalCommandGrant(id: string, argv0: string): GrantRow {
  const subject = { kind: "command" as const, argv0, spine: [argv0], args: [] };
  return {
    id,
    scope: "global",
    scopeKey: "",
    subject,
    createdAtMs: 1_700_000_000_000,
    expiresAtMs: null,
    source: "settings",
    label: grantLabel(subject),
  };
}

describe("MultiKernelRegistry & server-contour KernelDaemon", () => {
  it("isolates config, grants, kvs, secrets, virtual projects, sessions, and UpdateLaneHub deltas across tenants with zero FS", async () => {
    const db = await createSharedPgliteKvStore("mk_test");
    const laneHub = new UpdateLaneHub(db);
    const registry = new MultiKernelRegistry({ db, ownsDb: false, laneHub, ownsLaneHub: false });
    onTestFinished(async () => {
      await registry[Symbol.asyncDispose]();
      laneHub[Symbol.dispose]();
      await db.close();
    });

    const tenantADeltas: ShapeDeltaFrame[] = [];
    const tenantBDeltas: ShapeDeltaFrame[] = [];
    const tenantASessionDeltas: ShapeDeltaFrame[] = [];
    const tenantBSessionDeltas: ShapeDeltaFrame[] = [];
    const unsubs = [
      laneHub.subscribe(
        {
          kind: "shape/subscribe",
          subscriptionId: "sub-a",
          lane: "kernel_meta",
          params: { kernelId: "tenant-a" },
        },
        (frame) => tenantADeltas.push(frame),
        "client-a",
      ),
      laneHub.subscribe(
        {
          kind: "shape/subscribe",
          subscriptionId: "sub-b",
          lane: "kernel_meta",
          params: { kernelId: "tenant-b" },
        },
        (frame) => tenantBDeltas.push(frame),
        "client-b",
      ),
      laneHub.subscribe(
        {
          kind: "shape/subscribe",
          subscriptionId: "sub-recent-a",
          lane: "recent_sessions",
          params: { kernelId: "tenant-a", limit: 20 },
        },
        (frame) => tenantASessionDeltas.push(frame),
        "client-a",
      ),
      laneHub.subscribe(
        {
          kind: "shape/subscribe",
          subscriptionId: "sub-recent-b",
          lane: "recent_sessions",
          params: { kernelId: "tenant-b", limit: 20 },
        },
        (frame) => tenantBSessionDeltas.push(frame),
        "client-b",
      ),
    ];
    onTestFinished(() => {
      for (const unsub of unsubs) unsub();
    });

    const [leaseA, leaseB] = await Promise.all([registry.acquire("tenant-a"), registry.acquire("tenant-b")]);
    const kernelA = leaseA.kernel;
    const kernelB = leaseB.kernel;
    const clientsA = createKernelTestClients(kernelA, { extraRpcPlanes: createTestExtraRpcPlanes() });
    const clientsB = createKernelTestClients(kernelB);
    onTestFinished(() => {
      clientsA.dispose();
      clientsB.dispose();
    });

    const installErr = await clientsA.local.plugins.install({ spec: "left-pad" }).catch((error: unknown) => error);
    const removeErr = await clientsA.local.plugins.remove({ plugin: "toolkit" }).catch((error: unknown) => error);

    await clientsA.control.kernel.patchConfig({ defaultPermissionMode: "yolo" });
    await clientsB.control.kernel.patchConfig({ defaultPermissionMode: "manual" });
    kernelA.addPersistentGrant(makeGlobalCommandGrant("g-a", "git"));
    kernelB.addPersistentGrant(makeGlobalCommandGrant("g-b", "rg"));
    kernelA.writeKvs([{ form: "kv-set", key: "model", value: "model-alpha" }]);
    kernelB.writeKvs([{ form: "kv-set", key: "model", value: "model-beta" }]);

    kernelA.secrets.writeConnectionSecrets("conn-1", { apiKey: "secret-a" });
    kernelB.secrets.writeConnectionSecrets("conn-1", { apiKey: "secret-b" });
    const secretsBeforeDelete = {
      a: kernelA.secrets.readConnectionSecrets("conn-1"),
      b: kernelB.secrets.readConnectionSecrets("conn-1"),
    };
    kernelA.secrets.deleteConnectionSecrets("conn-1");

    const projA = kernelA.project("kley://team-alpha");
    const projB = kernelB.project("kley://team-beta");
    await Promise.all([projA.ready, projB.ready]);
    const sessionA = await projA.session("sess-tenant-a");
    const sessionB = await projB.session("sess-tenant-b");
    runInAction(() => {
      sessionA.root.projectId = "proj-alpha";
      sessionB.root.projectId = "proj-beta";
    });
    await Promise.all([
      kernelA.flushSession(sessionA.doc, { force: true }),
      kernelB.flushSession(sessionB.doc, { force: true }),
    ]);

    await expect(kernelB.mintSessionDocument("sess-tenant-a", "kley://team-beta")).rejects.toThrow(
      /belongs to another kernel/,
    );

    const dbRowA = await db.get("sessions", "sess-tenant-a");
    const dbRowB = await db.get("sessions", "sess-tenant-b");
    await Promise.all([kernelA.flushKernel(), kernelB.flushKernel()]);

    const scopeARows = await db.scan("scope_nodes", { where: { kernelId: "tenant-a", scopeId: KERNEL_SCOPE_ID } });
    const scopeBRows = await db.scan("scope_nodes", { where: { kernelId: "tenant-b", scopeId: KERNEL_SCOPE_ID } });
    const deltaAIds = tenantADeltas.flatMap((delta) => delta.upserts.map((upsert) => String(upsert["id"])));
    const deltaBIds = tenantBDeltas.flatMap((delta) => delta.upserts.map((upsert) => String(upsert["id"])));
    const recentAIds = new Set(tenantASessionDeltas.flatMap((d) => d.upserts.map((u) => String(u["sessionId"]))));
    const recentBIds = new Set(tenantBSessionDeltas.flatMap((d) => d.upserts.map((u) => String(u["sessionId"]))));

    expect({
      contours: [kernelA.contour, kernelB.contour],
      kernelIds: [kernelA.doc.root.kernelId, kernelB.doc.root.kernelId],
      rootsExist: [existsSync(kernelA.root), existsSync(kernelB.root)],
      localBlocked: [
        isRpcContractError(installErr) ? installErr.code : null,
        isRpcContractError(removeErr) ? removeErr.code : null,
      ],
      modes: [kernelA.doc.root.defaultPermissionMode, kernelB.doc.root.defaultPermissionMode],
      grants: [kernelA.persistentGrants().map((g) => g.id), kernelB.persistentGrants().map((g) => g.id)],
      kvs: [kernelA.doc.root.kvs.model, kernelB.doc.root.kvs.model],
      secretsBeforeDelete,
      secretsAfterDelete: {
        a: kernelA.secrets.readConnectionSecrets("conn-1"),
        b: kernelB.secrets.readConnectionSecrets("conn-1"),
      },
      projects: {
        aHasAlpha: kernelA.hasProject("kley://team-alpha"),
        aHasBeta: kernelA.hasProject("kley://team-beta"),
        bHasBeta: kernelB.hasProject("kley://team-beta"),
      },
      sessions: {
        aHasA: kernelA.hasStoredSession("sess-tenant-a"),
        aHasB: kernelA.hasStoredSession("sess-tenant-b"),
        bHasB: kernelB.hasStoredSession("sess-tenant-b"),
        bHasA: kernelB.hasStoredSession("sess-tenant-a"),
        bAcquireA: await kernelB.acquireSession("sess-tenant-a"),
        dbA: { kernelId: dbRowA?.kernelId, projectId: dbRowA?.projectId },
        dbB: { kernelId: dbRowB?.kernelId, projectId: dbRowB?.projectId },
      },
      deltas: {
        scopeCounts: [scopeARows.length, scopeBRows.length],
        aNonEmpty: deltaAIds.length > 0,
        bNonEmpty: deltaBIds.length > 0,
        aOutsideOwn: deltaAIds.filter((id) => id !== "tenant-a"),
        aLeaksB: deltaAIds.filter((id) => id === "tenant-b"),
        bOutsideOwn: deltaBIds.filter((id) => id !== "tenant-b"),
        bLeaksA: deltaBIds.filter((id) => id === "tenant-a"),
        recentAHasOwn: recentAIds.has("sess-tenant-a"),
        recentALeaksB: recentAIds.has("sess-tenant-b"),
        recentBHasOwn: recentBIds.has("sess-tenant-b"),
        recentBLeaksA: recentBIds.has("sess-tenant-a"),
      },
    }).toEqual({
      contours: ["server", "server"],
      kernelIds: ["tenant-a", "tenant-b"],
      rootsExist: [false, false],
      localBlocked: ["FORBIDDEN", "FORBIDDEN"],
      modes: ["yolo", "manual"],
      grants: [["g-a"], ["g-b"]],
      kvs: ["model-alpha", "model-beta"],
      secretsBeforeDelete: { a: { apiKey: "secret-a" }, b: { apiKey: "secret-b" } },
      secretsAfterDelete: { a: {}, b: { apiKey: "secret-b" } },
      projects: { aHasAlpha: true, aHasBeta: false, bHasBeta: true },
      sessions: {
        aHasA: true,
        aHasB: false,
        bHasB: true,
        bHasA: false,
        bAcquireA: undefined,
        dbA: { kernelId: "tenant-a", projectId: "proj-alpha" },
        dbB: { kernelId: "tenant-b", projectId: "proj-beta" },
      },
      deltas: {
        scopeCounts: [0, 0],
        aNonEmpty: true,
        bNonEmpty: true,
        aOutsideOwn: [],
        aLeaksB: [],
        bOutsideOwn: [],
        bLeaksA: [],
        recentAHasOwn: true,
        recentALeaksB: false,
        recentBHasOwn: true,
        recentBLeaksA: false,
      },
    });

    leaseA[Symbol.dispose]();
    leaseB[Symbol.dispose]();
  });

  it("isolates AsyncLocalStorage blob/visual contexts, DbStateStore logs, and per-kernel blob vacuuming", async () => {
    const db = await createSharedPgliteKvStore("mk_test");
    const bucketA = new MemoryBlobBucket();
    const bucketB = new MemoryBlobBucket();
    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      createBlobBucket: (kernelId) => (kernelId === "tenant-a" ? bucketA : bucketB),
    });
    onTestFinished(async () => {
      await registry[Symbol.asyncDispose]();
      await db.close();
    });

    const [leaseA, leaseB] = await Promise.all([registry.acquire("tenant-a"), registry.acquire("tenant-b")]);
    const kernelA = leaseA.kernel;
    const kernelB = leaseB.kernel;
    const clientsA = createKernelTestClients(kernelA);
    const clientsB = createKernelTestClients(kernelB);
    onTestFinished(() => {
      clientsA.dispose();
      clientsB.dispose();
    });

    const projA = kernelA.project("kley://ws-a");
    const projB = kernelB.project("kley://ws-b");
    await Promise.all([projA.ready, projB.ready]);
    await Promise.all([projA.session("sess-a"), projB.session("sess-b")]);

    const bytesA = Buffer.from("tenant-a-secret-payload");
    const bytesB = Buffer.from("tenant-b-secret-payload");
    const refA = kernelA.blobs.write(bytesA, "text/plain");
    const refB = kernelB.blobs.write(bytesB, "text/plain");
    kernelA.recordSessionBlob("sess-a", refA.sha256, bytesA.byteLength);
    kernelB.recordSessionBlob("sess-b", refB.sha256, bytesB.byteLength);

    const resOwnA = await clientsA.fetchAsset(`/assets/sessions/sess-a/blobs/${refA.sha256}`);
    const resCrossHash = await clientsA.fetchAsset(`/assets/sessions/sess-a/blobs/${refB.sha256}`);
    const resCrossSess = await clientsA.fetchAsset(`/assets/sessions/sess-b/blobs/${refB.sha256}`);
    const resOwnB = await clientsB.fetchAsset(`/assets/sessions/sess-b/blobs/${refB.sha256}`);

    kernelA.visuals.write("sess-a", "vis-shared", Buffer.from("png-a"));
    kernelB.visuals.write("sess-b", "vis-shared", Buffer.from("png-b"));

    const [alsA, alsB] = await Promise.all([
      kernelA.runInStoreContext(async () => {
        await Promise.resolve();
        return {
          blobOwn: Buffer.from(readBlob(refA.sha256) ?? []).toString("utf8"),
          blobOther: readBlob(refB.sha256),
          visOwn: Buffer.from(readVisual("sess-a", "vis-shared") ?? []).toString("utf8"),
          visOther: readVisual("sess-b", "vis-shared"),
        };
      }),
      kernelB.runInStoreContext(async () => {
        await Promise.resolve();
        return {
          blobOwn: Buffer.from(readBlob(refB.sha256) ?? []).toString("utf8"),
          blobOther: readBlob(refA.sha256),
          visOwn: Buffer.from(readVisual("sess-b", "vis-shared") ?? []).toString("utf8"),
          visOther: readVisual("sess-a", "vis-shared"),
        };
      }),
    ]);

    const orphanA = kernelA.blobs.write(Buffer.from("orphan-a"), "text/plain");
    const deleted = await vacuumDatabaseBlobs(
      db,
      { list: () => bucketA.listHashes(), delete: (sha256) => bucketA.deleteHash(sha256) },
      "tenant-a",
    );

    const owner: OwnerParts = { plugin: "notes-plugin", scope: "global", scopeId: "kernel", namespace: "prefs" };
    const storeA = new DbStateStore({ db, kernelId: "tenant-a", sessionRoot: () => undefined });
    const storeB = new DbStateStore({ db, kernelId: "tenant-b", sessionRoot: () => undefined });
    storeA.save(owner, [jsonToVal(["alpha"])]);
    storeB.save(owner, [jsonToVal(["beta"])]);
    await Promise.all([storeA.flush(), storeB.flush()]);

    expect({
      assets: {
        ownA: { status: resOwnA.status, text: await resOwnA.text() },
        crossHash: resCrossHash.status,
        crossSess: resCrossSess.status,
        ownB: { status: resOwnB.status, text: await resOwnB.text() },
      },
      alsA,
      alsB,
      vacuum: {
        deleted,
        refAKept: bucketA.getSync(`sha256/${refA.sha256}`) !== null,
        orphanRemoved: bucketA.getSync(`sha256/${orphanA.sha256}`) === null,
        refBKept: bucketB.getSync(`sha256/${refB.sha256}`) !== null,
      },
      pluginStateLogs: {
        distinct: JSON.stringify(storeA.load(owner)) !== JSON.stringify(storeB.load(owner)),
        countA: (await db.scan("plugin_state_logs", { where: { kernelId: "tenant-a" } })).length,
        countB: (await db.scan("plugin_state_logs", { where: { kernelId: "tenant-b" } })).length,
      },
    }).toEqual({
      assets: {
        ownA: { status: 200, text: "tenant-a-secret-payload" },
        crossHash: 404,
        crossSess: 404,
        ownB: { status: 200, text: "tenant-b-secret-payload" },
      },
      alsA: { blobOwn: "tenant-a-secret-payload", blobOther: null, visOwn: "png-a", visOther: null },
      alsB: { blobOwn: "tenant-b-secret-payload", blobOther: null, visOwn: "png-b", visOther: null },
      vacuum: { deleted: 1, refAKept: true, orphanRemoved: true, refBKept: true },
      pluginStateLogs: { distinct: true, countA: 1, countB: 1 },
    });

    leaseA[Symbol.dispose]();
    leaseB[Symbol.dispose]();
  });

  it("handles idle eviction, TTL auto-eviction, coalesced acquire-during-evict, and cold re-hydration from shared DB", async () => {
    const db = await createSharedPgliteKvStore("mk_test");
    const laneHub = new UpdateLaneHub(db);
    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      laneHub,
      ownsLaneHub: false,
      idleEvictMs: 25,
    });
    onTestFinished(async () => {
      await registry[Symbol.asyncDispose]();
      laneHub[Symbol.dispose]();
      await db.close();
    });

    const leaseA1 = await registry.acquire("tenant-a");
    const leaseB = await registry.acquire("tenant-b");
    const firstKernelA = leaseA1.kernel;
    const firstClientsA = createKernelTestClients(firstKernelA);
    onTestFinished(() => firstClientsA.dispose());

    await firstClientsA.control.kernel.patchConfig({ defaultPermissionMode: "yolo" });
    firstKernelA.addPersistentGrant(makeGlobalCommandGrant("grant-cold", "npm"));
    firstKernelA.writeKvs([{ form: "kv-set", key: "model", value: "cold-model" }]);

    const projA = firstKernelA.project("kley://persisted-ws");
    await projA.ready;
    const sessA = await projA.session("sess-cold-1");
    runInAction(() => {
      sessA.root.manualTitle = "Survives Eviction";
      sessA.root.projectId = "proj-cold";
    });
    await firstKernelA.flushSession(sessA.doc, { force: true });
    await firstKernelA.flushKernel({ force: true });

    await sessA.park();
    const evictWhileLeased = await registry.evict("tenant-a");
    const stillPresentWhileLeased = registry.has("tenant-a");

    leaseA1[Symbol.dispose]();
    await vi.waitFor(() => {
      expect(registry.has("tenant-a")).toBe(false);
    });
    const sessionCountAfterEvict = await db.count("sessions");

    const leaseA2 = await registry.acquire("tenant-a");
    const restoredKernelA = leaseA2.kernel;
    const restoredDoc = await restoredKernelA.acquireSession("sess-cold-1");

    leaseA2[Symbol.dispose]();
    const [coalescedEvicted, leaseA3] = await Promise.all([registry.evict("tenant-a"), registry.acquire("tenant-a")]);

    expect({
      evictWhileLeased,
      stillPresentWhileLeased,
      firstDisposed: firstKernelA.disposed,
      tenantBStillAlive: !leaseB.kernel.disposed,
      sessionCountAfterEvict,
      restored: {
        freshInstance: restoredKernelA !== firstKernelA,
        mode: restoredKernelA.doc.root.defaultPermissionMode,
        grants: restoredKernelA.persistentGrants().map((g) => g.id),
        model: restoredKernelA.doc.root.kvs.model,
        hasProject: restoredKernelA.hasProject("kley://persisted-ws"),
        title: restoredDoc?.root.title,
        projectId: restoredDoc?.root.projectId,
      },
      coalesced: {
        evicted: coalescedEvicted,
        alive: !leaseA3.kernel.disposed,
        freshInstance: leaseA3.kernel !== restoredKernelA,
      },
    }).toEqual({
      evictWhileLeased: false,
      stillPresentWhileLeased: true,
      firstDisposed: true,
      tenantBStillAlive: true,
      sessionCountAfterEvict: 1,
      restored: {
        freshInstance: true,
        mode: "yolo",
        grants: ["grant-cold"],
        model: "cold-model",
        hasProject: true,
        title: "Survives Eviction",
        projectId: "proj-cold",
      },
      coalesced: { evicted: true, alive: true, freshInstance: true },
    });

    await leaseA3[Symbol.asyncDispose]();
    await leaseB[Symbol.asyncDispose]();
  });

  it("cascades Symbol.asyncDispose idempotently and respects ownsDb", async () => {
    const sharedDb = await createSharedPgliteKvStore("mk_dispose");
    const regNoOwn = new MultiKernelRegistry({ db: sharedDb, ownsDb: false });
    const lease1 = await regNoOwn.acquire("t-1");
    const kernel1 = lease1.kernel;
    lease1[Symbol.dispose]();

    await Promise.all([regNoOwn[Symbol.asyncDispose](), regNoOwn[Symbol.asyncDispose]()]);
    const dbOpenAfterNoOwn = (await sharedDb.count("sessions")) >= 0;
    await expect(regNoOwn.acquire("t-2")).rejects.toThrow(/disposed/);

    const regOwn = new MultiKernelRegistry({ db: sharedDb, ownsDb: true });
    const lease2 = await regOwn.acquire("t-2");
    const kernel2 = lease2.kernel;
    lease2[Symbol.dispose]();
    await regOwn[Symbol.asyncDispose]();

    expect({
      regNoOwnDisposed: regNoOwn.disposed,
      kernel1Disposed: kernel1.disposed,
      dbOpenAfterNoOwn,
      kernel2Disposed: kernel2.disposed,
    }).toEqual({
      regNoOwnDisposed: true,
      kernel1Disposed: true,
      dbOpenAfterNoOwn: true,
      kernel2Disposed: true,
    });
    await expect(sharedDb.count("sessions")).rejects.toThrow("count: disposed");
  });

  it("isolates per-kernel stores with resolveStore, deduplicates concurrent acquires, and closes owned stores on eviction", async () => {
    const storeA = new MemoryKvStore();
    const storeB = new MemoryKvStore();
    const resolveStore = vi.fn(async (kernelId: string) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return kernelId.startsWith("tenant-a:")
        ? { db: storeA, laneHub: new CommitDiffShapeSource(storeA), ownsDb: true, ownsLaneHub: true }
        : { db: storeB, laneHub: new CommitDiffShapeSource(storeB), ownsDb: false, ownsLaneHub: true };
    });

    const registry = new MultiKernelRegistry({ resolveStore });
    onTestFinished(async () => {
      await registry[Symbol.asyncDispose]();
      await storeB.close();
    });

    const [leaseA1, leaseA2, leaseB] = await Promise.all([
      registry.acquire("tenant-a:user-1"),
      registry.acquire("tenant-a:user-1"),
      registry.acquire("tenant-b:user-2"),
    ]);

    const projA = leaseA1.kernel.project("/virtual/tenant-a/ws");
    await projA.ready;
    const sessA = await projA.session("sess-iso-a");
    await leaseA1.kernel.flushSession(sessA.doc, { force: true });

    const countsBeforeEvict = [(await storeA.scan("sessions")).length, (await storeB.scan("sessions")).length];
    await sessA.park();
    leaseA1[Symbol.dispose]();
    leaseA2[Symbol.dispose]();
    const evictedA = await registry.evict("tenant-a:user-1");

    expect({
      sameKernelA: leaseA1.kernel === leaseA2.kernel,
      resolveCalls: resolveStore.mock.calls.length,
      dbBindings: [leaseA1.kernel.db === storeA, leaseB.kernel.db === storeB],
      countsBeforeEvict,
      evictedA,
    }).toEqual({
      sameKernelA: true,
      resolveCalls: 2,
      dbBindings: [true, true],
      countsBeforeEvict: [1, 0],
      evictedA: true,
    });
    await expect(storeA.scan("sessions")).rejects.toThrow("scan: disposed");
    await expect(storeB.scan("sessions")).resolves.toEqual([]);

    leaseB[Symbol.dispose]();
  });

  it("reschedules idle eviction timer when a kernel is still busy on first tick and evicts once sessions park", async () => {
    const db = new MemoryKvStore();
    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      idleEvictMs: 25,
    });
    onTestFinished(async () => {
      await registry[Symbol.asyncDispose]();
      await db.close();
    });

    const lease = await registry.acquire("tenant-busy");
    const kernel = lease.kernel;
    const proj = kernel.project("kley://busy-ws");
    await proj.ready;
    const sess = await proj.session("sess-busy-1");

    // Drop the last lease while the session is still live.
    lease[Symbol.dispose]();

    // Wait past the first idleEvictMs tick; kernel must remain resident while session is active.
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(registry.has("tenant-busy")).toBe(true);
    expect(kernel.disposed).toBe(false);

    // Park the session without acquiring/releasing another lease; the rescheduled timer must evict it.
    await sess.park();
    await vi.waitFor(() => {
      expect(registry.has("tenant-busy")).toBe(false);
    });
    expect(kernel.disposed).toBe(true);
  });

  it("enforces maxKernels by evicting the least-recently-used idle kernel without evicting leased kernels", async () => {
    const db = new MemoryKvStore();
    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      maxKernels: 2,
    });
    onTestFinished(async () => {
      await registry[Symbol.asyncDispose]();
      await db.close();
    });

    const lease1 = await registry.acquire("k-1");
    lease1[Symbol.dispose]();

    const lease2 = await registry.acquire("k-2");
    lease2[Symbol.dispose]();

    // Touch k-1 so k-2 becomes least-recently-used.
    const lease1Touch = await registry.acquire("k-1");
    lease1Touch[Symbol.dispose]();

    // Acquiring k-3 at capacity 2 must evict k-2 (LRU) and keep k-1.
    const lease3 = await registry.acquire("k-3");
    expect(registry.has("k-2")).toBe(false);
    expect(registry.has("k-1")).toBe(true);
    expect(registry.has("k-3")).toBe(true);
    expect(registry.size).toBe(2);

    // Hold both k-1 and k-3 leased; acquiring k-4 must not force-evict active kernels.
    const lease1Held = await registry.acquire("k-1");
    const lease4 = await registry.acquire("k-4");
    expect(registry.has("k-1")).toBe(true);
    expect(registry.has("k-3")).toBe(true);
    expect(registry.has("k-4")).toBe(true);
    expect(registry.size).toBe(3);

    lease1Held[Symbol.dispose]();
    lease3[Symbol.dispose]();
    lease4[Symbol.dispose]();

    // Now all three are idle (LRU order: k-1, k-3, k-4). Acquiring k-5 must evict down to maxKernels=2.
    const lease5 = await registry.acquire("k-5");
    expect(registry.size).toBe(2);
    expect(registry.has("k-1")).toBe(false);
    expect(registry.has("k-3")).toBe(false);
    expect(registry.has("k-4")).toBe(true);
    expect(registry.has("k-5")).toBe(true);
    lease5[Symbol.dispose]();
  });

  it("holds KernelLease open for the full UHP SSE stream lifetime and releases it on cancel", async () => {
    const db = await createSharedPgliteKvStore("mk_sse_lease");
    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      idleEvictMs: 30,
      createSecretsVault: () => new MemorySecretsVault(),
    });
    const server = createPortableHarnessServer({
      registry,
      authenticate: (req) => {
        if (req.headers.authorization !== "Bearer sse-secret") return null;
        return { tenantId: "tenant-sse", kernelId: "k-sse-lease", role: "operator" };
      },
    });
    const addr = await server.listen(0, "127.0.0.1");
    onTestFinished(async () => {
      await server[Symbol.asyncDispose]();
      await db.close();
    });

    // Create a run, then park its live session so only the HTTP lease can prevent eviction.
    const createRes = await fetch(`${addr.url}/uhp/v1/runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer sse-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: { kind: "global" }, title: "SSE Lease Test" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { sessionId: string };

    // Open SSE stream before idle eviction fires.
    const streamController = new AbortController();
    const sseRes = await fetch(`${addr.url}/uhp/v1/runs/${encodeURIComponent(created.sessionId)}/events`, {
      method: "GET",
      headers: { authorization: "Bearer sse-secret" },
      signal: streamController.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.body).not.toBeNull();

    const reader = sseRes.body!.getReader();
    onTestFinished(async () => {
      streamController.abort();
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    });

    // Park any live session roots so the SSE lease is the sole anchor keeping the kernel alive.
    const liveKernel = registry.peek("k-sse-lease");
    expect(liveKernel).toBeDefined();
    for (const root of liveKernel!.liveSessionRoots()) {
      const liveSess = liveKernel!.liveSession(root.sessionId);
      if (liveSess !== undefined) {
        await liveSess.park();
      }
    }
    expect(liveKernel!.liveSessionRoots()).toHaveLength(0);

    // Wait well past idleEvictMs; eviction must be blocked while the SSE stream is open.
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(await registry.evict("k-sse-lease")).toBe(false);
    expect(registry.has("k-sse-lease")).toBe(true);

    // Close/cancel the SSE stream; the lease must release and idle eviction must now succeed.
    streamController.abort();
    await reader.cancel().catch(() => undefined);
    await vi.waitFor(() => {
      expect(registry.has("k-sse-lease")).toBe(false);
    });
  });
});
