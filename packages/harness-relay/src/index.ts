import { Hono, type Context } from "hono";

import { createRelayAuth, hasAuthSecret, type AuthDeps } from "./auth/better-auth.js";
import {
  authenticateBrowser,
  authenticateDaemon,
  isSameOriginMutation,
  isSameOriginPost,
  type AuthResult,
} from "./auth/index.js";
import { isMachineId } from "./machine-id.js";
import { renderPicker } from "./picker.js";
import { machineStub, userStub } from "./stubs.js";

export { MachineDO } from "./machine-do.js";
export { UserDO } from "./user-do.js";

interface RelayBindings {
  readonly env: Env;
  readonly deps: AuthDeps;
}

interface BrowserBindings extends RelayBindings {
  readonly sub: string;
  readonly email?: string;
}

const redirect = (location: string, cookies: string[] = []): Response => {
  const h = new Headers({ location });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(null, { status: 303, headers: h });
};

/** The trust boundary: x-relay-* from the outside is dropped, then set from verified facts. */
export function forward(req: Request, facts: { sub: string; machine: string; role: "browser" | "daemon" }): Request {
  const headers = new Headers(req.headers);
  for (const k of headers.keys()) if (k.toLowerCase().startsWith("x-relay-")) headers.delete(k);
  headers.set("x-relay-sub", facts.sub);
  headers.set("x-relay-machine", facts.machine);
  headers.set("x-relay-role", facts.role);
  return new Request(req, { headers });
}

const unauthorized = (c: Context, auth: Extract<AuthResult, { ok: false }>): Response =>
  c.text(auth.status === 401 ? "unauthorized" : "forbidden", auth.status);

const SIGN_IN_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in — Harness Relay</title></head><body>
<h1>Sign in</h1>
<form method="post" action="/api/auth/sign-in/email">
  <label>Email <input name="email" type="email" required></label>
  <label>Password <input name="password" type="password" required></label>
  <button type="submit">Sign in</button>
