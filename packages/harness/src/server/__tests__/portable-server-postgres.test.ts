import { randomBytes, randomUUID } from "node:crypto";

import { createHarnessClient, isRpcContractError, type HarnessClient } from "@inhuman.tools/harness-client";
import { defineTool, InhumanPlugin, type WorkspaceEnvPort } from "@inhuman.tools/plugin-sdk";
import type { FlowAnswer, FlowResult, FlowStep } from "@inhuman.tools/rpc-core";
import { CommitDiffShapeSource } from "@inhuman.tools/scope-plane";
import { pgPoolDriver, PostgresKvStore, PostgresSecretsBackend } from "@inhuman.tools/scope-plane-postgres";
import { Pool } from "pg";
import sharp from "sharp";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { WebSocket } from "ws";
import { z } from "zod";

import {
  AsyncCachedBlobBucket,
  createPortableHarnessServer,
  EncryptedSecretsVault,
  HostRuntimePluginCatalog,
  MemoryAsyncBlobBucket,
  MultiKernelRegistry,
  SecretsAuthError,
  type PortablePrincipal,
  type SecretsKeyRing,
} from "../portable-server.js";
import { listenCompat } from "../testkit/compat-server.js";

const POSTGRES_URL =
  process.env.HARNESS_TEST_POSTGRES_URL ??
  process.env.INHUMAN_TEST_POSTGRES_URL ??
  process.env.DATABASE_URL ??
  "postgres://kley:kley@127.0.0.1:5432/postgres";

async function driveFlow<T>(
  client: HarnessClient,
  initial: FlowResult<T>,
  answer: (step: FlowStep) => FlowAnswer | Promise<FlowAnswer> = () => ({ kind: "dismiss" }),
): Promise<FlowResult<T>> {
  let current = initial;
  while (current.status === "needs_input") {
    current = (await client.flow.submit({
      flowId: current.flowId,
      answer: await answer(current.step),
    })) as FlowResult<T>;
  }
  return current;
}

type WsDelta = {
  readonly subscriptionId: string;
  readonly offset: number;
  readonly upserts: ReadonlyArray<Record<string, unknown>>;
  readonly deletes: readonly string[];
};

type PlaneWsClient = {
  readonly deltas: WsDelta[];
  sendFrame(frame: Record<string, unknown>): void;
  close(): Promise<void>;
};

