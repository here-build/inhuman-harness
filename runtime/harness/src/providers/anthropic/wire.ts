/**
 * Native Anthropic Messages API (`POST /v1/messages`) wire codec and SSE parser.
 *
 * Pure translation layer — no MobX, no sockets, no globals:
 * - Translates harness `HistoryMessage`s (system, user, assistant, tool, images, PDFs)
 *   into Anthropic `/v1/messages` request JSON.
 * - Applies up to 4 explicit `cache_control: { type: "ephemeral" }` breakpoints:
 *   (1) last tool definition, (2) last system block, (3) conversation prefix boundary
 *   (compaction card or previous turn end), (4) latest turn tail.
 * - Maps canonical `reasoningEffort` to native extended thinking
 *   (`thinking: { type: "enabled", budget_tokens }`) and round-trips cryptographic
 *   `signature` + `redacted_thinking` blocks across assistant turns.
 * - Parses Anthropic SSE streams (`message_start`, `content_block_start`,
 *   `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`, `error`).
 */
import { EventSourceParserStream } from "eventsource-parser/stream";

import type { HistoryMessage, HistoryUserPart } from "#harness/context/index.js";

export const ANTHROPIC_API_VERSION = "2023-06-01";
export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
export const ANTHROPIC_DEFAULT_MAX_TOKENS = 16_384;

export const ANTHROPIC_BETA_PDFS = "pdfs-2024-09-25";
export const ANTHROPIC_BETA_INTERLEAVED_THINKING = "interleaved-thinking-2025-05-14";
export const ANTHROPIC_BETA_PROMPT_CACHING = "prompt-caching-2024-07-31";

export type AnthropicCacheControlMode = "auto" | "on" | "off";
export type AnthropicCacheControlTtl = "5m" | "1h";

export type AnthropicCacheControl = { readonly type: "ephemeral" } | { readonly type: "ephemeral"; readonly ttl: "1h" };

export type AnthropicTextBlock = {
  readonly type: "text";
  readonly text: string;
  readonly cache_control?: AnthropicCacheControl;
};

export type AnthropicThinkingBlock = {
  readonly type: "thinking";
  readonly thinking: string;
  readonly signature: string;
};

export type AnthropicRedactedThinkingBlock = {
  readonly type: "redacted_thinking";
  readonly data: string;
};

export type AnthropicSignedThinkingBlock = AnthropicThinkingBlock | AnthropicRedactedThinkingBlock;

export type AnthropicImageBlock = {
  readonly type: "image";
  readonly source: {
    readonly type: "base64";
    readonly media_type: string;
    readonly data: string;
  };
  readonly cache_control?: AnthropicCacheControl;
};

export type AnthropicDocumentBlock = {
  readonly type: "document";
  readonly source: {
    readonly type: "base64";
    readonly media_type: "application/pdf";
    readonly data: string;
  };
  readonly title?: string;
  readonly cache_control?: AnthropicCacheControl;
};

export type AnthropicToolUseBlock = {
  readonly type: "tool_use";
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly cache_control?: AnthropicCacheControl;
};

export type AnthropicToolResultBlock = {
  readonly type: "tool_result";
  readonly tool_use_id: string;
  readonly content: string | readonly (AnthropicTextBlock | AnthropicImageBlock)[];
  readonly is_error?: boolean;
  readonly cache_control?: AnthropicCacheControl;
};

export type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicThinkingBlock
  | AnthropicRedactedThinkingBlock
  | AnthropicImageBlock
  | AnthropicDocumentBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock;

export type AnthropicMessage = {
  readonly role: "user" | "assistant";
  readonly content: readonly AnthropicContentBlock[];
};

export type AnthropicTool = {
  readonly name: string;
  readonly description: string;
  readonly input_schema: Record<string, unknown>;
  readonly cache_control?: AnthropicCacheControl;
};

export type AnthropicThinkingConfig = {
  readonly type: "enabled";
  readonly budget_tokens: number;
};

