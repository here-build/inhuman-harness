import { afterEach, describe, expect, it, vi } from "vitest";

import { extractWithFailover, FAILOVER_TIMEOUT_MS, ringOrder, searchWithFailover } from "../registrations/ring.js";

const signal = new AbortController().signal;
const searchRequest = { query: "q", limit: 5, signal, sessionId: "s" };
const extractRequest = {
  url: "https://example.com",
  charLimit: 2000,
  signal,
  sessionId: "s",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

type Kind = "search" | "extract";

function runKind(kind: Kind, runSignal = signal) {
  return kind === "search"
    ? searchWithFailover({ ...searchRequest, signal: runSignal }, 0)
    : extractWithFailover({ ...extractRequest, signal: runSignal }, 0);
}

function mcpResponse(init: RequestInit | undefined, text: string): Response {
  const msg = JSON.parse(String(init?.body)) as {
    id?: string | number;
    method?: string;
    params?: { protocolVersion?: string };
  };
  if (msg.method === "initialize") {
    return Response.json({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? "2025-11-25",
        capabilities: {},
        serverInfo: { name: "test-mcp", version: "1.0.0" },
      },
    });
  }
  if (msg.method === "notifications/initialized") {
    return Response.json({});
  }
  return Response.json({
    jsonrpc: "2.0",
    id: msg.id,
    result: {
      content: [{ type: "text", text }],
    },
  });
}

function success(init: RequestInit | undefined, kind: Kind): Response {
  return mcpResponse(
    init,
    kind === "search"
      ? JSON.stringify({
          results: [
            {
              title: "Good",
              url: "https://example.com",
              snippet: "ok",
            },
          ],
        })
      : JSON.stringify({
          results: [{ url: "https://example.com", text: "ok" }],
        }),
  );
}

