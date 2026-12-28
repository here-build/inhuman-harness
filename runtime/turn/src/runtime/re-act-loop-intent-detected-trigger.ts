/**
 * Text-only continuation intern (A). Isolated classification, judge wire,
 * one shot. Returns a typed assessment, including unavailability; it never
 * authorizes a model invocation itself. The round boundary owns arbitration.
 */
import {
  clipSpeech,
  INTERN_SYSTEM,
  INTENT_TRIGGER_QUESTIONS,
  intentChoiceVote,
  LENGTH_CONTINUE_NOTE as CORE_LENGTH_NOTE,
  parseTextOnlyContinueVote,
  RE_ACT_LOOP_INTENT_DETECTED_TRIGGER_NOTE as CORE_RE_ACT_NOTE,
  RE_ACT_LOOP_INTENT_DETECTED_TRIGGER_RESPONSE_SCHEMA,
  RE_ACT_LOOP_INTENT_DETECTED_TRIGGER_TIMEOUT_MS,
  THOUGHT_CONTINUE_NOTE as CORE_THOUGHT_NOTE,
  verdictOf,
} from "@inhuman.tools/tool-call-normalize/continuation";
import { prompt } from "@inhuman.tools/harness-commons";
import {
  CompletionExpectation,
  type IntentAssessment,
  CompletionJob,
  flattenOverviewLine,
  GLANCE_ASK_LINE_MAX_CHARS,
  isJsonSchemaUnsupported,
  SessionTurn,
} from "@inhuman.tools/harness-model/session";
import {
  buildDecideChoicePrompt,
  decideChoiceResponseSchema,
  type CompleteRequest,
  type CompleteResult,
  type ConnectionDecisionRequest,
  type DecideChoiceRequest,
  type DecideChoiceResult,
  type DecisionResult,
} from "../provider-sdk/index.js";
import { splitThink } from "@inhuman.tools/tool-call-normalize";

import type { PromptMessageFactory } from "./ports.js";
import { promptMessageOf } from "./prompt-message-of.js";

export const RE_ACT_LOOP_INTENT_DETECTED_TRIGGER_NOTE = prompt.system`${CORE_RE_ACT_NOTE}`;

export const THOUGHT_CONTINUE_NOTE = prompt.system`${CORE_THOUGHT_NOTE}`;

export const LENGTH_CONTINUE_NOTE = prompt.system`${CORE_LENGTH_NOTE}`;

export type InternJudgeWire = {
  readonly connection: string;
  readonly model: string;
  readonly key: string;
};

export function internJudgeWire(
  kvs: Readonly<Record<string, string>>,
  fallback: Readonly<Record<string, string>>,
  configuredModel: (connectionId: string) => string,
): InternJudgeWire | null {
  const connection = (
    kvs.decisionConnection ||
    fallback.decisionConnection ||
    kvs.judgeConnection ||
    fallback.judgeConnection ||
    ""
  ).trim();
  const named = (kvs.decisionModel || fallback.decisionModel || kvs.judgeModel || fallback.judgeModel || "").trim();
  const configured = connection !== "" ? configuredModel(connection).trim() : "";
  const model = (named || configured).trim();
  if (connection === "" || model === "") return null;
  return { connection, model, key: `${connection}\n${model}` };
}

export function questionLineFromSpeech(text: string): string {
  const line = flattenOverviewLine(splitThink(text).content, GLANCE_ASK_LINE_MAX_CHARS);
  return line === "" ? "has a question" : line;
}

/**
 * A thinking channel with no spoken answer. The round has not finished.
 * Visible CoT, a think-tag that is the whole message, encrypted reasoning,
 * billed reasoning tokens, or a stamped thought kind (redacted / empty
 * thinking part) are the same event: thought without an answer.
 */
export function thoughtWithoutAnswer(completion: CompletionExpectation): boolean {
  const split = splitThink(completion.responseText);
  if (split.content.trim() !== "") return false;
  if (`${completion.responseThought}\n${split.reasoning}`.trim() !== "") return true;
  if (completion.responseReasoningEncrypted.trim() !== "") return true;
  if ((completion.reasoningTokens ?? 0) > 0) return true;
  return completion.responseThoughtKind != null;
}

export type ReActLoopIntentDetectedTriggerComplete = (req: CompleteRequest) => Promise<CompleteResult>;

/** Adapt a native choice to the same persisted vote that a structured completion produces. */
export async function completeIntentDecision(
  req: CompleteRequest,
  decide: (request: ConnectionDecisionRequest) => Promise<DecisionResult>,
  maxChars?: number,
): Promise<CompleteResult> {
  const speech = req.promptText ?? req.round.userPrompt;
  req.signal?.throwIfAborted();
  const result = await decide({
    model: req.model,
    state: clipSpeech(speech, maxChars),
    questions: INTENT_TRIGGER_QUESTIONS,
    signal: req.signal,
  });
  req.signal?.throwIfAborted();
  const answer = result.answers?.["intent-trigger"];
  const vote = answer?.type === "choice" ? intentChoiceVote(answer.choice, answer.confidence) : null;
  if (vote === null) throw new Error("response schema: invalid intent-trigger choice");
  const text = JSON.stringify(vote);
  req.round.stampAnswer({ calls: [], text });
  req.round.succeed("settled", "", "null", { result: { text } });
  return { text };
}

export type ReActLoopIntentDetectedTriggerDecideChoice = (
  req: DecideChoiceRequest,
) => Promise<DecideChoiceResult>;

