/**
 * Native Anthropic Messages API (`POST /v1/messages`) driver connection and completion actor.
 *
 * - Auth: `x-api-key` from connection secrets (`apiKey`) or `ANTHROPIC_API_KEY` env.
 * - Catalog: built-in current Claude 4.5 models (`claude-sonnet-4-5`, `claude-opus-4-5`,
 *   `claude-haiku-4-5`) merged with live `GET /v1/models` when available.
 * - Actor: streams `/v1/messages` SSE deltas (text, extended thinking, signature,
 *   tool_use input_json_delta, usage) directly onto `CompletionExpectation`.
 */
import { invariant } from "@inhuman.tools/harness-commons";
import {
  ConnectionMiss,
  ConnectionNotReady,
  type DriverOffer,
  ExpectationActor,
  ExpectationDriver,
  ExpectationInvariant,
} from "@inhuman.tools/harness-model/expectations/driver";
import { step, trace } from "@inhuman.tools/harness-commons/diagnostics";
import {
  assertResponseMatchesSchema,
  CompletionExpectation,
  latestCompactCutoff,
  owningTurn,
  ResponseCall,
  SessionRoot,
} from "@inhuman.tools/harness-model";
import {
  type CompleteResult,
  type ConnectionCompleteRequest,
  readAttachment,
  readBlob,
  readVisual,
} from "@inhuman.tools/turn/provider-sdk";
import type { FlowPromptFn } from "@inhuman.tools/rpc/server";
import { action, computed, observable, runInAction, when } from "mobx";
import { z } from "zod";

import { projectModelHistory, selectCompletionTools } from "#harness/context/index.js";
import { harnessFetch } from "#harness/providers/http-agent.js";
import {
  describeHttpFailure,
  maskSecret,
  openaiCompatLiveState,
  RetryAfterError,
  retryAfterMs,
  wrapFetchFailure,
  type LastChallenge,
} from "#harness/providers/openai-compat/index.js";
import { completionCatalogOf, liveToolDescriptionOf } from "#harness/providers/openai-compat/completion-face.js";
import { REQUEST_TIMEOUT_MS } from "#harness/providers/openai-compat/fetch-failure.js";
import type { ModelCapabilities, ModelPricing } from "#harness/providers/openai-compat/model-capabilities.js";
import { currentEgressPolicy, publicHttpUrl, runWithEgressPolicy, type EgressPolicy } from "#harness/providers/ssrf.js";

import {
  ANTHROPIC_DEFAULT_BASE_URL,
  ANTHROPIC_DEFAULT_MAX_TOKENS,
  anthropicEndpointUrl,
  AnthropicStreamError,
  AnthropicStreamStallError,
  buildAnthropicHeaders,
  buildAnthropicMessagesRequest,
  encodeAnthropicThinkingState,
  parseAnthropicSseStream,
  type AnthropicInputMessage,
  type AnthropicInputPart,
  type AnthropicInputTool,
  type AnthropicParsedResponse,
  type AnthropicUsage,
} from "./wire.js";

const PROMPT_CACHE_TTL_MS = 5 * 60 * 1000;
const STREAM_STALL_MS = 180_000;
const BACKOFF_CAP_MS = 5 * 60 * 1000;
const MODELS_PROBE_TIMEOUT_MS = 15_000;

export type BuiltinAnthropicModel = {
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
  readonly capabilities: ModelCapabilities;
  readonly pricing: ModelPricing;
};

export const ANTHROPIC_BUILTIN_MODELS: readonly BuiltinAnthropicModel[] = [
  {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    contextWindow: 200_000,
    capabilities: {
      inputModalities: ["text", "image", "pdf"],
      supportsVision: true,
      supportsReasoning: true,
      reasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
    },
    pricing: { prompt: 3, completion: 15, cacheRead: 0.3 },
  },
  {
    id: "claude-opus-4-5",
    name: "Claude Opus 4.5",
    contextWindow: 200_000,
    capabilities: {
      inputModalities: ["text", "image", "pdf"],
      supportsVision: true,
      supportsReasoning: true,
      reasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
    },
    pricing: { prompt: 15, completion: 75, cacheRead: 1.5 },
  },
  {
    id: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    contextWindow: 200_000,
    capabilities: {
      inputModalities: ["text", "image", "pdf"],
      supportsVision: true,
      supportsReasoning: true,
      reasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
    },
    pricing: { prompt: 0.8, completion: 4, cacheRead: 0.08 },
  },
];

const BUILTIN_BY_ID = new Map(ANTHROPIC_BUILTIN_MODELS.map((m) => [m.id, m] as const));

