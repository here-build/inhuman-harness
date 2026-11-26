import { WorkContainer } from "@inhuman.tools/expectations";
import { model, state } from "@inhuman.tools/model";
import { computed } from "mobx";
import { z } from "zod";

import type { IntentAssessment, RoundDecision } from "./round-decision.js";
import { deepFreeze } from "../../json-record.js";
import type { CompletionJob } from "../jobs/CompletionJob.js";

export type RoundContextNote = { readonly id: string; readonly text: string; readonly mode: "ambient" | "activating" };

const roundContextNoteSchema = z.object({
  id: z.string(),
  text: z.string(),
  mode: z.enum(["ambient", "activating"]),
});
const roundContextNoteListSchema = z.array(roundContextNoteSchema);

const continuationKindSchema = z.enum([
  "input",
  "observation",
  "call-repair",
  "length-repair",
  "thought-repair",
  "auxiliary-repair",
  "callback",
  "intent",
  "plugin",
  "user",
  "recovery",
]);

const continuationCauseSchema = z.object({
  kind: continuationKindSchema,
  sources: z.array(z.string()),
});

const triggerBudgetSchema = z.object({
  used: z.number(),
  limit: z.number(),
});

const triggerAssessmentSchema = z.object({
  cause: continuationCauseSchema,
  budget: triggerBudgetSchema.optional(),
  disposition: z.enum(["eligible", "exhausted"]),
});

const intentAssessmentSchema: z.ZodType<IntentAssessment> = z.object({
  verdict: z.enum(["continue", "question", "seal"]).nullable(),
  status: z.enum(["judged", "disabled", "unconfigured", "unsupported", "failed", "invalid"]),
  detail: z.string(),
});

const roundGateReasonSchema = z.enum([
  "provider-failed",
  "content-filter",
  "length-no-answer",
  "round-limit",
  "no-connection",
  "plugin-refused",
  "continuation-unavailable",
]);

const roundDecisionCommon = {
  causes: z.array(continuationCauseSchema),
  assessments: z.array(triggerAssessmentSchema),
  detail: z.string(),
  intent: intentAssessmentSchema.nullable(),
  nextRoundId: z.string().nullable(),
};

const roundDecisionSchema = z.discriminatedUnion("kind", [
  z.object({ ...roundDecisionCommon, kind: z.literal("advance"), reason: z.literal("triggered") }),
  z.object({
    ...roundDecisionCommon,
    kind: z.literal("halt"),
    reason: z.enum(["trigger-budget", "awaiting-user", "no-trigger"]),
  }),
  z.object({ ...roundDecisionCommon, kind: z.literal("blocked"), reason: roundGateReasonSchema }),
]);

function safeParseJson<T>(raw: string, schema: z.ZodType<T>): T | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = schema.safeParse(parsed);
  return result.success ? result.data : null;
}

@model("harness:session:react")
export class ReACTChunk extends WorkContainer {
  /** A durable settlement boundary, not permission to invoke the model. Ref, never owner. */
  @state.ref accessor source: CompletionJob | null = null;
  /** Ref committed with turn admission; UUID is read only after materialization. */
  @state.ref accessor successor: CompletionJob | null = null;
  @state private accessor decisionJson: string | null = null;
  @state private accessor intentJson: string | null = null;
  @state private accessor notesJson: string = "[]";
  /** Context that authorized/enriched this boundary survives a new runtime's empty NoteLog. */
  @computed get contextNotes(): readonly RoundContextNote[] {
    return deepFreeze(safeParseJson(this.notesJson, roundContextNoteListSchema) ?? []);
  }
  set contextNotes(value: readonly RoundContextNote[]) {
    this.notesJson = JSON.stringify(value);
  }
  @computed get decision(): RoundDecision | null {
    if (this.decisionJson == null) return null;
    const parsed = safeParseJson(this.decisionJson, roundDecisionSchema);
    if (parsed == null) return null;
    const decision: RoundDecision = parsed;
    return deepFreeze(this.successor == null ? decision : { ...decision, nextRoundId: this.successor.uuid });
  }
  set decision(value: RoundDecision | null) {
    this.decisionJson = value == null ? null : JSON.stringify(value);
  }
  @computed get intentAssessment(): IntentAssessment | null {
    if (this.intentJson == null) return null;
    const parsed = safeParseJson(this.intentJson, intentAssessmentSchema);
    return parsed == null ? null : deepFreeze(parsed);
  }
  set intentAssessment(value: IntentAssessment | null) {
    this.intentJson = value == null ? null : JSON.stringify(value);
  }
  /** Round hooks are entered at most once per wrap; a parked boundary remains resumable. */
  @state accessor roundClosed: boolean = false;
  /** Admission can wait without granting another invocation or losing its causes. */
  @state accessor waitingFor: "" | "inbound" | "round-hook" = "";
  get work(): WorkContainer[] {
    return [];
  }

  /**
   * Legacy tape compatibility. New boundaries use source + decision.
   */
  @state accessor openPage: boolean = false;
  /** A conditional continuation resolved without opening another model round. */
  @state accessor skipped: boolean = false;

  /**
   * Text-only intern nudge. Not OPEN PAGE. Reducer keeps this round and
   * stamps the intern system note.
   */
  @state accessor intentContinue: boolean = false;

  /**
   * The previous round stopped on the provider's output limit. This round
   * continues it; the stop reason is a fact on that completion.
   */
  @state accessor truncated: boolean = false;

  constructor(
    props?:
      | {
          readonly source?: CompletionJob | null;
          readonly decisionJson?: string | null;
          readonly openPage?: boolean;
          readonly intentContinue?: boolean;
          readonly truncated?: boolean;
          readonly skipped?: boolean;
        }
      | symbol,
  ) {
    super(props);
  }
}
