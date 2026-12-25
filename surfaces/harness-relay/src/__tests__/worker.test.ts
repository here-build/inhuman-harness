import { describe, expect, it, vi } from "vitest";

import { buildDevCredential } from "../auth/dev.js";
import { forward, handle } from "../index.js";
import { userStub } from "../stubs.js";
import { DEV_SECRET, loginDevCookie, loginDevSession, makeIssuer, ORIGIN, testEnv, uniqueSub } from "./helpers.js";

const OK = "ok@example.com";
const cookieValue = (header: string, name: string) => {
  const prefix = `${name}=`;
  return header.startsWith(prefix) ? header.slice(prefix.length).split(";")[0]! : "";
};
const devBearer = (sub: string, email = OK) => `Bearer ${buildDevCredential(DEV_SECRET, sub, email)}`;
const get = (path: string, headers: Record<string, string> = {}) => new Request(ORIGIN + path, { headers });
const ws = (path: string, headers: Record<string, string>) =>
  new Request(ORIGIN + path, { headers: { upgrade: "websocket", ...headers } });

async function connectDaemon(env: Env, sub: string, id: string, name = "laptop", authHeader = devBearer(sub)) {
  const res = await handle(ws(`/d/${id}/control?name=${name}`, { authorization: authHeader }), env);
  expect(res.status).toBe(101);
  const sock = res.webSocket!;
  sock.accept();
  return sock;
}

describe("forward", () => {
  it("drops client x-relay-* and sets verified facts", () => {
    const req = new Request(`${ORIGIN}/m/x/app/`, {
      headers: { "x-relay-sub": "evil", "X-Relay-Role": "daemon", "x-relay-extra": "1", cookie: "a=b" },
    });
    const out = forward(req, { sub: "u1", machine: "m1", role: "browser" });
    expect(out.headers.get("x-relay-sub")).toBe("u1");
    expect(out.headers.get("x-relay-machine")).toBe("m1");
    expect(out.headers.get("x-relay-role")).toBe("browser");
    expect(out.headers.has("x-relay-extra")).toBe(false);
    expect(out.headers.get("cookie")).toBe("a=b");
  });
});

