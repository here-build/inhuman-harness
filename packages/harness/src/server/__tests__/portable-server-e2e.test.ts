import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHarnessClient, isRpcContractError, type HarnessClient } from "@inhuman.tools/harness-client";
import { defineTool, InhumanPlugin, type WorkspaceEnvPort } from "@inhuman.tools/plugin-sdk";
import type { FlowAnswer, FlowResult, FlowStep } from "@inhuman.tools/rpc-core";
import { SqliteKvStore } from "@inhuman.tools/scope-plane-sqlite";
import sharp from "sharp";
import { describe, expect, it, onTestFinished } from "vitest";
import { WebSocket } from "ws";
import { z } from "zod";

import { createKernelTestClients, createTestExtraRpcPlanes } from "./rpc-test-helper.js";
import {
  AsyncCachedBlobBucket,
  createPortableHarnessServer,
  EncryptedSecretsVault,
  HostRuntimePluginCatalog,
  KernelDaemon,
  MemoryAsyncBlobBucket,
  MultiKernelRegistry,
  type PortablePrincipal,
  SecretsAuthError,
  type SecretsKeyRing,
  SqliteSecretsBackend,
} from "../portable-server.js";
import { MemorySecretsVault } from "../secrets.js";
import { listenCompat } from "../testkit/compat-server.js";

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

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

async function httpJson(
  url: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  } = {},
): Promise<{ readonly status: number; readonly json: unknown }> {
  const res = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? null : (JSON.parse(text) as unknown) };
}

type PlaneDelta = {
  readonly subscriptionId: string;
  readonly offset: number;
  readonly upserts: ReadonlyArray<Record<string, unknown>>;
  readonly deletes: readonly string[];
};

type PlaneWsClient = {
  readonly ws: WebSocket;
  readonly deltas: PlaneDelta[];
  sendFrame(frame: Record<string, unknown>): void;
  waitClose(): Promise<number>;
  close(): Promise<void>;
};

async function openPlaneWs(url: string, headers: Record<string, string>): Promise<PlaneWsClient> {
  const ws = new WebSocket(url, { headers });
  const deltas: PlaneDelta[] = [];
  const closed = Promise.withResolvers<number>();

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

  ws.once("close", (code) => {
    closed.resolve(code);
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
    ws.once("unexpected-response", (_req, res) => {
      reject(new Error(`Unexpected HTTP status ${res.statusCode ?? 0}`));
    });
  });

  return {
    ws,
    deltas,
    sendFrame(frame: Record<string, unknown>): void {
      ws.send(JSON.stringify(frame));
    },
    waitClose(): Promise<number> {
      return closed.promise;
    },
    async close(): Promise<void> {
      if (ws.readyState === WebSocket.CLOSED) return;
      ws.close();
      await closed.promise;
    },
  };
}

async function expectWsRejected(url: string, headers: Record<string, string>): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_req, res) => {
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error(`Expected WS rejection for ${url}, but connection opened`));
    });
    ws.once("error", () => {
      /* unexpected-response handles handshake failure */
    });
  });
}

