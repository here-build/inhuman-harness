/**
 * Test model. The session asks `c1` through the normal completion port.
 * Each `reply` is one round: text, tool calls, or a crash.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { ConnectionSpec, DriverSpec } from "@inhuman.tools/harness-model/expectations";
import { ExpectationDriver, type ExpectationActor } from "@inhuman.tools/harness-model/expectations/driver";
import { asUserPrompt } from "@inhuman.tools/harness-commons";
import {
  CompletionExpectation,
  CompletionJob,
  PromptMessage,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  type ResponseCall,
} from "@inhuman.tools/harness-model";
import {
  buildDecideChoicePrompt,
  buildDecideYesnoPrompt,
  decideChoiceQuestion,
  decideChoiceResponseSchema,
  decideYesnoQuestion,
  decideYesnoResponseSchema,
  extractDecideChoiceResult,
  extractDecideYesnoResult,
  parseDecideChoiceJson,
  parseDecideYesnoJson,
  type CapabilityConnection,
  type CompleteResult,
  type ConnectionCompleteRequest,
  type ConnectionDecideChoiceRequest,
  type ConnectionDecideYesnoRequest,
  type DecideChoiceResult,
  type DecideYesnoResult,
} from "@inhuman.tools/turn/provider-sdk";
import { normalizeMessage } from "@inhuman.tools/tool-call-normalize";
import { reaction, runInAction } from "mobx";

import type { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { responseCallsFromToolCalls, toolCallFromResponse } from "../util/tool-call-json.js";

/**
 * Config reflection drops connections that are not in `config.json`.
 * A `__prv_` id is kept, so a reload cannot pull the scripted row out
 * from under a later round.
 */
export function scriptedConnectionId(connectionId = "c1"): string {
  return connectionId.startsWith("__prv_") ? connectionId : `__prv_${connectionId}`;
}

export type ModelReply = {
  readonly text?: string;
  readonly calls?: readonly ResponseCall[];
  readonly thought?: string;
  readonly finishReason?: string;
  readonly usage?: { readonly totalTokens: number; readonly contextLimit: number };
  /** Hold an owned provider reply to exercise live cancellation and input races. */
  readonly gate?: Promise<void>;
  /** Simulate a provider that does not cooperate with cancellation. */
  readonly ignoreAbort?: boolean;
  /** Fail the round. The loop sees a crashed completion, not a hang. */
  readonly fail?: string;
};

export type ModelScript = {
  reply(reply: ModelReply): void;
  /** Explicit judge replies exercise the real assessor through the provider port. */
  judge(reply: ModelReply): void;
};

const queues = new Map<string, ReplyQueue>();
const judges = new Map<string, ReplyQueue>();
const attached = new WeakMap<object, ModelScript>();

class ReplyQueue {
  readonly #pending: ModelReply[] = [];
  get pending(): boolean {
    return this.#pending.length > 0;
  }
  readonly #waiters: Array<(reply: ModelReply) => void> = [];

  reply(reply: ModelReply): void {
    const waiter = this.#waiters.shift();
    if (waiter != null) waiter(reply);
    else this.#pending.push(reply);
  }

