/**
 * SSRF protection for outbound provider HTTP/MCP/web fetches on `"server"` contour (#06).
 * Validates initial and redirect URLs with `ipaddr.js`, pins DNS resolution inside
 * `undici` `Agent({ connect: { lookup } })` to stop DNS-rebinding TOCTOU, disables
 * automatic redirect following, and strips credentials on cross-origin hops.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { lookup as nodeDnsLookup, type LookupAddress, type LookupOptions } from "node:dns";

import ipaddr from "ipaddr.js";
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 600_000;
const DEFAULT_BODY_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_CROSS_ORIGIN_HEADERS = ["authorization", "cookie", "proxy-authorization", "x-api-key"] as const;

const NAT64_WELL_KNOWN = ipaddr.IPv6.parseCIDR("64:ff9b::/96");
const NAT64_LOCAL_USE = ipaddr.IPv6.parseCIDR("64:ff9b:1::/48");
const BENCHMARKING_V4 = ipaddr.IPv4.parseCIDR("198.18.0.0/15");
const BENCHMARKING_V6 = ipaddr.IPv6.parseCIDR("2001:2::/48");

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

export type DnsLookupFn = (
  hostname: string,
  options: LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void;

export type EgressPolicy = {
  readonly blockPrivateNetwork: boolean;
  readonly allowlist?: readonly string[];
  readonly maxRedirects?: number;
  readonly lookup?: DnsLookupFn;
};

const egressPolicyStorage = new AsyncLocalStorage<EgressPolicy | undefined>();

export function runWithEgressPolicy<T>(policy: EgressPolicy | undefined, fn: () => T): T {
  return egressPolicyStorage.run(policy, fn);
}

export function currentEgressPolicy(): EgressPolicy | undefined {
  return egressPolicyStorage.getStore();
}

function normalizeBareHost(raw: string): string {
  const noBrackets = raw
    .trim()
    .toLowerCase()
    .replaceAll(/^\[|\]$/g, "");
  const zoneIdx = noBrackets.indexOf("%");
  const withoutZone = zoneIdx === -1 ? noBrackets : noBrackets.slice(0, zoneIdx);
  return withoutZone.replace(/\.+$/, "");
}

function isBlockedHostnameLabel(bareHost: string): boolean {
  return (
    bareHost === "" ||
    bareHost === "localhost" ||
    bareHost.endsWith(".localhost") ||
    bareHost.endsWith(".local") ||
    bareHost === "metadata" ||
    bareHost === "metadata.google.internal" ||
    bareHost === "metadata.goog"
  );
}

/** True for non-global IPv4/IPv6 ranges (loopback, RFC1918, CGNAT, link-local, ULA, NAT64, IPv4-mapped non-unicast). */
export function isBlockedIpAddress(rawIp: string): boolean {
  const bare = normalizeBareHost(rawIp);
  if (bare === "" || !ipaddr.isValid(bare)) return true;
  const parsed = ipaddr.process(bare);
  if (parsed.range() !== "unicast") return true;
  if (parsed.kind() === "ipv4") {
    return parsed.match(BENCHMARKING_V4);
  }
  return parsed.match(NAT64_WELL_KNOWN) || parsed.match(NAT64_LOCAL_USE) || parsed.match(BENCHMARKING_V6);
}

function parseAllowlistCidr(entry: string): [ipaddr.IPv4 | ipaddr.IPv6, number] | null {
  try {
    return ipaddr.parseCIDR(entry);
  } catch {
    return null;
  }
}

