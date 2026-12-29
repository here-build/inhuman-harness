import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { createHarnessClient } from "@inhuman.tools/harness-peer/client";
import { ElectricShapeSource } from "@inhuman.tools/scope-plane/electric";
import { bootstrapHarnessPostgres, PostgresKvStore } from "@inhuman.tools/scope-plane/postgres";
import { createIsolatedPgliteSchema, getSharedPgliteDriver } from "@inhuman.tools/scope-plane/pglite";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  createHttpEndpointAuthenticator,
  createPortableHarnessServer,
  HostRuntimePluginCatalog,
  MultiKernelRegistry,
} from "../portable-server.js";
import { createVfsReadPlugin, expectWsRejected, openPlaneWs, waitUntil } from "./helpers/portable-e2e.js";

async function listenHttp(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const srv = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  if (addr === null || typeof addr === "string") throw new Error("expected TCP address");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
}

describe("Hermetic server HTTP auth endpoint and built-in Electric /v1/shape proxy", () => {
  it("authenticates HTTP + Cookie WS upgrades via external HTTP endpoint and enforces tenant, schema, and client-role isolation on /electric/v1/shape without holding kernel leases", async () => {
    const shared = getSharedPgliteDriver();
    const harnessIso = await createIsolatedPgliteSchema(shared, "boundary_e2e");
    onTestFinished(() => harnessIso.cleanup());

    await bootstrapHarnessPostgres({
      driver: shared,
      schema: harnessIso.schema,
      secretsSchema: harnessIso.schema,
    });

    const authRequests: Array<{
      readonly method: unknown;
      readonly path: unknown;
      readonly endpointSecret: string | undefined;
    }> = [];

    const authServer = await listenHttp(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/verify") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const body = await readJsonBody(req);
      const fwdHeaders = (body.headers ?? {}) as Record<string, string | undefined>;
      authRequests.push({
        method: body.method,
        path: body.path,
        endpointSecret: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      });

      const authHeader = fwdHeaders.authorization ?? "";
      const cookieHeader = fwdHeaders.cookie ?? "";

      if (authHeader === "Bearer op-ticket-a") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            tenantId: "tenant-a",
            kernelId: "tenant-a:u1",
            role: "operator",
            subjectId: "op-a",
          }),
        );
        return;
      }
      if (authHeader === "Bearer op-ticket-b") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            tenantId: "tenant-b",
            kernelId: "tenant-b:u1",
            role: "operator",
            subjectId: "op-b",
          }),
        );
        return;
      }
      if (cookieHeader.includes("harness_session=client-cookie-a")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            tenantId: "tenant-a",
            kernelId: "tenant-a:u1",
            role: "client",
            subjectId: "web-user-a",
          }),
        );
        return;
      }
      if (authHeader === "Bearer malformed-reply") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ broken: true }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ authenticated: false }));
    });
    onTestFinished(() => authServer.close());

    const upstreamShapeQueries: Array<{
      readonly table: string | null;
      readonly where: string | null;
      readonly param1: string | null;
      readonly secret: string | null;
    }> = [];

    const electricUpstream = await listenHttp((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/v1/shape") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unexpected upstream path" }));
        return;
      }
      upstreamShapeQueries.push({
        table: url.searchParams.get("table"),
        where: url.searchParams.get("where"),
        param1: url.searchParams.get("params[1]"),
        secret: url.searchParams.get("secret"),
      });

      const isLive = url.searchParams.get("live") === "true";
      if (isLive) {
        res.writeHead(200, {
          "content-type": "application/json",
          "electric-handle": "h-tenant-a",
          "electric-offset": "0_1",
          "electric-cursor": "c-live",
          "electric-schema": "{}",
        });
        res.flushHeaders();
        req.on("close", () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }

      res.writeHead(200, {
        "content-type": "application/json",
        "electric-handle": "h-tenant-a",
        "electric-offset": "0_1",
        "electric-schema": "{}",
      });
      res.end(
        JSON.stringify([
          {
            key: `"${harnessIso.schema}"."sessions"/"tenant-a:u1"/"sess-a"`,
            headers: { operation: "insert" },
            value: {
              session_id: "sess-a",
              kernel_id: "tenant-a:u1",
              project_id: "proj-a",
              title: "Hermetic Session A",
              workspace_path: "/virtual/a",
              mode: "assistant",
              permission_mode: "manual",
              running: false,
              head_turn_id: null,
              parent_session_id: null,
              parent_call_id: null,
              depth: 0,
              revision: 1,
              created_at_ms: 1000,
              last_active_at_ms: 2000,
              archived_at_ms: null,
            },
          },
          { headers: { control: "up-to-date" } },
        ]),
      );
    });
    onTestFinished(() => electricUpstream.close());

    const db = new PostgresKvStore(shared, { schema: harnessIso.schema });
    const catalog = await new HostRuntimePluginCatalog({
      includeSeedPackages: false,
      runtimePlugins: { "vfs-plugin": createVfsReadPlugin() },
    }).warm();

    const registry = new MultiKernelRegistry({
      db,
      ownsDb: true,
      idleEvictMs: 0,
      ...catalog.kernelOptions(),
    });

    const server = createPortableHarnessServer({
      registry,
      ownsRegistry: true,
      authenticate: createHttpEndpointAuthenticator({
        authUrl: `${authServer.url}/verify`,
        endpointSecret: "internal-auth-shared-secret",
        staticToken: "bootstrap-static-op-token",
      }),
      electric: {
        url: electricUpstream.url,
        schema: harnessIso.schema,
        secret: "electric-internal-secret",
      },
    });
    onTestFinished(() => server[Symbol.asyncDispose]());

    const addr = await server.listen(0, "127.0.0.1");

    // 1. Operator A provisions project + session via HTTP endpoint auth (`Bearer op-ticket-a`).
    const opClientA = createHarnessClient({ baseUrl: addr.url, token: "op-ticket-a" });
    await opClientA.control.projects.create({
      projectId: "proj-a",
      workspacePath: "/virtual/a",
      kind: "virtual",
      enabledPlugins: ["vfs-plugin"],
      pluginConfigs: { "vfs-plugin": { rootLabel: "vfs-a", files: {} } },
    });
    await opClientA.runtime.sessions.create({
      sessionId: "sess-a",
      title: "Hermetic Session A",
      scope: { kind: "project", projectId: "proj-a" },
    });

    // 2. Reject invalid / malformed auth endpoint payloads fail-closed (`401`), while static fallback token works.
    const badCredStatus = (
      await fetch(`${addr.url}/electric/v1/shape?table=sessions&offset=-1`, {
        headers: { authorization: "Bearer unknown" },
      })
    ).status;
    const malformedAuthStatus = (
      await fetch(`${addr.url}/electric/v1/shape?table=sessions&offset=-1`, {
        headers: { authorization: "Bearer malformed-reply" },
      })
    ).status;

    // 3. Browser client authenticates WS `/session` using ONLY an HTTP `Cookie` header forwarded to `authUrl`,
    //    while WS `/kernel` is forbidden (`403`) for `role: "client"`.
    const wsClientSession = await openPlaneWs(`${addr.wsUrl}/session?sessionId=sess-a`, {
      cookie: "harness_session=client-cookie-a",
    });
    wsClientSession.sendFrame({
      kind: "shape/subscribe",
      subscriptionId: "sub-cookie",
      lane: "session_nodes",
      params: { sessionId: "sess-a" },
    });
    await waitUntil(() => wsClientSession.deltas.some((d) => d.subscriptionId === "sub-cookie"), 5_000, "cookie ws");
    await wsClientSession.close();

    const wsClientKernelRejected = await expectWsRejected(`${addr.wsUrl}/kernel`, {
      cookie: "harness_session=client-cookie-a",
    });

    // 4. Force-evict `tenant-a:u1` from RAM, then stream live `ElectricShapeSource` (`recent_sessions`) via Cookie auth
    //    through `/electric/v1/shape` and confirm it does NOT re-instantiate or hold a `KernelDaemon` in RAM!
    await registry.evict("tenant-a:u1", { force: true });
    const kernelResidentBeforeElectric = registry.has("tenant-a:u1");

    const shapeSource = new ElectricShapeSource({
      shapeUrl: `${addr.url}/electric`,
      schema: harnessIso.schema,
      defaultKernelId: "tenant-a:u1",
      headers: { cookie: "harness_session=client-cookie-a" },
    });
    onTestFinished(() => shapeSource[Symbol.dispose]());

    const shapeDeltas: Array<{ readonly upserts: ReadonlyArray<Record<string, unknown>> }> = [];
    const unsubShape = shapeSource.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "elec-recent-1",
        lane: "recent_sessions",
        params: { limit: 10 },
      },
      (delta) => {
        shapeDeltas.push({ upserts: delta.upserts });
      },
    );
    await waitUntil(() => shapeDeltas.some((d) => d.upserts.length > 0), 5_000, "ElectricShapeSource initial delta");
    const kernelResidentDuringElectric = registry.has("tenant-a:u1");
    unsubShape();

    // 5. Raw `/electric/v1/shape?table=sessions&offset=-1` (no `where` sent) automatically scopes to principal.kernelId!
    const rawAutoScopedStatus = (
      await fetch(`${addr.url}/electric/v1/shape?table=sessions&offset=-1`, {
        headers: { cookie: "harness_session=client-cookie-a" },
      })
    ).status;
    const autoScopedUpstream = upstreamShapeQueries.at(-1);

    // 6. Security enforcement on `/electric/v1/shape`:
    const clientProjectsStatus = (
      await fetch(`${addr.url}/electric/v1/shape?table=projects&offset=-1`, {
        headers: { cookie: "harness_session=client-cookie-a" },
      })
    ).status;
    const clientConnectionsStatus = (
      await fetch(`${addr.url}/electric/v1/shape?table=connections&offset=-1`, {
        headers: { cookie: "harness_session=client-cookie-a" },
      })
    ).status;
    const crossKernelSpoofStatus = (
      await fetch(
        `${addr.url}/electric/v1/shape?table=sessions&offset=-1&where=${encodeURIComponent("kernel_id = $1")}&params%5B1%5D=tenant-b%3Au1`,
        {
          headers: { authorization: "Bearer op-ticket-a" },
        },
      )
    ).status;
    const sqlInjectionStatus = (
      await fetch(
        `${addr.url}/electric/v1/shape?table=sessions&offset=-1&where=${encodeURIComponent("kernel_id = $1 OR 1=1")}&params%5B1%5D=tenant-a%3Au1`,
        {
          headers: { authorization: "Bearer op-ticket-a" },
        },
      )
    ).status;
    const nonReplicatedBlobsStatus = (
      await fetch(`${addr.url}/electric/v1/shape?table=harness_blobs&offset=-1`, {
        headers: { authorization: "Bearer op-ticket-a" },
      })
    ).status;
    const wrongSchemaStatus = (
      await fetch(`${addr.url}/electric/v1/shape?table=other_schema.sessions&offset=-1`, {
        headers: { authorization: "Bearer op-ticket-a" },
      })
    ).status;

    expect({
      authEndpointForwardedSecret: authRequests.every((r) => r.endpointSecret === "Bearer internal-auth-shared-secret"),
      authFailClosed: {
        badCredStatus,
        malformedAuthStatus,
      },
      cookieWebSocket: {
        clientSessionReceivedDelta: true,
        clientKernelRejectedStatus: wsClientKernelRejected,
      },
      electricProxy: {
        kernelResidentBeforeElectric,
        kernelResidentDuringElectric,
        streamedSessionIds: shapeDeltas.flatMap((d) => d.upserts.map((u) => u.sessionId)),
        rawAutoScopedStatus,
        autoScopedUpstream,
      },
      electricSecurity: {
        clientProjectsStatus,
        clientConnectionsStatus,
        crossKernelSpoofStatus,
        sqlInjectionStatus,
        nonReplicatedBlobsStatus,
        wrongSchemaStatus,
      },
    }).toEqual({
      authEndpointForwardedSecret: true,
      authFailClosed: {
        badCredStatus: 401,
        malformedAuthStatus: 401,
      },
      cookieWebSocket: {
        clientSessionReceivedDelta: true,
        clientKernelRejectedStatus: 403,
      },
      electricProxy: {
        kernelResidentBeforeElectric: false,
        kernelResidentDuringElectric: false,
        streamedSessionIds: ["sess-a"],
        rawAutoScopedStatus: 200,
        autoScopedUpstream: {
          table: `${harnessIso.schema}.sessions`,
          where: "kernel_id = $1 AND archived_at_ms IS NULL",
          param1: "tenant-a:u1",
          secret: "electric-internal-secret",
        },
      },
      electricSecurity: {
        clientProjectsStatus: 403,
        clientConnectionsStatus: 403,
        crossKernelSpoofStatus: 403,
        sqlInjectionStatus: 400,
        nonReplicatedBlobsStatus: 403,
        wrongSchemaStatus: 403,
      },
    });
  });
});
