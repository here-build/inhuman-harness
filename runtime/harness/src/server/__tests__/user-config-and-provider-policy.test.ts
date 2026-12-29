import { createServer } from "node:http";

import { createHarnessClient, isRpcContractError } from "@inhuman.tools/harness-peer/client";
import { HARNESS_CONSTITUTION } from "@inhuman.tools/harness-model";
import { runInAction } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  createPortableHarnessServer,
  MemoryKvStore,
  MultiKernelRegistry,
  parseConfigInvalidationPayload,
  resolveUpstreamHeadersForUrl,
  runWithUpstreamHeaders,
  UsageWebhookReporter,
  UserConfigPuller,
  type HarnessUsageEvent,
  type PortablePrincipal,
} from "../portable-server.js";

function listenJsonServer(
  handler: (
    body: Record<string, unknown>,
  ) => Promise<{ status: number; json?: unknown }> | { status: number; json?: unknown },
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const parsed =
        chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
      const out = await handler(parsed);
      res.writeHead(out.status, out.json !== undefined ? { "content-type": "application/json" } : undefined);
      res.end(out.json !== undefined ? JSON.stringify(out.json) : undefined);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") throw new Error("expected tcp address");
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((_resolve) => srv.close(() => _resolve())),
      });
    });
  });
}

