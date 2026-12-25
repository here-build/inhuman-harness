/**
 * HTTP and MCP Streamable HTTP helpers for web-search and extract adapters.
 * Rate-limit shape is the ring hop signal.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import { describeHttpFailure, wrapFetchFailure } from "./fetch-failure.js";
import { readField } from "./json.js";
import { harnessFetch } from "../../http-agent.js";
import { mcpCallResult } from "../../mcp/mcp-result.js";

/** Same 60s budget as the process fetch timer; this package does not install that dispatcher. */
export const SEARCH_TIMEOUT_MS = 60_000;
export const SEARCH_USER_AGENT = "harness";

const RATE_LIMIT_MARKERS = [
  "rate limit",
  "rate-limit",
  "ratelimit",
  "too many requests",
  "429",
  "quota exceeded",
  "slow down",
];

export class SearchHttpError extends Error {
  readonly status: number | undefined;
  readonly throttled: boolean;
  readonly retryable: boolean;

  constructor(
    message: string,
    opts?: {
      readonly status?: number;
      readonly throttled?: boolean;
      readonly retryable?: boolean;
      readonly cause?: unknown;
    },
  ) {
    super(message, opts?.cause === undefined ? undefined : { cause: opts.cause });
    this.status = opts?.status;
    this.retryable =
      opts?.retryable === true || opts?.status === 408 || (opts?.status !== undefined && opts.status >= 500);
    this.throttled = opts?.throttled === true || opts?.status === 429 || isRateLimitish(message);
  }
}

export function isRateLimitish(message: string): boolean {
  const lower = message.toLowerCase();
  return RATE_LIMIT_MARKERS.some((marker) => lower.includes(marker));
}

function combineSignals(primary: AbortSignal, secondary: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any([primary, secondary]);
  return primary.aborted ? primary : secondary;
}

export function searchSignal(signal: AbortSignal, timeoutMs = SEARCH_TIMEOUT_MS): AbortSignal {
  return combineSignals(signal, AbortSignal.timeout(timeoutMs));
}

function throwTransportFailure(opts: {
  readonly error: unknown;
  readonly method: string;
  readonly url: string;
  readonly callerSignal: AbortSignal;
  readonly timeoutSignal?: AbortSignal;
  readonly timeoutMs?: number;
}): never {
  if (opts.callerSignal.aborted) {
    throw opts.callerSignal.reason !== undefined ? opts.callerSignal.reason : opts.error;
  }
  if (opts.timeoutSignal?.aborted) {
    const reason = opts.timeoutSignal.reason ?? opts.error;
    const wrapped = wrapFetchFailure(reason, { method: opts.method, url: opts.url });
    throw new SearchHttpError(
      wrapped.message || `${opts.method} ${opts.url}: timed out after ${opts.timeoutMs ?? SEARCH_TIMEOUT_MS}ms`,
      { cause: reason, retryable: true },
    );
  }
  throw new SearchHttpError(wrapFetchFailure(opts.error, { method: opts.method, url: opts.url }).message, {
    cause: opts.error,
    retryable: true,
  });
}

async function throwIfHttpError(res: Response, method: string, url: string, detailText?: string): Promise<void> {
  if (res.status < 400) return;
  const text = detailText ?? (await res.text().catch(() => ""));
  throw new SearchHttpError(
    describeHttpFailure({
      method,
      url,
      status: res.status,
      detail: text.trim().slice(0, 300),
    }),
    { status: res.status, throttled: res.status === 429 },
  );
}

async function fetchJsonText(opts: {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
}): Promise<{ readonly status: number; readonly text: string }> {
  let res: Response;
  try {
    res = await harnessFetch(opts.url, {
      method: opts.method,
      headers: opts.headers,
      ...(opts.body === undefined ? {} : { body: opts.body }),
      signal: searchSignal(opts.signal),
    });
  } catch (error) {
    return throwTransportFailure({
      error,
      method: opts.method,
      url: opts.url,
      callerSignal: opts.signal,
    });
  }
  const text = await res.text();
  await throwIfHttpError(res, opts.method, opts.url, text);
  return { status: res.status, text };
}

