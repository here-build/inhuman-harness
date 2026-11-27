import {
  type IncomingHttpHeaders,
  type IncomingMessage,
  request as httpRequest,
  Server,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";

import { createAdaptorServer, type HttpBindings } from "@hono/node-server";
import { Hono } from "hono";

import { type AuthenticatedPrincipal, type Authenticator, createEnvTokenAuthenticator } from "./auth.js";
import { type GatewayConfig, loadGatewayConfig } from "./config.js";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const ELECTRIC_PASSTHROUGH_PARAMS = ["offset", "handle", "live", "cursor", "columns", "replica"] as const;
const ELECTRIC_SHAPE_PATH = /^\/api\/tenants\/([^/]+)\/electric\/v1\/shape\/?$/;
const AGENT_UPGRADE_PATH = /^\/api\/tenants\/([^/]+)\/agent\/(session|project|kernel)\/?$/;

function buildUpstreamHttpHeaders(
  incoming: Headers,
  upstreamUrl: URL,
  gatewaySecret: string,
  principal: AuthenticatedPrincipal,
): Record<string, string> {
  const headers: Record<string, string> = {};
  incoming.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === "host") return;
    if (lower.startsWith("x-verified-") || lower.startsWith("x-agent-gateway-")) return;
    headers[lower] = value;
  });
  headers["host"] = upstreamUrl.host;
  headers["x-agent-gateway-secret"] = gatewaySecret;
  headers["x-verified-tenant-id"] = principal.tenantId;
  headers["x-verified-user-id"] = principal.userId;
  headers["x-verified-role"] = principal.role;
  headers["x-verified-kernel-id"] = principal.kernelId;
  return headers;
}

function buildUpstreamUpgradeHeaders(
  incoming: IncomingHttpHeaders,
  upstreamUrl: URL,
  gatewaySecret: string,
  principal: AuthenticatedPrincipal,
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === "host") continue;
    if (lower.startsWith("x-verified-") || lower.startsWith("x-agent-gateway-")) continue;
    headers[lower] = value;
  }
  headers["host"] = upstreamUrl.host;
  headers["x-agent-gateway-secret"] = gatewaySecret;
  headers["x-verified-tenant-id"] = principal.tenantId;
  headers["x-verified-user-id"] = principal.userId;
  headers["x-verified-role"] = principal.role;
  headers["x-verified-kernel-id"] = principal.kernelId;
  return headers;
}

function proxyHttpRequest(
  targetUrl: URL,
  method: string,
  headers: Record<string, string | string[]>,
  body: Buffer | undefined,
  signal: AbortSignal,
): Promise<Response> {
  const requester = targetUrl.protocol === "https:" ? httpsRequest : httpRequest;
  const reqHeaders: Record<string, string | string[]> = { ...headers };
  if (body !== undefined) {
    reqHeaders["content-length"] = String(body.byteLength);
  } else {
    delete reqHeaders["content-length"];
  }

  return new Promise<Response>((resolve, reject) => {
    const upstreamReq = requester(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method,
        headers: reqHeaders,
        signal,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 502;
        const responseHeaders = new Headers();
        const raw = upstreamRes.rawHeaders;
        for (let i = 0; i < raw.length; i += 2) {
          const name = raw[i];
          const val = raw[i + 1];
          if (name === undefined || val === undefined) continue;
          if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
          responseHeaders.append(name, val);
        }

        const noBody = method === "HEAD" || status === 204 || status === 304;
        if (noBody) {
          upstreamRes.resume();
          resolve(new Response(null, { status, headers: responseHeaders }));
          return;
        }
        const webBody = Readable.toWeb(upstreamRes) as unknown as ReadableStream<Uint8Array>;
        resolve(new Response(webBody, { status, headers: responseHeaders }));
      },
    );

    upstreamReq.once("error", (error) => {
      reject(error);
    });

    if (body !== undefined && body.byteLength > 0) {
      upstreamReq.end(body);
    } else {
      upstreamReq.end();
    }
  });
}

