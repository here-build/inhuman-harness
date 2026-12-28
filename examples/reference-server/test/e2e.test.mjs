import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import net from "node:net";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createHarnessClient, isRpcContractError } from "@inhuman.tools/harness-peer/client";
import { S3BlobBucket } from "@inhuman.tools/harness/server";
import { ElectricShapeSource } from "@inhuman.tools/scope-plane/electric";
import { Pool } from "pg";
import sharp from "sharp";
import { WebSocket } from "ws";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(HERE, "..");

const PG_PORT = Number(process.env.PG_PORT ?? 55432);
const ELECTRIC_PORT = Number(process.env.ELECTRIC_PORT ?? 53000);
const MINIO_PORT = Number(process.env.MINIO_PORT ?? 59000);

const DATABASE_URL =
  process.env.AGENT_DATABASE_URL ?? `postgres://harness:harness@127.0.0.1:${PG_PORT}/harness`;
const S3_ENDPOINT = process.env.AGENT_S3_ENDPOINT ?? `http://127.0.0.1:${MINIO_PORT}`;
const S3_BUCKET = process.env.AGENT_BLOB_BUCKET ?? "harness-blobs";
const S3_REGION = process.env.AGENT_S3_REGION ?? "us-east-1";
const S3_ACCESS_KEY_ID = process.env.AGENT_S3_ACCESS_KEY_ID ?? "minioadmin";
const S3_SECRET_ACCESS_KEY = process.env.AGENT_S3_SECRET_ACCESS_KEY ?? "minioadmin";
const ELECTRIC_URL = process.env.ELECTRIC_URL ?? `http://127.0.0.1:${ELECTRIC_PORT}`;

async function getFreePort() {
  return await new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to bind free port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
    srv.on("error", reject);
  });
}

async function waitUntil(predicate, timeoutMs = 15_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function startMockLlm(replies) {
  const posts = [];
  const requestHeaders = [];
  let replyIndex = 0;

  const srv = createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m1" }] }));
      return;
    }
    if (req.method === "POST" && (req.url?.includes("/chat/completions") || req.url?.includes("/responses"))) {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        posts.push(parsed);
        const lowered = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") lowered[k.toLowerCase()] = v;
        }
        requestHeaders.push(lowered);

        const next = replies[replyIndex] ?? replies[replies.length - 1];
        replyIndex += 1;
        const payload = typeof next === "function" ? next(parsed) : next;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: payload.content ?? "",
                  ...(payload.tool_calls === undefined ? {} : { tool_calls: payload.tool_calls }),
                },
                finish_reason: payload.finish_reason ?? "stop",
              },
            ],
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolveListen, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = srv.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    posts,
    requestHeaders,
    close: () => new Promise((resolveClose) => srv.close(() => resolveClose())),
  };
}

async function spawnService(entryRelPath, env, readyPattern) {
  const child = spawn(process.execPath, [resolve(APP_DIR, entryRelPath)], {
    cwd: APP_DIR,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  const exitPromise = new Promise((resolveExit) => {
    child.once("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      resolveExit({ code, signal });
    });
  });

  child.stdout.on("data", (d) => {
    stdout += d.toString("utf8");
  });
  child.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  await waitUntil(
    () => {
      if (exited) {
        throw new Error(`${entryRelPath} exited prematurely (${exitCode}/${exitSignal}).\nstdout:\n${stdout}\nstderr:\n${stderr}`);
      }
      return readyPattern.test(stdout);
    },
    20_000,
    `${entryRelPath} ready`,
  );

  return {
    child,
    getStdout: () => stdout,
    getStderr: () => stderr,
    async stop(signal = "SIGTERM") {
      if (!exited) {
        child.kill(signal);
      }
      return await Promise.race([
        exitPromise,
        new Promise((_, reject) =>
          setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`${entryRelPath} did not exit cleanly within 10s`));
          }, 10_000),
        ),
      ]);
    },
  };
}