export async function assessTextOnlyContinueIntern(opts: {
  readonly speech: string;
  readonly wire: InternJudgeWire;
  readonly haltKeys: Set<string>;
  readonly home: SessionTurn;
  readonly complete?: ReActLoopIntentDetectedTriggerComplete;
  readonly decideChoice?: ReActLoopIntentDetectedTriggerDecideChoice;
  readonly signal: AbortSignal;
  readonly message?: PromptMessageFactory;
}): Promise<IntentAssessment> {
  if (opts.haltKeys.has(opts.wire.key))
    return { verdict: null, status: "unsupported", detail: "Continuation judge does not support structured output." };
  const speech = clipSpeech(splitThink(opts.speech).content);
  const question = INTENT_TRIGGER_QUESTIONS["intent-trigger"];
  if (question.type !== "choice") {
    throw new Error("intent-trigger question must be choice");
  }
  const useDecideChoice = opts.decideChoice !== undefined;
  const choicePrompt = useDecideChoice
    ? buildDecideChoicePrompt({
        instructions: question.instructions,
        criteria: question.criteria,
        state: speech,
        systemNote: INTERN_SYSTEM,
      })
    : undefined;
  const intern = new CompletionExpectation({
    connectionId: opts.wire.connection,
    model: opts.wire.model,
    completionMode: "isolated",
    purpose: "intent-trigger",
    reasoningEffort: "none",
    promptMessages: choicePrompt
      ? [
          (opts.message ?? promptMessageOf)("system", choicePrompt.system),
          (opts.message ?? promptMessageOf)("user", choicePrompt.user),
        ]
      : [
          (opts.message ?? promptMessageOf)("system", INTERN_SYSTEM),
          (opts.message ?? promptMessageOf)("user", speech),
        ],
    responseSchema: useDecideChoice
      ? decideChoiceResponseSchema(question.criteria)
      : RE_ACT_LOOP_INTENT_DETECTED_TRIGGER_RESPONSE_SCHEMA,
  });
  const job = new CompletionJob({ expectation: intern });
  opts.home.pushChild(job);
  const internAbort = AbortSignal.any([
    opts.signal,
    AbortSignal.timeout(RE_ACT_LOOP_INTENT_DETECTED_TRIGGER_TIMEOUT_MS),
  ]);
  let stopWaiting = (): void => {};
  let choiceResult: DecideChoiceResult | undefined;
  try {
    internAbort.throwIfAborted();
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => reject(internAbort.reason ?? new Error("Continuation judge aborted."));
      stopWaiting = () => internAbort.removeEventListener("abort", onAbort);
      if (internAbort.aborted) onAbort();
      else internAbort.addEventListener("abort", onAbort, { once: true });
    });
    if (opts.decideChoice !== undefined) {
      choiceResult = await Promise.race([
        opts.decideChoice({
          connectionId: opts.wire.connection,
          model: opts.wire.model,
          state: speech,
          instructions: question.instructions,
          criteria: question.criteria,
          systemNote: INTERN_SYSTEM,
          round: intern,
          signal: internAbort,
        }),
        aborted,
      ]);
    } else if (opts.complete !== undefined) {
      await Promise.race([
        opts.complete({
          connectionId: opts.wire.connection,
          model: opts.wire.model,
          promptText: speech,
          responseSchemaJson: intern.responseSchema == null ? undefined : JSON.stringify(intern.responseSchema),
          round: intern,
          signal: internAbort,
        }),
        aborted,
      ]);
    } else {
      throw new Error("assessTextOnlyContinueIntern requires decideChoice or complete");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isJsonSchemaUnsupported(message)) opts.haltKeys.add(opts.wire.key);
    if (intern.outcome == null) {
      intern.failReason = message;
      intern.fail("crash", message, "null");
    }
    return {
      verdict: null,
      status: isJsonSchemaUnsupported(message)
        ? "unsupported"
        : message.includes("response schema") || message.includes("decideChoice returned")
          ? "invalid"
          : "failed",
      detail: message,
    };
  } finally {
    stopWaiting();
    job.completed = true;
  }
  if (choiceResult !== undefined) {
    if (intern.outcome !== "successful" && intern.outcome != null) {
      const detail = intern.failReason?.trim() || intern.endDetail?.trim() || "Continuation judge failed.";
      if (isJsonSchemaUnsupported(detail)) opts.haltKeys.add(opts.wire.key);
      return {
        verdict: null,
        status: isJsonSchemaUnsupported(detail)
          ? "unsupported"
          : detail.includes("response schema")
            ? "invalid"
            : "failed",
        detail,
      };
    }
    const vote = intentChoiceVote(choiceResult.choice, choiceResult.confidence ?? 1);
    if (vote == null) return { verdict: null, status: "invalid", detail: "Continuation judge returned an invalid vote." };
    return { verdict: verdictOf(vote), status: "judged", detail: "" };
  }
  if (intern.outcome !== "successful") {
    const detail = intern.failReason?.trim() || intern.endDetail?.trim() || "Continuation judge failed.";
    if (isJsonSchemaUnsupported(detail)) opts.haltKeys.add(opts.wire.key);
    return {
      verdict: null,
      status: isJsonSchemaUnsupported(detail)
        ? "unsupported"
        : detail.includes("response schema")
          ? "invalid"
          : "failed",
      detail,
    };
  }
  const vote = parseTextOnlyContinueVote(intern.responseText);
  if (vote == null) return { verdict: null, status: "invalid", detail: "Continuation judge returned an invalid vote." };
  return { verdict: verdictOf(vote), status: "judged", detail: "" };
}