function refuseSocket(socket: Duplex, status: number, reason: string): void {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function relayUpgrade(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  targetUrl: URL,
  headers: Record<string, string | string[]>,
): void {
  const requester = targetUrl.protocol === "https:" ? httpsRequest : httpRequest;
  const upstreamReq = requester({
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
    path: `${targetUrl.pathname}${targetUrl.search}`,
    method: "GET",
    headers,
  });

  let finished = false;
  const cleanupOnAbort = (): void => {
    if (finished) return;
    finished = true;
    upstreamReq.destroy();
  };
  clientSocket.once("close", cleanupOnAbort);
  clientSocket.once("error", cleanupOnAbort);

  upstreamReq.once("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
    finished = true;
    clientSocket.off("close", cleanupOnAbort);
    clientSocket.off("error", cleanupOnAbort);

    if (clientSocket.destroyed) {
      upstreamSocket.destroy();
      return;
    }

    const lines = [`HTTP/1.1 101 ${upstreamRes.statusMessage || "Switching Protocols"}`];
    const raw = upstreamRes.rawHeaders;
    for (let i = 0; i < raw.length; i += 2) {
      const name = raw[i];
      const val = raw[i + 1];
      if (name !== undefined && val !== undefined) {
        lines.push(`${name}: ${val}`);
      }
    }
    clientSocket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
    if (head.length > 0) upstreamSocket.write(head);

    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);

    const tearDown = (): void => {
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };
    upstreamSocket.once("error", tearDown);
    upstreamSocket.once("close", tearDown);
    clientSocket.once("error", tearDown);
    clientSocket.once("close", tearDown);
  });

  upstreamReq.once("response", (upstreamRes) => {
    finished = true;
    clientSocket.off("close", cleanupOnAbort);
    clientSocket.off("error", cleanupOnAbort);
    const status = upstreamRes.statusCode ?? 502;
    const reason = upstreamRes.statusMessage || "Error";
    upstreamRes.resume();
    refuseSocket(clientSocket, status, reason);
  });

  upstreamReq.once("error", () => {
    finished = true;
    clientSocket.off("close", cleanupOnAbort);
    clientSocket.off("error", cleanupOnAbort);
    refuseSocket(clientSocket, 502, "Bad Gateway");
  });

  upstreamReq.end();
}

function buildSafeElectricTarget(
  electricBase: URL,
  schema: string,
  reqUrl: URL,
  principal: AuthenticatedPrincipal,
): { readonly ok: true; readonly target: URL } | { readonly ok: false; readonly status: 400 | 403; readonly error: string } {
  const allowedTables =
    principal.role === "operator"
      ? new Set([`${schema}.sessions`, `${schema}.projects`, `${schema}.connections`])
      : new Set([`${schema}.sessions`]);

  const defaultTable = `${schema}.sessions`;
  const requestedTable = reqUrl.searchParams.get("table")?.trim() || defaultTable;
  if (!allowedTables.has(requestedTable)) {
    return { ok: false, status: 403, error: `table not allowed for role ${principal.role}` };
  }

  const target = new URL("/v1/shape", electricBase);
  target.searchParams.set("table", requestedTable);

  // Server-enforced single-table WHERE predicate — client-supplied `where` / `params*` are discarded.
  if (requestedTable === `${schema}.sessions`) {
    const clauses = ["kernel_id = $1", "archived_at_ms IS NULL"];
    const params: string[] = [principal.kernelId];

    const projectId = reqUrl.searchParams.get("projectId")?.trim();
    if (projectId) {
      params.push(projectId);
      clauses.push(`project_id = $${params.length}`);
    }
    if (reqUrl.searchParams.get("topLevelOnly") === "1") {
      clauses.push("parent_session_id IS NULL");
    }

    target.searchParams.set("where", clauses.join(" AND "));
    params.forEach((value, idx) => {
      target.searchParams.set(`params[${idx + 1}]`, value);
    });
  } else {
    target.searchParams.set("where", "kernel_id = $1");
    target.searchParams.set("params[1]", principal.kernelId);
  }

  for (const key of ELECTRIC_PASSTHROUGH_PARAMS) {
    const val = reqUrl.searchParams.get(key);
    if (val !== null) {
      target.searchParams.set(key, val);
    }
  }
  if (!target.searchParams.has("offset")) {
    target.searchParams.set("offset", "-1");
  }

  return { ok: true, target };
}