async function openGatewayWs(url, headers) {
  const ws = new WebSocket(url, { headers });
  const deltas = [];
  const frames = [];
  let closedCode = null;
  const closedPromise = new Promise((resolveClose) => {
    ws.once("close", (code) => {
      closedCode = code;
      resolveClose(code);
    });
  });

  ws.on("message", (raw) => {
    const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
    if (text === " ping") {
      ws.send(" pong");
      return;
    }
    if (text === " pong") return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    frames.push(parsed);
    if (parsed.kind === "shape/delta" && typeof parsed.subscriptionId === "string") {
      deltas.push(parsed);
    }
  });

  await new Promise((resolveOpen, reject) => {
    ws.once("open", () => resolveOpen());
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      reject(new Error(`WS upgrade failed with HTTP ${res.statusCode}`));
    });
    ws.once("error", reject);
  });

  return {
    ws,
    deltas,
    frames,
    sendFrame(frame) {
      ws.send(JSON.stringify(frame));
    },
    async close() {
      if (ws.readyState !== WebSocket.CLOSED) {
        ws.close();
        await closedPromise;
      }
      return closedCode;
    },
  };
}

async function expectWsUpgradeStatus(url, headers) {
  return await new Promise((resolveStatus, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      ws.terminate();
      resolveStatus(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error(`Expected WS rejection for ${url}, but connection opened`));
    });
    ws.once("error", () => {});
  });
}

function extractVisualId(deltas) {
  for (const delta of deltas) {
    for (const row of delta.upserts ?? []) {
      const rawJson = row.rowJson ?? row.row_json;
      if (typeof rawJson !== "string") continue;
      const parsed = JSON.parse(rawJson);
      if (parsed.tag !== "harness:session:turn" || typeof parsed.state?.visualsJson !== "string") continue;
      const visuals = JSON.parse(parsed.state.visualsJson);
      const id = visuals[0]?.id;
      if (typeof id === "string" && id !== "") return id;
    }
  }
  return undefined;
}

async function driveFlow(client, initial) {
  let current = initial;
  while (current.status === "needs_input") {
    current = await client.flow.submit({
      flowId: current.flowId,
      answer: { kind: "dismiss" },
    });
  }
  return current;
}

