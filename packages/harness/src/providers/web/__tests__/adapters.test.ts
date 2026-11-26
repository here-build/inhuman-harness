import { afterEach, describe, expect, it, vi } from "vitest";

import {
  extractTavily,
  FIRECRAWL_NOUS_GATEWAY_URL,
  mcpToolCall,
  parseExaSearchText,
  SearchHttpError,
  searchExa,
  searchFirecrawl,
  searchKeenable,
  searchParallel,
  searchTavily,
} from "../wire/index.js";

const signal = new AbortController().signal;

afterEach(() => {
  vi.unstubAllGlobals();
});

function mcpRpcResponse(
  init: RequestInit | undefined,
  onToolCall: (params: { name?: string; arguments?: Record<string, unknown> }) => Response | Promise<Response>,
  opts?: { readonly sessionId?: string },
): Response | Promise<Response> {
  if ((init?.method ?? "POST").toUpperCase() === "GET") {
    return new Response(null, { status: 405 });
  }
  const msg = JSON.parse(String(init?.body)) as {
    id?: string | number;
    method?: string;
    params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
  };
  const headers = opts?.sessionId ? { "mcp-session-id": opts.sessionId } : undefined;
  if (msg.method === "initialize") {
    return Response.json(
      {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? "2025-11-25",
          capabilities: {},
          serverInfo: { name: "test-mcp", version: "1.0.0" },
        },
      },
      { status: 200, headers },
    );
  }
  if (msg.method === "notifications/initialized") {
    return new Response(null, { status: 202, headers });
  }
  if (msg.method === "tools/call") {
    return onToolCall(msg.params ?? {});
  }
  return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
}