export function matchesEgressAllowlist(
  hostname: string,
  ip: string | undefined,
  allowlist?: readonly string[],
): boolean {
  if (allowlist === undefined || allowlist.length === 0) return false;
  const bareHost = normalizeBareHost(hostname);
  const bareIp = ip === undefined ? undefined : normalizeBareHost(ip);
  const parsedIp = bareIp !== undefined && ipaddr.isValid(bareIp) ? ipaddr.process(bareIp) : undefined;
  const parsedHostIp = parsedIp ?? (ipaddr.isValid(bareHost) ? ipaddr.process(bareHost) : undefined);

  for (const rawEntry of allowlist) {
    const entry = normalizeBareHost(rawEntry);
    if (entry === "") continue;
    if (entry.includes("/")) {
      const cidr = parseAllowlistCidr(entry);
      if (cidr !== null && parsedHostIp !== undefined && parsedHostIp.kind() === cidr[0].kind()) {
        if (parsedHostIp.kind() === "ipv4" && cidr[0].kind() === "ipv4") {
          if (parsedHostIp.match(cidr[0], cidr[1])) return true;
        } else if (parsedHostIp.kind() === "ipv6" && cidr[0].kind() === "ipv6" && parsedHostIp.match(cidr[0], cidr[1]))
          return true;
      }
      continue;
    }
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1);
      if (suffix.length > 1 && bareHost.endsWith(suffix) && bareHost.length > suffix.length) {
        return true;
      }
      continue;
    }
    if (bareHost === entry || bareIp === entry) return true;
    if (ipaddr.isValid(entry) && parsedHostIp !== undefined) {
      const parsedEntry = ipaddr.process(entry);
      if (
        parsedEntry.kind() === parsedHostIp.kind() &&
        parsedEntry.toNormalizedString() === parsedHostIp.toNormalizedString()
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Reject non-http(s), credentials-in-URL, and private/reserved hosts or IP literals unless operator-allowlisted. */
export function publicHttpUrl(raw: string, opts?: { readonly allowlist?: readonly string[] }): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfBlockedError(`invalid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfBlockedError(`only http(s) allowed: ${url.protocol}`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new SsrfBlockedError("URL credentials are not allowed");
  }
  const bareHost = normalizeBareHost(url.hostname);
  const hostIsIp = ipaddr.isValid(bareHost);
  if (matchesEgressAllowlist(bareHost, hostIsIp ? bareHost : undefined, opts?.allowlist)) {
    return url;
  }
  if (isBlockedHostnameLabel(bareHost) || (hostIsIp && isBlockedIpAddress(bareHost))) {
    throw new SsrfBlockedError(`blocked host: ${url.hostname}`);
  }
  return url;
}

/** DNS lookup hook wired into `undici.Agent({ connect: { lookup } })` so resolved private/reserved IPs fail before `connect()`. */
export function createSafeLookup(policy: EgressPolicy): DnsLookupFn {
  const baseLookup: DnsLookupFn = policy.lookup ?? (nodeDnsLookup as unknown as DnsLookupFn);
  return (hostname, options, callback) => {
    const normalizedOptions: LookupOptions = {
      ...(typeof options === "number" ? { family: options } : options),
      all: true,
    };
    baseLookup(hostname, normalizedOptions, (err, addressOrList, family) => {
      if (err !== null) {
        callback(err, []);
        return;
      }
      const list: LookupAddress[] = Array.isArray(addressOrList)
        ? addressOrList
        : typeof addressOrList === "string"
          ? [{ address: addressOrList, family: family ?? (ipaddr.IPv6.isValid(addressOrList) ? 6 : 4) }]
          : [];
      if (list.length === 0) {
        callback(new SsrfBlockedError(`DNS resolution returned no addresses for ${hostname}`), []);
        return;
      }
      if (policy.blockPrivateNetwork) {
        for (const item of list) {
          if (!matchesEgressAllowlist(hostname, item.address, policy.allowlist) && isBlockedIpAddress(item.address)) {
            callback(new SsrfBlockedError(`blocked resolved IP ${item.address} for host: ${hostname}`), []);
            return;
          }
        }
      }
      if (options.all === true) {
        callback(null, list);
      } else {
        callback(null, list[0]!.address, list[0]!.family);
      }
    });
  };
}

export type SafeAgentTimeouts = {
  readonly connectTimeout?: number;
  readonly headersTimeout?: number;
  readonly bodyTimeout?: number;
};

const safeAgentCache = new Map<string, Agent>();

export function safeAgentForPolicy(policy: EgressPolicy, timeouts: SafeAgentTimeouts = {}): Agent {
  const connectTimeout = timeouts.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const headersTimeout = timeouts.headersTimeout ?? DEFAULT_HEADERS_TIMEOUT_MS;
  const bodyTimeout = timeouts.bodyTimeout ?? DEFAULT_BODY_TIMEOUT_MS;
  if (policy.lookup === undefined) {
    const key = `${connectTimeout}:${headersTimeout}:${bodyTimeout}:${policy.blockPrivateNetwork ? "1" : "0"}:${(policy.allowlist ?? []).join("\0")}`;
    let cached = safeAgentCache.get(key);
    if (cached === undefined) {
      cached = new Agent({
        connectTimeout,
        headersTimeout,
        bodyTimeout,
        ...(policy.blockPrivateNetwork ? { connect: { lookup: createSafeLookup(policy) } } : {}),
      });
      safeAgentCache.set(key, cached);
    }
    return cached;
  }
  return new Agent({
    connectTimeout,
    headersTimeout,
    bodyTimeout,
    ...(policy.blockPrivateNetwork ? { connect: { lookup: createSafeLookup(policy) } } : {}),
  });
}

function stripCrossOriginSensitiveHeaders(headers: Headers): Headers {
  const next = new Headers(headers);
  for (const name of SENSITIVE_CROSS_ORIGIN_HEADERS) {
    next.delete(name);
  }
  return next;
}

function methodAndHeadersForRedirect(
  status: number,
  method: string,
  headers: Headers,
  body: UndiciRequestInit["body"] | undefined,
  sameOrigin: boolean,
): {
  readonly method: string;
  readonly headers: Headers;
  readonly body: UndiciRequestInit["body"] | undefined;
} {
  const nextHeaders = sameOrigin ? new Headers(headers) : stripCrossOriginSensitiveHeaders(headers);
  if (status === 303 || ((status === 301 || status === 302) && method.toUpperCase() === "POST")) {
    nextHeaders.delete("content-length");
    nextHeaders.delete("content-type");
    return { method: "GET", headers: nextHeaders, body: undefined };
  }
  return { method, headers: nextHeaders, body };
}

function initialRequestSpec(
  input: string | URL | Request,
  init: RequestInit | undefined,
): {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly redirectMode: NonNullable<RequestInit["redirect"]>;
  readonly signal: AbortSignal | undefined;
  readonly body: UndiciRequestInit["body"] | undefined;
  readonly extraInit: Partial<UndiciRequestInit>;
} {
  if (input instanceof Request) {
    const body =
      init?.body !== undefined
        ? (init.body as UndiciRequestInit["body"])
        : input.body !== null
          ? (input.body as UndiciRequestInit["body"])
          : undefined;
    const headers = new Headers(init?.headers ?? input.headers);
    return {
      url: input.url,
      method: (init?.method ?? input.method).toUpperCase(),
      headers,
      redirectMode: init?.redirect ?? input.redirect,
      signal: init?.signal ?? input.signal,
      body,
      extraInit: {},
    };
  }
  const url = typeof input === "string" ? input : input.toString();
  const {
    headers: _h,
    method: _m,
    redirect: _r,
    signal: _s,
    body: _b,
    ...rest
  } = (init ?? {}) as Record<string, unknown>;
  return {
    url,
    method: (init?.method ?? "GET").toUpperCase(),
    headers: new Headers(init?.headers),
    redirectMode: init?.redirect ?? "follow",
    signal: init?.signal ?? undefined,
    body: init?.body as UndiciRequestInit["body"] | undefined,
    extraInit: rest as Partial<UndiciRequestInit>,
  };
}

/**
 * SSRF-guarded fetch using `ipaddr.js`, `undici` safe DNS lookup dispatcher,
 * and manual redirect verification (`<= maxRedirects`, credential stripping across origins).
 */
export async function safeFetch(
  input: string | URL | Request,
  init: RequestInit | undefined,
  policy: EgressPolicy,
  options?: {
    readonly timeouts?: SafeAgentTimeouts;
    readonly baseFetch?: typeof fetch;
  },
): Promise<Response> {
  const initial = initialRequestSpec(input, init);
  const callerRedirect = initial.redirectMode;
  const maxRedirects = policy.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const dispatcher = options?.baseFetch === undefined ? safeAgentForPolicy(policy, options?.timeouts) : undefined;

  let currentUrl = policy.blockPrivateNetwork
    ? publicHttpUrl(initial.url, { allowlist: policy.allowlist })
    : new URL(initial.url);
  let currentMethod = initial.method;
  let currentHeaders = initial.headers;
  let currentBody = initial.body;

  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res =
        options?.baseFetch !== undefined
          ? await options.baseFetch(currentUrl.toString(), {
              method: currentMethod,
              headers: currentHeaders,
              redirect: "manual",
              ...(initial.signal === undefined ? {} : { signal: initial.signal }),
              ...(currentBody === undefined ? {} : { body: currentBody as RequestInit["body"] }),
            })
          : ((await undiciFetch(currentUrl.toString(), {
              ...initial.extraInit,
              method: currentMethod,
              headers: [...currentHeaders.entries()],
              redirect: "manual",
              ...(initial.signal === undefined ? {} : { signal: initial.signal }),
              ...(currentBody === undefined
                ? {}
                : {
                    body: currentBody,
                    ...(typeof currentBody === "object" ? { duplex: "half" as const } : {}),
                  }),
              dispatcher,
            })) as unknown as Response);
    } catch (error) {
      if (error instanceof TypeError && error.cause instanceof SsrfBlockedError) {
        throw error.cause;
      }
      throw error;
    }

    if (!REDIRECT_STATUSES.has(res.status) || callerRedirect === "manual") {
      return res;
    }
    const location = res.headers.get("location");
    if (location === null || location.trim() === "") {
      return res;
    }
    if (callerRedirect === "error") {
      await res.body?.cancel().catch(() => {});
      throw new SsrfBlockedError(`redirect disallowed by request redirect="error" from ${currentUrl.toString()}`);
    }
    if (hop >= maxRedirects) {
      await res.body?.cancel().catch(() => {});
      throw new SsrfBlockedError(`too many redirects (>${maxRedirects}) starting from ${initial.url}`);
    }
    await res.body?.cancel().catch(() => {});
    const resolved = new URL(location, currentUrl).toString();
    const nextUrl = policy.blockPrivateNetwork
      ? publicHttpUrl(resolved, { allowlist: policy.allowlist })
      : new URL(resolved);
    const sameOrigin = nextUrl.origin === currentUrl.origin;
    const redirected = methodAndHeadersForRedirect(res.status, currentMethod, currentHeaders, currentBody, sameOrigin);
    currentUrl = nextUrl;
    currentMethod = redirected.method;
    currentHeaders = redirected.headers;
    currentBody = redirected.body;
  }
}
