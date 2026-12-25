import { isAllowedEmail } from "../allowlist.js";
import { userStub } from "../stubs.js";
import { createRelayAuth, hasAuthSecret, type AuthDeps } from "./better-auth.js";
import { parseDevCredential } from "./dev.js";
import { fetchWorkosUserEmail, verifyAccessToken } from "./jwt.js";

export type { AuthDeps } from "./better-auth.js";

export type AuthResult = { ok: true; sub: string; email?: string } | { ok: false; status: 401 | 403 };

function canonicalSub(user: { id: string; workosId?: string | null }): string {
  return typeof user.workosId === "string" && user.workosId !== "" ? user.workosId : user.id;
}

/** Reject cross-site state-changing POST requests using Origin, Sec-Fetch-Site, and Referer. */
export function isSameOriginPost(req: Request, url: URL): boolean {
  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite !== undefined && secFetchSite !== "" && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  const origin = req.headers.get("origin");
  if (origin !== null) {
    return origin === url.origin;
  }
  const referer = req.headers.get("referer");
  if (referer !== null) {
    try {
      return new URL(referer).origin === url.origin;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Fail-closed same-origin CSRF check for mutating `/rpc/*` requests (`POST`, `PUT`, `PATCH`, `DELETE`).
 * Requires an explicit `Origin` header matching `url.origin` and rejects cross-site `Sec-Fetch-Site`.
 */
export function isSameOriginMutation(req: Request, url: URL): boolean {
  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite !== undefined && secFetchSite !== "" && secFetchSite !== "same-origin") {
    return false;
  }
  const origin = req.headers.get("origin");
  return origin !== null && origin === url.origin;
}

const authInstanceCache = new WeakMap<Env, Map<string, ReturnType<typeof createRelayAuth>>>();
const syncedProfileCache = new Map<string, string>();
const SYNCED_PROFILE_CACHE_MAX = 2048;

function hasCustomDeps(deps: AuthDeps): boolean {
  return deps.fetch !== undefined || deps.jwks !== undefined;
}

function getRelayAuth(env: Env, origin: string, deps: AuthDeps): ReturnType<typeof createRelayAuth> {
  if (hasCustomDeps(deps)) return createRelayAuth(env, origin, deps);
  let byOrigin = authInstanceCache.get(env);
  if (byOrigin === undefined) {
    byOrigin = new Map();
    authInstanceCache.set(env, byOrigin);
  }
  let cached = byOrigin.get(origin);
  if (cached === undefined) {
    cached = createRelayAuth(env, origin, deps);
    byOrigin.set(origin, cached);
  }
  return cached;
}

/**
 * Live allowlist check with email verdict cached in the user's UserDO.
 * For unknown WorkOS JWT subjects without an email claim, fetches from WorkOS once.
 */
export async function checkAllowed(env: Env, sub: string, email?: string, deps: AuthDeps = {}): Promise<boolean> {
  const stub = userStub(env, sub);
  if (email) {
    const allowed = isAllowedEmail(email, env.ALLOWED_EMAILS);
    const sig = `${email}\0${allowed ? "1" : "0"}`;
    if (syncedProfileCache.get(sub) === sig) return allowed;
    const known = await stub.getProfile();
    if (known?.email !== email || known.allowed !== allowed) await stub.setProfile(email, allowed);
    if (syncedProfileCache.size >= SYNCED_PROFILE_CACHE_MAX) {
      const oldest = syncedProfileCache.keys().next().value;
      if (oldest !== undefined) syncedProfileCache.delete(oldest);
    }
    syncedProfileCache.set(sub, sig);
    return allowed;
  }
  const known = await stub.getProfile();
  if (known) return isAllowedEmail(known.email, env.ALLOWED_EMAILS);
  const fetchedEmail = await fetchWorkosUserEmail(env, sub, deps.fetch);
  if (!fetchedEmail) return false;
  const allowed = isAllowedEmail(fetchedEmail, env.ALLOWED_EMAILS);
  await stub.setProfile(fetchedEmail, allowed);
  return allowed;
}

function isJwtShape(token: string): boolean {
  const first = token.indexOf(".");
  if (first <= 0) return false;
  const second = token.indexOf(".", first + 1);
  if (second <= first + 1 || second === token.length - 1) return false;
  return token.indexOf(".", second + 1) === -1;
}

/** Authenticates a daemon WebSocket via dev bearer, local WorkOS JWKS fast path, or Better Auth bearer() token. */
export async function authenticateDaemon(req: Request, env: Env, deps: AuthDeps = {}): Promise<AuthResult> {
  const match = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!match) return { ok: false, status: 401 };
  const token = match[1]!;

  const dev = await parseDevCredential(token, env.DEV_AUTH_TOKEN);
  if (dev) {
    return (await checkAllowed(env, dev.sub, dev.email, deps))
      ? { ok: true, sub: dev.sub, email: dev.email }
      : { ok: false, status: 403 };
  }

  if (env.WORKOS_CLIENT_ID && isJwtShape(token)) {
    const verified = await verifyAccessToken(token, env.WORKOS_CLIENT_ID, deps.jwks);
    if (verified.ok) {
      return (await checkAllowed(env, verified.sub, undefined, deps))
        ? { ok: true, sub: verified.sub }
        : { ok: false, status: 403 };
    }
  }

  if (hasAuthSecret(env)) {
    const auth = getRelayAuth(env, new URL(req.url).origin, deps);
    const session = await auth.api.getSession({ headers: req.headers }).catch(() => null);
    if (session?.user) {
      const sub = canonicalSub(session.user);
      return (await checkAllowed(env, sub, session.user.email, deps))
        ? { ok: true, sub, email: session.user.email }
        : { ok: false, status: 403 };
    }
  }

  return { ok: false, status: 401 };
}

/** Authenticates a browser session cookie via Better Auth + live allowlist enforcement. */
export async function authenticateBrowser(req: Request, env: Env, deps: AuthDeps = {}): Promise<AuthResult> {
  if (!hasAuthSecret(env)) return { ok: false, status: 401 };
  const auth = getRelayAuth(env, new URL(req.url).origin, deps);
  const session = await auth.api.getSession({ headers: req.headers }).catch(() => null);
  if (!session?.user) return { ok: false, status: 401 };
  const sub = canonicalSub(session.user);
  if (!(await checkAllowed(env, sub, session.user.email, deps))) return { ok: false, status: 403 };
  return { ok: true, sub, email: session.user.email };
}