export async function getJson(opts: {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}): Promise<{ readonly status: number; readonly text: string }> {
  return fetchJsonText({
    method: "GET",
    url: opts.url,
    headers: {
      accept: "application/json",
      "user-agent": SEARCH_USER_AGENT,
      ...opts.headers,
    },
    signal: opts.signal,
  });
}

export async function postJson(opts: {
  readonly url: string;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}): Promise<{ readonly status: number; readonly text: string }> {
  return fetchJsonText({
    method: "POST",
    url: opts.url,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": SEARCH_USER_AGENT,
      ...opts.headers,
    },
    body: JSON.stringify(opts.body),
    signal: opts.signal,
  });
}

function mergeHeaders(base: Readonly<Record<string, string>>, extra?: Readonly<Record<string, string>>): Headers {
  const headers = new Headers(base);
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      headers.set(key, value);
    }
  }
  return headers;
}

function textBlocksOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    if (readField(block, "type") !== "text") continue;
    const text = readField(block, "text");
    if (typeof text === "string" && text !== "") texts.push(text);
  }
  return texts;
}

function extractMcpToolText(res: {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}): string {
  const outcome = mcpCallResult(res);
  if (!outcome.ok) {
    const message = outcome.text ?? "MCP tool call failed";
    throw new SearchHttpError(message, {
      throttled: isRateLimitish(message),
    });
  }
  const texts = textBlocksOf(res.content);
  if (texts.length > 0) return texts.join("\n");
  if (res.structuredContent !== undefined) return JSON.stringify(res.structuredContent);
  if (typeof outcome.value === "string" && outcome.value !== "") return outcome.value;
  throw new SearchHttpError("Unrecognized MCP response shape", {
    retryable: true,
  });
}

function mapMcpFailure(opts: {
  readonly error: unknown;
  readonly url: string;
  readonly callerSignal: AbortSignal;
  readonly timeoutSignal: AbortSignal;
  readonly requestAbort: AbortController;
  readonly timeoutMs: number;
}): SearchHttpError | unknown {
  if (opts.callerSignal.aborted) {
    return opts.callerSignal.reason !== undefined ? opts.callerSignal.reason : opts.error;
  }
  if (opts.requestAbort.signal.aborted && opts.requestAbort.signal.reason instanceof SearchHttpError) {
    return opts.requestAbort.signal.reason;
  }
  if (opts.error instanceof SearchHttpError) return opts.error;
  if (opts.timeoutSignal.aborted) {
    return new SearchHttpError(`${opts.url}: request timed out after ${opts.timeoutMs}ms`, {
      cause: opts.timeoutSignal.reason ?? opts.error,
      retryable: true,
    });
  }
  if (opts.error instanceof McpError) {
    if (
      opts.error.code === ErrorCode.RequestTimeout ||
      (opts.error.code === ErrorCode.ConnectionClosed && opts.error.message.endsWith("Connection closed"))
    ) {
      return new SearchHttpError(opts.error.message, { cause: opts.error, retryable: true });
    }
    return new SearchHttpError(opts.error.message, {
      cause: opts.error,
      throttled: isRateLimitish(opts.error.message),
    });
  }
  if (opts.error instanceof StreamableHTTPError) {
    const status = opts.error.code !== undefined && opts.error.code >= 100 ? opts.error.code : undefined;
    return new SearchHttpError(opts.error.message, {
      status,
      throttled: status === 429,
      retryable: status === undefined,
      cause: opts.error,
    });
  }
  return new SearchHttpError(opts.error instanceof Error ? opts.error.message : String(opts.error), {
    cause: opts.error,
    retryable: true,
  });
}

