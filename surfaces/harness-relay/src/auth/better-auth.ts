import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { betterAuth } from "better-auth/minimal";
import { bearer } from "better-auth/plugins/bearer";
import { deviceAuthorization } from "better-auth/plugins/device-authorization";
import { genericOAuth, type GenericOAuthUserInfo } from "better-auth/plugins/generic-oauth";
import type { BetterAuthPlugin } from "better-auth/types";
import type { JWTVerifyGetKey } from "jose";

import { isAllowedEmail } from "../allowlist.js";
import { authStub, userStub } from "../stubs.js";
import { verifyDevSecret } from "./dev.js";
import { createDoAdapter } from "./do-adapter.js";

const WORKOS_API = "https://api.workos.com/user_management";

export interface AuthDeps {
  jwks?: JWTVerifyGetKey;
  fetch?: typeof fetch;
}

export function resolveAuthSecret(env: Env): string {
  return (env.BETTER_AUTH_SECRET || env.WORKOS_COOKIE_PASSWORD || "").trim();
}

export function hasAuthSecret(env: Env): boolean {
  return resolveAuthSecret(env).length >= 32;
}

function devAuthPlugin(env: Env): BetterAuthPlugin {
  return {
    id: "relay-dev-auth",
    endpoints: {
      devLogin: createAuthEndpoint("/dev-login", { method: "POST" }, async (ctx) => {
        const raw =
          ctx.body && typeof ctx.body === "object"
            ? (ctx.body as Record<string, unknown>)
            : ctx.request
              ? ((await ctx.request
                  .clone()
                  .json()
                  .catch(() => ({}))) as Record<string, unknown>)
              : {};
        const token =
          typeof raw.token === "string" ? raw.token : typeof raw.dev_token === "string" ? raw.dev_token : "";
        const sub = typeof raw.sub === "string" ? raw.sub.trim() : "";
        const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "";

        if (!token || !sub || !email || !(await verifyDevSecret(token, env.DEV_AUTH_TOKEN))) {
          throw new APIError("UNAUTHORIZED", { message: "unauthorized" });
        }
        if (!isAllowedEmail(email, env.ALLOWED_EMAILS)) {
          await userStub(env, sub).setProfile(email, false);
          throw new APIError("FORBIDDEN", { message: "forbidden" });
        }

        await userStub(env, sub).setProfile(email, true);
        let user = await ctx.context.internalAdapter.findUserById(sub);
        if (!user) {
          user = await ctx.context.internalAdapter.createUser(
            {
              id: sub,
              email,
              name: email,
              emailVerified: true,
            },
            { method: "dev-auth" },
          );
        }
        if (!user) {
          throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create dev user" });
        }
        const session = await ctx.context.internalAdapter.createSession(user.id);
        await setSessionCookie(ctx, { session, user });
        return ctx.json({ ok: true, sub: user.id, email: user.email, token: session.token });
      }),
    },
  };
}

interface WorkosTokenUser {
  id: string;
  email: string;
  name?: string;
}

function workosOAuthPlugin(env: Env, origin: string, fetcher: typeof fetch): BetterAuthPlugin {
  // Better Auth exchanges code via getToken() and immediately reads identity in getUserInfo().
  const stashedUsers = new Map<string, WorkosTokenUser>();

  return genericOAuth({
    config: [
      {
        providerId: "workos",
        clientId: env.WORKOS_CLIENT_ID,
        clientSecret: env.WORKOS_API_KEY,
        authorizationUrl: `${WORKOS_API}/authorize`,
        tokenUrl: `${WORKOS_API}/authenticate`,
        redirectURI: `${origin}/auth/callback`,
        pkce: false,
        authorizationUrlParams: { provider: "authkit" },
        async getToken({ code }) {
          const res = await fetcher(`${WORKOS_API}/authenticate`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              client_id: env.WORKOS_CLIENT_ID,
              client_secret: env.WORKOS_API_KEY,
              grant_type: "authorization_code",
              code,
            }),
          });
          if (!res.ok) {
            throw new APIError("UNAUTHORIZED", { message: "WorkOS token exchange failed" });
          }
          const payload = (await res.json()) as {
            access_token?: string;
            refresh_token?: string;
            user?: { id?: string; email?: string; first_name?: string | null; last_name?: string | null };
          };
          if (!payload.access_token || !payload.refresh_token || !payload.user?.id || !payload.user.email) {
            throw new APIError("UNAUTHORIZED", { message: "WorkOS token payload incomplete" });
          }
          const fullName = [payload.user.first_name, payload.user.last_name].filter(Boolean).join(" ").trim();
          stashedUsers.set(payload.access_token, {
            id: payload.user.id,
            email: payload.user.email,
            ...(fullName ? { name: fullName } : {}),
          });
          return {
            accessToken: payload.access_token,
            refreshToken: payload.refresh_token,
          };
        },
        async getUserInfo(tokens): Promise<GenericOAuthUserInfo | null> {
          if (!tokens.accessToken) return null;
          const info = stashedUsers.get(tokens.accessToken);
          stashedUsers.delete(tokens.accessToken);
          if (!info) return null;
          return {
            id: info.id,
            email: info.email,
            emailVerified: true,
            name: info.name ?? info.email,
          };
        },
        mapProfileToUser(profile) {
          const workosId = profile.id === undefined || profile.id === null ? "" : String(profile.id);
          return {
            email: profile.email ?? "",
            emailVerified: true,
            name: profile.name || profile.email || "",
            ...(workosId ? { workosId } : {}),
          };
        },
      },
    ],
  });
}

