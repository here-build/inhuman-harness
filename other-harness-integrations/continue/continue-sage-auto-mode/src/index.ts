import { sageDecideCapability, type DecideComplete } from "@inhuman.tools/env-capability-decision-sage";
import { judgeWith, type ProgramSource } from "@inhuman.tools/policy-continue";

export { evaluateCall, evaluateCallWithReason } from "@inhuman.tools/policy-continue";
export type {
  Call,
  EvaluateOptions,
  Outcome,
  Judge,
  JudgeDocument,
  ProgramSource,
  Verdict,
} from "@inhuman.tools/policy-continue";

export function sageJudge(apiKey: string, source?: ProgramSource, complete?: DecideComplete) {
  return judgeWith(sageDecideCapability, { apiKey, ...(complete === undefined ? {} : { complete }) }, source);
}
