import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { asSystemPrompt, prompt } from "@inhuman.tools/harness-commons";
import {
  CompletionExpectation,
  CompletionJob,
  RegisteredToolsSet,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
  ToolSpec,
  TurnPromptChunk,
  userAttachmentsJson,
  userVisualsJson,
} from "@inhuman.tools/harness-model";
import { flattenDrivers } from "@inhuman.tools/turn/provider-sdk";
import { describe, expect, it } from "vitest";

import { bindSessionMediaReaders } from "#harness/providers/session-media-readers.js";
import { dedicatedCompatDriver, PRODUCT_PROVIDERS, SERVER_PROVIDERS } from "#harness/server/composition.js";

import {
  ANTHROPIC_API_VERSION,
  ANTHROPIC_BETA_PDFS,
  ANTHROPIC_DRIVER_NAME,
  AnthropicDriverConnection,
  AnthropicStreamError,
  anthropicProvider,
  buildAnthropicMessagesRequest,
  parseAnthropicSseStream,
  type AnthropicMessagesRequest,
} from "../index.js";

type RecordedRequest = {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: AnthropicMessagesRequest;
};

type SseFrame = {
  readonly event: string;
  readonly data: Record<string, unknown>;
};

function sseBytes(frames: readonly SseFrame[]): string {
  return frames.map((frame) => `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`).join("");
}