export function createRelayAuth(env: Env, origin: string, deps: AuthDeps = {}) {
  const secret = resolveAuthSecret(env);
  if (secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET or WORKOS_COOKIE_PASSWORD (>= 32 chars) is required");
  }
  const baseURL = (env.BETTER_AUTH_URL || origin).replace(/\/+$/, "");
  const fetcher = deps.fetch ?? fetch;
  const plugins: BetterAuthPlugin[] = [bearer(), deviceAuthorization({ verificationUri: "/device" })];
  if (env.WORKOS_CLIENT_ID) {
    plugins.push(workosOAuthPlugin(env, baseURL, fetcher));
  }
  if (env.DEV_AUTH_TOKEN) {
    plugins.push(devAuthPlugin(env));
  }

  return betterAuth({
    appName: "Harness Relay",
    secret,
    baseURL,
    basePath: "/api/auth",
    trustedOrigins: [baseURL],
    database: createDoAdapter(env),
    emailAndPassword: { enabled: env.ALLOW_PASSWORD_AUTH === "1" },
    user: {
      additionalFields: {
        workosId: {
          type: "string",
          required: false,
          input: false,
        },
      },
    },
    advanced: {
      useSecureCookies: baseURL.startsWith("https://"),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            if (!isAllowedEmail(user.email, env.ALLOWED_EMAILS)) {
              throw new APIError("FORBIDDEN", { message: "forbidden" });
            }
          },
          after: async (user) => {
            const sub = typeof user.workosId === "string" && user.workosId !== "" ? user.workosId : user.id;
            await userStub(env, sub).setProfile(user.email, true);
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const existing = await authStubLookupUser(env, session.userId);
            if (!existing || !isAllowedEmail(existing.email, env.ALLOWED_EMAILS)) {
              throw new APIError("FORBIDDEN", { message: "forbidden" });
            }
          },
        },
      },
      account: {
        create: {
          before: async (account) => {
            const existing = await authStubLookupUser(env, account.userId);
            if (!existing || !isAllowedEmail(existing.email, env.ALLOWED_EMAILS)) {
              throw new APIError("FORBIDDEN", { message: "forbidden" });
            }
          },
          after: async (account) => {
            if (account.providerId !== "workos") return;
            const existing = await authStubLookupUser(env, account.userId);
            if (!existing) return;
            // Never overwrite an already-bound different workosId.
            if (existing.workosId !== null && existing.workosId !== account.accountId) {
              return;
            }
            if (!existing.emailVerified && existing.workosId !== null) {
              return;
            }
            if (existing.workosId === null) {
              await authStub(env).authRun(
                'UPDATE "user" SET "workosId" = ? WHERE "id" = ? AND ("workosId" IS NULL OR "workosId" = "" OR "workosId" = ?)',
                [account.accountId, account.userId, account.accountId],
              );
            }
            await userStub(env, account.accountId).setProfile(existing.email, true);
          },
        },
      },
    },
    plugins,
  });
}

async function authStubLookupUser(
  env: Env,
  userId: string,
): Promise<{ email: string; emailVerified: boolean; workosId: string | null } | undefined> {
  const rows = await authStub(env).authQuery(
    'SELECT "email", "emailVerified", "workosId" FROM "user" WHERE "id" = ? LIMIT 1',
    [userId],
  );
  const row = rows[0];
  if (!row || typeof row.email !== "string") return undefined;
  return {
    email: row.email,
    emailVerified: row.emailVerified === 1,
    workosId: typeof row.workosId === "string" && row.workosId !== "" ? row.workosId : null,
  };
}