  take(signal?: AbortSignal): Promise<ModelReply> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
    const queued = this.#pending.shift();
    if (queued != null) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const finish = (reply: ModelReply): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve(reply);
      };
      const onAbort = (): void => {
        const index = this.#waiters.indexOf(finish);
        if (index !== -1) this.#waiters.splice(index, 1);
        reject(signal?.reason ?? new Error("aborted"));
      };
      this.#waiters.push(finish);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export class ScriptedCompletionConnection extends ExpectationDriver {
  readonly #queue: ReplyQueue;
  readonly #judge: ReplyQueue;

  constructor(connectionId: string, settings: unknown, secrets?: ConstructorParameters<typeof ExpectationDriver>[2]) {
    super(connectionId, settings, secrets);
    const scriptId = this.settings.scriptId;
    const queue = typeof scriptId === "string" ? queues.get(scriptId) : undefined;
    if (queue == null) throw new Error("scripted model: missing queue");
    this.#queue = queue;
    this.#judge = judges.get(scriptId as string)!;
  }

  override async bootstrap(): Promise<void> {}

  protected override resolve(): ExpectationActor<never> {
    throw new Error("scripted model does not honor expectations");
  }

  async complete(req: ConnectionCompleteRequest): Promise<CompleteResult> {
    // Ambient compact and an unstubbed judge share this connection. They must
    // not take the actor's next reply.
    if (req.round.completionMode === "isolated" && (req.responseSchemaJson == null || !this.#judge.pending)) {
      const text = defaultIsolatedReply(req.responseSchemaJson);
      req.round.stampAnswer({ calls: [], text });
      req.round.succeed("settled", "", "null", { result: { text } });
      return { text };
    }
    const reply = await (req.round.completionMode === "isolated" ? this.#judge : this.#queue).take(req.signal);
    if (reply.gate != null && reply.ignoreAbort) await reply.gate;
    else if (reply.gate != null) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => reject(req.signal?.reason ?? new Error("aborted"));
        if (req.signal?.aborted) return onAbort();
        req.signal?.addEventListener("abort", onAbort, { once: true });
        void reply.gate!.then(
          () => {
            req.signal?.removeEventListener("abort", onAbort);
            resolve();
            return null;
          },
          (error: unknown) => {
            req.signal?.removeEventListener("abort", onAbort);
            reject(error);
            return null;
          },
        );
      });
    }
    if (reply.usage != null) Object.assign(req.round, reply.usage);
    req.round.finishReason = reply.finishReason ?? "";
    if (reply.fail != null) {
      req.round.failReason = reply.fail;
      req.round.fail("crash", reply.fail, "null");
      return { text: "" };
    }
    // The provider actor normalizes once, at the producer. The loop admits what is stored.
    const normalized = normalizeMessage({
      content: reply.text ?? "",
      tool_calls: (reply.calls ?? []).map(toolCallFromResponse),
      reasoning_content: reply.thought || null,
    });
    const text = normalized.content ?? "";
    const thought = normalized.reasoning_content ?? "";
    req.round.stampAnswer({
      calls: [
        ...responseCallsFromToolCalls(normalized.tool_calls).filter(
          (call) => !(reply.calls ?? []).some((raw) => raw.toolCallId === call.toolCallId && raw.dropReason !== ""),
        ),
        ...(reply.calls ?? []).filter((call) => call.dropReason !== ""),
      ],
      text,
      ...(thought !== "" ? { thought } : {}),
    });
    req.round.succeed("settled", "", "null", { result: { text } });
    return { text, ...(thought !== "" ? { thought } : {}) };
  }

  async decideChoice(req: ConnectionDecideChoiceRequest): Promise<DecideChoiceResult> {
    const patchedDecide = (this as unknown as CapabilityConnection).decide;
    if (typeof patchedDecide === "function") {
      const out = await patchedDecide.call(this, {
        model: req.model,
        state: req.state,
        images: req.images,
        questions: decideChoiceQuestion(req),
        signal: req.signal,
      });
      const result = extractDecideChoiceResult(out, req.criteria, req.model);
      if (req.round != null && !req.round.isDone) {
        const text = JSON.stringify({ choice: result.choice });
        req.round.stampAnswer({ calls: [], text });
        req.round.succeed("settled", "", "null", { result: { text } });
      }
      return result;
    }

    const prompt = buildDecideChoicePrompt(req);
    const schema = decideChoiceResponseSchema(req.criteria);
    const completed = await this.#runStructuredDecision({
      model: req.model,
      prompt,
      schema,
      systemNote: req.systemNote,
      round: req.round,
      signal: req.signal,
    });
    return parseDecideChoiceJson(completed.text, req.criteria, req.model);
  }

  async decideYesno(req: ConnectionDecideYesnoRequest): Promise<DecideYesnoResult> {
    const patchedDecide = (this as unknown as CapabilityConnection).decide;
    if (typeof patchedDecide === "function") {
      const out = await patchedDecide.call(this, {
        model: req.model,
        state: req.state,
        images: req.images,
        questions: decideYesnoQuestion(req),
        signal: req.signal,
      });
      const result = extractDecideYesnoResult(out, req.model);
      if (req.round != null && !req.round.isDone) {
        const text = JSON.stringify({ answer: result.answer });
        req.round.stampAnswer({ calls: [], text });
        req.round.succeed("settled", "", "null", { result: { text } });
      }
      return result;
    }

    const prompt = buildDecideYesnoPrompt(req);
    const schema = decideYesnoResponseSchema();
    const completed = await this.#runStructuredDecision({
      model: req.model,
      prompt,
      schema,
      systemNote: req.systemNote,
      round: req.round,
      signal: req.signal,
    });
    return parseDecideYesnoJson(completed.text, req.model);
  }

  async #runStructuredDecision(args: {
    readonly model: string;
    readonly prompt: { readonly system: string; readonly user: string };
    readonly schema: Record<string, unknown>;
    readonly systemNote?: string;
    readonly round?: CompletionExpectation;
    readonly signal?: AbortSignal;
  }): Promise<CompleteResult> {
    const responseSchemaJson = JSON.stringify(args.schema);
    if (args.round != null) {
      runInAction(() => {
        if (args.round!.promptMessages.length === 0) {
          args.round!.promptMessages.push(
            new PromptMessage({ role: "system", content: args.prompt.system }),
            new PromptMessage({ role: "user", content: args.prompt.user }),
          );
        }
        if (args.round!.responseSchema == null) {
          args.round!.responseSchema = args.schema;
        }
        if (args.round!.completionMode !== "isolated") {
          args.round!.completionMode = "isolated";
        }
      });
      const out = await this.complete({
        model: args.model,
        promptText: args.prompt.user,
        responseSchemaJson,
        systemNote: args.systemNote,
        signal: args.signal,
        round: args.round,
      });
      if (args.round.outcome != null && args.round.outcome !== "successful") {
        throw new Error(args.round.failReason?.trim() || args.round.endDetail?.trim() || "decision completion failed");
      }
      return out;
    }

    const doc = SessionDocument.create("scripted-decide-ephemeral", "/");
    try {
      const round = new CompletionExpectation({
        connectionId: this.connectionId,
        model: args.model,
        completionMode: "isolated",
        purpose: "isolated-prompt",
        promptText: asUserPrompt(args.prompt.user),
        promptMessages: [
          new PromptMessage({ role: "system", content: args.prompt.system }),
          new PromptMessage({ role: "user", content: args.prompt.user }),
        ],
        responseSchema: args.schema,
      });
      doc.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: asUserPrompt(args.prompt.user),
        doneWork: [new CompletionJob({ expectation: round })],
        queue: [],
      });
      const out = await this.complete({
        model: args.model,
        promptText: args.prompt.user,
        responseSchemaJson,
        systemNote: args.systemNote,
        signal: args.signal,
        round,
      });
      if (round.outcome != null && round.outcome !== "successful") {
        throw new Error(round.failReason?.trim() || round.endDetail?.trim() || "decision completion failed");
      }
      return out;
    } finally {
      doc.destroy();
    }
  }
}