async function openPlaneWs(url: string, headers: Record<string, string>): Promise<PlaneWsClient> {
  const ws = new WebSocket(url, { headers });
  const deltas: WsDelta[] = [];

  ws.on("message", (raw) => {
    const text = typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8");
    if (text === " ping") {
      ws.send(" pong");
      return;
    }
    if (text === " pong") return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.kind === "shape/delta" && typeof msg.subscriptionId === "string") {
      deltas.push({
        subscriptionId: msg.subscriptionId,
        offset: Number(msg.offset ?? 0),
        upserts: Array.isArray(msg.upserts) ? (msg.upserts as Array<Record<string, unknown>>) : [],
        deletes: Array.isArray(msg.deletes) ? (msg.deletes as string[]) : [],
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
    ws.once("unexpected-response", (_req, res) => {
      reject(new Error(`Unexpected HTTP status ${res.statusCode ?? 0}`));
    });
  });

  return {
    deltas,
    sendFrame(frame: Record<string, unknown>) {
      ws.send(JSON.stringify(frame));
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

async function expectWsRejected(url: string, headers: Record<string, string>): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error(`Expected WS rejection for ${url}, but connection opened`));
    });
    ws.once("error", () => {
      /* handled by unexpected-response */
    });
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function extractVisualIdFromDeltas(deltas: readonly WsDelta[]): string | undefined {
  for (const delta of deltas) {
    for (const row of delta.upserts) {
      const rawJson = row.rowJson ?? row.row_json;
      if (typeof rawJson !== "string") continue;
      const parsed = JSON.parse(rawJson) as {
        readonly tag?: unknown;
        readonly state?: { readonly visualsJson?: unknown };
      };
      if (parsed.tag !== "harness:session:turn" || typeof parsed.state?.visualsJson !== "string") continue;
      const visuals = JSON.parse(parsed.state.visualsJson) as Array<{ readonly id?: unknown }>;
      const id = visuals[0]?.id;
      if (typeof id === "string" && id !== "") return id;
    }
  }
  return undefined;
}

function createVfsPlugin(): InhumanPlugin {
  const vfsConfigSchema = z.object({
    rootLabel: z.string().min(1),
    files: z.record(z.string(), z.string()),
  });

  return new InhumanPlugin({
    projectConfigSchema: vfsConfigSchema,
    activateProject(ctx, rawConfig) {
      const cfg = vfsConfigSchema.parse(rawConfig);
      const env: WorkspaceEnvPort = {
        logicalRoot: ctx.workspacePath,
        resolveCanonicalPathSync: (target) => target,
        probeWriteTarget: (target) => {
          const rel = target.startsWith(`${ctx.workspacePath}/`) ? target.slice(ctx.workspacePath.length + 1) : target;
          const hit = cfg.files[rel];
          return hit !== undefined
            ? { exists: true, isDirectory: false, canonicalPath: target, textContent: hit }
            : { exists: false };
        },
      };
      const vfsRead = defineTool({
        name: "vfs_read",
        description: "Read a file from the tenant's virtual project workspace.",
        class: "read",
        representation: "tool",
        input: z.object({ path: z.string().min(1) }),
        output: z.object({ label: z.string(), content: z.string() }),
        run: (args) => {
          const content = cfg.files[args.path];
          if (content === undefined) {
            throw new Error(`missing virtual file ${args.path}`);
          }
          return { label: cfg.rootLabel, content };
        },
      });
      return { workspaceEnv: env, tools: [vfsRead] };
    },
  });
}

describe("Portable Harness Server over PostgreSQL 18", () => {
  const sharedPool = new Pool({ connectionString: POSTGRES_URL, max: 6 });

  afterAll(async () => {
    await sharedPool.end();
  });

  it("persists kernels, sessions, nodes, assets, and encrypted secrets in PostgreSQL and survives cold stateless restart", async () => {
    const tag = randomUUID().slice(0, 12).replaceAll("-", "_");
    const harnessSchema = `harness_e2e_${tag}`;
    const vaultSchema = `vault_e2e_${tag}`;
    onTestFinished(async () => {
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${harnessSchema}" CASCADE`);
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${vaultSchema}" CASCADE`);
    });

    const masterKey = randomBytes(32);
    const keyRing: SecretsKeyRing = { activeKid: "k1", keys: { k1: masterKey } };
    const remoteBlobs = new MemoryAsyncBlobBucket();
    const allowedOrigin = "https://pg-e2e.example.com";
    const workspaceA = "/virtual/tenant-a/ws";
    const workspaceB = "/virtual/tenant-b/ws";
    const liveSecret = "sk-pg-live-secret-987654321";

    const tenantByKernel = new Map<string, string>([
      ["kernel-a", "tenant-a"],
      ["kernel-b", "tenant-b"],
    ]);

    const catalog = await new HostRuntimePluginCatalog({
      runtimePlugins: { "vfs-plugin": createVfsPlugin() },
    }).warm();

    let postCount = 0;
    const compat = await listenCompat({
      models: [{ id: "m1" }],
      reply: () => {
        postCount += 1;
        if (postCount === 1) {
          return {
            content: "Reading virtual file.",
            finish_reason: "tool_calls",
            tool_calls: [
              {
                id: "call_pg_1",
                type: "function",
                function: {
                  name: "vfs_read",
                  arguments: JSON.stringify({ path: "notes/secret.txt" }),
                },
              },
            ],
          };
        }
        if (postCount === 2) {
          return { content: "TENANT_A_PG_ROUND_1", finish_reason: "stop" };
        }
        return { content: "COLD_POD2_DONE", finish_reason: "stop" };
      },
    });
    onTestFinished(() => compat.close());

    const startPod = async () => {
      const driver = pgPoolDriver(sharedPool);
      const db = new PostgresKvStore(driver, { schema: harnessSchema });
      await db.bootstrap();
      const secretsBackend = new PostgresSecretsBackend(driver, { schema: vaultSchema });
      await secretsBackend.bootstrap();
      const blobBuckets: AsyncCachedBlobBucket[] = [];
      const laneHub = new CommitDiffShapeSource(db);

      const registry = new MultiKernelRegistry({
        db,
        ownsDb: true,
        laneHub,
        ownsLaneHub: true,
        idleEvictMs: 0,
        egressAllowlist: ["127.0.0.1"],
        ...catalog.kernelOptions(),
        createSecretsVault: (kernelId) =>
          new EncryptedSecretsVault({
            backend: secretsBackend,
            keyRing,
            tenantId: tenantByKernel.get(kernelId) ?? kernelId,
            kernelId,
            ownsBackend: false,
          }),
        createBlobBucket: () => {
          const cache = new AsyncCachedBlobBucket({ remote: remoteBlobs, maxCacheBytes: 1024 });
          blobBuckets.push(cache);
          return cache;
        },
      });

      const tokens = new Map<string, PortablePrincipal>([
        ["token-a", { tenantId: "tenant-a", kernelId: "kernel-a", subjectId: "user-a", role: "operator" }],
        ["token-b", { tenantId: "tenant-b", kernelId: "kernel-b", subjectId: "user-b", role: "operator" }],
      ]);

      const server = createPortableHarnessServer({
        registry,
        ownsRegistry: true,
        allowedOrigins: [allowedOrigin],
        authenticate(req) {
          const auth = req.headers.authorization;
          if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return null;
          return tokens.get(auth.slice("Bearer ".length)) ?? null;
        },
      });
      const addr = await server.listen(0, "127.0.0.1");

      let closed = false;
      const dispose = async () => {
        if (closed) return;
        closed = true;
        await server[Symbol.asyncDispose]();
        await Promise.allSettled(blobBuckets.map((bucket) => bucket[Symbol.asyncDispose]()));
        await secretsBackend.close();
      };

      return { addr, db, registry, dispose };
    };

    // --- Pod 1: initial provisioning, secret encryption, virtual workspace turn, tenant isolation ---
    const pod1 = await startPod();
    onTestFinished(() => pod1.dispose());

    const originHeaders = { origin: allowedOrigin };
    const pod1ClientA = createHarnessClient({ baseUrl: pod1.addr.url, token: "token-a", headers: originHeaders });
    const pod1ClientB = createHarnessClient({ baseUrl: pod1.addr.url, token: "token-b", headers: originHeaders });

    expect(
      (await fetch(`${pod1.addr.url}/sessions`, { headers: { ...originHeaders, authorization: "Bearer token-a" } }))
        .status,
    ).toBe(404);

    const adopted = await driveFlow(
      pod1ClientA,
      await pod1ClientA.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "PG Mock OpenAI",
        settings: { baseUrl: compat.baseUrl },
        secrets: { apiKey: liveSecret },
      }),
    );
    if (adopted.status !== "done") throw new Error("expected connection adopt to finish");
    const connId = adopted.result.connectionId;

    // Verify encrypted secret envelope in Postgres contains no plaintext secret.
    const secretRows = await sharedPool.query<{ kid: string; ciphertext: Buffer }>(
      `SELECT kid, ciphertext FROM "${vaultSchema}".harness_connection_secrets WHERE tenant_id = $1 AND kernel_id = $2 AND connection_id = $3`,
      ["tenant-a", "kernel-a", connId],
    );
    expect(secretRows.rows).toHaveLength(1);
    expect(secretRows.rows[0]?.kid).toBe("k1");
    expect(secretRows.rows[0]?.ciphertext.toString("utf8")).not.toContain(liveSecret);

    await expect(
      pod1ClientA.control.projects.create({
        projectId: "proj-a",
        workspacePath: workspaceA,
        kind: "virtual",
        enabledPlugins: ["vfs-plugin"],
        pluginConfigs: {
          "vfs-plugin": {
            rootLabel: "tenant-a-vfs",
            files: { "notes/secret.txt": "TENANT_A_VFS_PAYLOAD" },
          },
        },
      }),
    ).resolves.toMatchObject({ projectId: "proj-a" });

    await expect(
      pod1ClientA.runtime.sessions.create({
        sessionId: "sess-a",
        scope: { kind: "project", projectId: "proj-a" },
      }),
    ).resolves.toMatchObject({ sessionId: "sess-a" });

    const wsAKernel = await openPlaneWs(`${pod1.addr.wsUrl}/kernel`, {
      origin: allowedOrigin,
      authorization: "Bearer token-a",
    });
    onTestFinished(() => wsAKernel.close());
    wsAKernel.sendFrame({
      kind: "presence/update",
      entries: [[1, { seat: { sessionId: "sess-a" } }, 1]],
    });
    wsAKernel.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "recent-a-1",
      lane: "recent_sessions",
      params: { limit: 20 },
    });

    const wsA = await openPlaneWs(`${pod1.addr.wsUrl}/session?sessionId=sess-a`, {
      origin: allowedOrigin,
      authorization: "Bearer token-a",
    });
    onTestFinished(() => wsA.close());
    wsA.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "sub-a",
      lane: "session_nodes",
      params: { sessionId: "sess-a" },
    });
    wsA.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "approvals-a",
      lane: "pending_approvals",
      params: { sessionId: "sess-a" },
    });
    await waitUntil(() => wsA.deltas.some((d) => d.subscriptionId === "sub-a"), 5_000, "pod1 initial session_nodes");

    await expect(
      pod1ClientA.runtime.sessions.patchSettings({
        sessionId: "sess-a",
        connectionId: connId,
        model: "m1",
      }),
    ).resolves.toEqual({ ok: true });

    const pngBytes = await sharp({
      create: { width: 1, height: 1, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } },
    })
      .png()
      .toBuffer();

    await expect(
      pod1ClientA.runtime.turns.start({
        sessionId: "sess-a",
        prompt: "Read notes/secret.txt",
        visuals: [{ mime: "image/png", bytesBase64: pngBytes.toString("base64") }],
      }),
    ).resolves.toMatchObject({ turnId: expect.any(String) });

    await waitUntil(
      () => wsA.deltas.some((delta) => delta.subscriptionId === "approvals-a" && delta.upserts.length > 0),
      10_000,
      "pod1 pending_approvals delta",
    );
    const approvalRow = wsA.deltas.find((delta) => delta.subscriptionId === "approvals-a" && delta.upserts.length > 0)
      ?.upserts[0];
    expect(approvalRow?.kernelId).toBe("kernel-a");

    await expect(
      pod1ClientA.runtime.approvals.decide({
        sessionId: "sess-a",
        approvalId: String(approvalRow?.approvalId ?? ""),
        decision: "allow",
      }),
    ).resolves.toMatchObject({ settled: true });

    await waitUntil(() => compat.posts.length >= 2, 10_000, "pod1 2 compat rounds");
    await waitUntil(
      () => {
        const upserts = JSON.stringify(
          wsA.deltas.filter((d) => d.subscriptionId === "sub-a").flatMap((d) => d.upserts),
        );
        return upserts.includes("TENANT_A_VFS_PAYLOAD") && upserts.includes("TENANT_A_PG_ROUND_1");
      },
      10_000,
      "pod1 session_nodes output",
    );

    let pod1Row = await pod1.db.get("sessions", "sess-a");
    for (let attempt = 0; attempt < 50; attempt += 1) {
      pod1Row = await pod1.db.get("sessions", "sess-a");
      if (pod1Row !== undefined && !pod1Row.running) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(pod1Row?.sessionId).toBe("sess-a");
    expect(pod1Row?.running).toBe(false);
    expect(compat.requestHeaders.length).toBeGreaterThanOrEqual(2);
    expect(compat.requestHeaders.every((h) => h.authorization === `Bearer ${liveSecret}`)).toBe(true);

    const visualId = extractVisualIdFromDeltas(wsA.deltas);
    expect(typeof visualId).toBe("string");
    const pod1Asset = await pod1ClientA.fetchAsset("sess-a", "visuals", visualId!);
    expect(pod1Asset.status).toBe(200);
    expect(Buffer.from(await pod1Asset.arrayBuffer()).equals(pngBytes)).toBe(true);

    // Also persist a non-visual session blob through AsyncCachedBlobBucket and verify Pod 1 -> Pod 2 failover.
    const blobPayload = Buffer.from("POD1_TO_POD2_REGULAR_BLOB_PAYLOAD", "utf8");
    const leaseA1 = await pod1.registry.acquire("kernel-a");
    let blobSha256: string;
    try {
      const ref = leaseA1.kernel.blobs.write(blobPayload, "text/plain");
      blobSha256 = ref.sha256;
      leaseA1.kernel.recordSessionBlob("sess-a", blobSha256, blobPayload.byteLength);
      const sessDoc = await leaseA1.kernel.acquireSession("sess-a");
      if (sessDoc !== undefined) {
        await leaseA1.kernel.flushSession(sessDoc, { force: true });
      }
    } finally {
      leaseA1[Symbol.dispose]();
    }
    const pod1Blob = await pod1ClientA.fetchAsset("sess-a", "blobs", blobSha256);
    expect({
      status: pod1Blob.status,
      nosniff: pod1Blob.headers.get("x-content-type-options"),
      body: await pod1Blob.text(),
    }).toEqual({
      status: 200,
      nosniff: "nosniff",
      body: "POD1_TO_POD2_REGULAR_BLOB_PAYLOAD",
    });

    // Cross-tenant isolation: Tenant B receives 404 on Tenant A's session/assets and 0 rows on recent_sessions.
    await expect(
      pod1ClientB.control.projects.create({
        projectId: "proj-b",
        workspacePath: workspaceB,
        kind: "virtual",
        enabledPlugins: ["vfs-plugin"],
        pluginConfigs: { "vfs-plugin": { rootLabel: "tenant-b-vfs", files: { "other.txt": "B" } } },
      }),
    ).resolves.toMatchObject({ projectId: "proj-b" });

    const crossErr = await pod1ClientB.runtime.sessions
      .patchSettings({ sessionId: "sess-a", model: "x" })
      .catch((error: unknown) => error);
    expect(isRpcContractError(crossErr)).toBe(true);
    expect((crossErr as { code?: string }).code).toBe("NOT_FOUND");
    expect((await pod1ClientB.fetchAsset("sess-a", "visuals", visualId!)).status).toBe(404);
    expect((await pod1ClientB.fetchAsset("sess-a", "blobs", blobSha256)).status).toBe(404);
    await expect(
      expectWsRejected(`${pod1.addr.wsUrl}/session?sessionId=sess-a`, {
        origin: allowedOrigin,
        authorization: "Bearer token-b",
      }),
    ).resolves.toBe(404);

    const wsBKernel = await openPlaneWs(`${pod1.addr.wsUrl}/kernel`, {
      origin: allowedOrigin,
      authorization: "Bearer token-b",
    });
    onTestFinished(() => wsBKernel.close());
    wsBKernel.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "recent-b",
      lane: "recent_sessions",
      params: { limit: 20 },
    });
    await waitUntil(() => wsBKernel.deltas.some((d) => d.subscriptionId === "recent-b"), 5_000, "pod1 recent-b");
    expect(wsBKernel.deltas.find((d) => d.subscriptionId === "recent-b")?.upserts).toEqual([]);

    await wsBKernel.close();
    await wsA.close();
    await wsAKernel.close();
    await pod1.dispose();

    // --- Pod 2: brand new stateless process against same PostgreSQL schemas with empty RAM ---
    const pod2 = await startPod();
    onTestFinished(() => pod2.dispose());

    const pod2ClientA = createHarnessClient({ baseUrl: pod2.addr.url, token: "token-a", headers: originHeaders });

    const coldAsset = await pod2ClientA.fetchAsset("sess-a", "visuals", visualId!);
    expect(coldAsset.status).toBe(200);
    expect(Buffer.from(await coldAsset.arrayBuffer()).equals(pngBytes)).toBe(true);

    const coldBlob = await pod2ClientA.fetchAsset("sess-a", "blobs", blobSha256);
    expect({
      status: coldBlob.status,
      body: await coldBlob.text(),
    }).toEqual({
      status: 200,
      body: "POD1_TO_POD2_REGULAR_BLOB_PAYLOAD",
    });

    const wsAKernel2 = await openPlaneWs(`${pod2.addr.wsUrl}/kernel`, {
      origin: allowedOrigin,
      authorization: "Bearer token-a",
    });
    onTestFinished(() => wsAKernel2.close());
    wsAKernel2.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "recent-a-cold",
      lane: "recent_sessions",
      params: { limit: 20 },
    });
    await waitUntil(
      () =>
        wsAKernel2.deltas.some(
          (d) => d.subscriptionId === "recent-a-cold" && JSON.stringify(d.upserts).includes("sess-a"),
        ),
      5_000,
      "pod2 recent_sessions delta",
    );

    const wsA2 = await openPlaneWs(`${pod2.addr.wsUrl}/session?sessionId=sess-a`, {
      origin: allowedOrigin,
      authorization: "Bearer token-a",
    });
    onTestFinished(() => wsA2.close());
    wsA2.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "sub-a-cold",
      lane: "session_nodes",
      params: { sessionId: "sess-a" },
    });
    await waitUntil(
      () => {
        const upserts = JSON.stringify(
          wsA2.deltas.filter((d) => d.subscriptionId === "sub-a-cold").flatMap((d) => d.upserts),
        );
        return upserts.includes("TENANT_A_VFS_PAYLOAD") && upserts.includes("TENANT_A_PG_ROUND_1");
      },
      5_000,
      "pod2 cold rehydrated session_nodes delta",
    );

    // Second turn on cold Pod 2 must decrypt the persisted API key via warm() without re-adopting.
    await expect(
      pod2ClientA.runtime.turns.start({
        sessionId: "sess-a",
        prompt: "Continue on pod 2",
      }),
    ).resolves.toMatchObject({ turnId: expect.any(String) });
    await waitUntil(() => compat.posts.length >= 3, 10_000, "pod2 3rd compat round");
    await waitUntil(
      () =>
        wsA2.deltas.some(
          (d) => d.subscriptionId === "sub-a-cold" && JSON.stringify(d.upserts).includes("COLD_POD2_DONE"),
        ),
      10_000,
      "pod2 session_nodes completion delta",
    );

    let pod2Row = await pod2.db.get("sessions", "sess-a");
    for (let attempt = 0; attempt < 50; attempt += 1) {
      pod2Row = await pod2.db.get("sessions", "sess-a");
      if (pod2Row !== undefined && !pod2Row.running) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(pod2Row?.running).toBe(false);
    expect(compat.requestHeaders.length).toBeGreaterThanOrEqual(3);
    expect(compat.requestHeaders.every((h) => h.authorization === `Bearer ${liveSecret}`)).toBe(true);
  }, 20_000);

  it("enforces warm(), AAD tenant binding, ciphertext tamper rejection, ordered writes, and key rotation over PostgresSecretsBackend", async () => {
    const tag = randomUUID().slice(0, 12).replaceAll("-", "_");
    const vaultSchema = `vault_crypto_${tag}`;
    const backend = new PostgresSecretsBackend(pgPoolDriver(sharedPool), { schema: vaultSchema });
    onTestFinished(async () => {
      await backend.close();
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${vaultSchema}" CASCADE`);
    });
    await backend.bootstrap();

    const k1 = randomBytes(32);
    const k2 = randomBytes(32);

    const vaultA = new EncryptedSecretsVault({
      backend,
      keyRing: { activeKid: "k1", keys: { k1 } },
      tenantId: "tenant-a",
      kernelId: "kernel-1",
    });
    onTestFinished(() => vaultA[Symbol.asyncDispose]());

    // Async PG backend refuses sync reads before warm().
    expect(() => vaultA.readConnectionSecrets("openai")).toThrow(SecretsAuthError);

    await vaultA.warm();
    // Ordered async write queue: write(v1) -> write(v2) -> delete -> write(v3) must settle on v3.
    vaultA.writeConnectionSecrets("openai", { apiKey: "sk-v1" });
    vaultA.writeConnectionSecrets("openai", { apiKey: "sk-v2" });
    vaultA.deleteConnectionSecrets("openai");
    vaultA.writeConnectionSecrets("openai", { apiKey: "sk-v3-final" });
    vaultA.writeConnectionSecrets("tampered", { apiKey: "sk-tamper-target" });
    await vaultA.flush();

    const rawRow = await sharedPool.query<{ readonly kid: string; readonly ciphertext: Buffer }>(
      `SELECT kid, ciphertext FROM "${vaultSchema}".harness_connection_secrets
       WHERE tenant_id = 'tenant-a' AND kernel_id = 'kernel-1' AND connection_id = 'openai'`,
    );
    expect({
      count: rawRow.rows.length,
      kid: rawRow.rows[0]?.kid,
      leaksPlaintext: rawRow.rows[0]?.ciphertext.toString("utf8").includes("sk-v3-final") ?? true,
    }).toEqual({
      count: 1,
      kid: "k1",
      leaksPlaintext: false,
    });

    // Cross-tenant AAD transplant in Postgres must fail GCM authentication on tenant-b.
    await sharedPool.query(
      `INSERT INTO "${vaultSchema}".harness_connection_secrets
         (tenant_id, kernel_id, connection_id, kid, iv, auth_tag, ciphertext, updated_at_ms)
       SELECT 'tenant-b', kernel_id, connection_id, kid, iv, auth_tag, ciphertext, updated_at_ms
       FROM "${vaultSchema}".harness_connection_secrets
       WHERE tenant_id = 'tenant-a' AND kernel_id = 'kernel-1' AND connection_id = 'openai'`,
    );
    const vaultB = new EncryptedSecretsVault({
      backend,
      keyRing: { activeKid: "k1", keys: { k1 } },
      tenantId: "tenant-b",
      kernelId: "kernel-1",
    });
    onTestFinished(() => vaultB[Symbol.asyncDispose]());
    await vaultB.warm();
    expect(() => vaultB.readConnectionSecrets("openai")).toThrow(SecretsAuthError);

    // 1-byte ciphertext tamper directly in Postgres BYTEA must fail GCM authentication.
    await sharedPool.query(
      `UPDATE "${vaultSchema}".harness_connection_secrets
       SET ciphertext = set_byte(ciphertext, 0, get_byte(ciphertext, 0) # 1)
       WHERE tenant_id = 'tenant-a' AND kernel_id = 'kernel-1' AND connection_id = 'tampered'`,
    );
    const vaultTamperCheck = new EncryptedSecretsVault({
      backend,
      keyRing: { activeKid: "k1", keys: { k1 } },
      tenantId: "tenant-a",
      kernelId: "kernel-1",
    });
    onTestFinished(() => vaultTamperCheck[Symbol.asyncDispose]());
    await vaultTamperCheck.warm();
    expect(() => vaultTamperCheck.readConnectionSecrets("tampered")).toThrow(SecretsAuthError);
    expect(vaultTamperCheck.readConnectionSecrets("openai")).toEqual({ apiKey: "sk-v3-final" });

    // Remove the tampered row before rewrapping all tenant-a secrets from k1 -> k2.
    await backend.deleteRecord("tenant-a", "kernel-1", "tampered");
    const rotateVault = new EncryptedSecretsVault({
      backend,
      keyRing: { activeKid: "k2", keys: { k1, k2 } },
      tenantId: "tenant-a",
      kernelId: "kernel-1",
    });
    onTestFinished(() => rotateVault[Symbol.asyncDispose]());
    const rotated = await rotateVault.rewrapAllAsync();
    expect(rotated).toBe(1);

    // Cold k2-only vault must warm and decrypt cleanly after k1 is retired.
    const coldK2 = new EncryptedSecretsVault({
      backend,
      keyRing: { activeKid: "k2", keys: { k2 } },
      tenantId: "tenant-a",
      kernelId: "kernel-1",
    });
    onTestFinished(() => coldK2[Symbol.asyncDispose]());
    await coldK2.warm();
    expect(coldK2.readConnectionSecrets("openai")).toEqual({ apiKey: "sk-v3-final" });
  });
});
