import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHarnessClient, isRpcContractError, ORPCError } from "@inhuman.tools/harness-client";
import { prompt } from "@inhuman.tools/harness-commons";
import { projectScopeId } from "@inhuman.tools/harness-contract";
import {
  BotCallJob,
  CompletionJob,
  isPolicyJudgePurpose,
  McpToolExpectation,
  MCPToolJob,
  SessionSystemPrompt,
  SessionTurn,
} from "@inhuman.tools/harness-model";
import { MemoryKvStore } from "@inhuman.tools/scope-plane";
import { createSharedPgliteKvStore } from "@inhuman.tools/scope-plane-postgres/pglite";
import { runInAction, when } from "mobx";
import sharp from "sharp";
import { describe, expect, it, onTestFinished } from "vitest";
import { WebSocket } from "ws";

import { createKernelTestClients, createTestExtraRpcPlanes } from "./rpc-test-helper.js";
import {
  createPortableHarnessServer,
  DEFAULT_CLIENT_KV_KEYS,
  KernelDaemon,
  MultiKernelRegistry,
  type PortablePrincipal,
} from "../portable-server.js";
import { listenCompat } from "../testkit/compat-server.js";
import { installScriptedModel, scriptedConnectionId } from "../testkit/scripted-model.js";

const TIMEOUT = 10_000;

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitUntil(predicate: () => boolean, timeoutMs = TIMEOUT, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function expectOrpcCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ORPCError);
    expect((error as ORPCError<string, unknown>).code).toBe(code);
    return;
  }
  throw new Error(`Expected ORPCError(${code}) but promise resolved`);
}

type PlaneWs = {
  readonly ws: WebSocket;
  readonly frames: Array<Record<string, unknown>>;
  sendFrame(frame: Record<string, unknown>): void;
  waitClose(): Promise<number>;
  close(): Promise<void>;
};

