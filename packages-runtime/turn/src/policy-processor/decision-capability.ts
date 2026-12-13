/**
 * Scheme host capability for `decide/choice` and `decide/yesno` inside policy programs.
 *
 * When `decideChoice` / `decideYesno` hooks are supplied (production `SessionOrchestrator`),
 * calls route directly through `internedDecideChoice` / `internedDecideYesno` (native decision
 * backends like Levanto Sage / local-ml, or structured-output completion models).
 * When those hooks are absent (unit tests driving `CompletionJob` via `seal`), it creates a
 * `CompletionJob` with structured-output schema and awaits its completion.
 */
import { EnvCapability, toJS, type SchemeValue } from "@here.build/arrival";
import { invariant } from "@inhuman.tools/error-with-invariant";
import { Job } from "@inhuman.tools/expectations";
import {
  CompletionExpectation,
  CompletionJob,
  ProgrammaticJob,
  PromptMessage,
  type CompletionPurpose,
} from "@inhuman.tools/harness-model/session";
import {
  buildDecideChoicePrompt,
  buildDecideYesnoPrompt,
  decideChoiceResponseSchema,
  decideYesnoResponseSchema,
  parseDecideChoiceJson,
  parseDecideYesnoJson,
  type DecideChoiceRequest,
  type DecideChoiceResult,
  type DecideYesnoRequest,
  type DecideYesnoResult,
} from "@inhuman.tools/harness-provider-sdk";
import { runInAction } from "mobx";
import { z } from "zod";

const PURPOSE_VALUES = [
  "turn",
  "policy-ask",
  "policy-soft-deny",
  "policy-bypass",
  "intent-trigger",
  "compact",
  "isolated-prompt",
] as const satisfies readonly CompletionPurpose[];

function normalizeCriteria(raw: unknown): Record<string, string> {
  const value = toJS(raw as SchemeValue);
  invariant(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "decide/choice: criteria must be a dict of option -> description",
  );
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.replace(/^'?:/, "");
    invariant(key !== "", "decide/choice: criterion key must be nonempty");
    out[key] = typeof v === "string" ? v : String(v ?? "");
  }
  invariant(Object.keys(out).length > 0, "decide/choice: criteria must have at least one option");
  return out;
}

function parsePurpose(raw: string, fallback: CompletionPurpose): CompletionPurpose {
  if (raw === "") return fallback;
  invariant(
    (PURPOSE_VALUES as readonly string[]).includes(raw),
    `decide: unknown completion purpose ${JSON.stringify(raw)}`,
  );
  return raw as CompletionPurpose;
}