export const anthropicConfigurationSchema = z.looseObject(
  {
    baseUrl: z
      .string({ error: "baseUrl must be a non-empty string" })
      .trim()
      .min(1, "baseUrl must be a non-empty string")
      .default(ANTHROPIC_DEFAULT_BASE_URL),
    model: z.string({ error: "model must be a string" }).optional(),
    maxTokens: z
      .number({ error: "maxTokens must be a positive integer" })
      .int()
      .positive()
      .optional(),
    temperature: z
      .number({ error: "temperature must be a finite number in [0, 1]" })
      .refine((n) => Number.isFinite(n) && n >= 0 && n <= 1, "temperature must be a finite number in [0, 1]")
      .optional(),
    headers: z.record(z.string(), z.string()).optional(),
    betas: z.array(z.string()).optional(),
    cacheControl: z.enum(["auto", "on", "off"]).optional(),
    cacheControlTtl: z.enum(["5m", "1h"]).optional(),
    contextWindow: z
      .record(z.string(), z.number({ error: "contextWindow values must be numbers" }).int().positive())
      .optional(),
  },
  { error: "config must be an object" },
);

export type AnthropicConnectionConfig = z.output<typeof anthropicConfigurationSchema>;

export const anthropicSecretsSchema = z.looseObject({
  apiKey: z.string({ error: "apiKey must be a string" }).optional(),
});

export interface AnthropicMediaReaders {
  readonly readBlob?: (sha256: string) => Uint8Array | null;
  readonly readVisual?: (id: string) => Uint8Array | null;
  readonly readAttachment?: (id: string) => Uint8Array | null;
}

const anthropicMediaReaders = new WeakMap<SessionRoot, AnthropicMediaReaders>();

/** Associates custom blob/visual/attachment readers with a session root (primarily for tests/daemons). */
export function bindAnthropicMediaReaders(root: SessionRoot, readers: AnthropicMediaReaders): void {
  anthropicMediaReaders.set(root, readers);
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 529 || status >= 500;
}

const TRANSIENT_TEXT =
  /fetch failed|Failed to fetch|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|Connect Timeout|Headers Timeout|other side closed|UND_ERR_|socket hang up|overloaded/i;

function isTransientAnthropicError(error: unknown): boolean {
  if (error instanceof AnthropicStreamStallError) return false;
  if (error instanceof ConnectionMiss) return false;
  if (error instanceof ExpectationInvariant) return false;
  if (error instanceof RetryAfterError) return true;
  if (error instanceof AnthropicStreamError) {
    return error.errorType === "overloaded_error" || error.errorType === "rate_limit_error" || error.errorType === "api_error";
  }
  const status =
    error !== null && typeof error === "object" && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
  if (typeof status === "number") return isTransientStatus(status);
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_TEXT.test(message);
}

export class AnthropicDriverConnection extends ExpectationDriver<CompletionExpectation, AnthropicConnectionConfig> {
  static override configurationSchema = anthropicConfigurationSchema;
  static override secretsSchema = anthropicSecretsSchema;
  static override configurationLabel = "anthropic";

  static offers: readonly DriverOffer[] = [
    {
      name: "Anthropic",
      description: "Native Anthropic Messages API (Claude)",
      live: true,
      adoptable: true,
      settings: { baseUrl: ANTHROPIC_DEFAULT_BASE_URL },
    },
  ];

  static async adopt(
    args: {
      name?: string;
      settings?: Record<string, unknown>;
      reauthenticate?: boolean;
      signal?: AbortSignal;
      secrets?: Readonly<Record<string, string>>;
      allowLoopback?: boolean;
    },
    callback: FlowPromptFn,
  ): Promise<{
    readonly name?: string;
    readonly settings: Record<string, unknown>;
    readonly secrets: Record<string, string>;
  }> {
    const baseUrl = asTrimmedString(args.settings?.baseUrl) || ANTHROPIC_DEFAULT_BASE_URL;
    const egress = currentEgressPolicy();
    if (egress?.blockPrivateNetwork === true) {
      publicHttpUrl(baseUrl, { allowlist: egress.allowlist });
    }
    const settings = { ...(args.settings ?? {}), baseUrl };
    const name = asTrimmedString(args.name) || "Anthropic";
    const preset =
      args.reauthenticate === true
        ? ""
        : asTrimmedString(args.secrets?.apiKey) || asTrimmedString(process.env.ANTHROPIC_API_KEY);
    if (preset !== "") {
      return { name, settings, secrets: { apiKey: preset } };
    }
    const answer = await callback({
      kind: "input",
      title: "Anthropic API key",
      description: "Paste an Anthropic API key (sk-ant-...)",
      secret: true,
    });
    const apiKey = answer.kind === "text" ? answer.input.trim() : "";
    if (apiKey === "") throw new Error("Anthropic needs an API key");
    return { name, settings, secrets: { apiKey } };
  }

  readonly #egressPolicy: EgressPolicy | undefined = currentEgressPolicy();
  #baseUrl = ANTHROPIC_DEFAULT_BASE_URL;
  #headers: Readonly<Record<string, string>> = {};
  #healthy = false;
  readonly #inflight = new Set<AbortController>();
  @observable accessor #secretRev = 0;
  @observable accessor lastChallenge: LastChallenge = "none";
  @observable.shallow override accessor state = openaiCompatLiveState();