function extractVisualIdFromDeltas(deltas: readonly PlaneDelta[]): string | undefined {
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

describe("Wave 5: EncryptedSecretsVault, HostRuntimePluginCatalog, AsyncCachedBlobBucket, and Portable Server E2E", () => {
  it("encrypts secrets in SQLite with AES-256-GCM, authenticates tenant/kernel AAD, detects tampering, and supports key rotation", () => {
    const dir = tempDir("w5-secrets-");
    const dbPath = join(dir, "secrets.db");
    const backend = new SqliteSecretsBackend(dbPath);
    onTestFinished(() => backend[Symbol.dispose]());

    const k1 = randomBytes(32);
    const k2 = randomBytes(32);
    const keyRing1: SecretsKeyRing = { activeKid: "k1", keys: { k1 } };
    const vaultA = new EncryptedSecretsVault({
      backend,
      keyRing: keyRing1,
      tenantId: "tenant-a",
      kernelId: "kernel-a",
    });

    const plaintextSecret = "sk-super-secret-alpha-987654321";
    vaultA.writeConnectionSecrets("openai-1", { apiKey: plaintextSecret });
    vaultA.writeConnectionSecrets("openai-2", { token: "tok-rot-2" });

    expect(vaultA.readConnectionSecrets("openai-1")).toEqual({ apiKey: plaintextSecret });
    expect(backend.listConnectionIds("tenant-a", "kernel-a").sort()).toEqual(["openai-1", "openai-2"]);

    // Plaintext secret must never appear in raw SQLite row or on disk.
    const rawRow = backend.sqlite
      .prepare(
        "SELECT tenant_id, kernel_id, connection_id, kid, iv, auth_tag, ciphertext FROM encrypted_connection_secrets WHERE tenant_id = ? AND kernel_id = ? AND connection_id = ?",
      )
      .get("tenant-a", "kernel-a", "openai-1") as {
      readonly kid: string;
      readonly iv: Buffer;
      readonly auth_tag: Buffer;
      readonly ciphertext: Buffer;
    };
    expect(rawRow.kid).toBe("k1");
    expect(rawRow.ciphertext.toString("utf8")).not.toContain(plaintextSecret);
    expect(readFileSync(dbPath, "utf8")).not.toContain(plaintextSecret);

    // Copy ciphertext envelope to tenant-b on the same kernel_id: canonical AAD must reject it.
    backend.sqlite
      .prepare(
        `INSERT INTO encrypted_connection_secrets (tenant_id, kernel_id, connection_id, kid, iv, auth_tag, ciphertext, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("tenant-b", "kernel-a", "openai-1", rawRow.kid, rawRow.iv, rawRow.auth_tag, rawRow.ciphertext, Date.now());
    const vaultB = new EncryptedSecretsVault({
      backend,
      keyRing: keyRing1,
      tenantId: "tenant-b",
      kernelId: "kernel-a",
    });
    expect(() => vaultB.readConnectionSecrets("openai-1")).toThrow(SecretsAuthError);

    // Tamper 1 byte in Tenant A's ciphertext: GCM auth tag verification must fail.
    const tampered = Buffer.from(rawRow.ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    backend.sqlite
      .prepare(
        "UPDATE encrypted_connection_secrets SET ciphertext = ? WHERE tenant_id = ? AND kernel_id = ? AND connection_id = ?",
      )
      .run(tampered, "tenant-a", "kernel-a", "openai-1");
    expect(() => vaultA.readConnectionSecrets("openai-1")).toThrow(SecretsAuthError);

    // Delete tampered row, rotate remaining secrets from k1 -> k2, then drop k1 from keyring.
    vaultA.deleteConnectionSecrets("openai-1");
    expect(vaultA.readConnectionSecrets("openai-1")).toEqual({});

    const rotatingVault = new EncryptedSecretsVault({
      backend,
      keyRing: { activeKid: "k2", keys: { k1, k2 } },
      tenantId: "tenant-a",
      kernelId: "kernel-a",
    });
    expect(rotatingVault.rewrapAll()).toBe(1);

    const k2OnlyVault = new EncryptedSecretsVault({
      backend,
      keyRing: { activeKid: "k2", keys: { k2 } },
      tenantId: "tenant-a",
      kernelId: "kernel-a",
    });
    expect(k2OnlyVault.readConnectionSecrets("openai-2")).toEqual({ token: "tok-rot-2" });
  });

  it("warms HostRuntimePluginCatalog with zero plugin disk reads, isolates per-catalog caches, and rejects local plugin installs", async () => {
    const dir = tempDir("w5-plugins-");
    const writeBundled = (rootDir: string, name: string) => {
      mkdirSync(join(rootDir, "skills", "demo-skill"), { recursive: true });
      writeFileSync(join(rootDir, "package.json"), JSON.stringify({ name: `@test/${name}`, version: "0.1.0" }));
      writeFileSync(
        join(rootDir, "plugin.json"),
        JSON.stringify({
          name,
          version: "0.1.0",
          description: `Bundled ${name}`,
          extensions: { "tools.inhuman": { skills: ["./skills/demo-skill"] } },
        }),
      );
      writeFileSync(join(rootDir, "skills", "demo-skill", "SKILL.md"), `---\nname: s-${name}\n---\nHello\n`);
    };

    const pkgA = join(dir, "pack-a");
    const pkgB = join(dir, "pack-b");
    writeBundled(pkgA, "w5-pack-a");
    writeBundled(pkgB, "w5-pack-b");

    const catalogA = await new HostRuntimePluginCatalog({
      includeSeedPackages: false,
      bundledPlugins: [{ npmName: "@test/w5-pack-a", rootPath: pkgA }],
    }).warm();
    const catalogB = await new HostRuntimePluginCatalog({
      includeSeedPackages: false,
      bundledPlugins: [{ npmName: "@test/w5-pack-b", rootPath: pkgB }],
    }).warm();

    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    catalogA.cache.resetDiskReadCount();
    catalogB.cache.resetDiskReadCount();
    const k1 = new KernelDaemon({
      contour: "server",
      kernelId: "srv-1",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      ...catalogA.kernelOptions(),
    });
    const k2 = new KernelDaemon({
      contour: "server",
      kernelId: "srv-2",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      ...catalogB.kernelOptions(),
    });
    onTestFinished(async () => {
      await Promise.all([k1[Symbol.asyncDispose](), k2[Symbol.asyncDispose]()]);
    });
    await Promise.all([k1.ready, k2.ready]);

    const defaultHttpRes = await k1.httpRpc().handleRpc(
      new Request("http://harness.local/rpc/local/plugins/install", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { spec: pkgA } }),
      }),
      {
        requestId: "req-local-test",
        contour: "server",
        remote: true,
        principal: { tenantId: "local", kernelId: k1.kernelId, role: "operator" },
      },
    );

    const clients = createKernelTestClients(k1, {
      contour: "server",
      extraRpcPlanes: createTestExtraRpcPlanes(),
    });
    onTestFinished(() => clients.dispose());
    const installErr = await clients.local.plugins.install({ spec: pkgA }).then(
      () => "ALLOWED",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect({
      warmed: [catalogA.warmed, catalogA.has("w5-pack-a"), catalogB.warmed, catalogB.has("w5-pack-b")],
      distinctCaches: catalogA.cache !== catalogB.cache,
      crossCacheReads: [
        catalogA.cache.fileTextCache.has(join(pkgB, "plugin.json")),
        catalogB.cache.fileTextCache.has(join(pkgA, "plugin.json")),
      ],
      diskReads: [catalogA.cache.diskReadCount, catalogB.cache.diskReadCount],
      kernelCacheRefs: [k1.pluginCache === catalogA.cache, k2.pluginCache === catalogB.cache],
      defaultLocalStatus: defaultHttpRes?.status ?? 404,
      installRejectedServerContour: /"server" contour/.test(installErr),
    }).toEqual({
      warmed: [true, true, true, true],
      distinctCaches: true,
      crossCacheReads: [false, false],
      diskReads: [0, 0],
      kernelCacheRefs: [true, true],
      defaultLocalStatus: 404,
      installRejectedServerContour: true,
    });
  });

  it("isolates tenants across HTTP oRPC v2, WebSocket planes, Electric lanes, and /assets/* while decrypting secrets and supporting eviction/rehydration", async () => {
    const dir = tempDir("w5-e2e-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    const secretsDbPath = join(dir, "secrets.db");
    const secretsBackend = new SqliteSecretsBackend(secretsDbPath);
    onTestFinished(() => secretsBackend[Symbol.dispose]());

    const masterKey = randomBytes(32);
    const keyRing: SecretsKeyRing = { activeKid: "k1", keys: { k1: masterKey } };
    const remoteBlobs = new MemoryAsyncBlobBucket();
    const blobBuckets: AsyncCachedBlobBucket[] = [];
    onTestFinished(async () => {
      await Promise.allSettled(blobBuckets.map((bucket) => bucket[Symbol.asyncDispose]()));
    });

    const vfsConfigSchema = z.object({
      rootLabel: z.string().min(1),
      files: z.record(z.string(), z.string()),
    });
    const vfsPlugin = new InhumanPlugin({
      projectConfigSchema: vfsConfigSchema,
      activateProject(ctx, rawConfig) {
        const cfg = vfsConfigSchema.parse(rawConfig);
        const env: WorkspaceEnvPort = {
          logicalRoot: ctx.workspacePath,
          resolveCanonicalPathSync: (target) => target,
          probeWriteTarget: (target) => {
            const rel = target.startsWith(`${ctx.workspacePath}/`)
              ? target.slice(ctx.workspacePath.length + 1)
              : target;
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

    const catalog = await new HostRuntimePluginCatalog({
      runtimePlugins: { "vfs-plugin": vfsPlugin },
    }).warm();

    const tenantByKernel = new Map<string, string>([
      ["kernel-a", "tenant-a"],
      ["kernel-b", "tenant-b"],
    ]);

    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      idleEvictMs: 0,
      egressAllowlist: ["127.0.0.1"],
      ...catalog.kernelOptions(),
      createSecretsVault: (kernelId) =>
        new EncryptedSecretsVault({
          backend: secretsBackend,
          keyRing,
          tenantId: tenantByKernel.get(kernelId) ?? kernelId,
          kernelId,
        }),
      createBlobBucket: () => {
        const cache = new AsyncCachedBlobBucket({ remote: remoteBlobs, maxCacheBytes: 1024 * 1024 });
        blobBuckets.push(cache);
        return cache;
      },
    });

    const tokens = new Map<string, PortablePrincipal>([
      ["token-a", { tenantId: "tenant-a", kernelId: "kernel-a", role: "operator" }],
      ["token-b", { tenantId: "tenant-b", kernelId: "kernel-b", role: "operator" }],
      ["token-impostor", { tenantId: "tenant-c", kernelId: "kernel-a", role: "operator" }],
    ]);

    const server = createPortableHarnessServer({
      registry,
      allowedOrigins: ["https://app.example.com"],
      authenticate: (req) => {
        const auth = req.headers.authorization;
        if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return null;
        return tokens.get(auth.slice("Bearer ".length)) ?? null;
      },
    });
    onTestFinished(() => server[Symbol.asyncDispose]());

    const compat = await listenCompat({
      models: [{ id: "m1" }],
      reply: (post) => {
        const body = post as { messages?: Array<{ role?: string; content?: string }> };
        const toolMsg = (body.messages ?? []).find((msg) => msg.role === "tool");
        if (toolMsg === undefined) {
          return {
            content: "",
            finish_reason: "tool_calls",
            tool_calls: [
              {
                id: "call_vfs_1",
                type: "function",
                function: { name: "vfs_read", arguments: JSON.stringify({ path: "secret.txt" }) },
              },
            ],
          };
        }
        return {
          content: `Verified tool output: ${String(toolMsg.content ?? "")}`,
          finish_reason: "stop",
        };
      },
    });
    onTestFinished(() => compat.close());

    const addr = await server.listen(0, "127.0.0.1");
    const allowedOrigin = "https://app.example.com";
    const originHeaders = { origin: allowedOrigin };
    const clientA = createHarnessClient({ baseUrl: addr.url, token: "token-a", headers: originHeaders });
    const clientB = createHarnessClient({ baseUrl: addr.url, token: "token-b", headers: originHeaders });

    // 1. Health, Origin, Auth, removed /sessions*, and kernel-tenant binding checks.
    expect(await httpJson(`${addr.url}/healthz`)).toEqual({ status: 200, json: { ok: true } });
    expect((await httpJson(`${addr.url}/healthz`, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect(
      (await httpJson(`${addr.url}/rpc/runtime/sessions/create`, { method: "POST", headers: originHeaders })).status,
    ).toBe(401);
    expect(
      (
        await httpJson(`${addr.url}/assets/sessions/sess-a/visuals/v1`, {
          headers: { ...originHeaders, authorization: "Bearer bad" },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await httpJson(`${addr.url}/sessions`, {
          headers: { ...originHeaders, authorization: "Bearer token-a" },
        })
      ).status,
    ).toBe(404);

    // 2. Configure Tenant A connection with encrypted secret + virtual VFS project via HTTP oRPC v2 + driveFlow.
    const liveSecret = "sk-live-tenant-a-secret-42";
    const adopted = await driveFlow(
      clientA,
      await clientA.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "Work",
        settings: { baseUrl: compat.baseUrl },
        secrets: { apiKey: liveSecret },
      }),
    );
    if (adopted.status !== "done") throw new Error("expected connection adopt to finish");
    const adoptedId = adopted.result.connectionId;
    expect(readFileSync(secretsDbPath, "utf8")).not.toContain(liveSecret);

    // Once kernel-a is bound to tenant-a, another tenant cannot bind to kernel-a.
    const impostorRes = await httpJson(`${addr.url}/rpc/runtime/sessions/create`, {
      method: "POST",
      headers: {
        origin: allowedOrigin,
        authorization: "Bearer token-impostor",
        "content-type": "application/json",
      },
      body: { json: { sessionId: "sess-impostor", scope: { kind: "global" } } },
    });
    expect(impostorRes.status).toBe(403);

    const workspaceA = "/virtual/tenant-a/ws";
    await expect(
      clientA.control.projects.create({
        projectId: "proj-a",
        workspacePath: workspaceA,
        kind: "virtual",
        title: "Tenant A Virtual Repo",
        enabledPlugins: ["vfs-plugin"],
        pluginConfigs: {
          "vfs-plugin": {
            rootLabel: "tenant-a-vfs",
            files: { "secret.txt": "TENANT_A_VFS_PAYLOAD" },
          },
        },
      }),
    ).resolves.toMatchObject({ projectId: "proj-a" });

    // Explicitly create session via HTTP RPC before opening WS /session?sessionId=sess-a.
    await expect(
      clientA.runtime.sessions.create({
        sessionId: "sess-a",
        scope: { kind: "project", projectId: "proj-a" },
      }),
    ).resolves.toMatchObject({ sessionId: "sess-a" });

    // 3. Connect Tenant A WS to /kernel (seat presence + active/recent_sessions) & /session (session_nodes + pending_approvals),
    // run mocked-LLM turn with visual attachment + tool execution, decide approval, and read visual via /assets/*.
    const wsAKernel = await openPlaneWs(`${addr.wsUrl}/kernel`, {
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
      subscriptionId: "recent-a",
      lane: "recent_sessions",
      params: { limit: 20 },
    });

    const wsA = await openPlaneWs(`${addr.wsUrl}/session?sessionId=sess-a`, {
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

    await expect(
      clientA.runtime.sessions.patchSettings({
        sessionId: "sess-a",
        connectionId: adoptedId,
        model: "m1",
      }),
    ).resolves.toEqual({ ok: true });

    const pngBytes = await sharp({
      create: { width: 1, height: 1, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();

    await expect(
      clientA.runtime.turns.start({
        sessionId: "sess-a",
        prompt: "read secret.txt",
        visuals: [{ mime: "image/png", bytesBase64: pngBytes.toString("base64") }],
      }),
    ).resolves.toMatchObject({ turnId: expect.any(String) });

    await waitUntil(
      () => wsA.deltas.some((delta) => delta.subscriptionId === "approvals-a" && delta.upserts.length > 0),
      10_000,
      "Tenant A pending_approvals delta",
    );
    const approvalRow = wsA.deltas.find((delta) => delta.subscriptionId === "approvals-a" && delta.upserts.length > 0)
      ?.upserts[0];
    expect(approvalRow?.kernelId).toBe("kernel-a");

    await expect(
      clientA.runtime.approvals.decide({
        sessionId: "sess-a",
        approvalId: String(approvalRow?.approvalId ?? ""),
        decision: "allow",
      }),
    ).resolves.toMatchObject({ settled: true });

    await waitUntil(
      () => {
        const upserts = JSON.stringify(
          wsA.deltas.filter((d) => d.subscriptionId === "sub-a").flatMap((d) => d.upserts),
        );
        return upserts.includes("Verified tool output") && upserts.includes("TENANT_A_VFS_PAYLOAD");
      },
      10_000,
      "Tenant A shape/delta assistant response",
    );
    await waitUntil(() => compat.posts.length >= 2, 10_000, "2 compat rounds");

    let sessARow = await db.get("sessions", "sess-a");
    for (let attempt = 0; attempt < 50; attempt += 1) {
      sessARow = await db.get("sessions", "sess-a");
      if (sessARow !== undefined && !sessARow.running) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(sessARow?.running).toBe(false);
    expect(compat.requestHeaders.length).toBeGreaterThanOrEqual(2);
    expect(compat.requestHeaders.every((h) => h.authorization === `Bearer ${liveSecret}`)).toBe(true);

    await waitUntil(
      () =>
        wsAKernel.deltas.some(
          (delta) => delta.subscriptionId === "recent-a" && JSON.stringify(delta.upserts).includes("sess-a"),
        ),
      10_000,
      "Tenant A recent_sessions delta",
    );

    const visualId = extractVisualIdFromDeltas(wsA.deltas);
    expect(typeof visualId).toBe("string");
    const assetRes = await clientA.fetchAsset("sess-a", "visuals", visualId!);
    expect(assetRes.status).toBe(200);
    expect(Buffer.from(await assetRes.arrayBuffer()).equals(pngBytes)).toBe(true);
    const etag = assetRes.headers.get("etag");
    expect(etag).toBe(`"visual-${visualId!}"`);
    expect(
      (await clientA.fetchAsset("sess-a", "visuals", visualId!, { headers: { "if-none-match": etag! } })).status,
    ).toBe(304);

    // 4. Cross-tenant isolation: Tenant B must never see, mutate, subscribe, or read assets from Tenant A.
    const workspaceB = "/virtual/tenant-b/ws";
    await expect(
      clientB.control.projects.create({
        projectId: "proj-b",
        workspacePath: workspaceB,
        kind: "virtual",
        enabledPlugins: ["vfs-plugin"],
        pluginConfigs: { "vfs-plugin": { rootLabel: "tenant-b-vfs", files: { "other.txt": "B" } } },
      }),
    ).resolves.toMatchObject({ projectId: "proj-b" });

    const crossPatchErr = await clientB.runtime.sessions
      .patchSettings({ sessionId: "sess-a", model: "x" })
      .catch((error: unknown) => error);
    expect(isRpcContractError(crossPatchErr)).toBe(true);
    expect((crossPatchErr as { code?: string }).code).toBe("NOT_FOUND");

    const crossProjErr = await clientB.control.projects
      .patch({ projectId: "proj-a", title: "Hijack" })
      .catch((error: unknown) => error);
    expect(isRpcContractError(crossProjErr)).toBe(true);
    expect((crossProjErr as { code?: string }).code).toBe("NOT_FOUND");

    expect((await clientB.fetchAsset("sess-a", "visuals", visualId!)).status).toBe(404);

    await expect(
      expectWsRejected(`${addr.wsUrl}/session?sessionId=sess-a`, {
        origin: allowedOrigin,
        authorization: "Bearer token-b",
      }),
    ).resolves.toBe(404);

    await expect(
      expectWsRejected(`${addr.wsUrl}/session?path=${encodeURIComponent(workspaceB)}&sessionId=sess-a`, {
        origin: allowedOrigin,
        authorization: "Bearer token-b",
      }),
    ).resolves.toBe(404);

    const wsBKernel = await openPlaneWs(`${addr.wsUrl}/kernel`, {
      origin: allowedOrigin,
      authorization: "Bearer token-b",
    });
    onTestFinished(() => wsBKernel.close());

    wsBKernel.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "probe-recent-b",
      lane: "recent_sessions",
      params: { limit: 20 },
    });
    wsBKernel.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "probe-cross",
      lane: "session_nodes",
      params: { sessionId: "sess-a" },
    });
    await waitUntil(
      () =>
        wsBKernel.deltas.some((d) => d.subscriptionId === "probe-recent-b") &&
        wsBKernel.deltas.some((d) => d.subscriptionId === "probe-cross"),
      5_000,
      "Tenant B zero-row initial delta",
    );
    expect(wsBKernel.deltas.find((d) => d.subscriptionId === "probe-recent-b")?.upserts).toEqual([]);
    expect(wsBKernel.deltas.find((d) => d.subscriptionId === "probe-cross")?.upserts).toEqual([]);

    const closePromise = wsBKernel.waitClose();
    wsBKernel.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "attack-kernel",
      lane: "session_nodes",
      params: { kernelId: "kernel-a", sessionId: "sess-a" },
    });
    await expect(closePromise).resolves.toBe(1008);

    // 5. Idle eviction & cold re-hydration from harness.db & shared remote BlobBucket.
    await wsAKernel.close();
    await wsA.close();
    await waitUntil(
      () => {
        void registry.evictIdleNow();
        return !registry.has("kernel-a");
      },
      2_000,
      "kernel-a idle eviction after last seat/WS disconnect",
    );
    expect(registry.has("kernel-a")).toBe(false);

    // Rehydrate cold kernel via /assets/* and via WS session_nodes subscription.
    const rehydratedAsset = await clientA.fetchAsset("sess-a", "visuals", visualId!);
    expect(rehydratedAsset.status).toBe(200);
    expect(Buffer.from(await rehydratedAsset.arrayBuffer()).equals(pngBytes)).toBe(true);

    const wsA2 = await openPlaneWs(`${addr.wsUrl}/session?sessionId=sess-a`, {
      origin: allowedOrigin,
      authorization: "Bearer token-a",
    });
    onTestFinished(() => wsA2.close());
    wsA2.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "rehydrated-nodes",
      lane: "session_nodes",
      params: { sessionId: "sess-a" },
    });
    await waitUntil(
      () =>
        wsA2.deltas.some(
          (d) => d.subscriptionId === "rehydrated-nodes" && JSON.stringify(d.upserts).includes("TENANT_A_VFS_PAYLOAD"),
        ),
      5_000,
      "rehydrated session_nodes delta",
    );
  }, 30_000);

  it("supports prepareRequest hook for virtual project/session auto-provisioning and HTTP route rewriting", async () => {
    const dir = tempDir("w5-prepare-hooks-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    const registry = new MultiKernelRegistry({ db, ownsDb: false });
    const server = createPortableHarnessServer({
      registry,
      authenticate: (req) => {
        if (req.headers.authorization !== "Bearer token-a") return null;
        return { tenantId: "tenant-a", kernelId: "tenant-a:u1", subjectId: "u1", role: "operator" };
      },
      async prepareRequest({ kind, req, principal, kernel }) {
        const url = new URL(req.url ?? "/", "http://portable.invalid");
        if (kind === "http") {
          if (url.pathname.startsWith("/alias/")) {
            req.url = `${url.pathname.slice("/alias".length)}${url.search}`;
          }
          return;
        }
        if (url.pathname !== "/session" || url.searchParams.has("path")) return;
        const sessionId = url.searchParams.get("sessionId");
        const projectId = url.searchParams.get("projectId") ?? "default-proj";
        const workspacePath = `/virtual/${principal.tenantId}/${projectId}`;
        if (!kernel.hasProject(workspacePath)) {
          await kernel.createProject({ workspacePath, projectId, kind: "virtual" });
        }
        if (
          sessionId !== null &&
          sessionId !== "" &&
          !kernel.hasStoredSession(sessionId) &&
          kernel.liveSession(sessionId) === undefined
        ) {
          await kernel.createSession({ sessionId, scope: { kind: "project", projectId } });
        }
        req.url = `/session?path=${encodeURIComponent(workspacePath)}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ""}`;
      },
    });
    onTestFinished(() => server[Symbol.asyncDispose]());

    const addr = await server.listen(0, "127.0.0.1");
    const client = createHarnessClient({ baseUrl: addr.url, token: "token-a" });
    const aliasedClient = createHarnessClient({ baseUrl: `${addr.url}/alias`, token: "token-a" });

    const ws = await openPlaneWs(`${addr.wsUrl}/session?sessionId=auto-sess-1&projectId=proj-auto`, {
      authorization: "Bearer token-a",
    });
    onTestFinished(() => ws.close());
    await expect(
      client.runtime.sessions.patchSettings({ sessionId: "auto-sess-1", context: "hooks" }),
    ).resolves.toEqual({ ok: true });

    const sessionRow = await db.get("sessions", "auto-sess-1");
    expect(sessionRow?.projectId).toBe("proj-auto");

    await expect(
      aliasedClient.control.projects.create({
        projectId: "proj-aliased",
        workspacePath: "/virtual/tenant-a/aliased",
        kind: "virtual",
      }),
    ).resolves.toMatchObject({ projectId: "proj-aliased" });
  }, 15_000);
});