function defaultIsolatedReply(responseSchemaJson?: string): string {
  if (responseSchemaJson == null) return "";
  try {
    const parsed = JSON.parse(responseSchemaJson) as {
      properties?: {
        choice?: { enum?: unknown[] };
        answer?: { type?: string };
      };
    };
    const enumChoices = parsed.properties?.choice?.enum;
    if (Array.isArray(enumChoices) && enumChoices.length > 0) {
      const choice = enumChoices.includes("done")
        ? "done"
        : enumChoices.includes("abstain")
          ? "abstain"
          : enumChoices.includes("deny")
            ? "deny"
            : String(enumChoices[0]);
      return JSON.stringify({ choice });
    }
    if (parsed.properties?.answer?.type === "boolean") {
      return JSON.stringify({ answer: false });
    }
  } catch {
    // Fall back to default legacy shape.
  }
  return JSON.stringify({ intent: false, awaiting_user: false });
}

/** Register `connectionId` on the kernel. Replies are delivered by `complete()`. */
export function installScriptedModel(kernel: KernelDaemon, connectionId = "c1"): ModelScript {
  const id = scriptedConnectionId(connectionId);
  const scriptId = randomUUID();
  const queue = new ReplyQueue();
  queues.set(scriptId, queue);
  const judge = new ReplyQueue();
  judges.set(scriptId, judge);
  const driver = new DriverSpec({
    name: "scripted",
    description: "scripted test model",
    importPath: "scripted",
    abilityClaim: ["completion"],
    multiplicity: "add-by-default",
  });
  const connection = new ConnectionSpec({ driver, name: id });
  connection.configuration = { scriptId };
  const root = kernel.doc.root;
  const keep = (): void => {
    if (root.drivers.scripted !== driver) root.drivers = { ...root.drivers, scripted: driver };
    if (root.connections[id] !== connection) root.connections = { ...root.connections, [id]: connection };
  };
  keep();
  const stopKeep = reaction(
    () => root.drivers.scripted !== driver || root.connections[id] !== connection,
    (missing) => {
      if (missing) keep();
    },
  );
  const priorDispose = kernel[Symbol.dispose].bind(kernel);
  kernel[Symbol.dispose] = () => {
    stopKeep();
    queues.delete(scriptId);
    judges.delete(scriptId);
    priorDispose();
  };
  const runtime = kernel.runtime;
  const load = runtime.loadDriver.bind(runtime);
  runtime.loadDriver = (spec, purpose) =>
    spec.name === "scripted" ? ScriptedCompletionConnection : load(spec, purpose);
  return {
    reply(reply) {
      queue.reply(reply);
    },
    judge(reply) {
      judge.reply(reply);
    },
  };
}

/** Install `connectionId` and remember the script on `session`. */
export function attachScriptedModel(kernel: KernelDaemon, session: object, connectionId = "c1"): ModelScript {
  const model = installScriptedModel(kernel, connectionId);
  attached.set(session, model);
  return model;
}

export function modelOf(session: object): ModelScript {
  const model = attached.get(session);
  if (model == null) throw new Error("scripted model missing");
  return model;
}

/**
 * Point the kernel's compaction at the keep-first program. Integration tests
 * that script the loop have no summarizer model to answer the shipped
 * strategy; keep-first is the deterministic stand-in. (In the product it is
 * only the failsafe.)
 */
export function useKeepFirstCompact(kernel: KernelDaemon, kernelRoot: string): void {
  const path = join(kernelRoot, "keep-first.scm");
  writeFileSync(
    path,
    "(define (compact compact-transcript full-transcript)\n  (let ((xs (transcript/cells compact-transcript)))\n    (if (null? xs) xs (list (car xs)))))\n",
  );
  kernel.adjustConfig((config) => {
    config.compact = path;
  });
}