describe("systemPrompt layering, pull config SWR/invalidation, and providerPolicy", () => {
  it("keeps HARNESS_CONSTITUTION intact while layering global default, per-user pull, and per-provider systemPrompt", async () => {
    const db = new MemoryKvStore();
    const registry = new MultiKernelRegistry({
      db,
      ownsDb: true,
      defaultSystemPrompt: "Global product system prompt.",
      systemPromptByProvider: {
        "openai-compat": "Provider addendum for openai-compat.",
      },
    });
    onTestFinished(async () => {
      await registry[Symbol.asyncDispose]();
    });

    const lease = await registry.acquire("acme:u1", { tenantId: "acme" });
    onTestFinished(() => lease[Symbol.dispose]());
    const kernel = lease.kernel;

    // Default product prompt without user override.
    expect(kernel.resolveSystemPrompt()).toBe("Global product system prompt.");

    // Append mode preserves global default + user override.
    kernel.setSystemPromptConfig({
      systemPrompt: "User-specific addendum.",
      mode: "append",
    });
    expect(kernel.resolveSystemPrompt()).toBe("Global product system prompt.\n\nUser-specific addendum.");

    // Replace mode replaces global default (while HARNESS_CONSTITUTION stays separate in SessionDaemon).
    kernel.setSystemPromptConfig({
      systemPrompt: "Custom tenant system prompt.",
      mode: "replace",
      byProvider: {
        "org-conn": "Per-connection addendum.",
      },
    });
    expect(kernel.resolveSystemPrompt({ connectionId: "org-conn" })).toBe(
      "Custom tenant system prompt.\n\nPer-connection addendum.",
    );

    // Verify SessionDaemon preserves HARNESS_CONSTITUTION alongside product systemPrompt.
    await kernel.createProject({
      projectId: "p1",
      workspacePath: "virtual://acme/p1",
      kind: "virtual",
    });
    const project = kernel.project("virtual://acme/p1");
    await project.ready;
    const session = await project.session("s1");
    // Exercise turn minting to inspect the frozen genesis constitution string.
    runInAction(() => {
      session.root.kvs.connection = "org-conn";
    });
    await session.startTurn({ prompt: "hello" }).catch(() => undefined);
    const genesis = session.root.head?.turnTail;
    expect(genesis).toBeDefined();
    if (genesis !== null && genesis !== undefined && "constitution" in genesis) {
      expect(genesis.constitution).toContain(HARNESS_CONSTITUTION.trim());
      expect(genesis.constitution).toContain("Custom tenant system prompt.");
      expect(genesis.constitution).toContain("Per-connection addendum.");
    }
  });

  it("pulls per-user config on demand, serves fresh cache, revalidates SWR after staleTtlMs, and handles NOTIFY invalidation without waking cold kernels", async () => {
    let version = 1;
    let fetchCount = 0;
    const configServer = await listenJsonServer((body) => {
      fetchCount += 1;
      return {
        status: 200,
        json: {
          systemPrompt: `Prompt v${version} for ${String(body.kernelId)}`,
          systemPromptMode: "replace",
          bots: [
            {
              name: "helper",
              description: "Declarative bot",
              instructions: `Bot instructions v${version}`,
            },
          ],
        },
      };
    });
    onTestFinished(() => configServer.close());

    let clockMs = 1_000_000;
    const puller = new UserConfigPuller({
      configUrl: configServer.url,
      staleTtlMs: 3_600_000, // 1 hour failsafe
      now: () => clockMs,
    });

    const db = new MemoryKvStore();
    const registry = new MultiKernelRegistry({ db, ownsDb: true });
    onTestFinished(async () => {
      await registry[Symbol.asyncDispose]();
    });

    const principal: PortablePrincipal = { tenantId: "acme", kernelId: "acme:u1", role: "client", subjectId: "u1" };

    // Cold kernel: nothing fetched before first acquire.
    expect(fetchCount).toBe(0);

    const lease = await registry.acquire(principal.kernelId, { tenantId: principal.tenantId });
    onTestFinished(() => lease[Symbol.dispose]());

    // First call blocks and populates config + declarative bots.
    await puller.ensureApplied(principal, lease.kernel);
    expect(fetchCount).toBe(1);
    expect(lease.kernel.resolveSystemPrompt()).toBe("Prompt v1 for acme:u1");
    expect(lease.kernel.doc.root.bots.helper).toBeDefined();

    // Fresh cache: zero extra HTTP requests.
    await puller.ensureApplied(principal, lease.kernel);
    expect(fetchCount).toBe(1);

    // Advance clock past 1h SWR failsafe: returns immediately, refreshes in background.
    version = 2;
    clockMs += 3_600_001;
    await puller.ensureApplied(principal, lease.kernel);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fetchCount).toBe(2);
    expect(lease.kernel.resolveSystemPrompt()).toBe("Prompt v2 for acme:u1");

    // Postgres NOTIFY invalidation refreshes resident kernel in background.
    version = 3;
    const target = parseConfigInvalidationPayload(JSON.stringify({ tenantId: "acme" }));
    expect(puller.invalidate(target, registry)).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fetchCount).toBe(3);
    expect(lease.kernel.resolveSystemPrompt()).toBe("Prompt v3 for acme:u1");

    // Evict kernel (now cold) -> NOTIFY marks cache stale without waking kernel or fetching.
    lease[Symbol.dispose]();
    await registry.evict(principal.kernelId, { force: true });
    version = 4;
    puller.invalidate(parseConfigInvalidationPayload("acme:u1"), registry);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchCount).toBe(3); // Cold kernel stayed cold!

    // Next on-demand acquire pulls v4 immediately.
    const lease2 = await registry.acquire(principal.kernelId, { tenantId: principal.tenantId });
    onTestFinished(() => lease2[Symbol.dispose]());
    await puller.ensureApplied(principal, lease2.kernel);
    expect(fetchCount).toBe(4);
    expect(lease2.kernel.resolveSystemPrompt()).toBe("Prompt v4 for acme:u1");
  });

  it("enforces providerPolicy: client can add/edit/delete general completion providers but is forbidden from auxiliary (embedding/decision), MCP, and managed connections", async () => {
    const db = new MemoryKvStore();
    const registry = new MultiKernelRegistry({
      db,
      ownsDb: true,
      egressAllowlist: ["127.0.0.1", "localhost"],
      providerPolicy: {
        allowedClientAbilities: ["completion"],
      },
    });
    const server = createPortableHarnessServer({
      registry,
      ownsRegistry: true,
      egressAllowlist: ["127.0.0.1", "localhost"],
      authenticate: (req) => {
        const auth = req.headers.authorization;
        if (auth === "Bearer op") {
          return { tenantId: "acme", kernelId: "acme:u1", role: "operator", subjectId: "op" };
        }
        if (auth === "Bearer cli") {
          return { tenantId: "acme", kernelId: "acme:u1", role: "client", subjectId: "u1" };
        }
        return null;
      },
    });
    const addr = await server.listen(0, "127.0.0.1");
    onTestFinished(async () => {
      await server[Symbol.asyncDispose]();
    });

    // Seed a managed org connection directly on the kernel.
    const lease = await registry.acquire("acme:u1", { tenantId: "acme" });
    await lease.kernel.upsertManagedConnection({
      id: "org-general",
      driver: "openai-compat",
      name: "Org Model",
      settings: { baseUrl: "http://127.0.0.1:9999/v1" },
      secrets: { apiKey: "sk-org" },
    });
    lease[Symbol.dispose]();

    const clientRpc = createHarnessClient({
      baseUrl: addr.url,
      headers: { authorization: "Bearer cli" },
    });

    // 1. Client CAN create a general completion provider (openai-compat).
    const created = await clientRpc.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "My Custom LLM",
      settings: { baseUrl: "http://127.0.0.1:9998/v1" },
      secrets: { apiKey: "sk-user" },
    });
    expect(created.status).toBe("done");
    const userConnId = created.status === "done" ? created.result.connectionId : "";
    expect(userConnId).not.toBe("");

    // 2. Client CAN patch and delete its own general provider.
    await expect(
      clientRpc.control.connections.patch({ connectionId: userConnId, name: "Renamed LLM" }),
    ).resolves.toEqual({
      ok: true,
    });
    await expect(clientRpc.control.connections.delete({ connectionId: userConnId })).resolves.toEqual({
      deleted: true,
    });

    // 3. Client CANNOT create an embedding/decision auxiliary provider.
    let auxErr: unknown;
    try {
      await clientRpc.control.connections.create({
        source: { kind: "driver", driver: "auxiliary-openai-compat" },
        name: "Unauthorized Judge",
        settings: { baseUrl: "http://127.0.0.1:9997/v1" },
        secrets: { apiKey: "sk-judge" },
      });
    } catch (err) {
      auxErr = err;
    }
    expect(isRpcContractError(auxErr) && auxErr.code === "FORBIDDEN").toBe(true);

    // 4. Client CANNOT create an MCP connection.
    let mcpErr: unknown;
    try {
      await clientRpc.control.connections.create({
        source: { kind: "mcp", input: "https://mcp.example.com/sse" },
        name: "Unauthorized MCP",
      });
    } catch (err) {
      mcpErr = err;
    }
    expect(isRpcContractError(mcpErr) && mcpErr.code === "FORBIDDEN").toBe(true);

    // 5. Client CANNOT patch or delete a managed org connection.
    let patchManagedErr: unknown;
    try {
      await clientRpc.control.connections.patch({ connectionId: "org-general", name: "Hijacked" });
    } catch (err) {
      patchManagedErr = err;
    }
    expect(isRpcContractError(patchManagedErr) && patchManagedErr.code === "FORBIDDEN").toBe(true);

    let deleteManagedErr: unknown;
    try {
      await clientRpc.control.connections.delete({ connectionId: "org-general" });
    } catch (err) {
      deleteManagedErr = err;
    }
    expect(isRpcContractError(deleteManagedErr) && deleteManagedErr.code === "FORBIDDEN").toBe(true);

    // 6. Client STILL CANNOT call other control procedures like projects.delete.
    let projErr: unknown;
    try {
      await clientRpc.control.projects.delete({ projectId: "any" });
    } catch (err) {
      projErr = err;
    }
    expect(isRpcContractError(projErr) && projErr.code === "FORBIDDEN").toBe(true);
  });

  it("scopes upstreamHeaders strictly to allowlisted hosts and batches usage events to UsageWebhookReporter", async () => {
    // Upstream headers are injected ONLY for allowlisted hosts (never third-party public APIs).
    runWithUpstreamHeaders(
      {
        headers: { "x-capability-token": "cap-secret-123" },
        allowHosts: ["kley.internal", "*.corp.local"],
      },
      () => {
        expect(resolveUpstreamHeadersForUrl("http://kley.internal:8788/mcp")).toEqual({
          "x-capability-token": "cap-secret-123",
        });
        expect(resolveUpstreamHeadersForUrl("https://api.corp.local/v1/chat/completions")).toEqual({
          "x-capability-token": "cap-secret-123",
        });
        expect(resolveUpstreamHeadersForUrl("https://api.openai.com/v1/chat/completions")).toEqual({});
      },
    );

    // Fail-closed when allowHosts is empty.
    runWithUpstreamHeaders({ headers: { "x-capability-token": "cap-secret-123" }, allowHosts: [] }, () => {
      expect(resolveUpstreamHeadersForUrl("http://kley.internal:8788/mcp")).toEqual({});
    });

    // UsageWebhookReporter batches and flushes events to webhook.
    const receivedBatches: HarnessUsageEvent[][] = [];
    const webhook = await listenJsonServer((body) => {
      if (Array.isArray(body.events)) {
        receivedBatches.push(body.events as HarnessUsageEvent[]);
      }
      return { status: 200, json: { ok: true } };
    });
    onTestFinished(() => webhook.close());

    const reporter = new UsageWebhookReporter({
      url: webhook.url,
      secret: "hook-secret",
      flushIntervalMs: 60_000,
      maxBatchSize: 10,
    });
    reporter.record({
      tenantId: "acme",
      kernelId: "acme:u1",
      sessionId: "s1",
      connectionId: "org-llm",
      model: "gpt-4o",
      purpose: "turn",
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
      timestampMs: Date.now(),
    });
    const flushed = await reporter.flush();
    expect(flushed).toBe(1);
    expect(receivedBatches).toHaveLength(1);
    expect(receivedBatches[0]?.[0]).toMatchObject({
      tenantId: "acme",
      kernelId: "acme:u1",
      totalTokens: 165,
    });
    await reporter.close();
  });
});