describe("public config", () => {
  it("publishes better-auth metadata and WorkOS client id without auth", async () => {
    const res = await handle(get("/api/config"), testEnv({ WORKOS_CLIENT_ID: "client_pub" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      authProvider: "better-auth",
      authBasePath: "/api/auth",
      workosClientId: "client_pub",
    });
  });
});

describe("browser routes", () => {
  it("redirects / to login without a session; APIs answer 401", async () => {
    const env = testEnv();
    const root = await handle(get("/"), env);
    expect(root.status).toBe(303);
    expect(root.headers.get("location")).toBe("/auth/login");
    expect((await handle(get("/api/machines"), env)).status).toBe(401);
    expect((await handle(get("/m/abc/app/"), env)).status).toBe(401);
  });

  it("forbids GET /auth/login?dev_token=... with 405 Allow: POST (#08)", async () => {
    const res = await handle(get(`/auth/login?dev_token=${DEV_SECRET}&sub=u1&email=${OK}`), testEnv());
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("POST /auth/dev mints a Better Auth session cookie only when enabled, authorized, and allowlisted", async () => {
    const sub = uniqueSub();
    const on = await handle(
      new Request(`${ORIGIN}/auth/dev`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: DEV_SECRET, sub, email: OK }),
      }),
      testEnv(),
    );
    expect(on.status).toBe(200);
    const setCookieHeader = on.headers.getSetCookie().find((c) => c.includes("session_token=")) ?? "";
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader).toContain("SameSite=Lax");
    expect(setCookieHeader).toContain("Secure");
    const cookie = setCookieHeader.split(";")[0]!;
    expect((await handle(get("/api/machines", { cookie }), testEnv())).status).toBe(200);

    expect(
      (
        await handle(
          new Request(`${ORIGIN}/auth/dev`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: DEV_SECRET, sub: uniqueSub(), email: OK }),
          }),
          testEnv({ DEV_AUTH_TOKEN: undefined }),
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await handle(
          new Request(`${ORIGIN}/auth/dev`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: "nope", sub: uniqueSub(), email: OK }),
          }),
          testEnv(),
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await handle(
          new Request(`${ORIGIN}/auth/dev`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: DEV_SECRET, sub: uniqueSub(), email: "no@example.com" }),
          }),
          testEnv(),
        )
      ).status,
    ).toBe(403);
  });

  it("enforces live allowlist even if ALLOWED_EMAILS shrinks after cookie mint", async () => {
    const env = testEnv({ ALLOWED_EMAILS: "temp@example.com" });
    const cookie = await loginDevCookie(env, uniqueSub(), "temp@example.com");
    expect((await handle(get("/api/machines", { cookie }), env)).status).toBe(200);

    const revoked = await handle(get("/api/machines", { cookie }), testEnv({ ALLOWED_EMAILS: "" }));
    expect(revoked.status).toBe(403);
  });

  it("disables email/password sign-up unless ALLOW_PASSWORD_AUTH=1 and prevents workosId hijack", async () => {
    const allowedEmail = `ba_${Date.now()}@example.com`;
    const prodEnv = testEnv({ DEV_AUTH_TOKEN: undefined, ALLOWED_EMAILS: allowedEmail });

    // Disabled by default in production relay.
    const disabledSignUp = await handle(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Allowed User", email: allowedEmail, password: "password-123456" }),
      }),
      prodEnv,
    );
    expect(disabledSignUp.status).toBeGreaterThanOrEqual(400);

    const env = testEnv({ DEV_AUTH_TOKEN: undefined, ALLOWED_EMAILS: allowedEmail, ALLOW_PASSWORD_AUTH: "1" });

    const blocked = await handle(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Stranger",
          email: `stranger_${Date.now()}@example.com`,
          password: "password-123456",
        }),
      }),
      env,
    );
    expect(blocked.status).toBe(403);

    // Attempt to inject another user's workosId during sign-up: rejected (input: false) and never binds victim profile.
    const victimWorkosId = `user_victim_${Date.now()}`;
    const hijackAttempt = await handle(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Allowed User",
          email: allowedEmail,
          password: "password-123456",
          workosId: victimWorkosId,
        }),
      }),
      env,
    );
    expect(hijackAttempt.status).toBe(400);
    expect(await userStub(env, victimWorkosId).getProfile()).toBeNull();

    // Legitimate sign-up without workosId works when ALLOW_PASSWORD_AUTH=1.
    const signUp = await handle(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Allowed User",
          email: allowedEmail,
          password: "password-123456",
        }),
      }),
      env,
    );
    expect(signUp.status).toBe(200);
    const data = (await signUp.json()) as { token: string; user: { id: string; email: string; workosId?: string | null } };
    expect(data.token).toBeTruthy();
    expect(data.user.email).toBe(allowedEmail);
    expect(data.user.workosId ?? null).toBeNull();

    const setCookie = signUp.headers.getSetCookie().find((c) => c.includes("session_token="))!;
    expect(setCookie).toBeTruthy();
    expect((await handle(get("/api/machines", { cookie: setCookie.split(";")[0]! }), env)).status).toBe(200);

    const ctl = await connectDaemon(env, data.user.id, "m-ba", "ba-box", `Bearer ${data.token}`);
    ctl.close(1000, "done");
  });

  it("lists machines, picker links to the app", async () => {
    const env = testEnv();
    const sub = uniqueSub();
    await userStub(env, sub).registerMachine("m-one", "My <Laptop>");
    const cookie = await loginDevCookie(env, sub);
    const json = (await (await handle(get("/api/machines", { cookie }), env)).json()) as { machineId: string }[];
    expect(json.map((m) => m.machineId)).toEqual(["m-one"]);
    const html = await (await handle(get("/", { cookie }), env)).text();
    expect(html).toContain('href="/m/m-one/app/"');
    expect(html).toContain("My &lt;Laptop&gt;");
  });

  it("scopes machines to the user, 404s unknown ones, 400s bad ids", async () => {
    const env = testEnv();
    const a = uniqueSub();
    const b = uniqueSub();
    await userStub(env, a).registerMachine("m-a", "a");
    const cookieA = await loginDevCookie(env, a);
    const cookieB = await loginDevCookie(env, b);
    expect((await handle(get("/m/m-a/app/", { cookie: cookieB }), env)).status).toBe(404);
    expect((await handle(get("/m/m-a/app/", { cookie: cookieA }), env)).status).toBe(503);
    expect((await handle(get("/m/m-a/rpc/flow/f-1", { cookie: cookieA }), env)).status).toBe(503);
    expect((await handle(get("/m/m-a/assets/sessions/s1/blobs/abc", { cookie: cookieA }), env)).status).toBe(503);
    expect((await handle(get("/m/m-a/rpc/flow/f-1", { cookie: cookieB }), env)).status).toBe(404);
    expect((await handle(get("/m/m-a/assets/sessions/s1/blobs/abc", { cookie: cookieB }), env)).status).toBe(404);
    expect((await handle(get("/m/bad.id/app/", { cookie: cookieA }), env)).status).toBe(400);
    expect((await handle(get("/m/m-a/rpc", { cookie: cookieA }), env)).status).toBe(404);
    expect((await handle(get("/m/m-a/assets", { cookie: cookieA }), env)).status).toBe(404);
    expect((await handle(get("/m/m-a/other", { cookie: cookieA }), env)).status).toBe(404);
  });

  it("enforces auth and fail-closed same-origin CSRF on /m/:machine/rpc/* and /m/:machine/assets/*", async () => {
    const env = testEnv();
    const sub = uniqueSub();
    await userStub(env, sub).registerMachine("m-a", "a");
    const cookie = await loginDevCookie(env, sub);

    expect(
      (
        await handle(
          new Request(`${ORIGIN}/m/m-a/rpc/runtime/sessions`, {
            method: "POST",
            headers: { origin: ORIGIN, "content-type": "application/json" },
            body: "{}",
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect((await handle(get("/m/m-a/assets/sessions/s1/blobs/abc"), env)).status).toBe(401);

    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      expect(
        (
          await handle(
            new Request(`${ORIGIN}/m/m-a/rpc/runtime/sessions`, {
              method,
              headers: { cookie, "content-type": "application/json" },
              body: "{}",
            }),
            env,
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await handle(
            new Request(`${ORIGIN}/m/m-a/rpc/runtime/sessions`, {
              method,
              headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
              body: "{}",
            }),
            env,
          )
        ).status,
      ).toBe(403);
      // Same-origin passes CSRF and hits offline machine (503 JSON).
      const offlineRpc = await handle(
        new Request(`${ORIGIN}/m/m-a/rpc/runtime/sessions`, {
          method,
          headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
          body: "{}",
        }),
        env,
      );
      expect(offlineRpc.status).toBe(503);
      expect(offlineRpc.headers.get("content-type")).toBe("application/json");
      expect(await offlineRpc.json()).toEqual({ error: "machine_offline", message: "Machine offline" });
    }
  });

  it("returns JSON 503 for offline /rpc/* and Accept: application/json requests, and HTML 503 for offline /app/*", async () => {
    const env = testEnv();
    const sub = uniqueSub();
    await userStub(env, sub).registerMachine("m-off", "offline-box");
    const cookie = await loginDevCookie(env, sub);

    const rpcGet = await handle(get("/m/m-off/rpc/flow/f-1", { cookie }), env);
    expect(rpcGet.status).toBe(503);
    expect(rpcGet.headers.get("content-type")).toBe("application/json");
    expect(rpcGet.headers.get("retry-after")).toBe("5");
    expect(rpcGet.headers.get("cache-control")).toBe("no-store");
    expect(await rpcGet.json()).toEqual({ error: "machine_offline", message: "Machine offline" });

    const jsonAccept = await handle(get("/m/m-off/app/index.html", { cookie, accept: "application/json" }), env);
    expect(jsonAccept.status).toBe(503);
    expect(jsonAccept.headers.get("content-type")).toBe("application/json");
    expect(await jsonAccept.json()).toEqual({ error: "machine_offline", message: "Machine offline" });

    const htmlApp = await handle(get("/m/m-off/app/index.html", { cookie, accept: "text/html" }), env);
    expect(htmlApp.status).toBe(503);
    expect(htmlApp.headers.get("content-type")).toContain("text/html");
    expect(await htmlApp.text()).toContain("Machine offline");
  });

  it("redirects /m/<id>/app to the trailing slash, keeping the query", async () => {
    const env = testEnv();
    const sub = uniqueSub();
    await userStub(env, sub).registerMachine("m-a", "a");
    const cookie = await loginDevCookie(env, sub);
    const res = await handle(get("/m/m-a/app?x=1", { cookie }), env);
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/m/m-a/app/?x=1");
  });

  it("rejects cross-origin socket upgrades", async () => {
    const env = testEnv();
    const sub = uniqueSub();
    await userStub(env, sub).registerMachine("m-a", "a");
    const cookie = await loginDevCookie(env, sub);
    const res = await handle(ws("/m/m-a/room/r", { cookie, origin: "https://evil.example" }), env);
    expect(res.status).toBe(403);
  });

  it("logout enforces same-origin CSRF check, clears cookies, and revokes the DB session (#08)", async () => {
    const env = testEnv();
    const { cookie } = await loginDevSession(env, uniqueSub());

    const crossOrigin = await handle(
      new Request(`${ORIGIN}/auth/logout`, {
        method: "POST",
        headers: { cookie, origin: "https://evil.example" },
      }),
      env,
    );
    expect(crossOrigin.status).toBe(403);

    const crossSite = await handle(
      new Request(`${ORIGIN}/auth/logout`, {
        method: "POST",
        headers: { cookie, "sec-fetch-site": "cross-site" },
      }),
      env,
    );
    expect(crossSite.status).toBe(403);
    expect((await handle(get("/api/machines", { cookie }), env)).status).toBe(200);

    const res = await handle(
      new Request(`${ORIGIN}/auth/logout`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "sec-fetch-site": "same-origin" },
      }),
      env,
    );
    expect(res.status).toBe(303);
    const cleared = res.headers.getSetCookie();
    expect(cleared.some((c) => c.includes("session_token=") && /max-age=0/i.test(c))).toBe(true);

    // The deleted DB session row cannot be replayed even if the client kept the old cookie.
    expect((await handle(get("/api/machines", { cookie }), env)).status).toBe(401);
  });

  it("starts WorkOS login via Better Auth with a state cookie and completes /auth/callback", async () => {
    const env = testEnv({ DEV_AUTH_TOKEN: undefined });
    const loginRes = await handle(get("/auth/login"), env);
    expect(loginRes.status).toBe(303);
    const loc = new URL(loginRes.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe("https://api.workos.com/user_management/authorize");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    const state = loc.searchParams.get("state");
    expect(state).toBeTruthy();

    const stateCookieHeader = loginRes.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]!)
      .join("; ");
    expect(stateCookieHeader).toContain("state=");

    const sub = uniqueSub();
    const fetcher = vi.fn(async () =>
      Response.json({ access_token: "workos-at", refresh_token: "workos-rt", user: { id: sub, email: OK } }),
    ) as unknown as typeof fetch;

    const cbRes = await handle(
      get(`/auth/callback?code=c&state=${encodeURIComponent(state!)}`, { cookie: stateCookieHeader }),
      env,
      { fetch: fetcher },
    );
    expect([302, 303]).toContain(cbRes.status);
    const sessionCookies = cbRes.headers.getSetCookie();
    const sessionCookie = sessionCookies.find((c) => c.includes("session_token="));
    expect(sessionCookie).toBeTruthy();
    expect(cookieValue(sessionCookie!, sessionCookie!.split("=")[0]!)).not.toBe("");
    expect(await userStub(env, sub).getProfile()).toEqual({ email: OK, allowed: true });

    expect((await handle(get("/api/machines", { cookie: sessionCookie!.split(";")[0]! }), env)).status).toBe(200);

    // Rejects mismatched state and non-allowlisted users.
    const badState = await handle(get(`/auth/callback?code=c&state=wrong-state`, { cookie: stateCookieHeader }), env, {
      fetch: fetcher,
    });
    expect(badState.status).toBeGreaterThanOrEqual(300);

    const loginRes2 = await handle(get("/auth/login"), env);
    const loc2 = new URL(loginRes2.headers.get("location")!);
    const stateCookie2 = loginRes2.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]!)
      .join("; ");
    const strangerEnv = testEnv({ DEV_AUTH_TOKEN: undefined, ALLOWED_EMAILS: "someone@else.com" });
    const strangerCb = await handle(
      get(`/auth/callback?code=c&state=${encodeURIComponent(loc2.searchParams.get("state")!)}`, {
        cookie: stateCookie2,
      }),
      strangerEnv,
      { fetch: fetcher },
    );
    expect(strangerCb.status).toBe(403);
  });
});

