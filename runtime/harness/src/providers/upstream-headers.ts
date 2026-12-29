import { AsyncLocalStorage } from "node:async_hooks";

export interface UpstreamHeaderPolicy {
  /** Extra headers to inject on matching outbound requests (e.g. short-lived capability tokens). */
  readonly headers: Readonly<Record<string, string>>;
  /**
   * Hostnames or wildcard patterns (e.g. `["api.internal", "*.corp.local", "host.docker.internal"]`)
   * permitted to receive `headers`. Fail-closed: if empty or omitted, headers are NEVER injected.
   */
  readonly allowHosts?: readonly string[];
}

const upstreamHeadersStorage = new AsyncLocalStorage<UpstreamHeaderPolicy | undefined>();

export function currentUpstreamHeaders(): UpstreamHeaderPolicy | undefined {
  return upstreamHeadersStorage.getStore();
}

export function runWithUpstreamHeaders<T>(policy: UpstreamHeaderPolicy | undefined, fn: () => T): T {
  return upstreamHeadersStorage.run(policy, fn);
}

function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const h = hostname.trim().toLowerCase();
  const p = pattern.trim().toLowerCase();
  if (h === "" || p === "") return false;
  if (p === "*") return true;
  if (p.startsWith("*.")) {
    const suffix = p.slice(1); // ".example.com"
    return h.endsWith(suffix) && h.length > suffix.length;
  }
  return h === p;
}

/**
 * Returns the active upstream headers if and only if `targetUrl` matches the active policy's `allowHosts`.
 * Fail-closed: returns `{}` when no policy is active, `allowHosts` is empty, or `targetUrl` is invalid/unmatched.
 */
export function resolveUpstreamHeadersForUrl(targetUrl: string | URL | undefined): Record<string, string> {
  const policy = upstreamHeadersStorage.getStore();
  if (policy === undefined || targetUrl === undefined) return {};
  const allowHosts = policy.allowHosts;
  if (allowHosts === undefined || allowHosts.length === 0) return {};
  const entries = Object.entries(policy.headers);
  if (entries.length === 0) return {};

  let hostname: string;
  try {
    hostname = (targetUrl instanceof URL ? targetUrl : new URL(targetUrl)).hostname;
  } catch {
    return {};
  }
  if (!allowHosts.some((pattern) => hostMatchesPattern(hostname, pattern))) {
    return {};
  }

  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (key.trim() !== "" && typeof value === "string" && value !== "") {
      out[key] = value;
    }
  }
  return out;
}
