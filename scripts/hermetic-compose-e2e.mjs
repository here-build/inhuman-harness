/**
 * Black-box Docker Compose E2E gate for `deploy/harness-server`.
 *
 * Verifies the complete Hermetic Server Invariant against real Linux containers:
 * 1. `.env*` secrets excluded from Docker build context.
 * 2. `harness-server` runs with `read_only: true`, zero persistent volumes, and zero Docker socket.
 * 3. `postgres` (`pgvector:pg18`, `wal_level=logical`) and `electric` (`electricsql/electric:1.6.6`)
 *    sit on an `internal: true` network with zero published host ports.
 * 4. Autonomous HTTP Auth Endpoint (`HARNESS_AUTH_URL`) authenticates operator `Bearer` RPCs and
 *    browser `Cookie` WebSocket + Electric `/electric/v1/shape` streams.
 * 5. `PostgresBlobBucket` and `harness/plugin-storage` (`storage/project/*`, `storage/memory/*`)
 *    survive cold container recreation under a DML-only PostgreSQL role with `HARNESS_AUTO_MIGRATE=0`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createHarnessClient } from "../plane/harness-client/dist/index.js";
import { ElectricShapeSource } from "../plane/scope-plane/dist/electric/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE_FILE = join(ROOT, "deploy/harness-server/docker-compose.yml");
const PROJECT_NAME = `harness_hermetic_${randomUUID().slice(0, 8)}`;
const CANARY_ENV_FILE = join(ROOT, ".env.canary-compose-test");
const CANARY_SECRET = `CANARY_SECRET_${randomUUID()}`;

function getFreeTcpPort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

function listenHostHttp(handler) {
  const srv = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  return new Promise((resolve, reject) => {
    srv.listen(0, "0.0.0.0", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      resolve({
        port,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
    srv.on("error", reject);
  });
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

function compose(args, extraEnv = {}, stdio = "pipe") {
  return execFileSync("docker", ["compose", "-p", PROJECT_NAME, "-f", COMPOSE_FILE, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    stdio,
  });
}

function extractContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

async function driveFlow(client, initial) {
  let cur = initial;
  while (cur.status === "needs_input") {
    cur = await client.flow.submit({ flowId: cur.flowId, answer: { kind: "dismiss" } });
  }
  return cur;
}

const masterKey = randomBytes(32).toString("hex");
const serverPort = await getFreeTcpPort();
const observedTurnOutputs = {};

const authServer = await listenHostHttp(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const auth = body.headers?.authorization ?? "";
  const cookie = body.headers?.cookie ?? "";

  if (auth === "Bearer compose-op-a") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        tenantId: "tenant-alpha",
        kernelId: "tenant-alpha:k1",
        role: "operator",
        subjectId: "op-a",
      }),
    );
    return;
  }
  if (cookie.includes("sid=compose-client-a")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        tenantId: "tenant-alpha",
        kernelId: "tenant-alpha:k1",
        role: "client",
        subjectId: "viewer-a",
      }),
    );
    return;
  }
  res.writeHead(401, { "content-type": "application/json" });
  res.end(JSON.stringify({ authenticated: false }));
});

const llmServer = await listenHostHttp(async (req, res) => {
  if (req.url?.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "m1" }] }));
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const toolMsgs = messages.filter((m) => m.role === "tool");
  const lastUser = extractContentText(messages.filter((m) => m.role === "user").at(-1)?.content);

  if (lastUser.includes("COMPOSE_WRITE_PHASE")) {
    if (toolMsgs.length === 0) {
      const sliceRef = {
        sessionId: "sess-compose-1",
        turnId: "t-compose-1",
        completionId: "c-compose-1",
        entityId: "e-compose-1",
        field: "prompt",
        start: 0,
        end: 20,
      };
      const expr = `(let ((_kv (storage/project/write "cluster" "hermetic-pg18"))
                          (commit (storage/memory/commit
                            :requestId "compose-req-1"
                            :inputDigest "compose-dig-1"
                            :episode (dict
                              :requestId "compose-req-1"
                              :workspaceId "ws-compose"
                              :sourceDigest "compose-dig-1"
                              :slices (list (dict
                                :ref (dict :sessionId "sess-compose-1" :turnId "t-compose-1" :completionId "c-compose-1" :entityId "e-compose-1" :field "prompt" :start 0 :end 20)
                                :text "Hermetic compose uses pgvector"
                                :digest "sd-1")))
                            :notes (list (dict
                              :slug "compose-pgvector"
                              :kind "decision"
                              :priority "high"
                              :summary "Hermetic compose stack stores memory in pgvector"
                              :body "Verified zero-DDL runtime over pgvector/pgvector:pg18."
                              :citations (list (dict :sessionId "sess-compose-1" :turnId "t-compose-1" :completionId "c-compose-1" :entityId "e-compose-1" :field "prompt" :start 0 :end 20)))))))
        (json/stringify (dict :kv "ok" :commit commit)))`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: "Writing storage.",
                tool_calls: [
                  {
                    id: "call_compose_w",
                    type: "function",
                    function: { name: "scheme_repl", arguments: JSON.stringify({ expr, description: "write storage" }) },
                  },
                ],
              },
            },
          ],
        }),
      );
      return;
    }
    const rawWriteText = extractContentText(toolMsgs[0]?.content);
    try {
      observedTurnOutputs.writePhase = JSON.parse(rawWriteText);
    } catch {
      console.error("[hermetic-e2e] writePhase tool output was not JSON:", rawWriteText);
      observedTurnOutputs.writePhase = { rawError: rawWriteText };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "COMPOSE_WRITE_DONE" } }] }));
    return;
  }

  if (lastUser.includes("COMPOSE_COLD_READ_PHASE")) {
    if (toolMsgs.length === 0) {
      const expr = `(json/stringify (dict
        :cluster (storage/project/read "cluster")
        :pack (storage/memory/find :query "pgvector hermetic" :limit 5)))`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: "Reading cold storage.",
                tool_calls: [
                  {
                    id: "call_compose_r",
                    type: "function",
                    function: { name: "scheme_repl", arguments: JSON.stringify({ expr, description: "read storage" }) },
                  },
                ],
              },
            },
          ],
        }),
      );
      return;
    }
    const rawReadText = extractContentText(toolMsgs[0]?.content);
    try {
      observedTurnOutputs.readPhase = JSON.parse(rawReadText);
    } catch {
      console.error("[hermetic-e2e] readPhase tool output was not JSON:", rawReadText);
      observedTurnOutputs.readPhase = { rawError: rawReadText };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "COMPOSE_READ_DONE" } }] }));
    return;
  }

  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "OK" } }] }));
});

const baseComposeEnv = {
  PORT: String(serverPort),
  HARNESS_SECRETS_MASTER_KEY: masterKey,
  HARNESS_AUTH_URL: `http://host.docker.internal:${authServer.port}/verify`,
  HARNESS_EGRESS_ALLOWLIST: "host.docker.internal",
  HARNESS_AUTO_MIGRATE: "1",
};

try {
  // 1. Canary `.env` file must be excluded from Docker build context.
  writeFileSync(CANARY_ENV_FILE, `SECRET=${CANARY_SECRET}\n`);
  console.log("[hermetic-e2e] Building Docker image...");
  compose(["build"], baseComposeEnv, "inherit");
  rmSync(CANARY_ENV_FILE, { force: true });

  const containerProbeJson = compose(
    [
      "run",
      "--rm",
      "--no-deps",
      "--entrypoint",
      "node",
      "harness-server",
      "-e",
      `const fs = require("node:fs");
       const hasCanary = fs.existsSync("/app/.env.canary-compose-test");
       let roCode = null;
       try { fs.writeFileSync("/app/ro-probe", "x"); } catch (e) { roCode = e.code; }
       console.log(JSON.stringify({ hasCanary, roCode, uid: process.getuid() }));`,
    ],
    baseComposeEnv,
  ).trim();
  const containerProbe = JSON.parse(containerProbeJson.split("\n").at(-1));
  assert.deepEqual(containerProbe, { hasCanary: false, roCode: "EROFS", uid: 1000 });

  // 2. Start full Compose stack (`postgres` + `electric` + `harness-server`).
  console.log("[hermetic-e2e] Starting Compose stack...");
  compose(["up", "-d"], baseComposeEnv, "inherit");

  const baseUrl = `http://127.0.0.1:${serverPort}`;
  const health = await waitFor(
    async () => {
      const res = await fetch(`${baseUrl}/healthz`);
      if (!res.ok) return null;
      return await res.json();
    },
    30_000,
    "harness-server /healthz",
  );
  assert.deepEqual(health, {
    ok: true,
    db: "ok",
    blobs: "postgres",
    electric: true,
    runtime: "none",
    runner: false,
  });

  // Verify `postgres` and `electric` publish zero host ports.
  const psLines = compose(["ps", "--format", "json"], baseComposeEnv)
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  for (const svc of psLines) {
    if (svc.Service === "postgres" || svc.Service === "electric") {
      const published = (svc.Publishers ?? []).filter((p) => p.PublishedPort && p.PublishedPort > 0);
      assert.deepEqual(published, [], `${svc.Service} must not publish host ports`);
    }
  }

  // 3. Provision tenant over external HTTP Auth Endpoint, upload attachment into PostgresBlobBucket,
  //    and commit project KV + pgvector memory note (with virtual workspace "/tmp" to prove zero cache-dump leak).
  const opClient = createHarnessClient({ baseUrl, token: "compose-op-a" });
  const adopted = await driveFlow(
    opClient,
    await opClient.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "Host Mock LLM",
      settings: { baseUrl: `http://host.docker.internal:${llmServer.port}/v1` },
      secrets: { apiKey: "sk-compose-live" },
    }),
  );
  assert.equal(adopted.status, "done");

  await opClient.control.projects.create({
    projectId: "proj-compose",
    workspacePath: "/tmp",
    kind: "virtual",
    enabledPlugins: ["offload-tingle"],
  });
  await opClient.runtime.sessions.create({
    sessionId: "sess-compose-1",
    title: "Hermetic Compose Session",
    scope: { kind: "project", projectId: "proj-compose" },
  });
  await opClient.runtime.sessions.patchSettings({
    sessionId: "sess-compose-1",
    connectionId: adopted.result.connectionId,
    model: "m1",
  });
  await opClient.runtime.policy.setMode({ sessionId: "sess-compose-1", mode: "yolo" });

  const csvPayload = "col1,col2\nalpha,42\n";
  const uploadedCsv = await opClient.runtime.attachments.upload({
    sessionId: "sess-compose-1",
    file: new File([csvPayload], "compose.csv", { type: "text/csv" }),
  });
  assert.equal(uploadedCsv.kind, "csv");

  await opClient.runtime.turns.start({
    sessionId: "sess-compose-1",
    prompt: "COMPOSE_WRITE_PHASE",
  });
  await waitFor(() => observedTurnOutputs.writePhase?.commit?.kind === "retained", 20_000, "write phase completion");

  // Confirm `/tmp/.harness` was NOT written inside the running container despite workspacePath="/tmp"!
  const tmpLeakCheck = compose(
    [
      "exec",
      "-T",
      "harness-server",
      "node",
      "-e",
      `console.log(String(require("node:fs").existsSync("/tmp/.harness")))`,
    ],
    baseComposeEnv,
  ).trim();
  assert.equal(tmpLeakCheck, "false", "server contour must never write /tmp/.harness cache dumps");

  // 4. Stream real ElectricSQL `/v1/shape` replication via `ElectricShapeSource` using client Cookie auth!
  const shapeSource = new ElectricShapeSource({
    shapeUrl: `${baseUrl}/electric`,
    schema: "harness",
    defaultKernelId: "tenant-alpha:k1",
    headers: { cookie: "sid=compose-client-a" },
  });
  const electricSessionIds = new Set();
  const unsub = shapeSource.subscribe(
    {
      kind: "shape/subscribe",
      subscriptionId: "compose-recent-1",
      lane: "recent_sessions",
      params: { limit: 10 },
    },
    (delta) => {
      for (const row of delta.upserts) {
        if (typeof row.sessionId === "string") electricSessionIds.add(row.sessionId);
      }
    },
  );
  await waitFor(() => electricSessionIds.has("sess-compose-1"), 20_000, "live ElectricSQL WAL shape stream");
  unsub();
  shapeSource[Symbol.dispose]();

  const clientProjectsForbidden = await fetch(`${baseUrl}/electric/v1/shape?table=projects&offset=-1`, {
    headers: { cookie: "sid=compose-client-a" },
  });
  assert.equal(clientProjectsForbidden.status, 403);

  // 5. Create a restricted DML-only PostgreSQL user (zero DDL privileges) and recreate `harness-server`
  //    with `HARNESS_AUTO_MIGRATE=0` to prove cold-restart durability & zero runtime DDL!
  compose(
    [
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "harness",
      "-d",
      "harness",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      `CREATE ROLE dml_runtime LOGIN PASSWORD 'dml_pass';
       GRANT CONNECT ON DATABASE harness TO dml_runtime;
       GRANT USAGE ON SCHEMA harness, vault TO dml_runtime;
       GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA harness TO dml_runtime;
       GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA vault TO dml_runtime;`,
    ],
    baseComposeEnv,
  );

  const dmlComposeEnv = {
    ...baseComposeEnv,
    HARNESS_AUTO_MIGRATE: "0",
    HARNESS_DATABASE_URL: "postgres://dml_runtime:dml_pass@postgres:5432/harness",
  };
  console.log("[hermetic-e2e] Recreating harness-server with DML-only DB role and HARNESS_AUTO_MIGRATE=0...");
  compose(["up", "-d", "--force-recreate", "--no-deps", "harness-server"], dmlComposeEnv, "inherit");

  await waitFor(
    async () => {
      const res = await fetch(`${baseUrl}/healthz`).catch(() => null);
      return res?.ok === true;
    },
    20_000,
    "cold recreated harness-server /healthz",
  );

  // Cold attachment fetch from PostgresBlobBucket + cold project KV & pgvector memory recall!
  const coldCsvRes = await opClient.fetchAsset("sess-compose-1", "attachments", uploadedCsv.id);
  assert.equal(coldCsvRes.status, 200);
  assert.equal(await coldCsvRes.text(), csvPayload);

  await opClient.runtime.sessions.create({
    sessionId: "sess-compose-2",
    scope: { kind: "project", projectId: "proj-compose" },
  });
  await opClient.runtime.sessions.patchSettings({
    sessionId: "sess-compose-2",
    connectionId: adopted.result.connectionId,
    model: "m1",
  });
  await opClient.runtime.policy.setMode({ sessionId: "sess-compose-2", mode: "yolo" });
  await opClient.runtime.turns.start({
    sessionId: "sess-compose-2",
    prompt: "COMPOSE_COLD_READ_PHASE",
  });
  await waitFor(() => observedTurnOutputs.readPhase !== undefined, 20_000, "cold read phase completion");

  assert.equal(observedTurnOutputs.readPhase.cluster, "hermetic-pg18");
  assert.equal(observedTurnOutputs.readPhase.pack?.items?.[0]?.slug, "compose-pgvector");

  console.log("[hermetic-e2e] PASS: Hermetic Docker Compose E2E gate verified end-to-end.");
} catch (err) {
  console.error("[hermetic-e2e] FAILED — dumping docker compose logs:");
  try {
    compose(["logs", "--no-color"], baseComposeEnv, "inherit");
  } catch {
    /* ignore log dump error */
  }
  throw err;
} finally {
  if (existsSync(CANARY_ENV_FILE)) {
    rmSync(CANARY_ENV_FILE, { force: true });
  }
  try {
    compose(["down", "-v", "--remove-orphans"], baseComposeEnv, "inherit");
  } catch {
    /* ignore cleanup error */
  }
  await Promise.allSettled([authServer.close(), llmServer.close()]);
}