describe("daemon routes", () => {
  it("requires a websocket upgrade and a bearer", async () => {
    const env = testEnv();
    expect((await handle(get("/d/m1/control"), env)).status).toBe(426);
    expect((await handle(ws("/d/m1/control", {}), env)).status).toBe(401);
    expect((await handle(ws("/d/m1/control", { authorization: "Bearer junk" }), env)).status).toBe(401);
    expect((await handle(ws("/d/bad.id/control", { authorization: devBearer("u") }), env)).status).toBe(400);
  });

  it("dev credentials are inert when the gate is off", async () => {
    const env = testEnv({ DEV_AUTH_TOKEN: undefined });
    expect((await handle(ws("/d/m1/control", { authorization: devBearer("u1") }), env)).status).toBe(401);
  });

  it("denies a non-allowlisted daemon", async () => {
    const res = await handle(
      ws("/d/m1/control", { authorization: devBearer(uniqueSub(), "no@example.com") }),
      testEnv(),
    );
    expect(res.status).toBe(403);
  });

  it("authenticates daemon with Better Auth bearer() session token", async () => {
    const env = testEnv();
    const sub = uniqueSub();
    const { token } = await loginDevSession(env, sub);
    const sock = await connectDaemon(env, sub, "m-token", "token box", `Bearer ${token}`);
    const stub = userStub(env, sub);
    await vi.waitFor(async () => expect((await stub.listMachines())[0]).toMatchObject({ name: "token box" }));
    sock.close(1000, "bye");
  });

  it("looks up an unknown sub in WorkOS once and caches the verdict", async () => {
    const env = testEnv({ DEV_AUTH_TOKEN: undefined });
    const { jwks, sign } = await makeIssuer();
    const sub = uniqueSub();
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(`https://api.workos.com/user_management/users/${sub}`);
      return Response.json({ id: sub, email: OK });
    }) as unknown as typeof fetch;
    const mk = async () => ws("/d/m1/control", { authorization: `Bearer ${await sign(sub)}` });
    const first = await handle(await mk(), env, { jwks, fetch: fetcher });
    expect(first.status).toBe(101);
    first.webSocket!.accept();
    const second = await handle(await mk(), env, { jwks, fetch: fetcher });
    expect(second.status).toBe(101);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await userStub(env, sub).getProfile()).toEqual({ email: OK, allowed: true });
    first.webSocket!.close();
    second.webSocket!.accept();
    second.webSocket!.close();
  });

  it("verifies WorkOS JWTs via local JWKS fast path without touching __better_auth__ DO", async () => {
    const env = testEnv({ DEV_AUTH_TOKEN: undefined });
    const { jwks, sign } = await makeIssuer();
    const sub = uniqueSub();
    await userStub(env, sub).setProfile(OK, true);
    const idFromNameSpy = vi.spyOn(env.USER_DO, "idFromName");
    try {
      const res = await handle(ws("/d/m-fast/control", { authorization: `Bearer ${await sign(sub)}` }), env, { jwks });
      expect(res.status).toBe(101);
      res.webSocket!.accept();
      res.webSocket!.close();
      expect(idFromNameSpy).not.toHaveBeenCalledWith("__better_auth__");
    } finally {
      idFromNameSpy.mockRestore();
    }
  });

  it("control registers the machine, tracks online/offline", async () => {
    const env = testEnv();
    const sub = uniqueSub();
    const sock = await connectDaemon(env, sub, "m-ctl", "work box");
    const stub = userStub(env, sub);
    await vi.waitFor(async () =>
      expect((await stub.listMachines())[0]).toMatchObject({ name: "work box", online: true }),
    );
    sock.close(1000, "bye");
    await vi.waitFor(async () => expect((await stub.listMachines())[0]!.online).toBe(false));
  });

  it("room upgrades reach the MachineDO", async () => {
    const env = testEnv();
    const res = await handle(ws("/d/m1/room/kernel", { authorization: devBearer(uniqueSub()) }), env);
    expect(res.status).toBe(101);
    res.webSocket!.accept();
    res.webSocket!.close();
  });
});
