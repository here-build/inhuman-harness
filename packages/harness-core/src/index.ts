import { requireHarnessCoreWasmSync } from "./loader.js";
import type {
  CompactDecision,
  CompactInput,
  CoreEvent,
  DecideRoundRequest,
  JobRecoveryAction,
  JobRecoveryFacts,
  LanePlanEntry,
  LanePlanInput,
  ProjectRoundFactsInput,
  RoundDecision,
  RoundFacts,
  SessionControlState,
  StepSessionRequest,
  StepSessionResponse,
  UiSlotPayload,
  UiSlotValidationResult,
  UiValidationError,
} from "./types.js";

export { isHarnessCoreWasmReady } from "./loader.js";

export { initHarnessCoreWasmSync } from "./loader.js";

export { initHarnessCoreWasm } from "./loader.js";

export type { HarnessCoreWasmApi, InitInput, SyncInitInput } from "./loader.js";

export type * from "./types.js";

type WasmOk<T> = { ok: true; value: T };
type WasmErr<E> = { ok: false; error: E };
type WasmEnvelope<T, E = string> = WasmOk<T> | WasmErr<E>;

function unwrapEnvelope<T>(fnName: string, raw: string): T {
  const parsed = JSON.parse(raw) as WasmEnvelope<T, string>;
  if (!parsed.ok) {
    throw new Error(`harness-core ${fnName} failed: ${parsed.error}`);
  }
  return parsed.value;
}

/** Step the pure session/turn control-plane FSM by one event. */
export function stepSession(state: SessionControlState, event: CoreEvent): StepSessionResponse {
  const wasm = requireHarnessCoreWasmSync();
  const request: StepSessionRequest = { state, event };
  return unwrapEnvelope<StepSessionResponse>("step_session", wasm.step_session(JSON.stringify(request)));
}

/** Arbitrate round continuation candidates, optional gate, and optional intent assessment. */
export function decideRound(request: DecideRoundRequest): RoundDecision {
  const wasm = requireHarnessCoreWasmSync();
  return unwrapEnvelope<RoundDecision>("decide_round", wasm.decide_round(JSON.stringify(request)));
}

/** Exhaustively classify recovery action for a persisted job without `instanceof` dispatch. */
export function classifyJobRecovery(facts: JobRecoveryFacts): JobRecoveryAction {
  const wasm = requireHarnessCoreWasmSync();
  return unwrapEnvelope<JobRecoveryAction>("classify_job_recovery", wasm.classify_job_recovery(JSON.stringify(facts)));
}

/** Compute dependency edges and mutation-only lane taint decisions for a round's tool calls. */
export function planRoundLanes(calls: readonly LanePlanInput[]): LanePlanEntry[] {
  const wasm = requireHarnessCoreWasmSync();
  return unwrapEnvelope<LanePlanEntry[]>("plan_round_lanes", wasm.plan_round_lanes(JSON.stringify(calls)));
}

/** Project declarative `update_metadata` and `context_need` facts from a completion. */
export function projectRoundFacts(input: ProjectRoundFactsInput): RoundFacts {
  const wasm = requireHarnessCoreWasmSync();
  return unwrapEnvelope<RoundFacts>("project_round_facts", wasm.project_round_facts(JSON.stringify(input)));
}

/** Evaluate compaction thresholds, zone slicing, overflow candidacy, and ambient `context_need`. */
export function evaluateCompact(input: CompactInput): CompactDecision {
  const wasm = requireHarnessCoreWasmSync();
  return unwrapEnvelope<CompactDecision>("evaluate_compact", wasm.evaluate_compact(JSON.stringify(input)));
}

/** Validate structural depth, node budget, and action targets of a closed semantic UI slot payload. */
export function validateUiSlot(payload: UiSlotPayload): UiSlotValidationResult {
  const wasm = requireHarnessCoreWasmSync();
  const parsed = JSON.parse(wasm.validate_ui_slot(JSON.stringify(payload))) as WasmEnvelope<
    { valid: true },
    UiValidationError | string
  >;
  if (parsed.ok) {
    return { ok: true };
  }
  if (typeof parsed.error === "string") {
    throw new TypeError(`harness-core validate_ui_slot failed: ${parsed.error}`);
  }
  return { ok: false, error: parsed.error };
}
