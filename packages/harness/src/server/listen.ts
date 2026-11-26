import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { type IncomingMessage, request as httpRequest, Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { type Duplex, Readable } from "node:stream";

import { createAdaptorServer, type HttpBindings } from "@hono/node-server";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { readDaemonTokenForSocket } from "@inhuman.tools/harness-sdk/paths";
import { type Handler, Hono } from "hono";

import { createStaticSpaHandler, registerFileRoute } from "./web-app-routes.js";

export { fileInsideRoots } from "./web-app-routes.js";

const ROOMS = new Set(["/kernel", "/project", "/session"]);
const WEB_SESSION_COOKIE = "harness_web_session";
const STRIPPED_PROXY_HEADERS = new Set([
  "x-harness-remote",
  "x-harness-client",
  "authorization",
  "cookie",
  "host",
  "connection",
  "content-length",
]);
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ALLOWED_RPC_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

async function proxyUnixHttp(sockPath: string, rawRequest: Request): Promise<Response> {
  const url = new URL(rawRequest.url);
  const method = rawRequest.method.toUpperCase();
  const body =
    method === "GET" || method === "HEAD" || rawRequest.body === null
      ? undefined
      : Buffer.from(await rawRequest.arrayBuffer());
  const daemonToken = readDaemonTokenForSocket(sockPath);
  const headers: Record<string, string> = {};
  rawRequest.headers.forEach((value, key) => {
    if (!STRIPPED_PROXY_HEADERS.has(key.toLowerCase())) {
      headers[key] = value;
    }
  });
  if (daemonToken !== undefined && daemonToken !== "") {
    headers.authorization = `Bearer ${daemonToken}`;
  }
  if (body !== undefined) {
    headers["content-length"] = String(body.byteLength);
  }

  return await new Promise<Response>((resolve) => {
    const req = httpRequest(
      {
        socketPath: sockPath,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const outHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) outHeaders.append(key, item);
          } else {
            outHeaders.set(key, value);
          }
        }
        const noBody = method === "HEAD" || status === 204 || status === 304;
        if (noBody) {
          res.resume();
          resolve(new Response(null, { status, headers: outHeaders }));
          return;
        }
        const webStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve(new Response(webStream, { status, headers: outHeaders }));
      },
    );
    req.on("error", () => {
      resolve(
        new Response(JSON.stringify({ error: "bad gateway" }), {
          status: 502,
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
      );
    });
    if (body !== undefined) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

export type ListenWebAppOptions = {
  readonly sockPath: string;
  readonly port: number;
  /** Page serving. Tests leave this off. */
  readonly pages?: "none" | "vite" | "static";
  readonly staticDir?: string;
  readonly viteRoot?: string;
  /** Project roots the /file route may read. Empty refuses every file request. */
  readonly fileRoots?: readonly string[] | (() => readonly string[]);
  /**
   * Extra browser origins allowed to open a room, beside the server's own loopback origins.
   * A request with no Origin header (a native client) is always allowed.
   */
  readonly extraOrigins?: readonly string[];
  /** Optional explicit bearer/session secret; generated randomly by default (#03). */
  readonly authToken?: string;
};

export type WebAppServer = {
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
};

type WebBindings = { Bindings: HttpBindings };

function safeEqualToken(candidate: string | undefined, expected: string): boolean {
  if (candidate === undefined || candidate === "") return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearerTokenOf(header: string | undefined): string | undefined {
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function cookieValueOf(cookieHeader: string | undefined, name: string): string | undefined {
  if (typeof cookieHeader !== "string" || cookieHeader === "") return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return undefined;
}

function requestAuthorized(
  authorizationHeader: string | undefined,
  cookieHeader: string | undefined,
  expectedToken: string,
): boolean {
  return (
    safeEqualToken(bearerTokenOf(authorizationHeader), expectedToken) ||
    safeEqualToken(cookieValueOf(cookieHeader, WEB_SESSION_COOKIE), expectedToken)
  );
}

/** Rejects non-loopback Host headers to prevent DNS rebinding against localhost (#03). */
export function hostAllowed(hostHeader: string | undefined, port: number): boolean {
  if (typeof hostHeader !== "string" || port <= 0) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}` || normalized === `[::1]:${port}`;
}

export async function listenWebApp(options: ListenWebAppOptions): Promise<WebAppServer> {
  const token = options.authToken ?? randomBytes(32).toString("hex");
  const pages = options.pages ?? "none";
  const page = await pageHandler(pages, options);
  const getRoots = (): readonly string[] =>
    typeof options.fileRoots === "function" ? options.fileRoots() : (options.fileRoots ?? []);

  let boundPort = options.port;
  const allowed = new Set<string>((options.extraOrigins ?? []).map(normalizeOrigin));
  const app = new Hono<WebBindings>();
  app.use("*", async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    const method = c.req.method.toUpperCase();
    const isRpc = pathname === "/rpc" || pathname.startsWith("/rpc/");
    if (isRpc) {
      if (!ALLOWED_RPC_METHODS.has(method)) {
        return c.text("method not allowed", 405);
      }
    } else if (method !== "GET" && method !== "HEAD") {
      return c.text("method not allowed", 405);
    }
    if (!hostAllowed(c.req.header("host"), boundPort)) {
      return c.text("forbidden host", 403);
    }
    if (isRpc && MUTATING_METHODS.has(method) && !originAllowed(c.req.header("origin"), allowed)) {
      return c.text("forbidden origin", 403);
    }
    const url = new URL(c.req.url);
    const queryToken = url.searchParams.get("token");
    if (queryToken !== null) {
      if (!safeEqualToken(queryToken, token)) {
        return c.text("unauthorized", 401);
      }
      url.searchParams.delete("token");
      const location = `${url.pathname}${url.search}` || "/";
      c.header("Set-Cookie", `${WEB_SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`);
      return c.redirect(location, 302);
    }
    await next();
  });
  app.use("/rpc/*", async (c, next) => {
    if (!requestAuthorized(c.req.header("authorization"), c.req.header("cookie"), token)) {
      return c.text("unauthorized", 401);
    }
    await next();
  });
  app.use("/assets/sessions/*", async (c, next) => {
    if (!requestAuthorized(c.req.header("authorization"), c.req.header("cookie"), token)) {
      return c.text("unauthorized", 401);
    }
    await next();
  });
  app.use("/file", async (c, next) => {
    if (!requestAuthorized(c.req.header("authorization"), c.req.header("cookie"), token)) {
      return c.text("unauthorized", 401);
    }
    await next();
  });
  app.all("/rpc/*", (c) => proxyUnixHttp(options.sockPath, c.req.raw));
  app.on(["GET", "HEAD"], "/assets/sessions/*", (c) => proxyUnixHttp(options.sockPath, c.req.raw));
  registerFileRoute(app, getRoots);
  app.all("*", page);

  const server = createAdaptorServer({ fetch: app.fetch, hostname: "127.0.0.1" });
  if (!(server instanceof Server)) {
    throw new TypeError("Expected HTTP/1.1 Server from createAdaptorServer");
  }

  server.on("upgrade", (request, socket, head) => {
    if (!hostAllowed(request.headers.host, boundPort)) {
      refuse(socket, 403, "forbidden host");
      return;
    }
    if (!originAllowed(request.headers.origin, allowed)) {
      refuse(socket, 403, "forbidden origin");
      return;
    }
    if (!requestAuthorized(request.headers.authorization, request.headers.cookie, token)) {
      refuse(socket, 401, "Unauthorized");
      return;
    }
    replayUpgrade(options.sockPath, request, socket, head);
  });

  const port = await new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once("error", onError);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", onError);
      const address = server.address();
      if (address == null || typeof address === "string") {
        reject(new Error("web-app listen did not bind a TCP port"));
        return;
      }
      boundPort = address.port;
      resolve(address.port);
    });
  });
  allowed.add(`http://127.0.0.1:${port}`);
  allowed.add(`http://localhost:${port}`);

  return {
    port,
    token,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * Browsers do not apply the same-origin policy to WebSockets, so a page on any site could reach the
 * daemon through this proxy. A native client sends no Origin; a browser always does. The literal
 * `null` (sandboxed frames, file pages) is never allowed.
 */
export function originAllowed(origin: string | undefined, allowed: ReadonlySet<string>): boolean {
  if (origin === undefined) return true;
  return allowed.has(normalizeOrigin(origin));
}

function replayUpgrade(sockPath: string, request: IncomingMessage, socket: Duplex, head: Buffer): void {
  const pathname = (request.url ?? "/").split("?")[0] ?? "/";
  if (!ROOMS.has(pathname)) {
    refuse(socket, 404, "not found");
    return;
  }
  const daemonToken = readDaemonTokenForSocket(sockPath);
  const upstream = connect(sockPath);
  const fail = (): void => {
    if (!socket.destroyed) refuse(socket, 502, "bad gateway");
    upstream.destroy();
  };
  upstream.on("error", fail);
  socket.on("error", () => upstream.destroy());
  upstream.once("connect", () => {
    const lines = [`${request.method ?? "GET"} ${request.url ?? "/"} HTTP/1.1`, "Host: localhost"];
    let sawConnection = false;
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      const name = request.rawHeaders[i] ?? "";
      const lower = name.toLowerCase();
      if (STRIPPED_PROXY_HEADERS.has(lower)) {
        if (lower === "connection") sawConnection = true;
        continue;
      }
      lines.push(`${name}: ${request.rawHeaders[i + 1] ?? ""}`);
    }
    if (sawConnection) lines.push("Connection: Upgrade");
    if (daemonToken !== undefined && daemonToken !== "") {
      lines.push(`authorization: Bearer ${daemonToken}`);
    }
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
}

function refuse(socket: Duplex, status: number, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

type ViteDevServer = {
  middlewares: (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;
};

type ViteModule = {
  createServer(config: Record<string, unknown>): Promise<ViteDevServer>;
};

async function pageHandler(
  pages: "none" | "vite" | "static",
  options: ListenWebAppOptions,
): Promise<Handler<WebBindings>> {
  if (pages === "vite" && options.viteRoot != null) {
    try {
      const viteSpecifier = "vite";
      const viteModule = (await import(viteSpecifier)) as ViteModule;
      const vite = await viteModule.createServer({
        root: options.viteRoot,
        server: { middlewareMode: true },
        appType: "spa",
      });
      return (c) =>
        new Promise<Response>((resolve) => {
          let settled = false;
          const done = (): void => {
            if (settled) return;
            settled = true;
            resolve(RESPONSE_ALREADY_SENT);
          };
          c.env.outgoing.once("finish", done);
          c.env.outgoing.once("close", done);
          vite.middlewares(c.env.incoming, c.env.outgoing, (err?: unknown) => {
            c.env.outgoing.off("finish", done);
            c.env.outgoing.off("close", done);
            if (settled) return;
            settled = true;
            if (err !== undefined && !c.env.outgoing.headersSent) {
              resolve(c.text("internal error", 500));
            } else if (c.env.outgoing.headersSent) {
              resolve(RESPONSE_ALREADY_SENT);
            } else {
              resolve(c.text("not found", 404));
            }
          });
        });
    } catch {
      /* static or stub */
    }
  }
  const dir = options.staticDir;
  if ((pages === "static" || pages === "vite") && dir != null && existsSync(dir)) {
    return createStaticSpaHandler<WebBindings>({ staticDir: dir });
  }
  if (pages === "none") {
    return (c) => c.text("not found", 404);
  }
  return (c) => c.text("inhuman\n", 200);
}