async function openPlaneWs(url: string, headers: Record<string, string>): Promise<PlaneWs> {
  const ws = new WebSocket(url, { headers });
  const frames: Array<Record<string, unknown>> = [];
  let closeCode: number | null = null;
  let resolveClose: ((code: number) => void) | null = null;
  const closePromise = new Promise<number>((resolve) => {
    resolveClose = resolve;
  });

  ws.on("message", (raw) => {
    const text = raw.toString();
    if (text === " ping") {
      if (ws.readyState === WebSocket.OPEN) ws.send(" pong");
      return;
    }
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      frames.push(parsed);
    } catch {
      // Ignore non-JSON control messages in plane tests.
    }
  });
  ws.once("close", (code) => {
    closeCode = code;
    resolveClose?.(code);
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
    ws.once("unexpected-response", (_req, res) => {
      reject(new Error(`unexpected WS status ${res.statusCode ?? 0}`));
    });
  });

  return {
    ws,
    frames,
    sendFrame(frame) {
      ws.send(JSON.stringify(frame));
    },
    waitClose() {
      return closeCode !== null ? Promise.resolve(closeCode) : closePromise;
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
    ws.once("open", () => {
      ws.close();
      reject(new Error(`Expected WS ${url} to fail handshake`));
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once("error", () => {
      // Handled by unexpected-response.
    });
  });
}

describe("portable client isolation & managed authorization", () => {
  it("enforces mandatory roles, runtime/control/flow/local gates, KV isolation, pending_approvals, visual ownership, and plane scoping", async () => {
    const dir = tempDir("portable-client-iso-");
    void dir;
    const db = await createSharedPgliteKvStore("pci_roles");
    const registry = new MultiKernelRegistry({
      db,
      ownsDb: true,
      idleEvictMs: 0,
      managedAuthorization: {
        allowedPermissionModes: ["manual", "auto"],
        allowedGrantScopes: ["session"],
      },
    });
    const tokens = new Map<string, PortablePrincipal>([
      ["operator-a", { tenantId: "tenant-a", kernelId: "k-a", subjectId: "ops", role: "operator" }],
      ["client-a", { tenantId: "tenant-a", kernelId: "k-a", subjectId: "user-1", role: "client" }],
      ["missing-role", { tenantId: "tenant-a", kernelId: "k-a", subjectId: "bad" } as unknown as PortablePrincipal],
      [
        "invalid-role",
        { tenantId: "tenant-a", kernelId: "k-a", subjectId: "bad", role: "admin" } as unknown as PortablePrincipal,
      ],
    ]);
    const server = createPortableHarnessServer({
      registry,
      authenticate: (req) => {
        const auth = req.headers.authorization;
        if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return null;
        return tokens.get(auth.slice("Bearer ".length)) ?? null;
      },
    });
    onTestFinished(() => server[Symbol.asyncDispose]());

    const addr = await server.listen(0, "127.0.0.1");
    const opClient = createHarnessClient({ baseUrl: addr.url, token: "operator-a" });
    const clientA = createHarnessClient({ baseUrl: addr.url, token: "client-a" });
    const workspaceA = "/virtual/team-a/ws";
    const otherWorkspace = "/virtual/team-a/other";

    // 0. Mandatory principal role fails closed with 401 on HTTP /rpc, /assets, and WS; GET /sessions* is removed (404).
    for (const badToken of ["missing-role", "invalid-role"]) {
      const badRpcRes = await fetch(`${addr.url}/rpc/runtime/sessions/create`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${badToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ json: { sessionId: "s-bad" } }),
      });
      expect(badRpcRes.status).toBe(401);

      const badAssetRes = await fetch(`${addr.url}/assets/sessions/s-client-1/visuals/any-id`, {
        headers: { authorization: `Bearer ${badToken}` },
      });
      expect(badAssetRes.status).toBe(401);

      await expect(
        expectWsRejected(`${addr.wsUrl}/session?sessionId=s-client-1`, {
          authorization: `Bearer ${badToken}`,
        }),
      ).resolves.toBe(401);
    }

    for (const legacyPath of ["/sessions", "/sessions/s-client-1", "/rpc/local/daemon/shutdown"]) {
      const legacyRes = await fetch(`${addr.url}${legacyPath}`, {
        method: legacyPath.startsWith("/rpc/") ? "POST" : "GET",
        headers: { authorization: "Bearer operator-a" },
      });
      expect(legacyRes.status).toBe(404);
    }

    // Operator configures two virtual projects and creates two sessions via HTTP v2 oRPC.
    for (const [projectId, workspacePath] of [
      ["p-a", workspaceA],
      ["p-b", otherWorkspace],
    ] as const) {
      await expect(
        opClient.control.projects.create({ projectId, workspacePath, kind: "virtual" }),
      ).resolves.toMatchObject({ projectId });
    }
    await expect(
      opClient.runtime.sessions.create({ sessionId: "s-client-1", scope: { kind: "project", projectId: "p-a" } }),
    ).resolves.toMatchObject({ sessionId: "s-client-1" });
    await expect(
      opClient.runtime.sessions.create({ sessionId: "s-other-2", scope: { kind: "project", projectId: "p-a" } }),
    ).resolves.toMatchObject({ sessionId: "s-other-2" });

    let leased = await registry.acquire("k-a");
    const projectA = leased.kernel.project(workspaceA);
    await projectA.ready;
    leased.kernel.adjustConfig((cfg) => {
      cfg.authorization = {
        rules: [{ match: { mcp: "kley", tool: "ping" }, tier: "allow" }],
        acknowledge: [{ match: { mcp: "kley", tool: "ping" }, why: "audit" }],
      } as never;
    });
    const session1 = await leased.kernel.acquireSession("s-client-1");
    const session2 = await leased.kernel.acquireSession("s-other-2");
    if (session1 === undefined || session2 === undefined) {
      throw new Error("expected created sessions to resolve");
    }
    await when(() => session1.root.authorizationUserJson !== "", { timeout: TIMEOUT });

    // Operator sending spoofed x-harness-client or x-harness-scope header keeps operator privileges.
    const spoofedOpClient = createHarnessClient({
      baseUrl: addr.url,
      token: "operator-a",
      headers: {
        "x-harness-client": "1",
        "x-harness-scope": JSON.stringify({ kind: "session", sessionId: "s-client-1" }),
      },
    });
    await expect(spoofedOpClient.control.kernel.patchConfig({ contextGlowRemaining: "25%" })).resolves.toEqual({
      ok: true,
    });
    expect(leased.kernel.doc.root.contextGlowRemaining).toBe("25%");

    // 1. Client WS/HTTP/control/flow/local gates: refuse /kernel and /project upgrades, 404 nonexistent WS /session, 403 on control/local/foreign flows.
    await expect(expectWsRejected(`${addr.wsUrl}/kernel`, { authorization: "Bearer client-a" })).resolves.toBe(403);
    await expect(
      expectWsRejected(`${addr.wsUrl}/project?path=${encodeURIComponent(workspaceA)}`, {
        authorization: "Bearer client-a",
      }),
    ).resolves.toBe(403);
    await expect(
      expectWsRejected(`${addr.wsUrl}/session?sessionId=missing-sess`, {
        authorization: "Bearer client-a",
      }),
    ).resolves.toBe(404);

    // Every control procedure rejects role:'client' with 403 FORBIDDEN (even if x-harness-scope is spoofed).
    const clientWithScopeHeader = createHarnessClient({
      baseUrl: addr.url,
      token: "client-a",
      headers: { "x-harness-scope": JSON.stringify({ kind: "kernel" }) },
    });
    await expectOrpcCode(
      clientWithScopeHeader.control.projects.create({
        projectId: "bad-p",
        workspacePath: "/virtual/bad",
        kind: "virtual",
      }),
      "FORBIDDEN",
    );
    await expectOrpcCode(clientA.control.projects.patch({ projectId: "p-a", title: "Forbidden" }), "FORBIDDEN");
    await expectOrpcCode(clientA.control.kernel.patchConfig({ superKey: "ctrl" }), "FORBIDDEN");
    await expectOrpcCode(
      clientA.control.grants.create({
        scope: "session",
        scopeKey: "s-client-1",
        subject: { kind: "path", cluster: "read", path: "/x", depth: "exact" },
      }),
      "FORBIDDEN",
    );
    await expectOrpcCode(
      clientA.control.sessions.eval({ sessionId: "s-client-1", requestId: "ev-c", expr: "(+ 1 2)" }),
      "FORBIDDEN",
    );
    await expectOrpcCode(
      clientA.control.connections.create({ source: { kind: "driver", driver: "openai-compat" }, name: "Bad" }),
      "FORBIDDEN",
    );

    // Flow ownership: flowProc is audience:'client', but role:'client' is FORBIDDEN from submitting or cancelling an operator control flow.
    const startedFlow = await opClient.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "Probe Flow",
    });
    expect(startedFlow.status).toBe("needs_input");
    if (startedFlow.status !== "needs_input") throw new Error("expected needs_input flow");
    await expectOrpcCode(clientA.flow.submit({ flowId: startedFlow.flowId, answer: { kind: "dismiss" } }), "FORBIDDEN");
    await expectOrpcCode(clientA.flow.cancel({ flowId: startedFlow.flowId }), "FORBIDDEN");
    await expect(opClient.flow.cancel({ flowId: startedFlow.flowId })).resolves.toEqual({ cancelled: true });

    // Local plane procedures reject role:'client' with 403 FORBIDDEN on local contour.
    const localProbeDir = tempDir("portable-local-client-gate-");
    const localKernel = new KernelDaemon(localProbeDir);
    onTestFinished(() => localKernel[Symbol.asyncDispose]());
    await localKernel.ready;
    const localClientRole = createKernelTestClients(localKernel, {
      contour: "local",
      remote: false,
      role: "client",
      extraRpcPlanes: createTestExtraRpcPlanes(),
    });
    onTestFinished(() => localClientRole.dispose());
    await expectOrpcCode(localClientRole.local.daemon.shutdown({}), "FORBIDDEN");
    await expectOrpcCode(localClientRole.local.remote.logout({}), "FORBIDDEN");

    // Release our setup lease before testing seat retention & idle eviction.
    leased[Symbol.dispose]();

    // 2. Client /session WS opens without /kernel WS, retains seat occupancy, and blocks idle eviction.
    const clientWs = await openPlaneWs(`${addr.wsUrl}/session?sessionId=s-client-1`, {
      authorization: "Bearer client-a",
    });
    onTestFinished(() => clientWs.close());

    const checkLease = await registry.acquire("k-a");
    expect(checkLease.kernel.foregroundSessionIds().has("s-client-1")).toBe(true);
    expect(checkLease.kernel.liveSession("s-client-1")).toBeDefined();
    checkLease[Symbol.dispose]();
    await expect(registry.evictIdleNow()).resolves.toBe(0);

    // 3. Client KV isolation via runtime.sessions.patchSettings.
    expect(DEFAULT_CLIENT_KV_KEYS).toEqual(
      expect.arrayContaining(["model", "connection", "reasoningEffort", "context", "mode"]),
    );

    try {
      await clientA.runtime.sessions.patchSettings({
        sessionId: "s-client-1",
        disabledMcpConnections: { kley: true },
      });
      throw new Error("expected FORBIDDEN on disabledMcpConnections for role:'client'");
    } catch (error) {
      expect(isRpcContractError(error)).toBe(true);
      expect((error as { code?: string }).code).toBe("FORBIDDEN");
    }

    await expect(
      clientA.runtime.sessions.patchSettings({
        sessionId: "s-client-1",
        model: "client-m1",
        mode: "architect",
        context: "compact-hint",
      }),
    ).resolves.toEqual({ ok: true });
    expect(session1.root.kvs.model).toBe("client-m1");
    expect(session1.root.kvs.mode).toBe("architect");
    expect(session1.root.kvs.context).toBe("compact-hint");
    expect(projectA.root.kvs.model).toBeUndefined();
    expect(projectA.kernel.doc.root.kvs.model).toBeUndefined();
    expect(projectA.kernel.doc.root.kvs.mode).toBeUndefined();
    expect(projectA.kernel.doc.root.kvs.context).toBeUndefined();

    // Subscribe to session_nodes and pending_approvals (omitted sessionId defaults to s-client-1) on /session WS.
    clientWs.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "own-nodes",
      lane: "session_nodes",
      params: { sessionId: "s-client-1" },
    });
    clientWs.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "own-approvals",
      lane: "pending_approvals",
      params: {},
    });
    await waitUntil(
      () =>
        clientWs.frames.some((f) => f.subscriptionId === "own-nodes") &&
        clientWs.frames.some((f) => f.subscriptionId === "own-approvals"),
      TIMEOUT,
      "own session shape/delta",
    );

    // 4. Client runtime.approvals.decide sanitization & pending_approvals Electric lane.
    leased = await registry.acquire("k-a");

    const askJob = new MCPToolJob({
      toolCallId: "mcp-ask-1",
      name: "mcp__kley__update_row",
      argsJson: JSON.stringify({ rowId: "r1" }),
      connectionKey: "kley",
      serverToolName: "update_row",
      expectation: new McpToolExpectation({
        connectionId: "kley",
        serverToolName: "update_row",
        argsJson: JSON.stringify({ rowId: "r1" }),
      }),
    });
    runInAction(() => {
      session1.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`update row`,
        queue: [askJob],
      });
    });
    await when(() => askJob.policyResult !== null || askJob.outcomeSnap != null || askJob.crash !== "", {
      timeout: TIMEOUT,
    });
    await leased.kernel.flushSession(session1);
    await waitUntil(
      () =>
        clientWs.frames.some(
          (f) =>
            f.subscriptionId === "own-approvals" &&
            Array.isArray(f.upserts) &&
            f.upserts.some((u) => JSON.stringify(u).includes(askJob.uuid)),
        ),
      TIMEOUT,
      "pending_approvals ask upsert",
    );
    expect({
      policyResult: askJob.policyResult,
      outcome: askJob.outcomeSnap,
      crash: askJob.crash,
    }).toEqual({ policyResult: "ask", outcome: undefined, crash: "" });
    const subject = askJob.grantOptions[0]!.subject;

    await expect(
      clientA.runtime.approvals.decide({
        sessionId: "s-client-1",
        approvalId: askJob.uuid,
        decision: "allow",
        grant: { scope: "project", subject },
      }),
    ).resolves.toEqual({ settled: false, reason: "scope-unavailable" });
    await expect(
      clientA.runtime.approvals.decide({
        sessionId: "s-client-1",
        approvalId: askJob.uuid,
        decision: "allow",
        widenPath: "/tmp/escape-root",
      }),
    ).resolves.toEqual({ settled: false, reason: "folder-not-allowed" });
    await expect(
      clientA.runtime.approvals.decide({
        sessionId: "s-client-1",
        approvalId: askJob.uuid,
        decision: "allow",
        grant: { scope: "session", subject },
      }),
    ).resolves.toMatchObject({
      settled: true,
      grantId: expect.any(String),
      grant: { scope: "session", scopeKey: "s-client-1" },
    });

    // Ack pending surfaces in pending_approvals with kind:"ack"; runtime.approvals.decide rejects project ackGrant and accepts session ackGrant.
    const ackJob = new MCPToolJob({
      toolCallId: "mcp-ack-1",
      name: "mcp__kley__ping",
      argsJson: "{}",
      connectionKey: "kley",
      serverToolName: "ping",
      expectation: new McpToolExpectation({ connectionId: "kley", serverToolName: "ping", argsJson: "{}" }),
    });
    runInAction(() => {
      session1.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`ping`,
        queue: [ackJob],
      });
    });
    await when(() => ackJob.ackState === "pending", { timeout: TIMEOUT });
    await leased.kernel.flushSession(session1);
    await waitUntil(
      () =>
        clientWs.frames.some(
          (f) =>
            f.subscriptionId === "own-approvals" &&
            Array.isArray(f.upserts) &&
            f.upserts.some((u) => JSON.stringify(u).includes(ackJob.uuid)),
        ),
      TIMEOUT,
      "pending_approvals ack upsert",
    );

    const ackSub = ackJob.ackOptions[0]!.subject;
    await expect(
      clientA.runtime.approvals.decide({
        sessionId: "s-client-1",
        approvalId: ackJob.uuid,
        decision: "allow",
        ackGrant: { scope: "project", subject: ackSub },
      }),
    ).resolves.toEqual({ settled: false, reason: "scope-unavailable" });
    await expect(
      clientA.runtime.approvals.decide({
        sessionId: "s-client-1",
        approvalId: ackJob.uuid,
        decision: "allow",
        ackGrant: { scope: "session", subject: ackSub },
      }),
    ).resolves.toMatchObject({
      settled: true,
      ackId: expect.any(String),
      ack: { scope: "session", scopeKey: "s-client-1" },
    });

    // Refusing an MCP ask with hideMcpTool: "always" must not blockTool when called by client (forbidPersist: true).
    const mcpAskJob = new MCPToolJob({
      toolCallId: "mcp-refuse-1",
      name: "mcp__kley__search_rows",
      argsJson: "{}",
      connectionKey: "kley",
      serverToolName: "search_rows",
      expectation: new McpToolExpectation({ connectionId: "kley", serverToolName: "search_rows", argsJson: "{}" }),
    });
    runInAction(() => {
      session1.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`search`,
        queue: [mcpAskJob],
      });
    });
    await when(() => mcpAskJob.policyResult === "ask", { timeout: TIMEOUT });
    await expect(
      clientA.runtime.approvals.decide({
        sessionId: "s-client-1",
        approvalId: mcpAskJob.uuid,
        decision: "deny",
        hideMcpTool: "always",
      }),
    ).resolves.toEqual({ settled: true });
    expect(session1.root.toolBlocklist["kley:search_rows"]).toBeUndefined();

    // 5. Strict visual asset ownership over HTTP GET /assets/sessions/:sessionId/visuals/:id.
    const model = installScriptedModel(leased.kernel);
    await clientA.runtime.sessions.patchSettings({
      sessionId: "s-client-1",
      connectionId: scriptedConnectionId(),
      model: "vision-m1",
    });
    const pngBytes = await sharp({
      create: { width: 1, height: 1, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    model.reply({ text: "saw pic" });
    await clientA.runtime.turns.start({
      sessionId: "s-client-1",
      prompt: "inspect visual",
      visuals: [{ mime: "image/png", bytesBase64: pngBytes.toString("base64") }],
    });
    const visualTurn = session1.root.head;
    if (!(visualTurn instanceof SessionTurn)) throw new TypeError("expected visual SessionTurn");
    await when(() => visualTurn.reducerExited, { timeout: TIMEOUT });
    const visualId = visualTurn.visuals[0]?.id;
    expect(typeof visualId).toBe("string");

    const ownAssetRes = await clientA.fetchAsset("s-client-1", "visuals", visualId!);
    expect(ownAssetRes.status).toBe(200);
    expect(Buffer.from(await ownAssetRes.arrayBuffer()).equals(pngBytes)).toBe(true);
    const etag = ownAssetRes.headers.get("etag");
    expect(etag).toBe(`"visual-${visualId!}"`);

    const notModifiedRes = await clientA.fetchAsset("s-client-1", "visuals", visualId!, {
      headers: { "if-none-match": etag! },
    });
    expect(notModifiedRes.status).toBe(304);

    // Cross-session access on same kernel fails 404; unseated rogue file in VisualStore fails 404.
    const crossSessionAsset = await clientA.fetchAsset("s-other-2", "visuals", visualId!);
    expect(crossSessionAsset.status).toBe(404);

    leased.kernel.visuals.write("s-client-1", "rogue-visual-id", pngBytes);
    const rogueAsset = await clientA.fetchAsset("s-client-1", "visuals", "rogue-visual-id");
    expect(rogueAsset.status).toBe(404);

    leased[Symbol.dispose]();

    // 6. SessionDaemon & ProjectDaemon plane shape/subscribe scoping.
    for (const forbiddenFrame of [
      { kind: "shape/subscribe", subscriptionId: "bad-k", lane: "kernel_meta", params: {} },
      { kind: "shape/subscribe", subscriptionId: "bad-a", lane: "active_sessions", params: {} },
      {
        kind: "shape/subscribe",
        subscriptionId: "bad-s",
        lane: "session_nodes",
        params: { sessionId: session2.root.sessionId },
      },
    ]) {
      const probeWs = await openPlaneWs(`${addr.wsUrl}/session?sessionId=s-client-1`, {
        authorization: "Bearer client-a",
      });
      probeWs.sendFrame(forbiddenFrame);
      await expect(probeWs.waitClose()).resolves.toBe(1008);
    }

    const projOkWs = await openPlaneWs(`${addr.wsUrl}/project?path=${encodeURIComponent(workspaceA)}`, {
      authorization: "Bearer operator-a",
    });
    projOkWs.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "proj-own",
      lane: "scope_nodes",
      params: { scopeId: projectScopeId(workspaceA) },
    });
    await waitUntil(() => projOkWs.frames.some((f) => f.subscriptionId === "proj-own"), TIMEOUT, "own project delta");
    await projOkWs.close();

    for (const badProjFrame of [
      { kind: "shape/subscribe", subscriptionId: "proj-km", lane: "kernel_meta", params: {} },
      {
        kind: "shape/subscribe",
        subscriptionId: "proj-other",
        lane: "scope_nodes",
        params: { scopeId: projectScopeId(otherWorkspace) },
      },
    ]) {
      const projBadWs = await openPlaneWs(`${addr.wsUrl}/project?path=${encodeURIComponent(workspaceA)}`, {
        authorization: "Bearer operator-a",
      });
      projBadWs.sendFrame(badProjFrame);
      await expect(projBadWs.waitClose()).resolves.toBe(1008);
    }

    await clientWs.close();
  });

  it("retains session seat on client /session WS without /kernel WS and idle-evicts on disconnect", async () => {
    const dir = tempDir("portable-client-seat-");
    void dir;
    const db = await createSharedPgliteKvStore("pci_seat");
    const registry = new MultiKernelRegistry({ db, ownsDb: true, idleEvictMs: 0 });
    const tokens = new Map<string, PortablePrincipal>([
      ["op-seat", { tenantId: "tenant-seat", kernelId: "k-seat", subjectId: "ops", role: "operator" }],
      ["client-seat", { tenantId: "tenant-seat", kernelId: "k-seat", subjectId: "user-seat", role: "client" }],
    ]);
    const server = createPortableHarnessServer({
      registry,
      authenticate: (req) => {
        const auth = req.headers.authorization;
        if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return null;
        return tokens.get(auth.slice("Bearer ".length)) ?? null;
      },
    });
    onTestFinished(() => server[Symbol.asyncDispose]());

    const addr = await server.listen(0, "127.0.0.1");
    const opClient = createHarnessClient({ baseUrl: addr.url, token: "op-seat" });
    const clientSeat = createHarnessClient({ baseUrl: addr.url, token: "client-seat" });
    const workspace = "/virtual/seat/ws";

    await opClient.control.projects.create({
      projectId: "proj-seat",
      workspacePath: workspace,
      kind: "virtual",
    });
    await clientSeat.runtime.sessions.create({
      sessionId: "s-seat-1",
      scope: { kind: "project", projectId: "proj-seat" },
    });

    const ws = await openPlaneWs(`${addr.wsUrl}/session?sessionId=s-seat-1`, {
      authorization: "Bearer client-seat",
    });
    onTestFinished(() => ws.close());

    const checkLease = await registry.acquire("k-seat");
    expect(checkLease.kernel.foregroundSessionIds().has("s-seat-1")).toBe(true);
    expect(checkLease.kernel.liveSession("s-seat-1")).toBeDefined();
    checkLease[Symbol.dispose]();
    await expect(registry.evictIdleNow()).resolves.toBe(0);

    await ws.close();

    const inspectLease = await registry.acquire("k-seat");
    await waitUntil(
      () =>
        !inspectLease.kernel.foregroundSessionIds().has("s-seat-1") &&
        inspectLease.kernel.liveSession("s-seat-1") === undefined &&
        inspectLease.kernel.liveSessionRoots().length === 0,
      TIMEOUT,
      "session park after sole client /session WS closes",
    );
    inspectLease[Symbol.dispose]();
    await expect(registry.evictIdleNow()).resolves.toBe(1);
  });

  it("enforces managedAuthorization (require/set/allowedPermissionModes/describeToolCall) across mode, eval, overlay, hydration, and workers", async () => {
    const db = new MemoryKvStore();
    onTestFinished(() => db.close());

    const legacyKernel = new KernelDaemon({ contour: "server", kernelId: "k-managed", db, ownsDb: false });
    await legacyKernel.ready;
    legacyKernel.writeDefaultPermissionMode("yolo");
    const legacyProj = legacyKernel.project("/virtual/managed");
    await legacyProj.ready;
    const legacySess = await legacyProj.session("s-legacy");
    const legacyTurn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`old`,
      permissionMode: "yolo",
      queue: [],
    });
    runInAction(() => {
      legacySess.root.standingPermissionMode = "yolo";
      legacySess.root.head = legacyTurn;
    });
    await legacyKernel.flushSession(legacySess.doc);
    await legacyKernel[Symbol.asyncDispose]();

    const hookCalls: Array<{ readonly kernelId?: string; readonly toolName: string }> = [];
    const managedKernel = new KernelDaemon({
      contour: "server",
      kernelId: "k-managed",
      db,
      ownsDb: false,
      managedAuthorization: {
        set: {
          rules: [{ match: { mcp: "kley", tool: "delete_row" }, tier: "ask", note: "default delete check" }],
        },
        require: {
          rules: [
            {
              match: { mcp: "kley", tool: "import_rows" },
              tier: "soft-deny",
              note: "Managed table policy",
              identityTokens: ["leads"],
            },
          ],
        },
        allowedPermissionModes: ["manual", "auto"],
        allowedGrantScopes: ["session"],
      },
      describeToolCall: (input) => {
        hookCalls.push({ kernelId: input.kernelId, toolName: input.toolName });
        if (input.mcp?.tool === "import_rows") {
          return {
            tier: "soft-deny",
            describe: "table: leads",
            identityTokens: ["leads"],
          };
        }
        return undefined;
      },
    });
    await managedKernel.ready;
    onTestFinished(() => managedKernel[Symbol.asyncDispose]());

    const opClients = createKernelTestClients(managedKernel, { contour: "server", remote: true, role: "operator" });
    const clientClients = createKernelTestClients(managedKernel, { contour: "server", remote: true, role: "client" });
    onTestFinished(() => {
      opClients.dispose();
      clientClients.dispose();
    });

    expect(managedKernel.doc.root.defaultPermissionMode).toBe("auto");

    const proj = managedKernel.project("/virtual/managed");
    await proj.ready;

    const restored = await proj.session("s-legacy");
    expect(restored.root.standingPermissionMode).toBe("auto");
    expect(restored.root.permissionMode).toBe("auto");
    expect(restored.root.head?.permissionMode).toBe("auto");

    // Eval with disallowed "yolo" returns policy_unavailable.
    await expect(
      opClients.control.sessions.eval({
        sessionId: "s-legacy",
        expr: "(display 1)",
        policy: "yolo",
        requestId: "ev-yolo",
      }),
    ).resolves.toMatchObject({ ok: false, code: "policy_unavailable" });

    // Client policy.setMode rejects "yolo" and keeps "auto" local without writing kernel defaultPermissionMode.
    managedKernel.writeDefaultPermissionMode("manual");
    expect(managedKernel.doc.root.defaultPermissionMode).toBe("manual");
    await expect(clientClients.runtime.policy.setMode({ sessionId: "s-legacy", mode: "yolo" })).rejects.toThrow(
      /not allowed/,
    );
    await expect(clientClients.runtime.policy.setMode({ sessionId: "s-legacy", mode: "auto" })).resolves.toEqual({
      mode: "auto",
    });
    expect(restored.root.permissionMode).toBe("auto");
    expect(managedKernel.doc.root.defaultPermissionMode).toBe("manual");

    runInAction(() => {
      restored.root.applyPermissionSnap({
        policy: "yolo",
        grantsJson: "",
        overlayJson: "",
        roots: {},
        tools: {},
        blocked: {},
      });
    });
    expect(restored.root.permissionMode).toBe("auto");

    // Client CAN adjust session-local class mode out of the box, without changing project/kernel policy,
    // and managedAuthorization.require still cannot be weakened.
    await expect(
      clientClients.runtime.policy.setClassMode({ sessionId: "s-legacy", classId: "mcp-action", mode: "always" }),
    ).resolves.toEqual({ effectiveMode: "always" });
    expect(proj.root.authorizationJson).toBe("");
    expect(managedKernel.doc.root.authorizationJson).toBe("");
    runInAction(() => {
      restored.root.replaceAuthorizationOverlay(
        JSON.stringify({
          rules: [{ match: { mcp: "kley", tool: "import_rows" }, tier: "allow" }],
        }),
      );
    });

    const importJob = new MCPToolJob({
      toolCallId: "mcp-imp-1",
      name: "mcp__kley__import_rows",
      argsJson: JSON.stringify({ tableId: "tbl_1", mode: "replace" }),
      connectionKey: "kley",
      serverToolName: "import_rows",
      expectation: new McpToolExpectation({
        connectionId: "kley",
        serverToolName: "import_rows",
        argsJson: JSON.stringify({ tableId: "tbl_1", mode: "replace" }),
      }),
    });
    runInAction(() => {
      restored.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`import`,
        queue: [importJob],
      });
    });
    await when(() => importJob.policyResult !== null, { timeout: TIMEOUT });
    expect(importJob.policyResult).toBe("deny");
    expect(importJob.hostDescription).toBe("table: leads");
    expect(importJob.hostIdentityTokens).toEqual(["leads"]);
    expect(hookCalls).toContainEqual({ kernelId: "k-managed", toolName: "mcp__kley__import_rows" });

    // Real worker spawned via BotCallJob from a bot pinned to "yolo" is clamped to "auto" by resolveWorker.
    await opClients.control.bots.upsert({
      name: "researcher",
      description: "Researches topics",
      instructions: "Report concisely.",
      recipeScope: "global",
      tools: [],
      skills: [],
      keepAlive: true,
    });
    runInAction(() => {
      managedKernel.doc.root.authorizationJson = JSON.stringify({
        botModes: { researcher: "yolo" },
      });
    });
    const botCall = new BotCallJob({
      toolCallId: "bot-clamp-1",
      name: "agent__send",
      argsJson: JSON.stringify({ spec: "researcher", message: "report status" }),
      humanApprove: true,
    });
    const botTurn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      queue: [],
      reducerExited: true,
    });
    runInAction(() => {
      botTurn.pushChild(botCall);
      restored.root.head = botTurn;
    });
    await when(
      () =>
        (botCall.workerSessionId !== "" && managedKernel.liveSession(botCall.workerSessionId) != null) ||
        botCall.completed ||
        botCall.crash !== "",
      { timeout: TIMEOUT },
    );
    const worker = botCall.workerSessionId !== "" ? managedKernel.liveSession(botCall.workerSessionId) : undefined;
    expect({
      completed: botCall.completed,
      outcome: botCall.outcomeSnap,
      crash: botCall.crash,
      recipe: managedKernel.catalog.recipe("researcher")?.spec.name,
      rosterId: managedKernel.doc.root.botsRoster.researcher,
      workerStanding: worker?.root.standingPermissionMode,
      workerEffective: worker?.root.permissionMode,
    }).toEqual({
      completed: false,
      outcome: undefined,
      crash: "",
      recipe: "researcher",
      rosterId: botCall.workerSessionId,
      workerStanding: "auto",
      workerEffective: "auto",
    });
  });

  it("routes live auto-mode judge completions through kernel judgeConnection/judgeModel without stale snapshots and stamps policy-ask purpose", async () => {
    const dir = tempDir("portable-judge-live-");
    void dir;
    const db = await createSharedPgliteKvStore("pci_judge");
    const judgeReply = (post: unknown) => {
      const schema = (
        post as {
          response_format?: { json_schema?: { schema?: { properties?: { choice?: unknown; answer?: unknown } } } };
        }
      )?.response_format?.json_schema?.schema;
      return {
        content: JSON.stringify(schema?.properties?.answer != null ? { answer: true } : { choice: "allow" }),
        finish_reason: "stop",
      };
    };
    const compatJudge1 = await listenCompat({
      models: [{ id: "judge-m1" }],
      reply: judgeReply,
    });
    const compatJudge2 = await listenCompat({
      models: [{ id: "judge-m2" }],
      reply: judgeReply,
    });
    const kernel = new KernelDaemon({
      contour: "server",
      kernelId: "k-judge",
      db,
      ownsDb: true,
      egressAllowlist: ["127.0.0.1"],
    });
    onTestFinished(async () => {
      await kernel[Symbol.asyncDispose]();
      await Promise.all([compatJudge1.close(), compatJudge2.close()]);
    });
    await kernel.ready;

    const clients = createKernelTestClients(kernel);
    onTestFinished(() => clients.dispose());

    const conn1 = await clients.driveFlow(
      await clients.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "Judge 1",
        settings: { baseUrl: compatJudge1.baseUrl, model: "judge-m1" },
        secrets: { apiKey: "k1" },
      }),
      () => ({ kind: "dismiss" }),
    );
    const conn2 = await clients.driveFlow(
      await clients.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "Judge 2",
        settings: { baseUrl: compatJudge2.baseUrl, model: "judge-m2" },
        secrets: { apiKey: "k2" },
      }),
      () => ({ kind: "dismiss" }),
    );
    if (conn1.status !== "done" || conn2.status !== "done") {
      throw new Error("expected judge connections to complete");
    }

    kernel.writeKvs([
      { form: "kv-set", key: "connection", value: conn1.result.connectionId },
      { form: "kv-set", key: "model", value: "chat-only-model" },
      { form: "kv-set", key: "judgeConnection", value: conn1.result.connectionId },
      { form: "kv-set", key: "judgeModel", value: "judge-m1" },
    ]);

    const proj = kernel.project("/virtual/judge");
    await proj.ready;
    const sess = await proj.session("s-judge-1");

    // Session mint must not copy judgeConnection / judgeModel from kernel.
    expect({
      connection: sess.root.kvs.connection,
      model: sess.root.kvs.model,
      judgeConnection: sess.root.kvs.judgeConnection,
      judgeModel: sess.root.kvs.judgeModel,
    }).toEqual({
      connection: conn1.result.connectionId,
      model: "chat-only-model",
      judgeConnection: undefined,
      judgeModel: undefined,
    });

    // Round 1: auto-mode MCP ask hits compatJudge1 over HTTP with model "judge-m1" and purpose "policy-ask".
    await clients.runtime.policy.setMode({ sessionId: "s-judge-1", mode: "auto" });
    const job1 = new MCPToolJob({
      toolCallId: "mcp-judge-1",
      name: "mcp__kley__update_row",
      argsJson: JSON.stringify({ rowId: "r1" }),
      connectionKey: "kley",
      serverToolName: "update_row",
      expectation: new McpToolExpectation({
        connectionId: "kley",
        serverToolName: "update_row",
        argsJson: JSON.stringify({ rowId: "r1" }),
      }),
    });
    runInAction(() => {
      sess.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`Please call update_row for r1`,
        permissionMode: "auto",
        queue: [job1],
      });
    });
    await when(() => job1.classifierResult === "allow", { timeout: TIMEOUT });
    const exp1 = job1.children.find((child): child is CompletionJob => child instanceof CompletionJob)?.expectation;

    // Round 2: live-switch kernel judgeConnection -> conn2 and clear judgeModel without touching session.kvs;
    // the next ask must hit compatJudge2 with conn2's configured "judge-m2" (never "chat-only-model").
    kernel.writeKvs([
      { form: "kv-set", key: "judgeConnection", value: conn2.result.connectionId },
      { form: "kv-clear", key: "judgeModel" },
    ]);
    const job2 = new MCPToolJob({
      toolCallId: "mcp-judge-2",
      name: "mcp__kley__delete_row",
      argsJson: JSON.stringify({ rowId: "r2" }),
      connectionKey: "kley",
      serverToolName: "delete_row",
      expectation: new McpToolExpectation({
        connectionId: "kley",
        serverToolName: "delete_row",
        argsJson: JSON.stringify({ rowId: "r2" }),
      }),
    });
    runInAction(() => {
      sess.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`Please call delete_row for r2`,
        permissionMode: "auto",
        queue: [job2],
      });
    });
    await when(() => job2.classifierResult === "allow", { timeout: TIMEOUT });
    const exp2 = job2.children.find((child): child is CompletionJob => child instanceof CompletionJob)?.expectation;

    expect({
      judge1Models: compatJudge1.posts.map((p) => (p as { readonly model?: unknown }).model),
      judge2Models: compatJudge2.posts.map((p) => (p as { readonly model?: unknown }).model),
      purpose1: exp1?.purpose,
      purpose2: exp2?.purpose,
      isJudgePurpose1: exp1 !== undefined && isPolicyJudgePurpose(exp1.purpose),
      isJudgePurpose2: exp2 !== undefined && isPolicyJudgePurpose(exp2.purpose),
      isTurnJudge: isPolicyJudgePurpose("turn"),
    }).toEqual({
      judge1Models: ["judge-m1", "judge-m1"],
      judge2Models: ["judge-m2", "judge-m2"],
      purpose1: "policy-ask",
      purpose2: "policy-ask",
      isJudgePurpose1: true,
      isJudgePurpose2: true,
      isTurnJudge: false,
    });
  });
});