test("reference server deployment: Gateway + PortableHarnessServer + PostgreSQL + ElectricSQL + S3 (RustFS) E2E", async (t) => {
  const tag = randomUUID().slice(0, 10).replaceAll("-", "_");
  const agentSchema = `harness_ref_${tag}`;
  const vaultSchema = `vault_ref_${tag}`;
  const gatewaySecret = randomBytes(24).toString("hex");
  const keyK1Hex = randomBytes(32).toString("hex");
  const allowedOrigin = "https://app.example.com";

  const devAuthTokens = {
    "tok-op-a": { tenantId: "tenant-a", userId: "ops-a", role: "operator", kernelId: "tenant-a:shared" },
    "tok-cli-a": { tenantId: "tenant-a", userId: "user-a", role: "client", kernelId: "tenant-a:shared" },
    "tok-op-b": { tenantId: "tenant-b", userId: "ops-b", role: "operator", kernelId: "tenant-b:shared" },
  };

  const pool = new Pool({ connectionString: DATABASE_URL, max: 6 });
  t.after(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${agentSchema}" CASCADE`).catch(() => {});
    await pool.query(`DROP SCHEMA IF EXISTS "${vaultSchema}" CASCADE`).catch(() => {});
    await pool.end();
  });

  const liveApiKey = "sk-live-reference-e2e-secret-9999";
  const mockLlm = await startMockLlm([
    {
      content: "Reading virtual document first.",
      finish_reason: "tool_calls",
      tool_calls: [
        {
          id: "call_doc_read_1",
          type: "function",
          function: {
            name: "doc_read",
            arguments: JSON.stringify({ path: "brief.txt" }),
          },
        },
      ],
    },
    {
      content: "POD1_VIRTUAL_OK",
      finish_reason: "stop",
    },
    {
      content: "POD2_COLD_REHYDRATE_OK",
      finish_reason: "stop",
    },
  ]);
  t.after(() => mockLlm.close());

  const harnessPort = await getFreePort();
  const gatewayPort = await getFreePort();

  const commonHarnessEnv = {
    HARNESS_HOST: "127.0.0.1",
    HARNESS_PORT: String(harnessPort),
    AGENT_DATABASE_URL: DATABASE_URL,
    AGENT_SECRETS_DATABASE_URL: DATABASE_URL,
    AGENT_SCHEMA: agentSchema,
    AGENT_SECRETS_SCHEMA: vaultSchema,
    AGENT_SECRETS_ACTIVE_KID: "k1",
    AGENT_SECRETS_KEY_K1_HEX: keyK1Hex,
    AGENT_BLOB_BUCKET: S3_BUCKET,
    AGENT_S3_ENDPOINT: S3_ENDPOINT,
    AGENT_S3_REGION: S3_REGION,
    AGENT_S3_ACCESS_KEY_ID: S3_ACCESS_KEY_ID,
    AGENT_S3_SECRET_ACCESS_KEY: S3_SECRET_ACCESS_KEY,
    AGENT_GATEWAY_SECRET: gatewaySecret,
    ALLOWED_ORIGINS: allowedOrigin,
    EGRESS_ALLOWLIST: "127.0.0.1",
    IDLE_EVICT_MS: "0",
  };

  let pod1 = await spawnService("dist/harness-server.js", commonHarnessEnv, /\[harness-server\] listening on/);
  let pod2 = null;
  t.after(async () => {
    if (pod1 !== null) await pod1.stop().catch(() => {});
    if (pod2 !== null) await pod2.stop().catch(() => {});
  });

  const gateway = await spawnService(
    "dist/gateway.js",
    {
      GATEWAY_HOST: "127.0.0.1",
      GATEWAY_PORT: String(gatewayPort),
      HARNESS_ORIGIN: `http://127.0.0.1:${harnessPort}`,
      ELECTRIC_URL,
      AGENT_SCHEMA: agentSchema,
      AGENT_GATEWAY_SECRET: gatewaySecret,
      DEV_AUTH_TOKENS: JSON.stringify(devAuthTokens),
    },
    /\[gateway\] listening on/,
  );
  t.after(() => gateway.stop().catch(() => {}));

  const gatewayBase = `http://127.0.0.1:${gatewayPort}`;
  const gatewayWsBase = `ws://127.0.0.1:${gatewayPort}`;
  const tenantABase = `${gatewayBase}/api/tenants/tenant-a/agent`;
  const tenantAWs = `${gatewayWsBase}/api/tenants/tenant-a/agent`;
  const tenantBBase = `${gatewayBase}/api/tenants/tenant-b/agent`;
  const tenantBWs = `${gatewayWsBase}/api/tenants/tenant-b/agent`;

  // 1. Security & spoof resistance
  const directUnauthed = await fetch(`http://127.0.0.1:${harnessPort}/rpc/control/projects/list`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-verified-tenant-id": "tenant-a",
      "x-verified-user-id": "ops-a",
      "x-verified-role": "operator",
      "x-agent-gateway-secret": "wrong-secret-0000",
    },
    body: JSON.stringify({}),
  });
  assert.equal(directUnauthed.status, 401);

  const gwSpoofRes = await fetch(`${tenantABase}/rpc/runtime/sessions/list`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-verified-tenant-id": "tenant-a",
      "x-verified-user-id": "ops-a",
      "x-verified-role": "operator",
      "x-agent-gateway-secret": gatewaySecret,
    },
    body: JSON.stringify({}),
  });
  assert.equal(gwSpoofRes.status, 401, "Gateway must ignore spoofed x-verified-* / x-agent-gateway-secret headers without auth");

  const gwBadOriginRes = await fetch(`${tenantABase}/healthz`, {
    headers: {
      authorization: "Bearer tok-op-a",
      origin: "https://evil.example.com",
    },
  });
  assert.equal(gwBadOriginRes.status, 403, "Disallowed browser Origin must be rejected");

  // 2. Operator provisioning (connection + virtual project) & secret encryption verification
  const opAClient = createHarnessClient({
    baseUrl: tenantABase,
    token: "tok-op-a",
    headers: { origin: allowedOrigin },
  });

  const connFlow = await driveFlow(
    opAClient,
    await opAClient.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "Reference Mock LLM",
      settings: { baseUrl: mockLlm.baseUrl },
      secrets: { apiKey: liveApiKey },
    }),
  );
  assert.equal(connFlow.status, "done");
  const connId = connFlow.result.connectionId;

  const secretRow = await pool.query(
    `SELECT kid, ciphertext FROM "${vaultSchema}".harness_connection_secrets WHERE tenant_id = $1 AND kernel_id = $2 AND connection_id = $3`,
    ["tenant-a", "tenant-a:shared", connId],
  );
  assert.equal(secretRow.rows.length, 1);
  assert.equal(secretRow.rows[0].kid, "k1");
  assert.equal(Buffer.from(secretRow.rows[0].ciphertext).toString("utf8").includes(liveApiKey), false);

  await assert.rejects(
    opAClient.control.projects.create({
      projectId: "bad-local",
      workspacePath: "/tmp/should-fail-local",
      kind: "local",
    }),
  );

  await opAClient.control.projects.create({
    projectId: "proj-a",
    workspacePath: "/virtual/tenant-a/proj-a",
    kind: "virtual",
    title: "Tenant A Virtual Project",
    enabledPlugins: ["virtual-docs"],
    pluginConfigs: {
      "virtual-docs": {
        rootLabel: "tenant-a-docs",
        files: { "brief.txt": "VIRTUAL_BRIEF_PAYLOAD_123" },
      },
    },
  });

  // Client role restrictions through Gateway
  const cliAClient = createHarnessClient({
    baseUrl: tenantABase,
    token: "tok-cli-a",
    headers: { origin: allowedOrigin },
  });
  const cliControlErr = await cliAClient.control.projects.create({
    projectId: "forbidden",
    workspacePath: "/virtual/forbidden",
    kind: "virtual",
  }).catch((e) => e);
  assert.equal(isRpcContractError(cliControlErr), true);
  assert.equal(await expectWsUpgradeStatus(`${tenantAWs}/kernel`, { origin: allowedOrigin, cookie: "inhuman_session=tok-cli-a" }), 403);
  assert.equal(
    await expectWsUpgradeStatus(`${tenantAWs}/project?path=${encodeURIComponent("/virtual/tenant-a/proj-a")}`, {
      origin: allowedOrigin,
      cookie: "inhuman_session=tok-cli-a",
    }),
    403,
  );

  // 3. End-user session + cookie-authed WS /session + Turn + Virtual tool approval + PNG visual
  const sessionIdA = "sess-ref-a";
  await cliAClient.runtime.sessions.create({
    sessionId: sessionIdA,
    scope: { kind: "project", projectId: "proj-a" },
  });
  await cliAClient.runtime.sessions.patchSettings({
    sessionId: sessionIdA,
    connectionId: connId,
    model: "m1",
  });

  const wsA = await openGatewayWs(`${tenantAWs}/session?sessionId=${encodeURIComponent(sessionIdA)}`, {
    origin: allowedOrigin,
    cookie: "inhuman_session=tok-cli-a",
  });
  t.after(() => wsA.close().catch(() => {}));

  wsA.sendFrame({ kind: "shape/subscribe", subscriptionId: "nodes-a", lane: "session_nodes", params: { sessionId: sessionIdA } });
  wsA.sendFrame({ kind: "shape/subscribe", subscriptionId: "approvals-a", lane: "pending_approvals", params: { sessionId: sessionIdA } });
  await waitUntil(() => wsA.deltas.some((d) => d.subscriptionId === "nodes-a"), 10_000, "initial session_nodes");

  const pngBytes = await sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
  })
    .png()
    .toBuffer();

  await cliAClient.runtime.turns.start({
    sessionId: sessionIdA,
    prompt: "Read brief.txt",
    visuals: [{ mime: "image/png", bytesBase64: pngBytes.toString("base64") }],
  });

  const handledApprovals = new Set();
  await waitUntil(
    async () => {
      for (const delta of wsA.deltas) {
        if (delta.subscriptionId !== "approvals-a") continue;
        for (const row of delta.upserts ?? []) {
          const aid = typeof row.approvalId === "string" ? row.approvalId : "";
          if (aid !== "" && !handledApprovals.has(aid)) {
            handledApprovals.add(aid);
            await cliAClient.runtime.approvals.decide({
              sessionId: sessionIdA,
              approvalId: aid,
              decision: "allow",
            });
          }
        }
      }
      const allText = JSON.stringify(wsA.deltas.filter((d) => d.subscriptionId === "nodes-a"));
      return allText.includes("VIRTUAL_BRIEF_PAYLOAD_123") && allText.includes("POD1_VIRTUAL_OK");
    },
    20_000,
    "Pod 1 virtual tool approval + response",
  );

  // Wait until session row settles in Postgres (`running = false`)
  await waitUntil(async () => {
    const res = await pool.query(`SELECT running FROM "${agentSchema}".sessions WHERE session_id = $1`, [sessionIdA]);
    return res.rows[0]?.running === false;
  }, 10_000, "session settled in Postgres");

  // 4. Real S3 (MinIO) verification via Gateway asset fetch + direct S3BlobBucket.list()
  const visualId = extractVisualId(wsA.deltas);
  assert.ok(visualId, "visualId should be present in session turn deltas");
  const visualRes = await cliAClient.fetchAsset(sessionIdA, "visuals", visualId);
  assert.equal(visualRes.status, 200);
  assert.equal(visualRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(Buffer.from(await visualRes.arrayBuffer()).equals(pngBytes), true);

  const s3TenantA = new S3BlobBucket({
    bucket: S3_BUCKET,
    endpoint: S3_ENDPOINT,
    region: S3_REGION,
    accessKeyId: S3_ACCESS_KEY_ID,
    secretAccessKey: S3_SECRET_ACCESS_KEY,
    prefix: "tenants/tenant-a/blobs",
    forcePathStyle: true,
  });
  const s3Page = await s3TenantA.list({ limit: 50 });
  assert.ok(s3Page.keys.length >= 1, "Expected at least 1 persisted blob object in MinIO for tenant-a");

  // 5. Cross-tenant isolation through Gateway (provision tenant-b first)
  const opBClient = createHarnessClient({
    baseUrl: tenantBBase,
    token: "tok-op-b",
    headers: { origin: allowedOrigin },
  });
  await opBClient.control.projects.create({
    projectId: "proj-b",
    workspacePath: "/virtual/tenant-b/proj-b",
    kind: "virtual",
  });
  await opBClient.runtime.sessions.create({
    sessionId: "sess-ref-b",
    scope: { kind: "project", projectId: "proj-b" },
  });

  // Wrong-tenant token rejected by Gateway
  const wrongTenantRes = await fetch(`${tenantABase}/rpc/runtime/sessions/list`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer tok-op-b", origin: allowedOrigin },
    body: JSON.stringify({}),
  });
  assert.equal(wrongTenantRes.status, 401);

  // Tenant-b cannot read tenant-a session/visuals even via its own tenant prefix
  const crossSessErr = await opBClient.runtime.sessions.patchSettings({ sessionId: sessionIdA, model: "m1" }).catch((e) => e);
  assert.equal(isRpcContractError(crossSessErr), true);
  assert.equal(crossSessErr.code, "NOT_FOUND");
  assert.equal((await opBClient.fetchAsset(sessionIdA, "visuals", visualId)).status, 404);
  assert.equal(
    await expectWsUpgradeStatus(`${tenantBWs}/session?sessionId=${encodeURIComponent(sessionIdA)}`, {
      origin: allowedOrigin,
      authorization: "Bearer tok-op-b",
    }),
    404,
  );

  // 6. Real ElectricSQL /v1/shape through Gateway proxy + direct ElectricShapeSource
  const badElectricTable = await fetch(
    `${gatewayBase}/api/tenants/tenant-a/electric/v1/shape?table=${encodeURIComponent(`${agentSchema}.connections`)}`,
    { headers: { cookie: "inhuman_session=tok-cli-a" } },
  );
  assert.equal(badElectricTable.status, 403, "Client role must not query non-sessions Electric tables");

  const electricRes = await fetch(
    `${gatewayBase}/api/tenants/tenant-a/electric/v1/shape?offset=-1&where=${encodeURIComponent("1=1")}&topLevelOnly=1`,
    { headers: { cookie: "inhuman_session=tok-cli-a" } },
  );
  assert.equal(electricRes.status, 200);
  const electricBody = await electricRes.text();
  assert.equal(electricBody.includes(sessionIdA), true, "Tenant-a Electric shape should include tenant-a session");
  assert.equal(electricBody.includes("sess-ref-b"), false, "Tenant-a Electric shape must NOT leak tenant-b session");

  const electricSource = new ElectricShapeSource({
    shapeUrl: ELECTRIC_URL,
    schema: agentSchema,
  });
  t.after(() => electricSource.dispose());
  const electricDeltas = [];
  electricSource.subscribe(
    {
      kind: "shape/subscribe",
      subscriptionId: "e2e-recent-a",
      lane: "recent_sessions",
      params: { kernelId: "tenant-a:shared", limit: 20 },
    },
    (delta) => electricDeltas.push(delta),
  );
  await waitUntil(
    () => electricDeltas.some((d) => JSON.stringify(d.upserts).includes(sessionIdA)),
    15_000,
    "ElectricShapeSource recent_sessions for tenant-a",
  );
  assert.equal(JSON.stringify(electricDeltas).includes("sess-ref-b"), false);

  // 7. Graceful SIGTERM drain of Pod 1 & Cold Stateless Restart of Pod 2 behind the same Gateway
  await wsA.close();
  const pod1Exit = await pod1.stop("SIGTERM");
  pod1 = null;
  assert.equal(pod1Exit.code, 0, "harness-server Pod 1 should drain and exit with code 0 on SIGTERM");

  pod2 = await spawnService("dist/harness-server.js", commonHarnessEnv, /\[harness-server\] listening on/);

  // Fetch previous visual asset from Pod 2 -> Gateway -> MinIO S3
  const coldVisualRes = await cliAClient.fetchAsset(sessionIdA, "visuals", visualId);
  assert.equal(coldVisualRes.status, 200);
  assert.equal(Buffer.from(await coldVisualRes.arrayBuffer()).equals(pngBytes), true);

  // Reconnect WS through the existing Gateway to Pod 2 -> rehydrate turn history from Postgres
  const wsA2 = await openGatewayWs(`${tenantAWs}/session?sessionId=${encodeURIComponent(sessionIdA)}`, {
    origin: allowedOrigin,
    cookie: "inhuman_session=tok-cli-a",
  });
  t.after(() => wsA2.close().catch(() => {}));
  wsA2.sendFrame({ kind: "shape/subscribe", subscriptionId: "nodes-cold", lane: "session_nodes", params: { sessionId: sessionIdA } });

  await waitUntil(
    () => {
      const json = JSON.stringify(wsA2.deltas.filter((d) => d.subscriptionId === "nodes-cold"));
      return json.includes("VIRTUAL_BRIEF_PAYLOAD_123") && json.includes("POD1_VIRTUAL_OK");
    },
    15_000,
    "Pod 2 cold session_nodes rehydration",
  );

  // Start another turn on Pod 2 -> decrypts secret from PostgreSQL vault -> calls mock LLM with Bearer token
  await cliAClient.runtime.turns.start({
    sessionId: sessionIdA,
    prompt: "Follow up on Pod 2",
  });
  await waitUntil(
    () => JSON.stringify(wsA2.deltas.filter((d) => d.subscriptionId === "nodes-cold")).includes("POD2_COLD_REHYDRATE_OK"),
    15_000,
    "Pod 2 completion output",
  );

  assert.ok(mockLlm.requestHeaders.length >= 3);
  assert.equal(
    mockLlm.requestHeaders.every((h) => h.authorization === `Bearer ${liveApiKey}`),
    true,
    "Mock LLM must receive decrypted secret API key on every request across Pod 1 and Pod 2",
  );
});