export const policyDecisionCapability = EnvCapability.define("ext/policy/decision", {
  deps: [],
  configuration: {
    job: z.instanceof(Job).refine((job) => !(job instanceof ProgrammaticJob), {
      error: "decide: a program uses promptProgramCapability",
    }),
    connectionId: z
      .string({ error: "decide: connectionId is required" })
      .refine((value) => value !== "", { error: "decide: connectionId is required" }),
    completionModel: z
      .string({ error: "decide: completionModel is required" })
      .refine((value) => value !== "", { error: "decide: completionModel is required" }),
    purpose: z.enum(PURPOSE_VALUES).optional(),
    signal: z.custom<AbortSignal | undefined>().optional(),
    decideChoice: z
      .custom<((req: DecideChoiceRequest) => Promise<DecideChoiceResult>) | undefined>()
      .optional(),
    decideYesno: z
      .custom<((req: DecideYesnoRequest) => Promise<DecideYesnoResult>) | undefined>()
      .optional(),
  },
  symbols: (symbol, sz) => ({
    "decide/choice": symbol.rosetta`decide/choice: select one option key from criteria given instructions, state, and purpose`(
      {
        input: [sz.string, sz.dynamic, sz.string, sz.string],
        output: [sz.string],
        provenance: "source",
        requiresConfig: ["job"],
      },
      async function (instructions, rawCriteria, state, purposeRaw) {
        const criteria = normalizeCriteria(rawCriteria);
        const purpose = parsePurpose(purposeRaw, this.configuration.purpose ?? "policy-ask");
        const model = this.configuration.completionModel;
        const connectionId = this.configuration.connectionId;
        const prompt = buildDecideChoicePrompt({ instructions, criteria, state });
        const schema = decideChoiceResponseSchema(criteria);
        const expectation = new CompletionExpectation({
          connectionId,
          model,
          responseSchema: schema,
          completionMode: "isolated",
          purpose,
          promptMessages: [
            new PromptMessage({ role: "system", content: prompt.system }),
            new PromptMessage({ role: "user", content: prompt.user }),
          ],
        });

        const decideChoice = this.configuration.decideChoice;
        if (decideChoice !== undefined) {
          runInAction(() => {
            expectation.startedAtMs = Date.now();
          });
          const compJob = new CompletionJob({
            expectation,
            turnTail: this.configuration.job,
            orchestrationResult: true,
          });
          const pending = runInAction(() => this.configuration.job.registerJob(compJob));
          void pending.catch(() => {});
          try {
            const out = await decideChoice({
              connectionId,
              model,
              state,
              instructions,
              criteria,
              round: expectation,
              signal: this.configuration.signal,
            });
            if (!Object.hasOwn(criteria, out.choice)) {
              throw new Error(`decide/choice returned unexpected choice ${JSON.stringify(out.choice)}`);
            }
            return out.choice;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!expectation.isDone) {
              expectation.fail("crash", message, "null");
            }
            throw error;
          } finally {
            runInAction(() => {
              compJob.completed = true;
            });
          }
        }

        const raw = await runInAction(() =>
          this.configuration.job.registerJob(
            new CompletionJob({
              expectation,
              turnTail: this.configuration.job,
            }),
          ),
        );
        return parseDecideChoiceJson(JSON.stringify(raw), criteria, model).choice;
      },
    ),
    "decide/yesno": symbol.rosetta`decide/yesno: answer true or false given instructions, state, and purpose`(
      {
        input: [sz.string, sz.string, sz.string],
        output: [sz.boolean],
        provenance: "source",
        requiresConfig: ["job"],
      },
      async function (instructions, state, purposeRaw) {
        const purpose = parsePurpose(purposeRaw, this.configuration.purpose ?? "policy-ask");
        const model = this.configuration.completionModel;
        const connectionId = this.configuration.connectionId;
        const prompt = buildDecideYesnoPrompt({ instructions, state });
        const schema = decideYesnoResponseSchema();
        const expectation = new CompletionExpectation({
          connectionId,
          model,
          responseSchema: schema,
          completionMode: "isolated",
          purpose,
          promptMessages: [
            new PromptMessage({ role: "system", content: prompt.system }),
            new PromptMessage({ role: "user", content: prompt.user }),
          ],
        });

        const decideYesno = this.configuration.decideYesno;
        if (decideYesno !== undefined) {
          runInAction(() => {
            expectation.startedAtMs = Date.now();
          });
          const compJob = new CompletionJob({
            expectation,
            turnTail: this.configuration.job,
            orchestrationResult: true,
          });
          const pending = runInAction(() => this.configuration.job.registerJob(compJob));
          void pending.catch(() => {});
          try {
            const out = await decideYesno({
              connectionId,
              model,
              state,
              instructions,
              round: expectation,
              signal: this.configuration.signal,
            });
            return out.answer;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!expectation.isDone) {
              expectation.fail("crash", message, "null");
            }
            throw error;
          } finally {
            runInAction(() => {
              compJob.completed = true;
            });
          }
        }

        const raw = await runInAction(() =>
          this.configuration.job.registerJob(
            new CompletionJob({
              expectation,
              turnTail: this.configuration.job,
            }),
          ),
        );
        return parseDecideYesnoJson(JSON.stringify(raw), model).answer;
      },
    ),
  }),
});
