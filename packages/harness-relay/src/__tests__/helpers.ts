import { env as baseEnv } from "cloudflare:workers";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";

import { handle } from "../index.js";

export const CLIENT_ID = "client_test";
export const DEV_SECRET = "dev-secret";
export const ORIGIN = "https://harness.test";

export function testEnv(over: Partial<Env> = {}): Env {
  return {
    ...baseEnv,
    WORKOS_CLIENT_ID: CLIENT_ID,
    ALLOWED_EMAILS: "ok@example.com",
    DEV_AUTH_TOKEN: DEV_SECRET,
    ...over,
  };
}

export async function makeIssuer() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  return {
    jwks: createLocalJWKSet({ keys: [jwk] }),
    sign: (sub: string, opts: { expiresIn?: string | number; issuer?: string } = {}) =>
      new SignJWT({})
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setSubject(sub)
        .setIssuer(opts.issuer ?? `https://api.workos.com/user_management/${CLIENT_ID}`)
        .setIssuedAt()
        .setExpirationTime(opts.expiresIn ?? "5m")
        .sign(privateKey),
  };
}

export async function loginDevSession(
  env: Env,
  sub: string,
  email = "ok@example.com",
): Promise<{ cookie: string; token: string }> {
  const res = await handle(
    new Request(`${ORIGIN}/auth/dev`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: DEV_SECRET, sub, email }),
    }),
    env,
  );
  if (!res.ok) {
    throw new Error(`loginDevSession failed (${res.status}): ${await res.text()}`);
  }
  const setCookie = res.headers.getSetCookie().find((cookie) => cookie.includes("session_token="));
  if (!setCookie) throw new Error("loginDevSession missing session cookie");
  const body = (await res.json()) as { token: string };
  return { cookie: setCookie.split(";")[0]!, token: body.token };
}

export async function loginDevCookie(env: Env, sub: string, email = "ok@example.com"): Promise<string> {
  return (await loginDevSession(env, sub, email)).cookie;
}

let n = 0;
export const uniqueSub = () => `user_${Date.now()}_${n++}`;
