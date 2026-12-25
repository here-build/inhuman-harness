import { decideRound as coreDecideRound } from "@inhuman.tools/harness-core";

/** Model invocation is opt-in. Facts request a round; gates can prevent it. */
export type ContinuationKind =
  | "input"
  | "observation"
  | "call-repair"
  | "length-repair"
  | "thought-repair"
  | "auxiliary-repair"
  | "callback"
  | "intent"
  | "plugin"
  | "user"
  | "recovery";

export type ContinuationCause = {
  readonly kind: ContinuationKind;
  readonly sources: readonly string[];
};

export type ContinuationCandidate = {
  readonly cause: ContinuationCause;
  /** Attempts already admitted since progress, and the allowance in force. */
  readonly budget?: { readonly used: number; readonly limit: number };
};

export type TriggerAssessment = ContinuationCandidate & {
  readonly disposition: "eligible" | "exhausted";
};

export type IntentAssessment = {
  readonly verdict: "continue" | "question" | "seal" | null;
  readonly status: "judged" | "disabled" | "unconfigured" | "unsupported" | "failed" | "invalid";
  readonly detail: string;
};

export type RoundGate = {
  readonly reason:
    | "provider-failed"
    | "content-filter"
    | "length-no-answer"
    | "round-limit"
    | "no-connection"
    | "plugin-refused"
    | "continuation-unavailable";
  readonly detail: string;
};

export type RoundDecision = {
  readonly causes: readonly ContinuationCause[];
  readonly assessments: readonly TriggerAssessment[];
  readonly detail: string;
  readonly intent: IntentAssessment | null;
  readonly nextRoundId: string | null;
} & (
  | { readonly kind: "advance"; readonly reason: "triggered" }
  | { readonly kind: "halt"; readonly reason: "trigger-budget" | "awaiting-user" | "no-trigger" }
  | { readonly kind: "blocked"; readonly reason: RoundGate["reason"] }
);

/** Pure, order-independent arbitration. A negative detector never vetoes another trigger. */
export function decideRound(
  candidates: readonly ContinuationCandidate[],
  gate: RoundGate | null = null,
  intent: IntentAssessment | null = null,
): RoundDecision {
  return coreDecideRound({
    candidates: candidates.map((candidate) => ({
      cause: { kind: candidate.cause.kind, sources: [...candidate.cause.sources] },
      ...(candidate.budget == null
        ? {}
        : { budget: { used: candidate.budget.used, limit: candidate.budget.limit } }),
    })),
    gate,
    intent,
  });
}