describe("keyless ring", () => {
  it.each([
    ...(["search", "extract"] as const).flatMap((kind) =>
      (["network", "503", "408", "malformed"] as const).map((failure) => ({
        kind,
        failure,
      })),
    ),
    { kind: "extract" as const, failure: "empty" as const },
  ])("$kind fails over on $failure", async ({ kind, failure }) => {
    const hosts: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const host = new URL(String(input)).host;
      if (hosts.at(-1) !== host) hosts.push(host);
      if (host === "mcp.exa.ai") {
        if (failure === "network") throw new TypeError("fetch failed: connect timeout");
        if (failure === "malformed") return new Response("not MCP");
        if (failure === "empty") return mcpResponse(init, " ");
        return new Response("temporary failure", { status: Number(failure) });
      }
      return success(init, kind);
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await runKind(kind)).toMatchObject({
      ok: true,
      vendor: "parallel",
    });
    expect(hosts).toEqual(["mcp.exa.ai", "search.parallel.ai"]);
  });

  it.each(
    (["search", "extract"] as const).flatMap((kind) => [
      { kind, name: "does not retry a bad request" as const },
      { kind, name: "never starts an already-cancelled request" as const },
      {
        kind,
        name: "retains throttling when every vendor throttles" as const,
      },
      { kind, name: "reports every exhausted provider" as const },
      { kind, name: "preserves cancellation without hopping" as const },
      { kind, name: "stops at the overall time budget" as const },
    ]),
  )("$kind $name", async ({ kind, name }) => {
    if (name === "does not retry a bad request") {
      const fetchMock = vi.fn(async () => new Response("bad request", { status: 400 }));
      vi.stubGlobal("fetch", fetchMock);
      expect({
        result: await runKind(kind),
        fetches: fetchMock.mock.calls.length,
      }).toMatchObject({
        result: { ok: false, vendor: "exa", retryable: false },
        fetches: 1,
      });
      return;
    }
    if (name === "never starts an already-cancelled request") {
      const controller = new AbortController();
      controller.abort();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      await expect(runKind(kind, controller.signal)).rejects.toBe(controller.signal.reason);
      expect(fetchMock).not.toHaveBeenCalled();
      return;
    }
    if (name === "retains throttling when every vendor throttles") {
      vi.stubGlobal("fetch", async () => new Response("rate limit", { status: 429 }));
      expect(await runKind(kind)).toMatchObject({
        ok: false,
        vendor: "keyless",
        throttled: true,
      });
      return;
    }
    if (name === "reports every exhausted provider") {
      const fetchMock = vi.fn(async () => new Response("unavailable", { status: 503 }));
      vi.stubGlobal("fetch", fetchMock);
      const result = await runKind(kind);
      expect({
        result: {
          ok: result.ok,
          vendor: result.ok ? undefined : result.vendor,
          throttled: result.ok ? undefined : result.throttled,
        },
        fetches: fetchMock.mock.calls.length,
        named: !result.ok && ringOrder(0).every((vendor) => result.error.includes(`${vendor}:`)),
      }).toEqual({
        result: { ok: false, vendor: "keyless", throttled: false },
        fetches: 4,
        named: true,
      });
      return;
    }
    if (name === "preserves cancellation without hopping") {
      const controller = new AbortController();
      const abortReason = new DOMException("aborted", "AbortError");
      const fetchMock = vi.fn(async () => {
        controller.abort(abortReason);
        throw controller.signal.reason;
      });
      vi.stubGlobal("fetch", fetchMock);
      await expect(runKind(kind, controller.signal)).rejects.toBe(abortReason);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      return;
    }
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => deadline.signal);
    const fetchMock = vi.fn(async () => {
      deadline.abort(new DOMException("timeout", "TimeoutError"));
      throw deadline.signal.reason;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect({
        result: await runKind(kind),
        timeoutMs: timeout.mock.calls[0]?.[0],
        fetches: fetchMock.mock.calls.length,
      }).toMatchObject({
        result: {
          ok: false,
          vendor: "keyless",
          error: expect.stringContaining("time budget exhausted"),
        },
        timeoutMs: FAILOVER_TIMEOUT_MS,
        fetches: 1,
      });
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([{ kind: "search" }, { kind: "extract" }] as const)(
    "$kind 429 hops; a 200 stops the walk",
    async ({ kind }) => {
      const seen: string[] = [];
      vi.stubGlobal("fetch", async (input: string | URL | Request) => {
        const url = String(input);
        seen.push(url);
        if (url.includes("mcp.exa.ai") || url.includes("search.parallel.ai")) {
          return new Response("rate limit", { status: 429 });
        }
        if (url.includes("api.keenable.ai")) {
          if (kind === "extract") {
            return Response.json({ url: "https://example.com", title: "K", markdown: "# K" }, { status: 200 });
          }
          return Response.json(
            {
              results: [{ title: "K", url: "https://k.test", snippet: "ok" }],
            },
            { status: 200 },
          );
        }
        return new Response("should not reach later vendors", { status: 500 });
      });
      const result = await runKind(kind);
      expect({
        order: { from0: ringOrder(0), from2: ringOrder(2) },
        result,
        hops: seen.map((url) => new URL(url).host),
      }).toEqual({
        order: {
          from0: ["exa", "parallel", "keenable", "tavily"],
          from2: ["keenable", "tavily", "exa", "parallel"],
        },
        result:
          kind === "search"
            ? {
                ok: true,
                vendor: "keenable",
                hits: [{ title: "K", url: "https://k.test", snippet: "ok" }],
              }
            : {
                ok: true,
                vendor: "keenable",
                requestedUrl: "https://example.com",
                sourceUrl: "https://example.com",
                url: "https://example.com",
                title: "K",
                markdown: "# K",
                truncated: false,
              },
        hops: ["mcp.exa.ai", "search.parallel.ai", "api.keenable.ai"],
      });
    },
  );

  it.each(
    (["search", "extract"] as const).flatMap((kind) => [
      { kind, status: 401 as const },
      { kind, status: 403 as const },
    ]),
  )("$kind HTTP $status fails over to subsequent keyless vendors (#11)", async ({ kind, status }) => {
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const host = new URL(String(input)).host;
      if (hosts.at(-1) !== host) hosts.push(host);
      if (host === "mcp.exa.ai") {
        return new Response("auth required", { status });
      }
      return success(init, kind);
    });
    expect(await runKind(kind)).toMatchObject({ ok: true, vendor: "parallel" });
    expect(hosts).toEqual(["mcp.exa.ai", "search.parallel.ai"]);
  });
});
