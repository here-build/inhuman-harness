import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { describeHttpFailure, wrapFetchFailure } from "../fetch-failure.js";
import { BODY_TIMEOUT_MS, harnessFetch, HEADERS_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from "../request-timeout.js";

const INITIAL_GLOBAL_FETCH = globalThis.fetch;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetch failure line", () => {
  it("names why+url+cause; skips the undici wrapper", () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" });
    const undici = new TypeError("fetch failed", { cause });
    const url = "http://127.0.0.1:11434/v1/models";
    const probe = { why: "models probe", method: "GET", url } as const;
    const wrapped = wrapFetchFailure(undici, probe);
    const completion401 = describeHttpFailure({
      why: "completion",
      method: "POST",
      url: "https://api.x.ai/v1/chat/completions",
      status: 401,
      detail: "nope",
    });
    expect({
      bare: wrapFetchFailure(new TypeError("fetch failed"), probe).message,
      http: completion401,
      wrapped: wrapped.message,
      causeIsUndici: wrapped.cause === undici,
      timeoutMs: REQUEST_TIMEOUT_MS,
      headersTimeoutMs: HEADERS_TIMEOUT_MS,
      bodyTimeoutMs: BODY_TIMEOUT_MS,
    }).toEqual({
      bare: "models probe GET http://127.0.0.1:11434/v1/models: fetch failed",
      http: "completion POST https://api.x.ai/v1/chat/completions: HTTP 401 nope",
      wrapped: "models probe GET http://127.0.0.1:11434/v1/models: connect ECONNREFUSED 127.0.0.1:9",
      causeIsUndici: true,
      timeoutMs: 60_000,
      headersTimeoutMs: 600_000,
      bodyTimeoutMs: 600_000,
    });
  });

  it("never mutates globalThis.fetch on import, delegates when stubbed, and fetches loopback directly (#10)", async () => {
    expect(globalThis.fetch).toBe(INITIAL_GLOBAL_FETCH);

    const stub = vi.fn(async () => new Response("stubbed", { status: 200 }));
    vi.stubGlobal("fetch", stub);
    const stubbedRes = await harnessFetch("https://example.invalid/test");
    expect(await stubbedRes.text()).toBe("stubbed");
    expect(stub).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("direct-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const directRes = await harnessFetch(`http://127.0.0.1:${port}/ping`);
      expect(directRes.status).toBe(200);
      expect(await directRes.text()).toBe("direct-ok");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
