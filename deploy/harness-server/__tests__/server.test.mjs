import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHarnessClient, isRpcContractError } from "@inhuman.tools/harness-peer/client";
import { bootstrapHarnessPostgres, pgPoolDriver } from "@inhuman.tools/scope-plane/postgres";
import { Pool } from "pg";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";

import { loadConfig, startHarnessServer } from "../server.mjs";

const POSTGRES_URL =
  process.env.HARNESS_TEST_POSTGRES_URL ??
  process.env.INHUMAN_TEST_POSTGRES_URL ??
  process.env.DATABASE_URL ??
  "postgres://kley:kley@127.0.0.1:5432/postgres";

function listenHttp(handler) {
  const srv = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

describe("deploy/harness-server hermetic entrypoint", () => {
  const sharedPool = new Pool({ connectionString: POSTGRES_URL, max: 4 });

  afterAll(async () => {
    await sharedPool.end();
  });

  it("loads declarative HARNESS_CONFIG_FILE, runs with HARNESS_AUTO_MIGRATE=0, authenticates via HARNESS_AUTH_URL, enriches PDF uploads into PostgresBlobBucket, and proxies /electric/v1/shape", async () => {
    const tag = randomUUID().slice(0, 10).replaceAll("-", "_");
    const harnessSchema = `srv_h_${tag}`;
    const vaultSchema = `srv_v_${tag}`;
    const tempDir = mkdtempSync(join(tmpdir(), "harness-srv-cfg-"));
    onTestFinished(async () => {
      rmSync(tempDir, { recursive: true, force: true });
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${harnessSchema}" CASCADE`);
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${vaultSchema}" CASCADE`);
    });

    // Pre-migrate schemas ahead of time so server boots strictly with HARNESS_AUTO_MIGRATE=0.
    await bootstrapHarnessPostgres({
      driver: pgPoolDriver(sharedPool),
      schema: harnessSchema,
      secretsSchema: vaultSchema,
    });

    const configPath = join(tempDir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        includeSeedPackages: true,
        plugins: {
          documents: true,
          systemBots: true,
          tirith: false,
        },
        managedAuthorization: {
          allowedPermissionModes: ["manual", "auto"],
        },
        allowedOrigins: ["https://studio.example.com"],
      }),
    );

    const authEndpoint = await listenHttp(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const auth = body.headers?.authorization ?? "";
      const cookie = body.headers?.cookie ?? "";
      if (auth === "Bearer ext-op-a") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ tenantId: "acme", kernelId: "acme:k1", role: "operator", subjectId: "op" }));
        return;
      }
      if (cookie.includes("sid=acme-client")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ tenantId: "acme", kernelId: "acme:k1", role: "client", subjectId: "viewer" }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ authenticated: false }));
    });
    onTestFinished(() => authEndpoint.close());

    const electricMock = await listenHttp((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      res.writeHead(200, {
        "content-type": "application/json",
        "electric-handle": "h-srv",
        "electric-offset": "0_0",
        "electric-schema": "{}",
      });
      res.end(
        JSON.stringify([
          {
            headers: {
              control: "up-to-date",
              seenTable: url.searchParams.get("table"),
              seenParam1: url.searchParams.get("params[1]"),
            },
          },
        ]),
      );
    });
    onTestFinished(() => electricMock.close());

    const masterKeyHex = randomBytes(32).toString("hex");
    const cfg = loadConfig({
      PORT: "0",
      HOST: "127.0.0.1",
      HARNESS_DATABASE_URL: POSTGRES_URL,
      HARNESS_SECRETS_MASTER_KEY: masterKeyHex,
      HARNESS_SCHEMA: harnessSchema,
      HARNESS_SECRETS_SCHEMA: vaultSchema,
      HARNESS_AUTO_MIGRATE: "0",
      HARNESS_AUTH_URL: `${authEndpoint.url}/verify`,
      HARNESS_ELECTRIC_URL: electricMock.url,
      HARNESS_CONFIG_FILE: configPath,
    });

    const started = await startHarnessServer(cfg);
    onTestFinished(() => started.close());

    const healthRes = await fetch(`${started.address.url}/healthz`, {
      headers: { origin: "https://studio.example.com" },
    });
    const healthJson = await healthRes.json();

    const originHeaders = { origin: "https://studio.example.com" };
    const opClient = createHarnessClient({
      baseUrl: started.address.url,
      token: "ext-op-a",
      headers: originHeaders,
    });

    await opClient.control.projects.create({
      projectId: "proj-acme",
      workspacePath: "/virtual/acme",
      kind: "virtual",
    });
    await opClient.runtime.sessions.create({
      sessionId: "sess-acme",
      scope: { kind: "project", projectId: "proj-acme" },
    });

    // Declarative managedAuthorization forbids "yolo" mode on this server installation.
    const yoloErr = await opClient.runtime.policy
      .setMode({ sessionId: "sess-acme", mode: "yolo" })
      .catch((e) => e);

    // Upload attachment -> enriched by @inhuman.tools/plugin-documents and stored in PostgresBlobBucket (`harness_blobs`).
    const csvBytes = Buffer.from("id,name\n1,Hermetic\n2,Postgres\n", "utf8");
    const uploadedCsv = await opClient.runtime.attachments.upload({
      sessionId: "sess-acme",
      file: new File([csvBytes], "metrics.csv", { type: "text/csv" }),
    });

    // Evict kernel and fetch uploaded attachment cold from Postgres `harness_blobs`.
    await started.registry.evict("acme:k1", { force: true });
    const coldCsv = await opClient.fetchAsset("sess-acme", "attachments", uploadedCsv.id);

    // Client cookie auth proxies `/electric/v1/shape?table=sessions` and blocks `table=projects`.
    const shapeOk = await fetch(`${started.address.url}/electric/v1/shape?table=sessions&offset=-1`, {
      headers: { ...originHeaders, cookie: "sid=acme-client" },
    });
    const shapeBody = await shapeOk.json();
    const shapeForbidden = await fetch(`${started.address.url}/electric/v1/shape?table=projects&offset=-1`, {
      headers: { ...originHeaders, cookie: "sid=acme-client" },
    });

    const blobRowCount = await sharedPool.query(
      `SELECT COUNT(*)::int AS cnt FROM "${harnessSchema}"."harness_blobs" WHERE tenant_id = 'acme'`,
    );

    expect({
      healthJson,
      catalogHasPlugins: {
        documents: started.catalog.has("@inhuman.tools/plugin-documents"),
        systemBots: started.catalog.has("@inhuman.tools/plugin-system-bots"),
        offloadTingle: started.catalog.has("offload-tingle"),
        tirith: started.catalog.has("policy-tirith"),
      },
      yoloRejected: isRpcContractError(yoloErr),
      uploadedCsvKind: uploadedCsv.kind,
      coldCsvBody: await coldCsv.text(),
      pgAcmeBlobs: blobRowCount.rows[0]?.cnt,
      electricShape: {
        okStatus: shapeOk.status,
        seenTable: shapeBody[0]?.headers?.seenTable,
        seenParam1: shapeBody[0]?.headers?.seenParam1,
        clientProjectsStatus: shapeForbidden.status,
      },
    }).toEqual({
      healthJson: {
        ok: true,
        db: "ok",
        blobs: "postgres",
        electric: true,
        runtime: "none",
        runner: false,
        userConfig: false,
      },
      catalogHasPlugins: {
        documents: true,
        systemBots: true,
        offloadTingle: true,
        tirith: false,
      },
      yoloRejected: true,
      uploadedCsvKind: "csv",
      coldCsvBody: "id,name\n1,Hermetic\n2,Postgres\n",
      pgAcmeBlobs: 1,
      electricShape: {
        okStatus: 200,
        seenTable: `${harnessSchema}.sessions`,
        seenParam1: "acme:k1",
        clientProjectsStatus: 403,
      },
    });
  });

  it("supports HARNESS_SECRETS_KEYS_JSON, declarative systemPrompt/bots/providerPolicy, pull HARNESS_USER_CONFIG_URL with Postgres LISTEN/NOTIFY invalidation, and operator tenant purge", async () => {
    const tag = randomUUID().slice(0, 10).replaceAll("-", "_");
    const harnessSchema = `srv_h2_${tag}`;
    const vaultSchema = `srv_v2_${tag}`;
    const notifyChannel = `harness_inv_${tag}`;
    onTestFinished(async () => {
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${harnessSchema}" CASCADE`);
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${vaultSchema}" CASCADE`);
    });

    let promptVersion = 1;
    let pullCalls = 0;
    const userConfigSrv = await listenHttp(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      pullCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          systemPrompt: `User prompt v${promptVersion} for ${body.kernelId}`,
          systemPromptMode: "append",
          bots: [
            {
              name: "analyst",
              description: "Analyst bot",
              instructions: `Analyze v${promptVersion}`,
            },
          ],
        }),
      );
    });
    onTestFinished(() => userConfigSrv.close());

    const k1 = randomBytes(32).toString("hex");
    const k2 = randomBytes(32).toString("hex");
    const cfg = loadConfig({
      PORT: "0",
      HOST: "127.0.0.1",
      HARNESS_DATABASE_URL: POSTGRES_URL,
      HARNESS_SCHEMA: harnessSchema,
      HARNESS_SECRETS_SCHEMA: vaultSchema,
      HARNESS_SECRETS_KEYS_JSON: JSON.stringify({ k1, k2 }),
      HARNESS_SECRETS_ACTIVE_KID: "k2",
      HARNESS_AUTH_TOKEN: "op-secret",
      HARNESS_MAX_KERNELS: "50",
      HARNESS_USER_CONFIG_URL: userConfigSrv.url,
      HARNESS_CONFIG_NOTIFY_CHANNEL: notifyChannel,
      HARNESS_CONFIG_JSON: JSON.stringify({
        systemPrompt: "Global container prompt.",
        nativeMcpToolConnections: ["platform-mcp"],
        providerPolicy: {
          allowedClientAbilities: ["completion"],
        },
      }),
    });

    const started = await startHarnessServer(cfg);
    onTestFinished(() => started.close());

    const opClient = createHarnessClient({
      baseUrl: started.address.url,
      headers: {
        authorization: "Bearer op-secret",
        "x-verified-tenant-id": "beta",
        "x-verified-user-id": "u1",
        "x-verified-role": "operator",
      },
    });

    // Cold kernel: zero pulls until first request.
    expect(pullCalls).toBe(0);

    await opClient.control.projects.create({
      projectId: "proj-beta",
      kind: "virtual",
      workspacePath: "virtual://beta/proj",
      title: "Beta",
    });
    await opClient.runtime.sessions.create({
      sessionId: "sess-beta",
      scope: { kind: "project", projectId: "proj-beta" },
    });

    expect(pullCalls).toBe(1);
    const liveKernel = started.registry.peek("beta:u1");
    expect(liveKernel?.resolveSystemPrompt()).toBe("Global container prompt.\n\nUser prompt v1 for beta:u1");
    expect(liveKernel?.doc.root.bots.analyst).toBeDefined();

    // Live PostgreSQL NOTIFY triggers background refresh for resident kernel.
    promptVersion = 2;
    await sharedPool.query(`SELECT pg_notify($1, $2)`, [notifyChannel, JSON.stringify({ tenantId: "beta" })]);
    for (let i = 0; i < 30 && pullCalls < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(pullCalls).toBe(2);
    expect(liveKernel?.resolveSystemPrompt()).toBe("Global container prompt.\n\nUser prompt v2 for beta:u1");

    // Operator tenant purge evicts kernel and removes tenant rows from Postgres.
    const purgeRes = await fetch(`${started.address.url}/operator/tenants/beta/purge`, {
      method: "POST",
      headers: { authorization: "Bearer op-secret" },
    });
    expect(purgeRes.status).toBe(200);
    const purgeBody = await purgeRes.json();
    expect(purgeBody).toMatchObject({ ok: true, tenantId: "beta", evictedKernels: 1, deletedSessions: 1 });
    expect(started.registry.peek("beta:u1")).toBeUndefined();
  });
});