export type AnthropicMessagesRequest = {
  readonly model: string;
  readonly max_tokens: number;
  readonly system?: readonly AnthropicTextBlock[];
  readonly messages: readonly AnthropicMessage[];
  readonly tools?: readonly AnthropicTool[];
  readonly thinking?: AnthropicThinkingConfig;
  readonly temperature?: number;
  readonly stream: boolean;
};

export type AnthropicInputDocumentPart = {
  readonly type: "document";
  readonly mime: "application/pdf";
  readonly bytes: Uint8Array;
  readonly title?: string;
};

export type AnthropicInputPart =
  HistoryUserPart | { readonly type: "text"; readonly text: string } | AnthropicInputDocumentPart;

export type AnthropicInputMessage = Omit<HistoryMessage, "content"> & {
  readonly content: string | null | readonly AnthropicInputPart[];
  /** Explicit signed thinking blocks for direct wire callers; falls back to `thoughtEncrypted`. */
  readonly thinkingBlocks?: readonly AnthropicSignedThinkingBlock[];
};

export type AnthropicInputTool = {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
};

export type BuildAnthropicRequestOptions = {
  readonly model: string;
  readonly messages: readonly AnthropicInputMessage[];
  readonly tools?: readonly AnthropicInputTool[];
  readonly reasoningEffort?: string | null;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly stream?: boolean;
  readonly cacheControl?: AnthropicCacheControlMode;
  readonly cacheControlTtl?: AnthropicCacheControlTtl;
  readonly cardText?: string;
};

export type BuiltAnthropicRequest = {
  readonly body: AnthropicMessagesRequest;
  readonly requiredBetas: readonly string[];
};

export type AnthropicUsage = {
  /** Raw Anthropic `input_tokens` (uncached input tokens after the last cache breakpoint). */
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number | null;
  readonly cacheCreationInputTokens: number | null;
  /** Full prompt occupancy (`inputTokens + cacheRead + cacheCreation`). */
  readonly totalInputTokens: number;
  /** Total window occupancy (`totalInputTokens + outputTokens`). */
  readonly totalTokens: number;
};

export type AnthropicParsedToolCall = {
  readonly id: string;
  readonly name: string;
  readonly argsJson: string;
};

export type AnthropicParsedResponse = {
  readonly id: string;
  readonly model: string;
  readonly text: string;
  readonly thinking: string;
  readonly thinkingBlocks: readonly AnthropicSignedThinkingBlock[];
  readonly toolCalls: readonly AnthropicParsedToolCall[];
  readonly stopReason: string;
  readonly finishReason: string;
  readonly usage: AnthropicUsage;
};

export type AnthropicStreamCallbacks = {
  readonly onTextDelta?: (delta: string, accumulated: string) => void;
  readonly onThinkingDelta?: (delta: string, accumulated: string) => void;
  readonly onToolUseStart?: (tool: { readonly id: string; readonly name: string }) => void;
  readonly onUsage?: (usage: AnthropicUsage) => void;
};

export class AnthropicStreamError extends Error {
  constructor(
    readonly errorType: string,
    message: string,
  ) {
    super(message);
    this.name = "AnthropicStreamError";
  }
}

export class AnthropicStreamStallError extends Error {
  constructor(ms: number) {
    super(`Anthropic SSE stream stalled after ${ms}ms`);
    this.name = "AnthropicStreamStallError";
  }
}

// --- URL & Headers ---------------------------------------------------------------------------