describe("web-search adapters", () => {
  it("parses Exa Title/URL/Highlights and MCP Streamable HTTP tool results/errors", async () => {
    const text = [
      "Title: Tea",
      "URL: https://tea.test/a",
      "Highlights:",
      "leaf water",
      "---",
      "Title: Coffee",
      "URL: https://coffee.test/b",
      "Highlights:",
      "bean",
    ].join("\n");

    let mode: "ok" | "isError" = "isError";
    vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) =>
      mcpRpcResponse(init, () => {
        const id = (JSON.parse(String(init?.body)) as { id: number }).id;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result:
            mode === "isError"
              ? { isError: true, content: [{ type: "text", text: "429 quota" }] }
              : { content: [{ type: "text", text: "ok body" }] },
        });
      }),
    );

    let mcpError = false;
    let mcpThrottled = false;
    try {
      await mcpToolCall({ url: "https://mcp.example.test/mcp", tool: "t", arguments: {}, signal });
    } catch (error) {
      mcpError = error instanceof SearchHttpError;
      mcpThrottled = error instanceof SearchHttpError && error.throttled;
    }

    mode = "ok";
    const mcp = await mcpToolCall({ url: "https://mcp.example.test/mcp", tool: "t", arguments: {}, signal });

    expect({
      exa: parseExaSearchText(text, 5),
      mcp,
      mcpError,
      mcpThrottled,
    }).toEqual({
      exa: [
        { title: "Tea", url: "https://tea.test/a", snippet: "leaf water" },
        { title: "Coffee", url: "https://coffee.test/b", snippet: "bean" },
      ],
      mcp: "ok body",
      mcpError: true,
      mcpThrottled: true,
    });
  });

  it("Nous Tool Gateway Firecrawl posts the Portal JWT to the gateway origin", async () => {
    let url = "";
    let auth = "";
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      url = String(input);
      auth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(
        JSON.stringify({
          data: {
            web: [{ title: "G", url: "https://g.test", description: "d" }],
          },
        }),
        {
          status: 200,
        },
      );
    });
    const result = await searchFirecrawl({
      query: "q",
      limit: 3,
      signal,
      sessionId: "s",
      apiKey: "portal-jwt",
      apiUrl: FIRECRAWL_NOUS_GATEWAY_URL,
    });
    expect({ result, url, auth }).toEqual({
      result: {
        ok: true,
        vendor: "firecrawl",
        hits: [{ title: "G", url: "https://g.test", snippet: "d" }],
      },
      url: `${FIRECRAWL_NOUS_GATEWAY_URL}/v2/search`,
      auth: "Bearer portal-jwt",
    });
  });

  it.each([
    {
      name: "keyless Exa uses MCP; keyed Exa uses REST and maps highlights",
      run: async () => {
        const fetches: Array<{ url: string; headers: Headers }> = [];
        vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          fetches.push({ url, headers: new Headers(init?.headers) });
          if (url.includes("mcp.exa.ai")) {
            return mcpRpcResponse(init, () => {
              const id = (JSON.parse(String(init?.body)) as { id: number }).id;
              return Response.json(
                {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: "Title: A\nURL: https://a.test\nHighlights:\nhi",
                      },
                    ],
                  },
                },
                { status: 200 },
              );
            });
          }
          return Response.json(
            {
              results: [{ title: "B", url: "https://b.test", highlights: ["x"] }],
            },
            {
              status: 200,
            },
          );
        });
        const keyless = await searchExa({
          query: "q",
          limit: 5,
          signal,
          sessionId: "s",
        });
        const keyed = await searchExa({
          query: "q",
          limit: 5,
          signal,
          sessionId: "s",
          apiKey: "exa-key",
        });
        const mcpFetch = fetches.find((f) => f.url.includes("mcp.exa.ai"));
        const restFetch = fetches.find((f) => f.url.includes("api.exa.ai"));
        return {
          keyless,
          keyed,
          mcpAuth: mcpFetch?.headers.get("authorization") ?? null,
          restKey: restFetch?.headers.get("x-api-key") ?? null,
        };
      },
      want: {
        keyless: {
          ok: true,
          vendor: "exa",
          hits: [{ title: "A", url: "https://a.test", snippet: "hi" }],
        },
        keyed: {
          ok: true,
          vendor: "exa",
          hits: [{ title: "B", url: "https://b.test", snippet: "x" }],
        },
        mcpAuth: null,
        restKey: "exa-key",
      },
    },
    {
      name: "keyless Firecrawl and Keenable send no Authorization",
      run: async () => {
        const headers: string[] = [];
        vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
          headers.push(new Headers(init?.headers).get("authorization") ?? "");
          const url = String(input);
          if (url.includes("firecrawl")) {
            return Response.json(
              {
                data: {
                  web: [{ title: "F", url: "https://f.test", description: "d" }],
                },
              },
              { status: 200 },
            );
          }
          return Response.json(
            {
              results: [{ title: "K", url: "https://k.test", snippet: "s" }],
            },
            {
              status: 200,
            },
          );
        });
        const firecrawl = await searchFirecrawl({
          query: "q",
          limit: 3,
          signal,
          sessionId: "s",
        });
        const keenable = await searchKeenable({
          query: "q",
          limit: 3,
          signal,
          sessionId: "s",
        });
        return { firecrawl, keenable, headers };
      },
      want: {
        firecrawl: {
          ok: true,
          vendor: "firecrawl",
          hits: [{ title: "F", url: "https://f.test", snippet: "d" }],
        },
        keenable: {
          ok: true,
          vendor: "keenable",
          hits: [{ title: "K", url: "https://k.test", snippet: "s" }],
        },
        headers: ["", ""],
      },
    },
    {
      name: "keyless Tavily sends X-Tavily-Access-Mode; keyed sends Bearer",
      run: async () => {
        const headers: Array<{ mode: string | null; auth: string | null }> = [];
        vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) => {
          const h = new Headers(init?.headers);
          headers.push({
            mode: h.get("x-tavily-access-mode"),
            auth: h.get("authorization"),
          });
          return Response.json(
            {
              results: [{ title: "T", url: "https://t.test", content: "snip" }],
            },
            {
              status: 200,
            },
          );
        });
        const keyless = await searchTavily({
          query: "q",
          limit: 3,
          signal,
          sessionId: "s",
        });
        const keyed = await searchTavily({
          query: "q",
          limit: 3,
          signal,
          sessionId: "s",
          apiKey: "tvly-x",
        });
        return { keyless, keyed, headers };
      },
      want: {
        keyless: {
          ok: true,
          vendor: "tavily",
          hits: [{ title: "T", url: "https://t.test", snippet: "snip" }],
        },
        keyed: {
          ok: true,
          vendor: "tavily",
          hits: [{ title: "T", url: "https://t.test", snippet: "snip" }],
        },
        headers: [
          { mode: "keyless", auth: null },
          { mode: null, auth: "Bearer tvly-x" },
        ],
      },
    },
    {
      name: "keyless Tavily extract posts /extract with keyless header",
      run: async () => {
        let url = "";
        let mode: string | null = null;
        vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
          url = String(input);
          mode = new Headers(init?.headers).get("x-tavily-access-mode");
          return Response.json(
            {
              results: [
                {
                  url: "https://tea.test",
                  raw_content: "# Tea\n\nleaf",
                  title: "Tea",
                },
              ],
            },
            { status: 200 },
          );
        });
        const result = await extractTavily({
          url: "https://tea.test",
          charLimit: 15_000,
          signal,
          sessionId: "s",
        });
        return { result, extractPath: url.includes("/extract"), mode };
      },
      want: {
        result: {
          ok: true,
          vendor: "tavily",
          requestedUrl: "https://tea.test",
          sourceUrl: "https://tea.test",
          url: "https://tea.test",
          title: "Tea",
          markdown: "# Tea\n\nleaf",
          truncated: false,
        },
        extractPath: true,
        mode: "keyless",
      },
    },
    {
      name: "Exa MCP search supplies the objective required by the live schema",
      run: async () => {
        let toolCallParams: unknown;
        vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) =>
          mcpRpcResponse(init, (params) => {
            toolCallParams = params;
            const id = (JSON.parse(String(init?.body)) as { id: number }).id;
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  {
                    type: "text",
                    text: "Title: Tea\nURL: https://tea.test\nHighlights:\nleaf",
                  },
                ],
              },
            });
          }),
        );
        const result = await searchExa({
          query: "tea",
          limit: 3,
          signal,
          sessionId: "s",
        });
        return {
          ok: result.ok,
          vendor: result.ok ? result.vendor : undefined,
          params: toolCallParams,
        };
      },
      want: {
        ok: true,
        vendor: "exa",
        params: {
          name: "web_search_exa",
          arguments: { query: "tea", objective: "tea", numResults: 3 },
        },
      },
    },
    {
      name: "Parallel MCP search parses SSE structuredContent or JSON text response",
      run: async () => {
        vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) =>
          mcpRpcResponse(
            init,
            () => {
              const id = (JSON.parse(String(init?.body)) as { id: number }).id;
              const sse = `data: ${JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  structuredContent: {
                    results: [{ title: "P", url: "https://p.test", excerpts: ["hello"] }],
                  },
                },
              })}\n\n`;
              return new Response(sse, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              });
            },
            { sessionId: "sess-1" },
          ),
        );
        return searchParallel({
          query: "parallel",
          limit: 3,
          signal,
          sessionId: "s",
        });
      },
      want: {
        ok: true,
        vendor: "parallel",
        hits: [{ title: "P", url: "https://p.test", snippet: "hello" }],
      },
    },
  ])("$name", async ({ run, want }) => {
    expect(await run()).toEqual(want);
  });
});