</form>
</body></html>`;

const browserApp = new Hono<{ Bindings: BrowserBindings }>();

browserApp.all("/", async (c) => {
  if (c.req.method !== "GET") return c.text("method not allowed", 405);
  const { env, sub, email } = c.env;
  const machines = await userStub(env, sub).listMachines();
  const profile = email ? undefined : await userStub(env, sub).getProfile();
  const known = email ?? profile?.email;
  return c.html(renderPicker(machines, known));
});

browserApp.all("/api/machines", async (c) => {
  if (c.req.method !== "GET") return c.text("method not allowed", 405);
  const { env, sub } = c.env;
  const machines = await userStub(env, sub).listMachines();
  return c.json(machines);
});

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

async function forwardToMachine(c: Context<{ Bindings: BrowserBindings }>): Promise<Response> {
  const { env, sub } = c.env;
  const machine = c.req.param("machine") ?? "";
  if (!isMachineId(machine)) return c.text("bad machine id", 400);
  const url = new URL(c.req.url);
  // The app's asset URLs are relative; they need the trailing slash.
  if (url.pathname === `/m/${machine}/app` && (c.req.method === "GET" || c.req.method === "HEAD")) {
    return new Response(null, { status: 308, headers: { location: `${url.pathname}/${url.search}` } });
  }
  const origin = c.req.header("origin");
  if (c.req.header("upgrade") && origin && origin !== url.origin) return c.text("bad origin", 403);
  if (
    url.pathname.startsWith(`/m/${machine}/rpc/`) &&
    MUTATING_METHODS.has(c.req.method.toUpperCase()) &&
    !isSameOriginMutation(c.req.raw, url)
  ) {
    return c.text("forbidden", 403);
  }
  // Only machines the user's daemon registered; no DO is created for arbitrary ids.
  if (!(await userStub(env, sub).hasMachine(machine))) return c.text("unknown machine", 404);
  return machineStub(env, sub, machine).fetch(forward(c.req.raw, { sub, machine, role: "browser" }));
}

browserApp.all("/m/:machine/app", forwardToMachine);
browserApp.all("/m/:machine/app/*", forwardToMachine);
browserApp.all("/m/:machine/file", forwardToMachine);
browserApp.all("/m/:machine/rpc/*", (c) => {
  const pathname = new URL(c.req.url).pathname;
  if (!/^\/m\/[^/]+\/rpc\//.test(pathname)) {
    return c.text("not found", 404);
  }
  return forwardToMachine(c);
});
browserApp.all("/m/:machine/assets/*", (c) => {
  const pathname = new URL(c.req.url).pathname;
  if (!/^\/m\/[^/]+\/assets\//.test(pathname)) {
    return c.text("not found", 404);
  }
  return forwardToMachine(c);
});
browserApp.all("/m/:machine/room/*", (c) => {
  const pathname = new URL(c.req.url).pathname;
  if (!/^\/m\/[^/]+\/room\//.test(pathname)) {
    return c.text("not found", 404);
  }
  return forwardToMachine(c);
});
browserApp.notFound((c) => c.text("not found", 404));

const app = new Hono<{ Bindings: RelayBindings }>();

app.all("/api/auth/*", (c) => {
  const { env, deps } = c.env;
  if (!hasAuthSecret(env)) return c.text("auth secret is not configured", 500);
  return createRelayAuth(env, new URL(c.req.url).origin, deps).handler(c.req.raw);
});

app.get("/auth/login", (c) => login(c, new URL(c.req.url), c.env.env, c.env.deps));
app.get("/auth/callback", (c) => callback(c, new URL(c.req.url), c.env.env, c.env.deps));
app.post("/auth/dev", (c) => devLogin(c, new URL(c.req.url), c.env.env, c.env.deps));
app.post("/auth/logout", (c) => logout(c, new URL(c.req.url), c.env.env, c.env.deps));
app.get("/api/config", (c) =>
  c.json({
    authProvider: "better-auth",
    authBasePath: "/api/auth",
    workosClientId: c.env.env.WORKOS_CLIENT_ID,
  }),
);

async function handleDaemonUpgrade(
  c: Context<{ Bindings: RelayBindings }>,
  kind: "control" | "room",
): Promise<Response> {
  const { env, deps } = c.env;
  const machine = c.req.param("machine") ?? "";
  if (!isMachineId(machine)) return c.text("bad machine id", 400);
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.text("expected websocket", 426);
  const auth = await authenticateDaemon(c.req.raw, env, deps);
  if (!auth.ok) return unauthorized(c, auth);
  if (kind === "control") {
    const name = (c.req.query("name") ?? "").trim().slice(0, 100) || machine;
    await userStub(env, auth.sub).registerMachine(machine, name);
  }
  return machineStub(env, auth.sub, machine).fetch(forward(c.req.raw, { sub: auth.sub, machine, role: "daemon" }));
}

app.all("/d/:machine/control", (c) => handleDaemonUpgrade(c, "control"));
app.all("/d/:machine/room/*", (c) => {
  const pathname = new URL(c.req.url).pathname;
  const match = /^\/d\/[^/]+\/room\/(.+)$/.exec(pathname);
  if (match === null) {
    return c.text("not found", 404);
  }
  return handleDaemonUpgrade(c, "room");
});

async function handleBrowser(c: Context<{ Bindings: RelayBindings }>): Promise<Response> {
  const { env, deps } = c.env;
  const auth = await authenticateBrowser(c.req.raw, env, deps);
  if (!auth.ok) {
    const pathname = new URL(c.req.url).pathname;
    return pathname === "/" && auth.status === 401 ? redirect("/auth/login") : unauthorized(c, auth);
  }
  return browserApp.fetch(c.req.raw, { env, deps, sub: auth.sub, email: auth.email });
}

app.all("/", handleBrowser);
app.all("/api/machines", handleBrowser);
app.all("/m/*", handleBrowser);
app.notFound((c) => c.text("not found", 404));

export function handle(req: Request, env: Env, deps: AuthDeps = {}): Promise<Response> {
  return Promise.resolve(app.fetch(req, { env, deps }));
}

async function login(c: Context, url: URL, env: Env, deps: AuthDeps): Promise<Response> {
  if (url.searchParams.has("dev_token")) {
    return new Response("dev_token in query string is forbidden; use POST /auth/dev", {
      status: 405,
      headers: { allow: "POST" },
    });
  }
  if (!env.WORKOS_CLIENT_ID) {
    return c.html(SIGN_IN_HTML);
  }
  if (!hasAuthSecret(env)) return c.text("auth secret is not configured", 500);
  const auth = createRelayAuth(env, url.origin, deps);
  const res = await auth.api.signInSocial({
    body: { provider: "workos", callbackURL: "/" },
    headers: c.req.raw.headers,
    asResponse: true,
  });
  const payload = (await res.json().catch(() => ({}))) as { url?: string };
  if (!res.ok || typeof payload.url !== "string" || payload.url === "") {
    return new Response(JSON.stringify(payload), { status: res.status || 500, headers: res.headers });
  }
  return redirect(payload.url, res.headers.getSetCookie());
}

async function callback(c: Context, url: URL, env: Env, deps: AuthDeps): Promise<Response> {
  if (!hasAuthSecret(env)) return c.text("auth secret is not configured", 500);
  const target = new URL(url.toString());
  target.pathname = "/api/auth/callback/workos";
  return createRelayAuth(env, url.origin, deps).handler(
    new Request(target, { method: c.req.raw.method, headers: c.req.raw.headers }),
  );
}

async function devLogin(c: Context, url: URL, env: Env, deps: AuthDeps): Promise<Response> {
  if (!env.DEV_AUTH_TOKEN) return c.text("unauthorized", 401);
  if (!hasAuthSecret(env)) return c.text("auth secret is not configured", 500);
  if (!isSameOriginPost(c.req.raw, url)) return c.text("forbidden", 403);

  const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
  let body: Record<string, unknown>;
  let isForm = false;
  if (contentType.includes("application/x-www-form-urlencoded")) {
    isForm = true;
    const params = new URLSearchParams(await c.req.text());
    body = {
      token: params.get("token") ?? params.get("dev_token") ?? "",
      sub: params.get("sub") ?? "",
      email: params.get("email") ?? "",
    };
  } else {
    body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  }

  const headers = new Headers(c.req.raw.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  const authRes = await createRelayAuth(env, url.origin, deps).handler(
    new Request(`${url.origin}/api/auth/dev-login`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  );
  if (isForm && authRes.ok) {
    return redirect("/", authRes.headers.getSetCookie());
  }
  return authRes;
}

async function logout(c: Context, url: URL, env: Env, deps: AuthDeps): Promise<Response> {
  if (!isSameOriginPost(c.req.raw, url)) return c.text("forbidden", 403);
  if (!hasAuthSecret(env)) return redirect("/");
  const signOutRes = await createRelayAuth(env, url.origin, deps).api.signOut({
    headers: c.req.raw.headers,
    asResponse: true,
  });
  return redirect("/", signOutRes.headers.getSetCookie());
}

export default {
  fetch: (req, env) => handle(req, env),
} satisfies ExportedHandler<Env>;