  /** Auth readiness deadline. Tests may lower it. */
  sendReadyTimeoutMs = REQUEST_TIMEOUT_MS;

  get alive(): boolean {
    return this.#healthy;
  }

  protected readSecrets(): void {
    void this.#secretRev;
  }

  @computed
  get needsAuth(): boolean {
    this.readSecrets();
    return this.lastChallenge !== "none";
  }

  @computed
  get fresh(): boolean {
    return !this.needsAuth;
  }

  @action
  noteChallenge(status: number): void {
    this.lastChallenge = status === 403 ? 403 : 401;
    this.state.auth = "needs-auth";
    step(`anthropic challenge ${status}: connection=${this.connectionId}`);
  }

  @action
  noteFail(error: unknown): void {
    this.readyState = "failed";
    this.error = error instanceof Error ? error.message : String(error);
  }

  apiKey(): string | undefined {
    this.readSecrets();
    const fromSecrets = this.secrets.get("apiKey");
    if (typeof fromSecrets === "string" && fromSecrets.trim() !== "") return fromSecrets.trim();
    const fromEnv = process.env.ANTHROPIC_API_KEY;
    if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim();
    return undefined;
  }

  messagesUrl(): string {
    return anthropicEndpointUrl(this.#baseUrl || this.settings.baseUrl || ANTHROPIC_DEFAULT_BASE_URL, "/v1/messages");
  }

  modelsUrl(): string {
    return anthropicEndpointUrl(this.#baseUrl || this.settings.baseUrl || ANTHROPIC_DEFAULT_BASE_URL, "/v1/models");
  }

  requestHeaders(betas?: readonly string[]): Record<string, string> {
    const configuredBetas = this.settings.betas ?? [];
    return buildAnthropicHeaders({
      apiKey: this.apiKey(),
      extraHeaders: this.#headers,
      betas: [...configuredBetas, ...(betas ?? [])],
    });
  }

  override async bootstrap(): Promise<void> {
    this.#baseUrl = this.settings.baseUrl || ANTHROPIC_DEFAULT_BASE_URL;
    this.#headers = this.settings.headers ?? {};
    this.#healthy = false;
    this.#seedBuiltinCatalog();

    // Attempt live GET /v1/models when an API key is present or talking to a custom/mock baseUrl.
    await this.#probeModels();

    runInAction(() => {
      this.#healthy = true;
      this.readyState = "ready";
      this.error = "";
      this.state.catalogName = this.connectionId === "anthropic" ? "Anthropic" : this.connectionId;
      const key = this.apiKey();
      this.state.keyMask = key === undefined ? "" : maskSecret(key);
      this.state.auth = this.needsAuth ? "needs-auth" : undefined;
    });
  }

  #seedBuiltinCatalog(): void {
    const models: string[] = [];
    const windows: Record<string, number> = {};
    const capabilities: Record<string, ModelCapabilities> = Object.create(null) as Record<string, ModelCapabilities>;
    const names: Record<string, string> = Object.create(null) as Record<string, string>;
    const pricing: Record<string, ModelPricing> = Object.create(null) as Record<string, ModelPricing>;

    for (const model of ANTHROPIC_BUILTIN_MODELS) {
      models.push(model.id);
      windows[model.id] = model.contextWindow;
      capabilities[model.id] = model.capabilities;
      names[model.id] = model.name;
      pricing[model.id] = model.pricing;
    }

    runInAction(() => {
      this.state.models = models;
      this.state.windows = windows;
      this.state.modelCapabilities = capabilities;
      this.state.modelNames = names;
      this.state.modelPricing = pricing;
      this.state.capabilities = ["completion"];
    });
  }

  async #probeModels(): Promise<void> {
    const url = this.modelsUrl();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), MODELS_PROBE_TIMEOUT_MS);
    timer.unref?.();
    let response: Response;
    try {
      const policy = currentEgressPolicy() ?? this.#egressPolicy;
      response = await runWithEgressPolicy(policy, () =>
        harnessFetch(url, {
          method: "GET",
          headers: this.requestHeaders(),
          signal: ctrl.signal,
        }),
      );
    } catch (error) {
      // Fall back to built-in catalog if /v1/models is unreachable during offline/custom setups,
      // unless no key and unreachable — keep built-in models seeded.
      step(
        `anthropic /v1/models probe skipped: connection=${this.connectionId} error=${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 401 || response.status === 403) {
      const body = await response.text().catch(() => "");
      this.noteChallenge(response.status);
      const err = Object.assign(
        new Error(
          describeHttpFailure({
            why: "anthropic models probe",
            method: "GET",
            url,
            status: response.status,
            detail: body.trim().slice(0, 240),
          }),
        ),
        { status: response.status },
      );
      this.noteFail(err);
      throw err;
    }

    if (!response.ok) {
      // Minimal proxies / mock servers that only expose /v1/messages keep the built-in catalog.
      void response.body?.cancel().catch(() => undefined);
      return;
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return;
    }

    const rows =
      typeof payload === "object" && payload !== null && Array.isArray((payload as { data?: unknown }).data)
        ? ((payload as { data: unknown[] }).data as unknown[])
        : [];
    if (rows.length === 0) return;

    const mergedIds: string[] = [];
    const seen = new Set<string>();
    const windows: Record<string, number> = { ...this.state.windows };
    const capabilities: Record<string, ModelCapabilities> = { ...this.state.modelCapabilities };
    const names: Record<string, string> = { ...this.state.modelNames };
    const pricing: Record<string, ModelPricing> = { ...this.state.modelPricing };

    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const rec = row as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      if (id === "" || seen.has(id)) continue;
      seen.add(id);
      mergedIds.push(id);
      const builtin = BUILTIN_BY_ID.get(id);
      const displayName = typeof rec.display_name === "string" ? rec.display_name.trim() : "";
      if (displayName !== "") {
        names[id] = displayName;
      } else if (builtin !== undefined) {
        names[id] = builtin.name;
      }
      if (windows[id] === undefined) {
        windows[id] = builtin?.contextWindow ?? 200_000;
      }
      if (capabilities[id] === undefined) {
        capabilities[id] = builtin?.capabilities ?? {
          inputModalities: ["text", "image", "pdf"],
          supportsVision: true,
          supportsReasoning: true,
          reasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
        };
      }
      if (pricing[id] === undefined && builtin !== undefined) {
        pricing[id] = builtin.pricing;
      }
    }

    // Ensure built-in aliases remain available even if /v1/models returns dated IDs.
    for (const builtin of ANTHROPIC_BUILTIN_MODELS) {
      if (!seen.has(builtin.id)) {
        seen.add(builtin.id);
        mergedIds.push(builtin.id);
      }
    }

    const manual = this.settings.contextWindow;
    if (manual !== undefined) {
      for (const id of mergedIds) {
        const override = manual[`${this.connectionId}:${id}`];
        if (typeof override === "number" && Number.isFinite(override) && override > 0) {
          windows[id] = Math.trunc(override);
        }
      }
    }

    runInAction(() => {
      this.state.models = mergedIds;
      this.state.windows = windows;
      this.state.modelCapabilities = capabilities;
      this.state.modelNames = names;
      this.state.modelPricing = pricing;
    });
  }

  trackInflight(abort: AbortController): void {
    this.#inflight.add(abort);
  }

  untrackInflight(abort: AbortController): void {
    this.#inflight.delete(abort);
  }

  override abortOnDrop(reason: unknown): void {
    super.abortOnDrop(reason);
    for (const abort of this.#inflight) abort.abort(reason);
  }

  override async [Symbol.asyncDispose](): Promise<void> {
    for (const abort of this.#inflight) abort.abort();
    this.#inflight.clear();
    this.#healthy = false;
  }

  async waitUntilSendReady(signal?: AbortSignal): Promise<void> {
    const sendReady = (): boolean =>
      (this.readyState === "ready" && this.fresh) || this.needsAuth || this.readyState === "failed";
    try {
      await when(sendReady, { signal, timeout: this.sendReadyTimeoutMs });
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (error instanceof Error && error.message === "WHEN_TIMEOUT") {
        throw new ConnectionMiss(
          "not-ready",
          `connection ${this.connectionId} did not become send-ready within ${this.sendReadyTimeoutMs}ms`,
        );
      }
      throw error;
    }
  }

  async authorizedFetch(
    url: string,
    init: RequestInit,
    betas?: readonly string[],
    signal?: AbortSignal,
  ): Promise<Response> {
    const waitSignal = signal ?? init.signal ?? undefined;
    await this.waitUntilSendReady(waitSignal);
    if (this.needsAuth) {
      throw new ConnectionMiss("needs-auth", `connection ${this.connectionId} needs auth — reconnect`);
    }
    if (this.readyState === "failed" || !this.fresh) {
      throw new ConnectionMiss("not-ready", `connection ${this.connectionId} is not send-ready`);
    }
    const policy = currentEgressPolicy() ?? this.#egressPolicy;
    const response = await runWithEgressPolicy(policy, () =>
      harnessFetch(url, {
        ...init,
        headers: this.requestHeaders(betas),
        signal: waitSignal,
      }),
    );
    if (response.status === 401 || response.status === 403) {
      runInAction(() => {
        this.noteChallenge(response.status);
      });
    }
    return response;
  }

  async complete(req: ConnectionCompleteRequest): Promise<CompleteResult> {
    invariant(req.round.document != null, "anthropic complete: round must be homed");
    const waitSignal = req.signal;
    await this.waitUntilSendReady(waitSignal);
    if (this.needsAuth) {
      throw new ConnectionMiss("needs-auth", `connection ${this.connectionId} needs auth — reconnect`);
    }
    if (this.readyState === "failed" || !this.fresh) {
      throw new ConnectionMiss("not-ready", `connection ${this.connectionId} is not send-ready`);
    }
    trace("harness:complete", `handle ${req.round.uuid} connection=${this.connectionId} api=anthropic-messages`);
    this.handle(req.round);
    const onAbort = (): void => {
      if (!this.has(req.round)) return;
      const actor = this.resolveExpectation(req.round);
      const reason = waitSignal?.reason;
      if (reason === "park") {
        actor.abort(reason);
        return;
      }
      if (req.round.failReason == null && reason instanceof Error && reason.message !== "") {
        req.round.failReason = reason.message;
      }
      actor.abort(reason);
      if (!req.round.isDone) actor.admitTermination();
    };
    if (waitSignal !== undefined) {
      if (waitSignal.aborted) onAbort();
      else waitSignal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      await (waitSignal === undefined
        ? when(() => req.round.isDone)
        : when(() => req.round.isDone, { signal: waitSignal }));
    } catch (error) {
      if (waitSignal?.aborted === true && !req.round.isDone) onAbort();
      if (!req.round.isDone) throw error;
    } finally {
      waitSignal?.removeEventListener("abort", onAbort);
    }
    if (req.round.outcome !== "successful") {
      const reason = req.round.failReason;
      throw new Error(reason == null ? "anthropic completion failed" : reason);
    }
    return {
      text: req.round.responseText,
      ...(req.round.responseThought === "" ? {} : { thought: req.round.responseThought }),
      ...(req.round.responseThoughtKind == null ? {} : { thoughtKind: req.round.responseThoughtKind }),
    };
  }

  protected override resolve(expectation: CompletionExpectation): ExpectationActor<CompletionExpectation> {
    invariant(this.#healthy, "AnthropicDriverConnection.resolve: connection not warmed");
    return new AnthropicCompletionActor(expectation, this);
  }
}

// --- Anthropic Completion Actor --------------------------------------------------------------

function collectTurnPdfDocuments(
  expectation: CompletionExpectation,
  readers: {
    readonly readAttachment: (id: string) => Uint8Array | null;
    readonly readBlob: (sha256: string) => Uint8Array | null;
  },
): Array<{ readonly type: "document"; readonly mime: "application/pdf"; readonly bytes: Uint8Array; readonly title?: string }> {
  const turn = owningTurn(expectation);
  if (turn == null || turn.attachments.length === 0) return [];
  const docs: Array<{
    readonly type: "document";
    readonly mime: "application/pdf";
    readonly bytes: Uint8Array;
    readonly title?: string;
  }> = [];
  for (const attachment of turn.attachments) {
    if (attachment.kind !== "pdf" && attachment.mime.toLowerCase() !== "application/pdf") continue;
    const bytes =
      readers.readAttachment(attachment.id) ??
      (attachment.sha256 !== undefined ? readers.readBlob(attachment.sha256) : null);
    if (bytes === null) continue;
    docs.push({
      type: "document",
      mime: "application/pdf",
      bytes,
      ...(attachment.name !== "" ? { title: attachment.name } : {}),
    });
  }
  return docs;
}

function attachPdfsToLastUserMessage(
  messages: readonly AnthropicInputMessage[],
  docs: readonly { readonly type: "document"; readonly mime: "application/pdf"; readonly bytes: Uint8Array; readonly title?: string }[],
): AnthropicInputMessage[] {
  if (docs.length === 0) return [...messages];
  const out = [...messages];
  const lastUserIdx = out.findLastIndex((msg) => msg.role === "user");
  if (lastUserIdx === -1) {
    out.push({ role: "user", content: [...docs] });
    return out;
  }
  const target = out[lastUserIdx]!;
  const existingParts: AnthropicInputPart[] =
    typeof target.content === "string"
      ? target.content === ""
        ? []
        : [{ type: "text", text: target.content }]
      : target.content == null
        ? []
        : [...target.content];
  out[lastUserIdx] = {
    ...target,
    content: [...existingParts, ...docs],
  };
  return out;
}

function toolsForAnthropic(expectation: CompletionExpectation): readonly AnthropicInputTool[] {
  const root = expectation.document?.root;
  const live = completionCatalogOf(root);
  const tools = selectCompletionTools(expectation, live);
  const turn = owningTurn(expectation);
  if (live == null || (turn != null && turn.tools.entries.length > 0)) {
    return tools;
  }
  return tools.map((tool) => {
    const description = liveToolDescriptionOf(root, tool.name, live);
    return description === undefined ? tool : { ...tool, description };
  });
}

function parseJsonResponse(payload: unknown): AnthropicParsedResponse {
  const rec = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
  const id = typeof rec.id === "string" ? rec.id : "";
  const model = typeof rec.model === "string" ? rec.model : "";
  const stopReason = typeof rec.stop_reason === "string" ? rec.stop_reason : "end_turn";
  const content = Array.isArray(rec.content) ? rec.content : [];

  let text = "";
  let thinking = "";
  const thinkingBlocks: Array<
    | { readonly type: "thinking"; readonly thinking: string; readonly signature: string }
    | { readonly type: "redacted_thinking"; readonly data: string }
  > = [];
  const toolCalls: Array<{ readonly id: string; readonly name: string; readonly argsJson: string }> = [];

  for (const item of content) {
    if (typeof item !== "object" || item === null) continue;
    const block = item as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      thinking += block.thinking;
      if (typeof block.signature === "string" && block.signature.length > 0) {
        thinkingBlocks.push({ type: "thinking", thinking: block.thinking, signature: block.signature });
      }
    } else if (block.type === "redacted_thinking" && typeof block.data === "string" && block.data.length > 0) {
      thinkingBlocks.push({ type: "redacted_thinking", data: block.data });
    } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      toolCalls.push({
        id: block.id,
        name: block.name,
        argsJson: JSON.stringify(block.input ?? {}),
      });
    }
  }

  const rawUsage =
    typeof rec.usage === "object" && rec.usage !== null ? (rec.usage as Record<string, unknown>) : {};
  const inputTokens = typeof rawUsage.input_tokens === "number" ? Math.trunc(rawUsage.input_tokens) : 0;
  const outputTokens = typeof rawUsage.output_tokens === "number" ? Math.trunc(rawUsage.output_tokens) : 0;
  const cacheReadInputTokens =
    typeof rawUsage.cache_read_input_tokens === "number" ? Math.trunc(rawUsage.cache_read_input_tokens) : null;
  const cacheCreationInputTokens =
    typeof rawUsage.cache_creation_input_tokens === "number" ? Math.trunc(rawUsage.cache_creation_input_tokens) : null;
  const totalInputTokens = inputTokens + (cacheReadInputTokens ?? 0) + (cacheCreationInputTokens ?? 0);

  return {
    id,
    model,
    text,
    thinking,
    thinkingBlocks,
    toolCalls,
    stopReason,
    finishReason:
      stopReason === "tool_use"
        ? "tool_calls"
        : stopReason === "max_tokens"
          ? "length"
          : stopReason === "refusal"
            ? "content_filter"
            : "stop",
    usage: {
      inputTokens,
      outputTokens,
      cacheReadInputTokens,
      cacheCreationInputTokens,
      totalInputTokens,
      totalTokens: totalInputTokens + outputTokens,
    },
  };
}

export class AnthropicCompletionActor extends ExpectationActor<CompletionExpectation> {
  #startedAt = 0;
  #backoffAbort: AbortController | undefined;
  #spokenText = "";
  #spokenThought = "";

  backoffMs = (n: number): number => Math.min(BACKOFF_CAP_MS, Math.max(1000, n * Math.log(n) * 1000));
  stallMs = STREAM_STALL_MS;

  constructor(
    expectation: CompletionExpectation,
    override readonly driverConnection: AnthropicDriverConnection,
  ) {
    super(expectation, driverConnection);
  }

  skipBackoff(): void {
    this.#backoffAbort?.abort();
  }

  protected async run(): Promise<void> {
    ConnectionNotReady.invariant(this.driverConnection.alive, this.driverConnection.connectionId);
    if (this.signal.aborted) return;

    const abort = new AbortController();
    this.driverConnection.trackInflight(abort);
    const onActorAbort = (): void => {
      abort.abort();
    };
    if (this.signal.aborted) abort.abort();
    else this.signal.addEventListener("abort", onActorAbort, { once: true });

    const model = this.#effectiveModel();
    const limit = this.driverConnection.state.windows[model] ?? 0;
    if (limit > 0) {
      runInAction(() => {
        this.expectation.contextLimit = limit;
      });
    }

    const runStarted = Date.now();
    let retryAfter: number | undefined;
    try {
      for (let attempt = 0; ; attempt += 1) {
        if (attempt > 0) {
          await this.#sleepBackoff(attempt, retryAfter);
          if (this.signal.aborted) return;
        }
        const exhaustedBefore = this.expectation.retryExhausted(runStarted);
        if (exhaustedBefore !== "") {
          const reason = `${exhaustedBefore} ${this.expectation.lastAttemptError}`;
          runInAction(() => {
            this.expectation.failReason = reason;
          });
          this.fail(reason);
          return;
        }

        const foreground = this.expectation.retryForeground;
        this.#beginAttempt();

        try {
          const { body, requiredBetas } = this.#buildRequest(model);
          const url = this.driverConnection.messagesUrl();
          const posted = Date.now();
          trace(
            "harness:complete",
            `post ${this.expectation.uuid} connection=${this.driverConnection.connectionId} model=${model} attempt=${attempt}`,
          );

          let response: Response;
          try {
            response = await this.driverConnection.authorizedFetch(
              url,
              {
                method: "POST",
                body: JSON.stringify(body),
              },
              requiredBetas,
              abort.signal,
            );
          } catch (error) {
            if (error instanceof ConnectionMiss || error instanceof AnthropicStreamStallError) throw error;
            throw wrapFetchFailure(error, { why: "anthropic completion", method: "POST", url });
          }

          if (!response.ok) {
            const errorBody = await response.text().catch(() => "");
            const message = describeHttpFailure({
              why: "anthropic completion",
              method: "POST",
              url,
              status: response.status,
              detail: errorBody.trim().slice(0, 240),
            });
            const waitMs = retryAfterMs(response.headers, response.status);
            if (waitMs !== undefined) throw new RetryAfterError(message, waitMs);
            throw Object.assign(new Error(message), { status: response.status });
          }

          const parsed = await this.#consumeResponse(response, abort.signal);
          if (this.signal.aborted) return;
          trace(
            "harness:complete",
            `answer ${this.expectation.uuid} ms=${Date.now() - posted} status=${response.status} chars=${parsed.text.length}`,
          );

          this.#stampUsage(parsed.usage);
          const encodedThinking = encodeAnthropicThinkingState(parsed.thinkingBlocks);
          if (encodedThinking !== "") {
            runInAction(() => {
              this.expectation.responseReasoningEncrypted = encodedThinking;
            });
          }

          const thoughtKind: "raw" | null =
            parsed.thinking !== "" || parsed.thinkingBlocks.length > 0 ? "raw" : null;
          const calls = parsed.toolCalls.map(
            (call) =>
              new ResponseCall({
                toolCallId: call.id,
                name: call.name,
                argsJson: call.argsJson,
              }),
          );

          this.expectation.stampAnswer({
            calls,
            text: parsed.text,
            finishReason: parsed.finishReason,
            ...(parsed.thinking !== "" ? { thought: parsed.thinking } : {}),
            ...(thoughtKind !== null ? { thoughtKind } : {}),
          });

          runInAction(() => {
            this.expectation.warmUntil = new Date(Date.now() + PROMPT_CACHE_TTL_MS);
          });

          this.#emitSpeech(parsed.text, parsed.thinking);

          const schema = this.expectation.responseSchema;
          if (schema != null) assertResponseMatchesSchema(parsed.text, JSON.stringify(schema));
          if (this.signal.aborted) return;

          this.complete({
            text: parsed.text,
            ...(parsed.thinking !== "" ? { thought: parsed.thinking } : {}),
            ...(thoughtKind !== null ? { thoughtKind } : {}),
          });
          return;
        } catch (error) {
          if (this.signal.aborted) return;
          if (error instanceof ExpectationInvariant) throw error;
          const reason = error instanceof Error ? error.message : String(error);
          this.expectation.recordAttemptFailure(reason, foreground);
          if (error instanceof AnthropicStreamStallError) abort.abort(error);
          if (!isTransientAnthropicError(error)) {
            this.#failWithPartial(reason);
            return;
          }
          const exhausted = this.expectation.retryExhausted(runStarted);
          if (exhausted !== "") {
            this.#failWithPartial(`${exhausted}: ${reason}`);
            return;
          }
          retryAfter = error instanceof RetryAfterError ? error.waitMs : undefined;
          step(`anthropic completion retry ${attempt + 1}: ${reason}`);
        }
      }
    } finally {
      this.signal.removeEventListener("abort", onActorAbort);
      this.driverConnection.untrackInflight(abort);
      this.#backoffAbort?.abort();
      this.#backoffAbort = undefined;
    }
  }

  #buildRequest(model: string) {
    const root = this.expectation.document?.root;
    const sessionId = root instanceof SessionRoot ? root.sessionId : "";
    const bound = root instanceof SessionRoot ? anthropicMediaReaders.get(root) : undefined;
    const blobReader = bound?.readBlob ?? readBlob;
    const visualReader = bound?.readVisual ?? (sessionId === "" ? undefined : (id: string) => readVisual(sessionId, id));
    const attachmentReader =
      bound?.readAttachment ?? (sessionId === "" ? undefined : (id: string) => readAttachment(sessionId, id));

    const projected = projectModelHistory(this.expectation, {
      catalog: completionCatalogOf(root),
      readBlob: blobReader,
      ...(visualReader === undefined ? {} : { readVisual: visualReader }),
      ...(attachmentReader === undefined ? {} : { readAttachment: attachmentReader }),
      dialect: "anthropic",
    });

    const pdfDocs = collectTurnPdfDocuments(this.expectation, {
      readAttachment: attachmentReader ?? (() => null),
      readBlob: blobReader,
    });
    const messages = attachPdfsToLastUserMessage([...projected], pdfDocs);
    const turn = owningTurn(this.expectation);
    const card = turn == null ? null : latestCompactCutoff(turn);

    return buildAnthropicMessagesRequest({
      model,
      messages,
      tools: toolsForAnthropic(this.expectation),
      reasoningEffort: this.expectation.reasoningEffort,
      maxTokens: this.driverConnection.settings.maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS,
      temperature: this.driverConnection.settings.temperature,
      stream: true,
      cacheControl: this.driverConnection.settings.cacheControl ?? "auto",
      cacheControlTtl: this.driverConnection.settings.cacheControlTtl ?? "5m",
      cardText: card?.job.standIn ?? "",
    });
  }

  async #consumeResponse(response: Response, signal: AbortSignal): Promise<AnthropicParsedResponse> {
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("application/json")) {
      const payload: unknown = await response.json();
      return parseJsonResponse(payload);
    }
    return parseAnthropicSseStream(response.body, {
      signal,
      stallMs: this.stallMs,
      callbacks: {
        onTextDelta: (_delta, accumulated) => {
          this.#emitSpeech(accumulated, this.#spokenThought);
        },
        onThinkingDelta: (_delta, accumulated) => {
          runInAction(() => {
            if (this.expectation.responseThoughtKind == null) {
              this.expectation.responseThoughtKind = "raw";
            }
          });
          this.#emitSpeech(this.#spokenText, accumulated);
        },
        onToolUseStart: () => {
          runInAction(() => {
            this.expectation.phase = "responding";
          });
        },
        onUsage: (usage) => {
          this.#stampUsage(usage);
        },
      },
    });
  }

  #beginAttempt(): void {
    this.#startedAt = Date.now();
    this.#spokenText = "";
    this.#spokenThought = "";
    runInAction(() => {
      this.expectation.retryUntilMs = null;
      this.expectation.phase = "waiting";
      this.expectation.beginAttempt(this.expectation.expectPromptCacheHit());
    });
    this.report({
      text: "",
      thought: "",
      startedAt: this.#startedAt,
      cacheHit: this.expectation.cacheHit,
      expectedCacheHit: this.expectation.expectedCacheHit,
    });
  }

  #emitSpeech(text: string, thought: string): void {
    if (this.signal.aborted) return;
    if (text.length === 0 && thought.length === 0) return;
    this.#spokenText = text;
    this.#spokenThought = thought;
    runInAction(() => {
      this.expectation.phase = text.trim() !== "" ? "responding" : "thinking";
      if (text.trim() !== "") {
        this.expectation.markThoughtEnded();
      }
    });
    this.report({
      text,
      thought,
      thoughtKind: this.expectation.responseThoughtKind ?? undefined,
      startedAt: this.#startedAt,
      cacheHit: this.expectation.cacheHit,
      expectedCacheHit: this.expectation.expectedCacheHit,
    });
  }

  #stampUsage(usage: AnthropicUsage): void {
    runInAction(() => {
      this.expectation.inputTokens = usage.totalInputTokens;
      this.expectation.outputTokens = usage.outputTokens;
      this.expectation.totalTokens = usage.totalTokens;
      if (usage.cacheReadInputTokens !== null) {
        this.expectation.cachedTokens = usage.cacheReadInputTokens;
        this.expectation.cacheHit = usage.cacheReadInputTokens > 0;
      }
      if (usage.cacheCreationInputTokens !== null) {
        this.expectation.cacheWriteTokens = usage.cacheCreationInputTokens;
      }
    });
  }

  #failWithPartial(reason: string): void {
    runInAction(() => {
      this.expectation.failReason = reason;
      if (this.#spokenText !== "" || this.#spokenThought !== "") {
        this.expectation.responseText = this.#spokenText;
        this.expectation.responseThought = this.#spokenThought;
      }
      this.expectation.markThoughtEnded();
    });
    this.fail(reason);
  }

  #effectiveModel(): string {
    const turn = this.expectation.model.trim();
    if (turn !== "") return turn;
    const configured = (this.driverConnection.settings.model ?? "").trim();
    if (configured !== "") return configured;
    const first = this.driverConnection.state.models.find((id) => id.trim() !== "")?.trim();
    invariant(first, "anthropic model is required");
    return first;
  }

  #sleepBackoff(attempt: number, retryAfter?: number): Promise<void> {
    const delay = Math.max(this.backoffMs(attempt), Math.min(retryAfter ?? 0, BACKOFF_CAP_MS));
    if (delay <= 0) return Promise.resolve();
    const backoff = new AbortController();
    this.#backoffAbort = backoff;
    const retryUntilMs = Date.now() + delay;
    runInAction(() => {
      this.expectation.retryUntilMs = retryUntilMs;
    });
    this.report({
      text: "",
      thought: "",
      startedAt: this.#startedAt,
      retryUntilMs,
    });
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        backoff.signal.removeEventListener("abort", finish);
        this.signal.removeEventListener("abort", finish);
        if (this.#backoffAbort === backoff) this.#backoffAbort = undefined;
        resolve();
      };
      if (backoff.signal.aborted || this.signal.aborted) {
        finish();
        return;
      }
      timer = setTimeout(finish, delay);
      backoff.signal.addEventListener("abort", finish, { once: true });
      this.signal.addEventListener("abort", finish, { once: true });
    });
  }
}