export interface StartedGateway {
  readonly url: string;
  readonly wsUrl: string;
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

export async function startGateway(
  config: GatewayConfig = loadGatewayConfig(),
  authenticator: Authenticator = createEnvTokenAuthenticator(process.env.DEV_AUTH_TOKENS),
): Promise<StartedGateway> {
  const harnessBase = new URL(config.harnessOrigin);
  const electricBase = new URL(config.electricUrl);

  const app = new Hono<{ Bindings: HttpBindings }>();

  app.get("/healthz", (c) => c.json({ ok: true, service: "reference-gateway" }, 200));

  // Tenant-scoped ElectricSQL `/v1/shape` proxy with server-enforced WHERE filters.
  app.get("/api/tenants/:tenantId/electric/v1/shape", async (c) => {
    const tenantId = c.req.param("tenantId");
    const reqUrl = new URL(c.req.url);
    const principal = await authenticator({ headers: c.req.raw.headers, url: reqUrl, tenantId });
    if (principal === null) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const built = buildSafeElectricTarget(electricBase, config.schema, reqUrl, principal);
    if (!built.ok) {
      return c.json({ error: built.error }, built.status);
    }

    const headers: Record<string, string> = { host: electricBase.host };
    const accept = c.req.raw.headers.get("accept");
    if (accept !== null) headers["accept"] = accept;

    try {
      return await proxyHttpRequest(built.target, "GET", headers, undefined, c.req.raw.signal);
    } catch {
      return c.json({ error: "ElectricSQL upstream error" }, 502);
    }
  });

  // Compatibility alias for direct `/api/tenants/:tenantId/agent/*` HTTP calls (oRPC + assets).
  app.all("/api/tenants/:tenantId/agent/*", async (c) => {
    const tenantId = c.req.param("tenantId");
    const reqUrl = new URL(c.req.url);
    const principal = await authenticator({ headers: c.req.raw.headers, url: reqUrl, tenantId });
    if (principal === null) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const prefix = `/api/tenants/${tenantId}/agent`;
    const strippedPath = reqUrl.pathname.slice(prefix.length) || "/";
    const upstreamUrl = new URL(`${strippedPath}${reqUrl.search}`, harnessBase);

    const method = c.req.method.toUpperCase();
    const body =
      method === "GET" || method === "HEAD" || c.req.raw.body === null
        ? undefined
        : Buffer.from(await c.req.raw.arrayBuffer());

    const headers = buildUpstreamHttpHeaders(c.req.raw.headers, harnessBase, config.gatewaySecret, principal);
    try {
      return await proxyHttpRequest(upstreamUrl, method, headers, body, c.req.raw.signal);
    } catch {
      return c.json({ error: "Harness upstream error" }, 502);
    }
  });

  // Also support `/v1/shape` when tenantId is supplied via query/header in Caddy path routing if desired?
  // Note: Tenant path `/api/tenants/:tenantId/electric/v1/shape` ensures strict tenant verification in the URL.
  app.notFound((c) => c.json({ error: "not found" }, 404));

  const server = createAdaptorServer({ fetch: app.fetch, hostname: config.host });
  if (!(server instanceof Server)) {
    throw new TypeError("Expected node:http Server from createAdaptorServer");
  }

  server.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "gateway.local"}`);
    const match = AGENT_UPGRADE_PATH.exec(reqUrl.pathname);
    if (match === null) {
      const electricMatch = ELECTRIC_SHAPE_PATH.exec(reqUrl.pathname);
      refuseSocket(socket, electricMatch ? 405 : 404, electricMatch ? "Method Not Allowed" : "Not Found");
      return;
    }

    const tenantId = decodeURIComponent(match[1]!);
    const roomKind = match[2]!;

    void Promise.resolve(authenticator({ headers: req.headers, url: reqUrl, tenantId }))
      .then((principal) => {
        if (principal === null) {
          refuseSocket(socket, 401, "Unauthorized");
          return;
        }
        if (socket.destroyed) return;
        const upstreamUrl = new URL(`/${roomKind}${reqUrl.search}`, harnessBase);
        const headers = buildUpstreamUpgradeHeaders(req.headers, harnessBase, config.gatewaySecret, principal);
        relayUpgrade(req, socket, head, upstreamUrl, headers);
      })
      .catch(() => {
        refuseSocket(socket, 401, "Unauthorized");
      });
  });

  const address = await new Promise<{ port: number; url: string; wsUrl: string }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      const addr = server.address() as AddressInfo | null;
      if (addr === null) {
        reject(new Error("Gateway failed to bind TCP port"));
        return;
      }
      const host = config.host === "0.0.0.0" ? "127.0.0.1" : config.host;
      resolve({
        port: addr.port,
        url: `http://${host}:${addr.port}`,
        wsUrl: `ws://${host}:${addr.port}`,
      });
    });
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  };

  return {
    ...address,
    server,
    close,
  };
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const gateway = await startGateway();
  console.log(`[gateway] listening on ${gateway.url} (ws: ${gateway.wsUrl})`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[gateway] received ${signal}, closing...`);
    void gateway
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error("[gateway] shutdown error:", error);
        process.exit(1);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}