/** Normalizes a base URL so both `https://api.anthropic.com` and `https://api.anthropic.com/v1` work. */
export function anthropicEndpointUrl(baseUrl: string, path: "/v1/messages" | "/v1/models"): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}${path.slice(3)}`;
  }
  return `${trimmed}${path}`;
}

export function buildAnthropicHeaders(options: {
  readonly apiKey?: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly betas?: readonly string[];
}): Record<string, string> {
  const out: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": ANTHROPIC_API_VERSION,
  };
  if (options.extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(options.extraHeaders)) {
      out[key] = value;
    }
  }
  const existingBetaKey = Object.keys(out).find((k) => k.toLowerCase() === "anthropic-beta");
  const existingBetas =
    existingBetaKey !== undefined
      ? out[existingBetaKey]!.split(",")
          .map((item) => item.trim())
          .filter((item) => item !== "")
      : [];
  const mergedBetas = [...new Set([...existingBetas, ...(options.betas ?? []).filter((b) => b.trim() !== "")])];
  if (mergedBetas.length > 0) {
    if (existingBetaKey !== undefined && existingBetaKey !== "anthropic-beta") {
      delete out[existingBetaKey];
    }
    out["anthropic-beta"] = mergedBetas.join(",");
  }
  const key = options.apiKey?.trim();
  if (key !== undefined && key !== "") {
    out["x-api-key"] = key;
  }
  return out;
}

// --- Thinking Effort & Cryptographic Round-Trip State ----------------------------------------

const THINKING_BUDGETS: Readonly<Record<string, number>> = {
  minimal: 1_024,
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  xhigh: 32_768,
};

export function anthropicThinkingConfig(
  reasoningEffort: string | null | undefined,
): AnthropicThinkingConfig | undefined {
  if (reasoningEffort == null) return undefined;
  const normalized = reasoningEffort.trim().toLowerCase();
  if (normalized === "" || normalized === "none") return undefined;
  const budget = THINKING_BUDGETS[normalized];
  if (budget === undefined) return undefined;
  return { type: "enabled", budget_tokens: budget };
}

type EncodedThinkingEnvelope = {
  readonly v: 1;
  readonly provider: "anthropic";
  readonly blocks: readonly AnthropicSignedThinkingBlock[];
};

/**
 * Serializes Anthropic signed `thinking` and `redacted_thinking` blocks into a
 * self-describing JSON string suitable for `CompletionExpectation.responseReasoningEncrypted`.
 */
export function encodeAnthropicThinkingState(blocks: readonly AnthropicSignedThinkingBlock[]): string {
  const valid = blocks.filter((block) =>
    block.type === "redacted_thinking" ? block.data.length > 0 : block.signature.length > 0,
  );
  if (valid.length === 0) return "";
  const envelope: EncodedThinkingEnvelope = {
    v: 1,
    provider: "anthropic",
    blocks: valid,
  };
  return JSON.stringify(envelope);
}

/** Decodes `responseReasoningEncrypted` back into exact Anthropic thinking blocks for round-tripping. */
export function decodeAnthropicThinkingState(encoded: string | null | undefined): AnthropicSignedThinkingBlock[] {
  if (encoded == null) return [];
  const trimmed = encoded.trim();
  if (trimmed === "" || !trimmed.startsWith("{")) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null) return [];
    const rec = parsed as Record<string, unknown>;
    if (rec.provider !== "anthropic" || !Array.isArray(rec.blocks)) return [];
    const out: AnthropicSignedThinkingBlock[] = [];
    for (const item of rec.blocks) {
      if (typeof item !== "object" || item === null) continue;
      const block = item as Record<string, unknown>;
      if (
        block.type === "thinking" &&
        typeof block.thinking === "string" &&
        typeof block.signature === "string" &&
        block.signature.length > 0
      ) {
        out.push({ type: "thinking", thinking: block.thinking, signature: block.signature });
      } else if (block.type === "redacted_thinking" && typeof block.data === "string" && block.data.length > 0) {
        out.push({ type: "redacted_thinking", data: block.data });
      }
    }
    return out;
  } catch {
    return [];
  }
}

// --- Request Translation & 4-Breakpoint Prompt Caching ---------------------------------------

function textOfContent(content: AnthropicInputMessage["content"]): string {
  if (typeof content === "string") return content;
  if (content == null) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === "text" && part.text !== "") parts.push(part.text);
  }
  return parts.join("\n");
}

function userBlocksOf(content: AnthropicInputMessage["content"], betas: Set<string>): AnthropicContentBlock[] {
  if (typeof content === "string") {
    return content === "" ? [] : [{ type: "text", text: content }];
  }
  if (content == null) return [];
  const blocks: AnthropicContentBlock[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text !== "") blocks.push({ type: "text", text: part.text });
      continue;
    }
    if (part.type === "image") {
      if (part.bytes == null) continue;
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: part.mime,
          data: Buffer.from(part.bytes).toString("base64"),
        },
      });
      continue;
    }
    if (part.type === "document") {
      betas.add(ANTHROPIC_BETA_PDFS);
      blocks.push({
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: Buffer.from(part.bytes).toString("base64"),
        },
        ...(part.title != null && part.title !== "" ? { title: part.title } : {}),
      });
    }
  }
  return blocks;
}

function toolResultContentOf(
  content: AnthropicInputMessage["content"],
): string | readonly (AnthropicTextBlock | AnthropicImageBlock)[] {
  if (typeof content === "string") return content;
  if (content == null) return "";
  const blocks: Array<AnthropicTextBlock | AnthropicImageBlock> = [];
  let hasImage = false;
  for (const part of content) {
    if (part.type === "text") {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image" && part.bytes != null) {
      hasImage = true;
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: part.mime,
          data: Buffer.from(part.bytes).toString("base64"),
        },
      });
    }
  }
  if (!hasImage) {
    return blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  }
  return blocks;
}

function assistantBlocksOf(message: AnthropicInputMessage): AnthropicContentBlock[] {
  const blocks: AnthropicContentBlock[] = [];
  // 1. Cryptographic thinking / redacted_thinking blocks MUST precede text and tool_use.
  const signedThinking =
    message.thinkingBlocks !== undefined && message.thinkingBlocks.length > 0
      ? [...message.thinkingBlocks]
      : decodeAnthropicThinkingState(message.thoughtEncrypted);
  for (const block of signedThinking) {
    blocks.push(block);
  }
  // 2. Spoken text.
  const text = textOfContent(message.content);
  if (text !== "") {
    blocks.push({ type: "text", text });
  }
  // 3. Tool calls.
  if (message.toolCalls != null && message.toolCalls.length > 0) {
    for (const call of message.toolCalls) {
      let input: Record<string, unknown> = {};
      const trimmed = call.argsJson.trim();
      if (trimmed !== "") {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          input =
            typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : { value: parsed };
        } catch {
          input = {};
        }
      }
      blocks.push({
        type: "tool_use",
        id: call.id,
        name: call.name,
        input,
      });
    }
  }
  return blocks;
}

type CacheableContentBlock = Exclude<AnthropicContentBlock, AnthropicThinkingBlock | AnthropicRedactedThinkingBlock>;

function isCacheableBlock(block: AnthropicContentBlock): block is CacheableContentBlock {
  return block.type !== "thinking" && block.type !== "redacted_thinking";
}

function markLastCacheableBlock(message: AnthropicMessage, control: AnthropicCacheControl): AnthropicMessage | null {
  for (let i = message.content.length - 1; i >= 0; i -= 1) {
    const block = message.content[i]!;
    if (!isCacheableBlock(block)) continue;
    const nextContent = [...message.content];
    nextContent[i] = { ...block, cache_control: control };
    return { ...message, content: nextContent };
  }
  return null;
}

function findCacheableMessageAtOrBefore(messages: readonly AnthropicMessage[], from: number): number {
  for (let i = from; i >= 0; i -= 1) {
    if (messages[i]!.content.some(isCacheableBlock)) return i;
  }
  return -1;
}

/**
 * Translates harness messages + tools into a native Anthropic `/v1/messages` request body
 * with 4-breakpoint prompt caching, extended thinking, thinking signature round-tripping,
 * native tool definitions, and base64 images + PDF documents.
 */
export function buildAnthropicMessagesRequest(options: BuildAnthropicRequestOptions): BuiltAnthropicRequest {
  const betas = new Set<string>();
  const systemBlocks: AnthropicTextBlock[] = [];
  const rawMessages: Array<{ role: "user" | "assistant"; blocks: AnthropicContentBlock[] }> = [];

  let seenConversation = false;
  for (const message of options.messages) {
    if (message.role === "system") {
      const text = textOfContent(message.content);
      if (text === "") continue;
      if (!seenConversation) {
        systemBlocks.push({ type: "text", text });
      } else {
        // Mid-conversation system notifications fold into user role (Anthropic only permits top-level system).
        rawMessages.push({ role: "user", blocks: [{ type: "text", text }] });
      }
      continue;
    }

    seenConversation = true;
    if (message.role === "tool") {
      const toolUseId = message.toolCallId ?? "";
      if (toolUseId === "") continue;
      const resultBlock: AnthropicToolResultBlock = {
        type: "tool_result",
        tool_use_id: toolUseId,
        content: toolResultContentOf(message.content),
      };
      rawMessages.push({ role: "user", blocks: [resultBlock] });
      continue;
    }

    if (message.role === "assistant") {
      const blocks = assistantBlocksOf(message);
      if (blocks.length === 0) continue;
      rawMessages.push({ role: "assistant", blocks });
      continue;
    }

    // role === "user"
    const blocks = userBlocksOf(message.content, betas);
    if (blocks.length === 0) continue;
    rawMessages.push({ role: "user", blocks });
  }

  // Merge consecutive same-role messages (Anthropic requires strictly alternating user / assistant).
  const merged: AnthropicMessage[] = [];
  for (const entry of rawMessages) {
    const prev = merged.at(-1);
    if (prev !== undefined && prev.role === entry.role) {
      merged[merged.length - 1] = {
        role: prev.role,
        content: [...prev.content, ...entry.blocks],
      };
    } else {
      merged.push({ role: entry.role, content: entry.blocks });
    }
  }

  // Anthropic requires at least one message and the first message to have role "user".
  if (merged.length === 0) {
    merged.push({ role: "user", content: [{ type: "text", text: " " }] });
  } else if (merged[0]!.role !== "user") {
    merged.unshift({ role: "user", content: [{ type: "text", text: " " }] });
  }

  let tools: AnthropicTool[] | undefined =
    options.tools !== undefined && options.tools.length > 0
      ? options.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.parameters,
        }))
      : undefined;

  let system: AnthropicTextBlock[] | undefined = systemBlocks.length > 0 ? [...systemBlocks] : undefined;
  const messages: AnthropicMessage[] = [...merged];

  // Apply up to 4 explicit prompt-cache breakpoints:
  // 1. Last tool definition
  // 2. Last system prompt block
  // 3. Conversation prefix boundary (compaction card, or message before last assistant turn)
  // 4. Latest turn tail (final message)
  const cachingEnabled = (options.cacheControl ?? "auto") !== "off";
  if (cachingEnabled) {
    const stableControl: AnthropicCacheControl =
      options.cacheControlTtl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
    const movingControl: AnthropicCacheControl = { type: "ephemeral" };
    let usedBreakpoints = 0;

    // Breakpoint 1: tools
    if (tools !== undefined && tools.length > 0 && usedBreakpoints < 4) {
      const lastIdx = tools.length - 1;
      tools = [...tools];
      tools[lastIdx] = { ...tools[lastIdx]!, cache_control: stableControl };
      usedBreakpoints += 1;
    }

    // Breakpoint 2: system
    if (system !== undefined && system.length > 0 && usedBreakpoints < 4) {
      const lastIdx = system.length - 1;
      system = [...system];
      system[lastIdx] = { ...system[lastIdx]!, cache_control: stableControl };
      usedBreakpoints += 1;
    }

    // Breakpoints 3 & 4: conversation prefix boundary + latest turn tail
    const msgCandidates: number[] = [];
    const card = (options.cardText ?? "").trim();
    if (card !== "") {
      const cardIdx = messages.findLastIndex((msg) => {
        if (msg.role !== "user") return false;
        const parts: string[] = [];
        for (const block of msg.content) {
          if (block.type === "text") parts.push(block.text);
        }
        return parts.join("\n").trim() === card;
      });
      if (cardIdx !== -1) msgCandidates.push(cardIdx);
    }
    const lastAssistantIdx = messages.findLastIndex((msg) => msg.role === "assistant");
    if (lastAssistantIdx > 0) {
      const beforeAssistant = findCacheableMessageAtOrBefore(messages, lastAssistantIdx - 1);
      if (beforeAssistant !== -1) msgCandidates.push(beforeAssistant);
    }
    const tailIdx = findCacheableMessageAtOrBefore(messages, messages.length - 1);
    if (tailIdx !== -1) msgCandidates.push(tailIdx);

    const remainingSlots = Math.max(0, 4 - usedBreakpoints);
    const chosenMsgIndices = [...new Set(msgCandidates)].slice(-remainingSlots);
    for (const idx of chosenMsgIndices) {
      const marked = markLastCacheableBlock(messages[idx]!, movingControl);
      if (marked !== null) {
        messages[idx] = marked;
        usedBreakpoints += 1;
      }
    }
  }

  const thinking = anthropicThinkingConfig(options.reasoningEffort);
  if (thinking !== undefined && tools !== undefined && tools.length > 0) {
    betas.add(ANTHROPIC_BETA_INTERLEAVED_THINKING);
  }

  const requestedMax = options.maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS;
  const maxTokens = thinking !== undefined ? Math.max(requestedMax, thinking.budget_tokens + 8_192) : requestedMax;

  const body: AnthropicMessagesRequest = {
    model: options.model,
    max_tokens: maxTokens,
    ...(system !== undefined ? { system } : {}),
    messages,
    ...(tools !== undefined ? { tools } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    // Anthropic rejects non-1 temperature when extended thinking is enabled.
    ...(thinking === undefined && options.temperature !== undefined ? { temperature: options.temperature } : {}),
    stream: options.stream ?? true,
  };

  return { body, requiredBetas: [...betas] };
}

// --- Pure SSE Stream Parser ------------------------------------------------------------------

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function buildUsage(state: {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
}): AnthropicUsage {
  const totalInputTokens =
    state.inputTokens + (state.cacheReadInputTokens ?? 0) + (state.cacheCreationInputTokens ?? 0);
  return {
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    cacheReadInputTokens: state.cacheReadInputTokens,
    cacheCreationInputTokens: state.cacheCreationInputTokens,
    totalInputTokens,
    totalTokens: totalInputTokens + state.outputTokens,
  };
}

function mergeUsageObject(
  target: {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number | null;
    cacheCreationInputTokens: number | null;
  },
  raw: unknown,
): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const rec = raw as Record<string, unknown>;
  let changed = false;
  const input = asNumber(rec.input_tokens);
  if (input !== undefined) {
    target.inputTokens = input;
    changed = true;
  }
  const output = asNumber(rec.output_tokens);
  if (output !== undefined) {
    target.outputTokens = output;
    changed = true;
  }
  const cacheRead = asNumber(rec.cache_read_input_tokens);
  if (cacheRead !== undefined) {
    target.cacheReadInputTokens = cacheRead;
    changed = true;
  }
  const cacheCreate = asNumber(rec.cache_creation_input_tokens);
  if (cacheCreate !== undefined) {
    target.cacheCreationInputTokens = cacheCreate;
    changed = true;
  }
  return changed;
}

type ActiveBlock =
  | { readonly kind: "text" }
  | { readonly kind: "thinking"; thinking: string; signature: string }
  | { readonly kind: "redacted_thinking"; readonly data: string }
  | {
      readonly kind: "tool_use";
      readonly id: string;
      readonly name: string;
      inputJson: string;
      readonly initialInput?: unknown;
    };

/**
 * Pure SSE parser for Anthropic `/v1/messages` streams.
 * Handles `message_start`, `content_block_start`, `content_block_delta`,
 * `content_block_stop`, `message_delta`, `message_stop`, `ping`, and `error`.
 */
export async function parseAnthropicSseStream(
  body: ReadableStream<Uint8Array> | null,
  options: {
    readonly signal?: AbortSignal;
    readonly stallMs?: number;
    readonly callbacks?: AnthropicStreamCallbacks;
  } = {},
): Promise<AnthropicParsedResponse> {
  const signal = options.signal;
  signal?.throwIfAborted();
  if (body === null) {
    throw new Error("Anthropic SSE stream had an empty body");
  }

  const stallMs = options.stallMs ?? 180_000;
  const callbacks = options.callbacks;
  const reader = body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();

  let armTimer: ReturnType<typeof setTimeout> | undefined;
  let stalled: AnthropicStreamStallError | undefined;
  let rejectInterrupted!: (reason: unknown) => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectInterrupted = reject;
  });
  interrupted.catch(() => undefined);

  const onAbort = (): void => {
    const reason: unknown = signal?.reason ?? new Error("Anthropic completion aborted");
    rejectInterrupted(reason);
    void reader.cancel(reason).catch(() => undefined);
  };
  if (signal !== undefined) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  const clearArm = (): void => {
    if (armTimer !== undefined) {
      clearTimeout(armTimer);
      armTimer = undefined;
    }
  };
  const arm = (): void => {
    clearArm();
    if (!Number.isFinite(stallMs) || stallMs <= 0) return;
    const timer = setTimeout(() => {
      stalled = new AnthropicStreamStallError(stallMs);
      rejectInterrupted(stalled);
      void reader.cancel(stalled).catch(() => undefined);
    }, stallMs);
    timer.unref?.();
    armTimer = timer;
  };

  let messageId = "";
  let model = "";
  let text = "";
  let thinking = "";
  let stopReason = "";
  let sawMessageStop = false;
  const usageState = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: null as number | null,
    cacheCreationInputTokens: null as number | null,
  };
  const activeBlocks = new Map<number, ActiveBlock>();
  const thinkingBlocks: AnthropicSignedThinkingBlock[] = [];
  const toolCalls: AnthropicParsedToolCall[] = [];

  const finalizeBlock = (index: number): void => {
    const block = activeBlocks.get(index);
    if (block === undefined) return;
    activeBlocks.delete(index);
    if (block.kind === "thinking") {
      if (block.signature.length > 0) {
        thinkingBlocks.push({
          type: "thinking",
          thinking: block.thinking,
          signature: block.signature,
        });
      }
    } else if (block.kind === "redacted_thinking") {
      if (block.data.length > 0) {
        thinkingBlocks.push({
          type: "redacted_thinking",
          data: block.data,
        });
      }
    } else if (block.kind === "tool_use") {
      let argsJson = block.inputJson.trim();
      if (argsJson === "") {
        argsJson =
          block.initialInput !== undefined && typeof block.initialInput === "object" && block.initialInput !== null
            ? JSON.stringify(block.initialInput)
            : "{}";
      }
      toolCalls.push({
        id: block.id,
        name: block.name,
        argsJson,
      });
    }
  };

  try {
    arm();
    while (!(signal?.aborted ?? false)) {
      const next = await Promise.race([reader.read(), interrupted]);
      if (stalled !== undefined) throw stalled;
      if (next.done) break;
      const rawData = next.value.data.trim();
      if (rawData === "") continue;
      let event: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(rawData);
        if (typeof parsed !== "object" || parsed === null) continue;
        event = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const eventType = typeof event.type === "string" ? event.type : (next.value.event ?? "");
      if (eventType === "ping") continue;

      arm();

      switch (eventType) {
        case "message_start": {
          const message =
            typeof event.message === "object" && event.message !== null
              ? (event.message as Record<string, unknown>)
              : undefined;
          if (message !== undefined) {
            if (typeof message.id === "string") messageId = message.id;
            if (typeof message.model === "string") model = message.model;
            if (mergeUsageObject(usageState, message.usage)) {
              callbacks?.onUsage?.(buildUsage(usageState));
            }
          }
          break;
        }
        case "content_block_start": {
          const index = asNumber(event.index);
          const block =
            typeof event.content_block === "object" && event.content_block !== null
              ? (event.content_block as Record<string, unknown>)
              : undefined;
          if (index === undefined || block === undefined) break;
          const blockType = typeof block.type === "string" ? block.type : "";
          switch (blockType) {
            case "text": {
              activeBlocks.set(index, { kind: "text" });
              if (typeof block.text === "string" && block.text.length > 0) {
                text += block.text;
                callbacks?.onTextDelta?.(block.text, text);
              }

              break;
            }
            case "thinking": {
              const initialThinking = typeof block.thinking === "string" ? block.thinking : "";
              const initialSignature = typeof block.signature === "string" ? block.signature : "";
              activeBlocks.set(index, {
                kind: "thinking",
                thinking: initialThinking,
                signature: initialSignature,
              });
              if (initialThinking.length > 0) {
                thinking += initialThinking;
                callbacks?.onThinkingDelta?.(initialThinking, thinking);
              }

              break;
            }
            case "redacted_thinking": {
              const data = typeof block.data === "string" ? block.data : "";
              activeBlocks.set(index, { kind: "redacted_thinking", data });

              break;
            }
            case "tool_use": {
              const id = typeof block.id === "string" ? block.id : "";
              const name = typeof block.name === "string" ? block.name : "";
              activeBlocks.set(index, {
                kind: "tool_use",
                id,
                name,
                inputJson: "",
                initialInput: block.input,
              });
              if (id !== "" && name !== "") {
                callbacks?.onToolUseStart?.({ id, name });
              }

              break;
            }
            // No default
          }
          break;
        }
        case "content_block_delta": {
          const index = asNumber(event.index);
          const delta =
            typeof event.delta === "object" && event.delta !== null
              ? (event.delta as Record<string, unknown>)
              : undefined;
          if (index === undefined || delta === undefined) break;
          const deltaType = typeof delta.type === "string" ? delta.type : "";
          const block = activeBlocks.get(index);
          if (deltaType === "text_delta" && typeof delta.text === "string") {
            text += delta.text;
            callbacks?.onTextDelta?.(delta.text, text);
          } else if (deltaType === "thinking_delta" && typeof delta.thinking === "string") {
            if (block?.kind === "thinking") {
              block.thinking += delta.thinking;
            }
            thinking += delta.thinking;
            callbacks?.onThinkingDelta?.(delta.thinking, thinking);
          } else if (deltaType === "signature_delta" && typeof delta.signature === "string") {
            if (block?.kind === "thinking") {
              block.signature += delta.signature;
            }
          } else if (deltaType === "input_json_delta" && typeof delta.partial_json === "string") {
            if (block?.kind === "tool_use") {
              block.inputJson += delta.partial_json;
            }
          }
          break;
        }
        case "content_block_stop": {
          const index = asNumber(event.index);
          if (index !== undefined) finalizeBlock(index);
          break;
        }
        case "message_delta": {
          const delta =
            typeof event.delta === "object" && event.delta !== null
              ? (event.delta as Record<string, unknown>)
              : undefined;
          if (delta !== undefined && typeof delta.stop_reason === "string") {
            stopReason = delta.stop_reason;
          }
          if (mergeUsageObject(usageState, event.usage)) {
            callbacks?.onUsage?.(buildUsage(usageState));
          }
          break;
        }
        case "message_stop": {
          sawMessageStop = true;
          break;
        }
        case "error": {
          const errObj =
            typeof event.error === "object" && event.error !== null
              ? (event.error as Record<string, unknown>)
              : undefined;
          const errType = typeof errObj?.type === "string" ? errObj.type : "api_error";
          const errMessage =
            typeof errObj?.message === "string" ? errObj.message : "Anthropic stream returned an error event";
          throw new AnthropicStreamError(errType, errMessage);
        }
        default:
          break;
      }

      if (sawMessageStop) break;
    }
  } finally {
    clearArm();
    if (signal !== undefined) signal.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      /* cancel already dropped lock */
    }
  }

  // Flush any still-open blocks if the stream closed cleanly without explicit stops.
  for (const index of [...activeBlocks.keys()]) {
    finalizeBlock(index);
  }

  const finalUsage = buildUsage(usageState);
  const effectiveStop = stopReason || (toolCalls.length > 0 ? "tool_use" : "end_turn");
  let finishReason: string;
  switch (effectiveStop) {
    case "end_turn":
    case "stop_sequence":
      finishReason = "stop";
      break;
    case "tool_use":
      finishReason = "tool_calls";
      break;
    case "max_tokens":
      finishReason = "length";
      break;
    case "refusal":
      finishReason = "content_filter";
      break;
    default:
      finishReason = effectiveStop || "stop";
      break;
  }
  return {
    id: messageId,
    model,
    text,
    thinking,
    thinkingBlocks,
    toolCalls,
    stopReason,
    finishReason,
    usage: finalUsage,
  };
}