async function listenAnthropicMock(options: {
  readonly onMessages: (req: RecordedRequest, index: number) => readonly SseFrame[];
  readonly models?: readonly { readonly id: string; readonly display_name: string }[];
}): Promise<{
  readonly baseUrl: string;
  readonly posts: RecordedRequest[];
  readonly modelRequests: Array<{ readonly headers: IncomingMessage["headers"] }>;
  close(): Promise<void>;
}> {
  const posts: RecordedRequest[] = [];
  const modelRequests: Array<{ readonly headers: IncomingMessage["headers"] }> = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/v1/models") {
      modelRequests.push({ headers: { ...req.headers } });
      const data = options.models ?? [
        { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" },
        { id: "claude-opus-4-5", display_name: "Claude Opus 4.5" },
        { id: "claude-haiku-4-5", display_name: "Claude Haiku 4.5" },
      ];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data }));
      return;
    }

    if (req.method === "POST" && url === "/v1/messages") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = JSON.parse(raw) as AnthropicMessagesRequest;
        const recorded: RecordedRequest = {
          method: req.method ?? "POST",
          url,
          headers: { ...req.headers },
          body,
        };
        const index = posts.length;
        posts.push(recorded);

        const frames = options.onMessages(recorded, index);
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.end(sseBytes(frames));
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { type: "not_found_error", message: `unknown route ${url}` } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    posts,
    modelRequests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("native Anthropic Messages API provider", () => {
  it("registers anthropic in PRODUCT_PROVIDERS, SERVER_PROVIDERS, and dedicatedCompatDriver", () => {
    const productDrivers = new Set(flattenDrivers(PRODUCT_PROVIDERS).map((d) => d.name));
    const serverDrivers = new Set(flattenDrivers(SERVER_PROVIDERS).map((d) => d.name));
    expect(anthropicProvider.id).toBe(ANTHROPIC_DRIVER_NAME);
    expect(productDrivers.has("anthropic")).toBe(true);
    expect(serverDrivers.has("anthropic")).toBe(true);
    expect(dedicatedCompatDriver("https://api.anthropic.com/v1")).toBe("anthropic");
    expect(dedicatedCompatDriver("https://api.anthropic.com")).toBe("anthropic");
  });

  it("1. streams text, emits 4-breakpoint cache_control, and extracts exact cache usage tokens", async () => {
    const mock = await listenAnthropicMock({
      onMessages: () => [
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              id: "msg_cache_01",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-5",
              content: [],
              usage: {
                input_tokens: 120,
                cache_creation_input_tokens: 450,
                cache_read_input_tokens: 1800,
                output_tokens: 1,
              },
            },
          },
        },
        {
          event: "content_block_start",
          data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        },
        {
          event: "content_block_delta",
          data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } },
        },
        {
          event: "content_block_delta",
          data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "from Claude!" } },
        },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        {
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 42 },
          },
        },
        { event: "message_stop", data: { type: "message_stop" } },
      ],
    });

    const connection = new AnthropicDriverConnection(
      "anthropic",
      { baseUrl: mock.baseUrl, model: "claude-sonnet-4-5" },
      { apiKey: "sk-ant-test-key" },
    );
    const doc = SessionDocument.create("anthropic-text-cache", "/ws");

    try {
      await connection.ensureBootstrapStarted();
      expect(connection.state.models).toContain("claude-sonnet-4-5");
      expect(mock.modelRequests).toHaveLength(1);
      expect(mock.modelRequests[0]!.headers["x-api-key"]).toBe("sk-ant-test-key");
      expect(mock.modelRequests[0]!.headers["anthropic-version"]).toBe(ANTHROPIC_API_VERSION);

      const sys = new SessionSystemPrompt({
        constitution: asSystemPrompt("You are a precise assistant."),
        env: { Mode: "act" },
      });
      const toolsSet = new RegisteredToolsSet({
        entries: [
          new ToolSpec({
            name: "read_file",
            description: "Read a file from disk",
            argsJson: JSON.stringify({
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            }),
          }),
        ],
      });

      const priorRound = new CompletionExpectation({
        connectionId: "anthropic",
        model: "claude-sonnet-4-5",
        promptText: prompt.user`First question`,
      });
      priorRound.stampAnswer({ calls: [], text: "First answer", finishReason: "stop" });
      const turn1 = new SessionTurn({
        turnTail: sys,
        prompt: prompt.user`First question`,
        toolsDefinition: toolsSet,
        doneWork: [new TurnPromptChunk(), new CompletionJob({ expectation: priorRound })],
        queue: [],
      });

      const round2 = new CompletionExpectation({
        connectionId: "anthropic",
        model: "claude-sonnet-4-5",
        promptText: prompt.user`Second question`,
      });
      doc.root.head = new SessionTurn({
        turnTail: turn1,
        prompt: prompt.user`Second question`,
        doneWork: [new TurnPromptChunk(), new CompletionJob({ expectation: round2 })],
        queue: [],
      });

      const result = await connection.complete({
        model: "claude-sonnet-4-5",
        promptText: "Second question",
        round: round2,
      });

      expect(result.text).toBe("Hello from Claude!");
      expect(round2.outcome).toBe("successful");
      expect(round2.finishReason).toBe("stop");

      // Exact Anthropic usage extraction:
      // totalInputTokens = 120 (uncached) + 1800 (cache_read) + 450 (cache_creation) = 2370
      expect(round2.cachedTokens).toBe(1800);
      expect(round2.cacheWriteTokens).toBe(450);
      expect(round2.inputTokens).toBe(2370);
      expect(round2.outputTokens).toBe(42);
      expect(round2.totalTokens).toBe(2412);
      expect(round2.cacheHit).toBe(true);

      // Verify wire headers and all 4 cache_control breakpoints:
      expect(mock.posts).toHaveLength(1);
      const sent = mock.posts[0]!;
      expect(sent.headers["x-api-key"]).toBe("sk-ant-test-key");
      expect(sent.headers["anthropic-version"]).toBe(ANTHROPIC_API_VERSION);

      const reqBody = sent.body;
      expect(reqBody.stream).toBe(true);
      // Breakpoint 1: last tool definition
      expect(reqBody.tools?.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
      // Breakpoint 2: last system prompt block
      expect(reqBody.system?.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
      // Breakpoint 3: conversation prefix boundary (user turn before last assistant)
      expect(reqBody.messages[0]!.role).toBe("user");
      expect(reqBody.messages[0]!.content.at(-1)).toMatchObject({ cache_control: { type: "ephemeral" } });
      // Breakpoint 4: latest turn tail (final user message)
      expect(reqBody.messages.at(-1)!.role).toBe("user");
      expect(reqBody.messages.at(-1)!.content.at(-1)).toMatchObject({ cache_control: { type: "ephemeral" } });
    } finally {
      doc.destroy();
      await connection[Symbol.asyncDispose]();
      await mock.close();
    }
  });

  it("2. captures extended thinking + cryptographic signature + redacted_thinking and round-trips them on the next turn", async () => {
    const signature = "ErUBCkYIBRgCIkD_cryptographic_sig_part1_part2";
    const redactedData = "CmQK_opaque_redacted_thinking_payload_==";

    const mock = await listenAnthropicMock({
      onMessages: (_req, index) => {
        if (index === 0) {
          return [
            {
              event: "message_start",
              data: {
                type: "message_start",
                message: {
                  id: "msg_think_01",
                  type: "message",
                  role: "assistant",
                  model: "claude-sonnet-4-5",
                  content: [],
                  usage: { input_tokens: 50, output_tokens: 1 },
                },
              },
            },
            {
              event: "content_block_start",
              data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
            },
            {
              event: "content_block_delta",
              data: {
                type: "content_block_delta",
                index: 0,
                delta: { type: "thinking_delta", thinking: "Step 1: check weather. " },
              },
            },
            {
              event: "content_block_delta",
              data: {
                type: "content_block_delta",
                index: 0,
                delta: { type: "thinking_delta", thinking: "Step 2: call tool." },
              },
            },
            {
              event: "content_block_delta",
              data: {
                type: "content_block_delta",
                index: 0,
                delta: { type: "signature_delta", signature: signature.slice(0, 20) },
              },
            },
            {
              event: "content_block_delta",
              data: {
                type: "content_block_delta",
                index: 0,
                delta: { type: "signature_delta", signature: signature.slice(20) },
              },
            },
            { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
            {
              event: "content_block_start",
              data: {
                type: "content_block_start",
                index: 1,
                content_block: { type: "redacted_thinking", data: redactedData },
              },
            },
            { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
            {
              event: "content_block_start",
              data: {
                type: "content_block_start",
                index: 2,
                content_block: { type: "tool_use", id: "toolu_01", name: "get_weather", input: {} },
              },
            },
            {
              event: "content_block_delta",
              data: {
                type: "content_block_delta",
                index: 2,
                delta: { type: "input_json_delta", partial_json: '{"city":"Paris"}' },
              },
            },
            { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
            {
              event: "message_delta",
              data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 80 } },
            },
            { event: "message_stop", data: { type: "message_stop" } },
          ];
        }

        // Turn 2: final answer after tool_result
        return [
          {
            event: "message_start",
            data: {
              type: "message_start",
              message: {
                id: "msg_think_02",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-5",
                content: [],
                usage: { input_tokens: 90, cache_read_input_tokens: 50, output_tokens: 1 },
              },
            },
          },
          {
            event: "content_block_start",
            data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          },
          {
            event: "content_block_delta",
            data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "It is 18C in Paris." } },
          },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          {
            event: "message_delta",
            data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 15 } },
          },
          { event: "message_stop", data: { type: "message_stop" } },
        ];
      },
    });

    const connection = new AnthropicDriverConnection(
      "anthropic",
      { baseUrl: mock.baseUrl, model: "claude-sonnet-4-5" },
      { apiKey: "sk-ant-test" },
    );
    const doc = SessionDocument.create("anthropic-thinking-roundtrip", "/ws");

    try {
      await connection.ensureBootstrapStarted();
      const toolsSet = new RegisteredToolsSet({
        entries: [
          new ToolSpec({
            name: "get_weather",
            description: "Get city weather",
            argsJson: JSON.stringify({
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            }),
          }),
        ],
      });

      const round1 = new CompletionExpectation({
        connectionId: "anthropic",
        model: "claude-sonnet-4-5",
        reasoningEffort: "medium",
        promptText: prompt.user`Weather in Paris?`,
      });
      const turn = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`Weather in Paris?`,
        toolsDefinition: toolsSet,
        doneWork: [new TurnPromptChunk(), new CompletionJob({ expectation: round1 })],
        queue: [],
      });
      doc.root.head = turn;

      const res1 = await connection.complete({
        model: "claude-sonnet-4-5",
        promptText: "Weather in Paris?",
        round: round1,
      });

      expect(res1.thought).toBe("Step 1: check weather. Step 2: call tool.");
      expect(res1.thoughtKind).toBe("raw");
      expect(round1.finishReason).toBe("tool_calls");
      expect(round1.responseCalls).toHaveLength(1);
      expect(round1.responseCalls[0]!.toolCallId).toBe("toolu_01");
      expect(round1.responseCalls[0]!.name).toBe("get_weather");
      expect(round1.responseCalls[0]!.argsJson).toBe('{"city":"Paris"}');
      expect(round1.responseReasoningEncrypted).toContain(signature);
      expect(round1.responseReasoningEncrypted).toContain(redactedData);

      // Verify turn 1 sent native thinking config + budget_tokens
      expect(mock.posts[0]!.body.thinking).toEqual({ type: "enabled", budget_tokens: 8192 });
      expect(mock.posts[0]!.body.max_tokens).toBeGreaterThan(8192);
      expect(mock.posts[0]!.body.temperature).toBeUndefined();

      // Append tool result and run round 2
      const toolJob = new SystemToolJob({
        toolCallId: "toolu_01",
        name: "get_weather",
        argsJson: '{"city":"Paris"}',
        outcomeJson: JSON.stringify({ ok: true, text: "18C, sunny" }),
      });
      toolJob.completed = true;
      const round2 = new CompletionExpectation({
        connectionId: "anthropic",
        model: "claude-sonnet-4-5",
        reasoningEffort: "medium",
      });
      turn.enqueue(toolJob);
      turn.doneWork.push(turn.queue.shift()!);
      turn.enqueue(new CompletionJob({ expectation: round2 }));
      turn.doneWork.push(turn.queue.shift()!);

      const res2 = await connection.complete({
        model: "claude-sonnet-4-5",
        round: round2,
      });
      expect(res2.text).toBe("It is 18C in Paris.");

      // Verify turn 2 round-tripped the exact signed thinking + redacted_thinking + tool_use blocks!
      expect(mock.posts).toHaveLength(2);
      const turn2Messages = mock.posts[1]!.body.messages;
      const assistantMsg = turn2Messages.find((m) => m.role === "assistant");
      expect(assistantMsg).toBeDefined();
      expect(assistantMsg!.content[0]).toEqual({
        type: "thinking",
        thinking: "Step 1: check weather. Step 2: call tool.",
        signature,
      });
      expect(assistantMsg!.content[1]).toEqual({
        type: "redacted_thinking",
        data: redactedData,
      });
      expect(assistantMsg!.content[2]).toEqual({
        type: "tool_use",
        id: "toolu_01",
        name: "get_weather",
        input: { city: "Paris" },
      });

      // Verify tool_result message followed assistant message
      const toolResultMsg = turn2Messages[turn2Messages.indexOf(assistantMsg!) + 1]!;
      expect(toolResultMsg.role).toBe("user");
      expect(toolResultMsg.content[0]).toMatchObject({
        type: "tool_result",
        tool_use_id: "toolu_01",
      });
    } finally {
      doc.destroy();
      await connection[Symbol.asyncDispose]();
      await mock.close();
    }
  });

  it("3. accumulates chunked tool_use input_json_delta across multiple calls and continues with merged tool_result blocks", async () => {
    const mock = await listenAnthropicMock({
      onMessages: (_req, index) => {
        if (index === 0) {
          return [
            {
              event: "message_start",
              data: {
                type: "message_start",
                message: {
                  id: "msg_tools_01",
                  model: "claude-sonnet-4-5",
                  usage: { input_tokens: 40, output_tokens: 1 },
                },
              },
            },
            {
              event: "content_block_start",
              data: {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "toolu_a", name: "add", input: {} },
              },
            },
            {
              event: "content_block_delta",
              data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a":' } },
            },
            {
              event: "content_block_delta",
              data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '2,"b":3}' } },
            },
            { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
            {
              event: "content_block_start",
              data: {
                type: "content_block_start",
                index: 1,
                content_block: { type: "tool_use", id: "toolu_b", name: "add", input: {} },
              },
            },
            {
              event: "content_block_delta",
              data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"a":10,"b":20}' } },
            },
            { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
            {
              event: "message_delta",
              data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } },
            },
            { event: "message_stop", data: { type: "message_stop" } },
          ];
        }

        return [
          {
            event: "message_start",
            data: {
              type: "message_start",
              message: {
                id: "msg_tools_02",
                model: "claude-sonnet-4-5",
                usage: { input_tokens: 60, output_tokens: 1 },
              },
            },
          },
          {
            event: "content_block_start",
            data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          },
          {
            event: "content_block_delta",
            data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Sums are 5 and 30." } },
          },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          {
            event: "message_delta",
            data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
          },
          { event: "message_stop", data: { type: "message_stop" } },
        ];
      },
    });

    const connection = new AnthropicDriverConnection(
      "anthropic",
      { baseUrl: mock.baseUrl, model: "claude-sonnet-4-5" },
      { apiKey: "sk-ant-test" },
    );
    const doc = SessionDocument.create("anthropic-tool-stream", "/ws");

    try {
      await connection.ensureBootstrapStarted();
      const round1 = new CompletionExpectation({
        connectionId: "anthropic",
        model: "claude-sonnet-4-5",
        promptText: prompt.user`Compute 2+3 and 10+20`,
      });
      const turn = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`Compute 2+3 and 10+20`,
        doneWork: [
          new TurnPromptChunk(),
          new CompletionJob({ expectation: round1 }),
        ],
        queue: [],
      });
      doc.root.head = turn;

      await connection.complete({ model: "claude-sonnet-4-5", round: round1 });
      expect(round1.responseCalls.map((c) => ({ id: c.toolCallId, name: c.name, argsJson: c.argsJson }))).toEqual([
        { id: "toolu_a", name: "add", argsJson: '{"a":2,"b":3}' },
        { id: "toolu_b", name: "add", argsJson: '{"a":10,"b":20}' },
      ]);

      const jobA = new SystemToolJob({
        toolCallId: "toolu_a",
        name: "add",
        argsJson: '{"a":2,"b":3}',
        outcomeJson: JSON.stringify({ ok: true, text: "5" }),
      });
      jobA.completed = true;
      const jobB = new SystemToolJob({
        toolCallId: "toolu_b",
        name: "add",
        argsJson: '{"a":10,"b":20}',
        outcomeJson: JSON.stringify({ ok: true, text: "30" }),
      });
      jobB.completed = true;
      const round2 = new CompletionExpectation({
        connectionId: "anthropic",
        model: "claude-sonnet-4-5",
      });
      turn.enqueue(jobA);
      turn.doneWork.push(turn.queue.shift()!);
      turn.enqueue(jobB);
      turn.doneWork.push(turn.queue.shift()!);
      turn.enqueue(new CompletionJob({ expectation: round2 }));
      turn.doneWork.push(turn.queue.shift()!);

      const res2 = await connection.complete({ model: "claude-sonnet-4-5", round: round2 });
      expect(res2.text).toBe("Sums are 5 and 30.");

      // Consecutive tool results must be merged into a single user message with two tool_result blocks
      const turn2Msgs = mock.posts[1]!.body.messages;
      const lastMsg = turn2Msgs.at(-1)!;
      expect(lastMsg.role).toBe("user");
      expect(lastMsg.content).toHaveLength(2);
      expect(lastMsg.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_a" });
      expect(lastMsg.content[1]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_b" });
    } finally {
      doc.destroy();
      await connection[Symbol.asyncDispose]();
      await mock.close();
    }
  });

  it("4. encodes native image and PDF document content blocks with base64 sources and pdfs beta header", async () => {
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pdfBytes = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF");

    const mock = await listenAnthropicMock({
      onMessages: () => [
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              id: "msg_media_01",
              model: "claude-sonnet-4-5",
              usage: { input_tokens: 300, output_tokens: 1 },
            },
          },
        },
        {
          event: "content_block_start",
          data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        },
        {
          event: "content_block_delta",
          data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Saw image and PDF." } },
        },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        {
          event: "message_delta",
          data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } },
        },
        { event: "message_stop", data: { type: "message_stop" } },
      ],
    });

    const connection = new AnthropicDriverConnection(
      "anthropic",
      { baseUrl: mock.baseUrl, model: "claude-sonnet-4-5" },
      { apiKey: "sk-ant-test" },
    );
    const doc = SessionDocument.create("anthropic-media", "/ws");

    try {
      await connection.ensureBootstrapStarted();
      bindSessionMediaReaders(doc.root, {
        readVisual: (id) => (id === "vis_1" ? pngBytes : null),
        readAttachment: (id) => (id === "att_pdf_1" ? pdfBytes : null),
      });

      const round = new CompletionExpectation({
        connectionId: "anthropic",
        model: "claude-sonnet-4-5",
        promptText: prompt.user`Inspect the image and PDF`,
      });
      doc.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`Inspect the image and PDF`,
        visualsJson: userVisualsJson([
          {
            id: "vis_1",
            mime: "image/png",
            width: 100,
            height: 100,
            resizedFrom: null,
            sourcePath: null,
          },
        ]),
        attachmentsJson: userAttachmentsJson([
          {
            id: "att_pdf_1",
            name: "spec.pdf",
            mime: "application/pdf",
            size: pdfBytes.byteLength,
            kind: "pdf",
          },
        ]),
        doneWork: [
          new TurnPromptChunk(),
          new CompletionJob({ expectation: round }),
        ],
        queue: [],
      });

      const res = await connection.complete({ model: "claude-sonnet-4-5", round });
      expect(res.text).toBe("Saw image and PDF.");

      const sent = mock.posts[0]!;
      expect(sent.headers["anthropic-beta"]).toContain(ANTHROPIC_BETA_PDFS);

      const userBlocks = sent.body.messages[0]!.content;
      const imageBlock = userBlocks.find((b) => b.type === "image");
      const docBlock = userBlocks.find((b) => b.type === "document");

      expect(imageBlock).toEqual({
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: Buffer.from(pngBytes).toString("base64"),
        },
      });
      expect(docBlock).toMatchObject({
        type: "document",
        title: "spec.pdf",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: Buffer.from(pdfBytes).toString("base64"),
        },
      });
    } finally {
      doc.destroy();
      await connection[Symbol.asyncDispose]();
      await mock.close();
    }
  });

  it("handles SSE error events cleanly and caps cache_control breakpoints at 4", async () => {
    const errorStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            sseBytes([
              {
                event: "error",
                data: {
                  type: "error",
                  error: { type: "overloaded_error", message: "Overloaded" },
                },
              },
            ]),
          ),
        );
        controller.close();
      },
    });

    await expect(parseAnthropicSseStream(errorStream)).rejects.toThrow(AnthropicStreamError);

    const built = buildAnthropicMessagesRequest({
      model: "claude-sonnet-4-5",
      messages: [
        { role: "system", content: "Sys 1" },
        { role: "system", content: "Sys 2" },
        { role: "user", content: "Turn 1" },
        { role: "assistant", content: "Reply 1" },
        { role: "user", content: "Turn 2" },
        { role: "assistant", content: "Reply 2" },
        { role: "user", content: "Turn 3" },
      ],
      tools: [
        { name: "t1", description: "Tool 1", parameters: { type: "object" } },
        { name: "t2", description: "Tool 2", parameters: { type: "object" } },
      ],
      cacheControl: "on",
      cacheControlTtl: "1h",
      cardText: "Turn 1",
    });

    let totalBreakpoints = 0;
    for (const tool of built.body.tools ?? []) {
      if (tool.cache_control) totalBreakpoints += 1;
    }
    for (const sys of built.body.system ?? []) {
      if (sys.cache_control) totalBreakpoints += 1;
    }
    for (const msg of built.body.messages) {
      for (const block of msg.content) {
        if ("cache_control" in block && block.cache_control) totalBreakpoints += 1;
      }
    }
    expect(totalBreakpoints).toBe(4);
    expect(built.body.tools?.at(-1)?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(built.body.system?.at(-1)?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });
});