export async function mcpToolCall(opts: {
  readonly url: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<string> {
  opts.signal.throwIfAborted();
  const timeoutMs = opts.timeoutMs ?? SEARCH_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = combineSignals(opts.signal, timeoutSignal);
  const headers = mergeHeaders({ "user-agent": SEARCH_USER_AGENT }, opts.headers);
  const requestAbort = new AbortController();
  const effectiveSignal = combineSignals(requestSignal, requestAbort.signal);

  let streamError: unknown;
  let sseResponsesReceived = 0;

  const mcpFetch: typeof fetch = async (input, init) => {
    effectiveSignal.throwIfAborted();
    const method = (init?.method ?? "POST").toUpperCase();
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const callSignal = init?.signal ? combineSignals(effectiveSignal, init.signal) : effectiveSignal;
    let res: Response;
    try {
      res = await harnessFetch(input, { ...init, signal: callSignal });
    } catch (error) {
      return throwTransportFailure({
        error,
        method,
        url: requestUrl,
        callerSignal: opts.signal,
        timeoutSignal,
        timeoutMs,
      });
    }
    // GET/DELETE 405 is expected when a Streamable HTTP server declines standalone SSE or session termination.
    if (!((method === "GET" || method === "DELETE") && res.status === 405)) {
      await throwIfHttpError(res, method, requestUrl);
    }
    if (
      method === "POST" &&
      res.body !== null &&
      (res.headers.get("content-type")?.toLowerCase().includes("text/event-stream") ?? false)
    ) {
      streamError = undefined;
      const responsesBefore = sseResponsesReceived;
      let sawEventId = false;
      const decoder = new TextDecoder();
      const observed = res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            const text = decoder.decode(chunk, { stream: true });
            if (/(?:^|[\r\n])id:/.test(text)) sawEventId = true;
            controller.enqueue(chunk);
          },
          flush() {
            const tail = decoder.decode();
            if (/(?:^|[\r\n])id:/.test(tail)) sawEventId = true;
            if (sawEventId || requestAbort.signal.aborted) return;
            const timer = setTimeout(() => {
              if (sseResponsesReceived > responsesBefore || requestAbort.signal.aborted) return;
              const failure =
                streamError instanceof SearchHttpError
                  ? streamError
                  : new SearchHttpError(
                      streamError instanceof Error ? streamError.message : "Unrecognized MCP response shape",
                      { retryable: true, cause: streamError },
                    );
              requestAbort.abort(failure);
            }, 0);
            timer.unref();
            requestAbort.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
          },
        }),
      );
      return new Response(observed, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }
    return res;
  };

  const transport = new StreamableHTTPClientTransport(new URL(opts.url), {
    requestInit: { headers },
    fetch: mcpFetch,
  });
  // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport uses callback properties, not EventTarget
  transport.onmessage = (message) => {
    if ("result" in message || "error" in message) sseResponsesReceived += 1;
  };
  const client = new Client({ name: SEARCH_USER_AGENT, version: "0.0.0" }, { capabilities: {} });
  // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP Protocol uses callback properties, not EventTarget
  client.onerror = (error) => {
    if (streamError === undefined) streamError = error;
  };

  let resultText: string;
  let failed = false;
  let closeError: unknown;
  try {
    const requestOpts = { signal: effectiveSignal, timeout: timeoutMs };
    await client.connect(transport, requestOpts);
    const result = await client.request(
      { method: "tools/call", params: { name: opts.tool, arguments: opts.arguments } },
      CallToolResultSchema,
      requestOpts,
    );
    resultText = extractMcpToolText(result);
  } catch (error) {
    failed = true;
    throw mapMcpFailure({
      error,
      url: opts.url,
      callerSignal: opts.signal,
      timeoutSignal,
      requestAbort,
      timeoutMs,
    });
  } finally {
    requestAbort.abort();
    try {
      await client.close();
    } catch (error) {
      if (!failed) closeError = error;
    }
  }
  if (closeError !== undefined) throw closeError;
  return resultText;
}

/** Transport and response-decoding failures may succeed at another provider. */
export function isRetryableFailure(error: unknown): boolean {
  return error instanceof SearchHttpError ? error.retryable : error instanceof SyntaxError;
}
