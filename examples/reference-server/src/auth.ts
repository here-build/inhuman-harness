/**
 * Single integration boundary for product authentication and tenant authorization.
 *
 * Replace `createEnvTokenAuthenticator` with your production session cookie / JWT /
 * PostgreSQL membership lookup. Return `null` for any unauthenticated or unauthorized
 * tenant access so the gateway always fails closed with HTTP 401.
 */
import type { IncomingHttpHeaders } from "node:http";
import { z } from "zod";

export const SESSION_COOKIE_NAME = "inhuman_session";

export interface AuthenticatedPrincipal {
  readonly tenantId: string;
  readonly userId: string;
  readonly role: "operator" | "client";
  /**
   * Kernel partition key inside Harness. Default convention: `${tenantId}:${userId}`
   * (or shared `${tenantId}:shared` if all members of a tenant share one kernel).
   */
  readonly kernelId: string;
}

export interface AuthRequestContext {
  readonly headers: Headers | IncomingHttpHeaders;
  readonly url: URL;
  readonly tenantId: string;
}

export type Authenticator = (
  ctx: AuthRequestContext,
) => Promise<AuthenticatedPrincipal | null> | AuthenticatedPrincipal | null;

function readHeader(headers: Headers | IncomingHttpHeaders, name: string): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const value = headers[name.toLowerCase()];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

export function extractCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (typeof cookieHeader !== "string" || cookieHeader.trim() === "") return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

export function extractSessionToken(headers: Headers | IncomingHttpHeaders): string | undefined {
  const authHeader = readHeader(headers, "authorization");
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (match?.[1]) return match[1];
  }
  const cookieHeader = readHeader(headers, "cookie");
  return extractCookieValue(cookieHeader, SESSION_COOKIE_NAME);
}

const devTokenRecordSchema = z.record(
  z.string().min(1),
  z.object({
    tenantId: z.string().min(1),
    userId: z.string().min(1),
    role: z.enum(["operator", "client"]),
    kernelId: z.string().min(1).optional(),
  }),
);

/**
 * Reference dev/test authenticator backed by `DEV_AUTH_TOKENS` JSON.
 * Replace this in production with real session/JWT + PostgreSQL membership checks.
 */
export function createEnvTokenAuthenticator(rawJson: string | undefined): Authenticator {
  const tokens = rawJson && rawJson.trim() !== "" ? devTokenRecordSchema.parse(JSON.parse(rawJson)) : {};
  const tokenMap = new Map(Object.entries(tokens));

  return ({ headers, tenantId }) => {
    const token = extractSessionToken(headers);
    if (token === undefined) return null;
    const match = tokenMap.get(token);
    if (match === undefined || match.tenantId !== tenantId) {
      return null;
    }
    return {
      tenantId: match.tenantId,
      userId: match.userId,
      role: match.role,
      kernelId: match.kernelId ?? `${match.tenantId}:${match.userId}`,
    };
  };
}
