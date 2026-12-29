import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

import { z } from "zod";

import { runWithEgressPolicy } from "#harness/providers/ssrf.js";

import type { PortablePrincipal } from "./portable-server.js";

const FORWARDED_HEADER_NAMES = [
  "authorization",
  "cookie",
  "origin",
  "user-agent",
  "x-harness-token",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
  "x-request-id",
] as const;

const FORWARDED_HEADER_PREFIXES = ["x-auth-", "x-verified-", "x-harness-"] as const;

const authEndpointPayloadSchema = z.object({
  authenticated: z.boolean().optional(),
  tenantId: z.string().trim().min(1),
  kernelId: z.string().trim().min(1).optional(),
  role: z.enum(["operator", "client"]).default("client"),
  subjectId: z.string().trim().min(1).optional(),
  upstreamHeaders: z.record(z.string(), z.string()).optional(),
  upstreamHeaderHosts: z.array(z.string().trim().min(1)).optional(),
});

export interface HttpEndpointAuthenticatorOptions {
  /** External HTTP/HTTPS endpoint accepting `POST` JSON `{ method, path, query, headers }`. */
  readonly authUrl?: string;
  /** Optional shared bearer secret sent on the `POST` to `authUrl` (`Authorization: Bearer <secret>`). */
  readonly endpointSecret?: string;
  /** Timeout in milliseconds for the external auth endpoint call (default `5000`). */
  readonly timeoutMs?: number;
  /** Optional extra header names (case-insensitive) to forward to `authUrl` in addition to the default allowlist. */
  readonly forwardHeaders?: readonly string[];
  /** Optional static bearer token fallback (`Authorization: Bearer <token>` or `X-Harness-Token: <token>`). */
  readonly staticToken?: string;
  /** Custom `fetch` implementation for the auth endpoint call. */
  readonly fetch?: typeof globalThis.fetch;
}

function safeEqualString(candidate: string | undefined, expected: string | undefined): boolean {
  if (typeof candidate !== "string" || typeof expected !== "string" || expected === "") return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function readHeader(req: IncomingMessage, ...names: readonly string[]): string | undefined {
  for (const name of names) {
    const val = req.headers[name];
    if (typeof val === "string" && val.trim() !== "") return val.trim();
    if (Array.isArray(val) && typeof val[0] === "string" && val[0].trim() !== "") return val[0].trim();
  }
  return undefined;
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const authHeader = readHeader(req, "authorization");
  if (authHeader !== undefined) {
    const match = /^Bearer\s+(\S.*)$/i.exec(authHeader);
    if (match?.[1] !== undefined && match[1].trim() !== "") {
      return match[1].trim();
    }
  }
  return readHeader(req, "x-harness-token");
}

function collectForwardedHeaders(req: IncomingMessage, extraNames: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(req.headers)) {
    const key = rawKey.toLowerCase();
    const allowed =
      (FORWARDED_HEADER_NAMES as readonly string[]).includes(key) ||
      extraNames.has(key) ||
      FORWARDED_HEADER_PREFIXES.some((prefix) => key.startsWith(prefix));
    if (!allowed) continue;
    const text = Array.isArray(rawVal) ? rawVal.join(", ") : rawVal;
    if (typeof text === "string" && text.trim() !== "") {
      out[key] = text.trim();
    }
  }
  return out;
}

function resolveStaticPrincipal(req: IncomingMessage, staticToken: string): PortablePrincipal | null {
  const presented = extractBearerToken(req);
  if (!safeEqualString(presented, staticToken)) return null;
  const tenantId = readHeader(req, "x-verified-tenant-id", "x-harness-tenant-id") ?? "default";
  const subjectId = readHeader(req, "x-verified-user-id", "x-harness-user-id") ?? "operator";
  const rawRole = readHeader(req, "x-verified-role", "x-harness-role") ?? "operator";
  if (rawRole !== "operator" && rawRole !== "client") return null;
  const kernelId = readHeader(req, "x-verified-kernel-id", "x-harness-kernel-id") ?? `${tenantId}:${subjectId}`;
  return {
    tenantId,
    kernelId,
    role: rawRole,
    subjectId,
  };
}

/**
 * Creates an autonomous HTTP-endpoint authenticator (`HARNESS_AUTH_URL`) for `createPortableHarnessServer`.
 *
 * Forwards request metadata (`method`, `path`, `query`, and allowlisted auth/cookie headers) via HTTP `POST`
 * so browser WebSocket upgrades authenticate cleanly via cookies or query tickets without mounting custom JS
 * or performing offline JWT verification inside the container. Fails closed (`null` -> `401`) on timeouts,
 * non-200 responses, or schema mismatches.
 */
export function createHttpEndpointAuthenticator(
  options: HttpEndpointAuthenticatorOptions,
): (req: IncomingMessage) => Promise<PortablePrincipal | null> {
  const authUrl = options.authUrl?.trim() || undefined;
  if (authUrl !== undefined) {
    const parsedUrl = new URL(authUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`Invalid authUrl protocol "${parsedUrl.protocol}": expected http: or https:`);
    }
  }
  const staticToken = options.staticToken?.trim() || undefined;
  const endpointSecret = options.endpointSecret?.trim() || undefined;
  const timeoutMs = Math.max(250, options.timeoutMs ?? 5_000);
  const extraForwardedHeaders = new Set(
    (options.forwardHeaders ?? []).map((name) => name.trim().toLowerCase()).filter((name) => name !== ""),
  );
  const fetchImpl = options.fetch ?? globalThis.fetch;

  return async (req: IncomingMessage): Promise<PortablePrincipal | null> => {
    if (staticToken !== undefined) {
      const staticMatch = resolveStaticPrincipal(req, staticToken);
      if (staticMatch !== null) return staticMatch;
    }

    if (authUrl === undefined) {
      return null;
    }

    const rawUrl = req.url ?? "/";
    const qIdx = rawUrl.indexOf("?");
    const path = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const query = qIdx === -1 ? "" : rawUrl.slice(qIdx + 1);
    const payload = {
      method: req.method ?? "GET",
      path,
      query,
      headers: collectForwardedHeaders(req, extraForwardedHeaders),
    };

    const reqHeaders: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (endpointSecret !== undefined) {
      reqHeaders.authorization = `Bearer ${endpointSecret}`;
    }

    try {
      const response = await runWithEgressPolicy(undefined, () =>
        fetchImpl(authUrl, {
          method: "POST",
          headers: reqHeaders,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        }),
      );
      if (response.status !== 200) {
        return null;
      }
      const rawJson: unknown = await response.json();
      const parsed = authEndpointPayloadSchema.safeParse(rawJson);
      if (!parsed.success || parsed.data.authenticated === false) {
        return null;
      }
      const { tenantId, role, subjectId, upstreamHeaders, upstreamHeaderHosts } = parsed.data;
      const kernelId = parsed.data.kernelId ?? `${tenantId}:${subjectId ?? "default"}`;
      return {
        tenantId,
        kernelId,
        role,
        ...(subjectId === undefined ? {} : { subjectId }),
        ...(upstreamHeaders === undefined ? {} : { upstreamHeaders }),
        ...(upstreamHeaderHosts === undefined ? {} : { upstreamHeaderHosts }),
      };
    } catch {
      return null;
    }
  };
}
