/**
 * Local HTTP for tunnelled `req` frames: the web app's static bundle under
 * `/app/*` and project files at `/file?path=`. Backed by shared Hono routes
 * in `web-app-routes.ts` and invoked directly via `app.fetch(request)`.
 */
import { Hono } from "hono";

import { createStaticSpaHandler, registerFileRoute } from "../../web-app-routes.js";

export { fileInsideRoots } from "../../web-app-routes.js";

/** Set by the CLI when it spawns the daemon: the web app's built client directory. */
export const WEB_STATIC_DIR_ENV = "HARNESS_WEB_STATIC_DIR";

export type LocalHttp = {
  /** Built web app (`dist/client`). Unset answers `/app/*` with 404 and a reason. */
  readonly staticDir?: string | undefined;
  /** Project roots `/file` may read. Evaluated per request. */
  readonly fileRoots: () => readonly string[];
  /** Optional HTTP oRPC v2 dispatcher for tunnelled `/rpc/*` requests. */
  readonly handleRpc?: (request: Request) => Promise<Response>;
  /** Optional immutable session asset dispatcher for tunnelled `/assets/*` requests. */
  readonly handleAsset?: (request: Request) => Promise<Response>;
};

export type LocalResponse = {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Array<[string, string]>;
  /** Absent for HEAD and empty answers. */
  readonly body?: AsyncIterable<Uint8Array>;
};

const STATUS_TEXT: Record<number, string> = {
  200: "OK",
  400: "Bad Request",
  404: "Not Found",
  405: "Method Not Allowed",
};

const localApps = new WeakMap<LocalHttp, Hono>();

function text(status: number, message: string): LocalResponse {
  const body = Buffer.from(message);
  return {
    status,
    statusText: STATUS_TEXT[status] ?? "",
    headers: [
      ["content-type", "text/plain; charset=utf-8"],
      ["content-length", String(body.length)],
    ],
    body: (async function* () {
      yield body;
    })(),
  };
}

const ALLOWED_RPC_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const STRIPPED_TUNNEL_HEADERS = new Set([
  "authorization",
  "cookie",
  "host",
  "connection",
  "content-length",
  "x-harness-remote",
  "x-harness-client",
]);

function getLocalApp(http: LocalHttp): Hono {
  let app = localApps.get(http);
  if (app !== undefined) return app;

  app = new Hono();
  app.all("/rpc/*", async (c) => {
    if (!ALLOWED_RPC_METHODS.has(c.req.method.toUpperCase())) {
      return c.text("method not allowed", 405);
    }
    if (http.handleRpc === undefined) {
      return c.json({ error: "rpc handler unavailable" }, 404);
    }
    return await http.handleRpc(c.req.raw);
  });
  app.on(["GET", "HEAD"], "/assets/sessions/*", async (c) => {
    if (http.handleAsset === undefined) {
      return c.json({ error: "asset handler unavailable" }, 404);
    }
    return await http.handleAsset(c.req.raw);
  });
  app.use("*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      return c.text("method not allowed", 405);
    }
    await next();
  });
  registerFileRoute(app, http.fileRoots);
  const staticHandler = createStaticSpaHandler({
    staticDir: () => http.staticDir,
    basePath: "/app",
    setCacheControl: true,
  });
  app.get("/app", staticHandler);
  app.get("/app/*", staticHandler);
  app.notFound((c) => c.text("not found", 404));

  localApps.set(http, app);
  return app;
}

function toLocalResponse(res: Response): LocalResponse {
  return {
    status: res.status,
    statusText: res.statusText || STATUS_TEXT[res.status] || "",
    headers: [...res.headers.entries()],
    ...(res.body !== null ? { body: res.body } : {}),
  };
}

export type ServeLocalOptions = {
  readonly signal?: AbortSignal;
  readonly headers?: ReadonlyArray<readonly [string, string]>;
  readonly body?: Uint8Array;
};

export async function serveLocal(
  http: LocalHttp,
  method: string,
  url: string,
  signalOrOptions?: AbortSignal | ServeLocalOptions,
): Promise<LocalResponse> {
  const opts: ServeLocalOptions =
    signalOrOptions === undefined ? {} : "aborted" in signalOrOptions ? { signal: signalOrOptions } : signalOrOptions;
  const upper = method.toUpperCase();
  let parsed: URL;
  try {
    parsed = new URL(url, "http://local.invalid");
  } catch {
    return text(400, "bad url");
  }
  const isRpc = parsed.pathname === "/rpc" || parsed.pathname.startsWith("/rpc/");
  if (isRpc) {
    if (!ALLOWED_RPC_METHODS.has(upper)) return text(405, "method not allowed");
  } else if (upper !== "GET" && upper !== "HEAD") {
    return text(405, "method not allowed");
  }
  const headers = new Headers();
  if (opts.headers !== undefined) {
    for (const [key, value] of opts.headers) {
      if (!STRIPPED_TUNNEL_HEADERS.has(key.toLowerCase())) {
        headers.append(key, value);
      }
    }
  }
  const init: RequestInit = {
    method: upper,
    headers,
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    ...(opts.body !== undefined && upper !== "GET" && upper !== "HEAD" ? { body: Uint8Array.from(opts.body) } : {}),
  };
  const app = getLocalApp(http);
  const res = await app.fetch(new Request(parsed, init));
  return toLocalResponse(res);
}
