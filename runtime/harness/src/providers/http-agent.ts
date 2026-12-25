/**
 * Per-provider HTTP agent configuration for Node `fetch` calls.
 *
 * Uses `undici.Agent` with `connectTimeout: 60s` and `headersTimeout / bodyTimeout: 600s`
 * so reasoning models and long MCP calls do not trip undici's 300s/180s headers timer,
 * without mutating `globalThis.fetch` or the host process dispatcher (#10).
 *
 * When a test or embedding host overrides `globalThis.fetch`, `harnessFetch` delegates
 * to `globalThis.fetch` so test stubs and outer wrappers remain intact.
 */
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";

import { currentEgressPolicy, safeFetch } from "./ssrf.js";

export const REQUEST_TIMEOUT_MS = 60_000;
export const HEADERS_TIMEOUT_MS = 600_000;
export const BODY_TIMEOUT_MS = 600_000;

const ORIGINAL_GLOBAL_FETCH = globalThis.fetch;

export type HarnessHttpAgentOptions = {
  readonly connectTimeout?: number;
  readonly headersTimeout?: number;
  readonly bodyTimeout?: number;
};

export function createHarnessHttpAgent(options: HarnessHttpAgentOptions = {}): Agent {
  return new Agent({
    connectTimeout: options.connectTimeout ?? REQUEST_TIMEOUT_MS,
    headersTimeout: options.headersTimeout ?? HEADERS_TIMEOUT_MS,
    bodyTimeout: options.bodyTimeout ?? BODY_TIMEOUT_MS,
  });
}

let cachedDefaultAgent: Agent | null = null;

export function defaultHarnessHttpAgent(): Agent {
  cachedDefaultAgent ??= createHarnessHttpAgent();
  return cachedDefaultAgent;
}

export function harnessFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const policy = currentEgressPolicy();
  if (policy?.blockPrivateNetwork === true) {
    return safeFetch(input, init, policy, {
      ...(globalThis.fetch !== ORIGINAL_GLOBAL_FETCH ? { baseFetch: globalThis.fetch } : {}),
    });
  }
  if (globalThis.fetch !== ORIGINAL_GLOBAL_FETCH) {
    return globalThis.fetch(input, init);
  }
  const dispatcher = defaultHarnessHttpAgent();
  if (input instanceof Request) {
    const headersSource = init?.headers ?? input.headers;
    const reqInit: UndiciRequestInit = {
      method: init?.method ?? input.method,
      headers: [...new Headers(headersSource).entries()],
      redirect: init?.redirect ?? input.redirect,
      signal: init?.signal ?? input.signal,
      ...(init?.body !== undefined
        ? {
            body: init.body as UndiciRequestInit["body"],
            ...(typeof init.body === "object" ? { duplex: "half" as const } : {}),
          }
        : input.body !== null
          ? { body: input.body as UndiciRequestInit["body"], duplex: "half" as const }
          : {}),
      dispatcher,
    };
    return undiciFetch(input.url, reqInit) as unknown as Promise<Response>;
  }
  return undiciFetch(input, {
    ...(init as UndiciRequestInit | undefined),
    dispatcher,
  }) as unknown as Promise<Response>;
}
