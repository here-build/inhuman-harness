import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { mcpToolCall, SearchHttpError } from "../wire/index.js";

const URL = "https://mcp.example.test/mcp";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function sseResponse(frames: readonly string[], headers?: Record<string, string>): Response {
  const bytes = new TextEncoder().encode(frames.join(""));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Split through multi-byte boundaries to exercise TextDecoderStream + EventSourceParserStream.
      for (let i = 0; i < bytes.length; i += 3) {
        controller.enqueue(bytes.subarray(i, i + 3));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", ...headers },
  });
}

describe("mcpToolCall (StreamableHTTPClientTransport)", () => {
  it("completes MCP handshake, forwards session/protocol/custom headers, and reads SSE multi-line + split UTF-8 responses", async () => {
    const requests: Array<{
      method: string;
      rpcMethod?: string;
      headers: Headers;
    }> = [];
    vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      const method = (init?.method ?? "POST").toUpperCase();
      const headers = new Headers(init?.headers);
      if (method === "GET") {
        requests.push({ method, headers });
        return new Response(null, { status: 405 });
      }
      const msg = JSON.parse(String(init?.body)) as {
        id?: string | number;
        method: string;
        params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
      };
      requests.push({ method, rpcMethod: msg.method, headers });
      if (msg.method === "initialize") {
        const initJson = JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? "2025-11-25",
            capabilities: {},
            serverInfo: { name: "srv", version: "1.0.0" },
          },
        });
        return sseResponse([`: ping\r\n\r\ndata:${initJson}\r\n\r\n`], { "mcp-session-id": "sess-42" });
      }
      if (msg.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      const callJson = JSON.stringify(
        {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "café 🚀 日本語" }],
          },
        },
        null,
        2,
      );
      return sseResponse([...callJson.split("\n").map((line) => `data: ${line}\r\n`), "\r\n"]);
    });

    const closeSpy = vi.spyOn(Client.prototype, "close");
    const result = await mcpToolCall({
      url: URL,
      tool: "web_search",
      arguments: { query: "tea" },
      headers: { authorization: "Bearer tok-1", "x-custom": "val" },
      signal: new AbortController().signal,
    });

    expect(result).toBe("café 🚀 日本語");
    expect(closeSpy).toHaveBeenCalledTimes(1);
    const callReq = requests.find((r) => r.rpcMethod === "tools/call");
    expect(callReq?.headers.get("authorization")).toBe("Bearer tok-1");
    expect(callReq?.headers.get("x-custom")).toBe("val");
    expect(callReq?.headers.get("user-agent")).toBe("harness");
    expect(callReq?.headers.get("mcp-session-id")).toBe("sess-42");
    expect(callReq?.headers.get("mcp-protocol-version")).toBeTruthy();
  });

  it("extracts structuredContent, joins multiple text blocks, and maps isError / JSON-RPC errors", async () => {
    const state: {
      toolResult: unknown;
      rpcError?: { code: number; message: string };
    } = {
      toolResult: {
        content: [],
        structuredContent: { results: [{ title: "S", url: "https://s.test" }] },
      },
    };

    vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      const msg = JSON.parse(String(init?.body)) as {
        id?: string | number;
        method: string;
        params?: { protocolVersion?: string };
      };
      if (msg.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? "2025-11-25",
            capabilities: {},
            serverInfo: { name: "srv", version: "1.0.0" },
          },
        });
      }
      if (msg.method === "notifications/initialized") {
        return Response.json({});
      }
      if (state.rpcError !== undefined) {
        return Response.json({ jsonrpc: "2.0", id: msg.id, error: state.rpcError });
      }
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: state.toolResult });
    });

    const structured = await mcpToolCall({
      url: URL,
      tool: "t",
      arguments: {},
      signal: new AbortController().signal,
    });
    expect(JSON.parse(structured)).toEqual({ results: [{ title: "S", url: "https://s.test" }] });

    state.toolResult = {
      content: [
        { type: "text", text: "first" },
        { type: "text", text: "" },
        { type: "text", text: "second" },
      ],
    };
    await expect(
      mcpToolCall({ url: URL, tool: "t", arguments: {}, signal: new AbortController().signal }),
    ).resolves.toBe("first\nsecond");

    state.toolResult = { isError: true, content: [{ type: "text", text: "bad params" }] };
    await expect(
      mcpToolCall({ url: URL, tool: "t", arguments: {}, signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      message: "bad params",
      throttled: false,
      retryable: false,
    });

    state.toolResult = { content: [] };
    await expect(
      mcpToolCall({ url: URL, tool: "t", arguments: {}, signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      message: "Unrecognized MCP response shape",
      retryable: true,
    });

    state.rpcError = { code: -32000, message: "rate limit reached" };
    await expect(
      mcpToolCall({ url: URL, tool: "t", arguments: {}, signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      throttled: true,
      retryable: false,
    });
  });

  it.each([
    { status: 401, retryable: false, throttled: false },
    { status: 403, retryable: false, throttled: false },
    { status: 429, retryable: false, throttled: true },
    { status: 408, retryable: true, throttled: false },
    { status: 503, retryable: true, throttled: false },
  ])("maps HTTP $status to SearchHttpError", async ({ status, retryable, throttled }) => {
    vi.stubGlobal("fetch", async () => new Response(`err-${status}`, { status }));
    let caught: unknown;
    try {
      await mcpToolCall({ url: URL, tool: "t", arguments: {}, signal: new AbortController().signal });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SearchHttpError);
    expect(caught).toMatchObject({ status, retryable, throttled });
    expect((caught as Error).message).toContain(`HTTP ${status}`);
  });

  it("enforces timeoutMs, preserves caller AbortSignal, rejects broken SSE promptly, and ignores close() error after failure", async () => {
    vi.stubGlobal("fetch", (_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    });
    await expect(
      mcpToolCall({
        url: URL,
        tool: "t",
        arguments: {},
        signal: new AbortController().signal,
        timeoutMs: 30,
      }),
    ).rejects.toMatchObject({
      retryable: true,
    });

    const controller = new AbortController();
    const abortReason = new Error("user cancelled");
    const pending = mcpToolCall({ url: URL, tool: "t", arguments: {}, signal: controller.signal });
    controller.abort(abortReason);
    await expect(pending).rejects.toBe(abortReason);

    vi.stubGlobal("fetch", async () => sseResponse(["data: {broken\n\n"]));
    vi.spyOn(Client.prototype, "close").mockRejectedValueOnce(new Error("close failed"));
    await expect(
      mcpToolCall({ url: URL, tool: "t", arguments: {}, signal: new AbortController().signal, timeoutMs: 2000 }),
    ).rejects.toBeInstanceOf(SearchHttpError);
  });
});
