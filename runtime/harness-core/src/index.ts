import { requireHarnessCoreWasmSync } from "./loader.js";
import type {
  CompactDecision,
  CompactInput,
  CoreCommand,
  CoreEvent,
  DecideRoundRequest,
  JobRecoveryAction,
  JobRecoveryFacts,
  LaneAcquireResult,
  LaneCall,
  LanePlanEntry,
  LanePlanInput,
  NormalizedWireMessage,
  PolicyDisposition,
  ProjectRoundFactsInput,
  Revision,
  RoundDecision,
  RoundFacts,
  SessionControlState,
  SessionPhase,
  ShellAnalysis,
  StepSessionRequest,
  StepSessionResponse,
  TurnId,
  UiSlotPayload,
  UiSlotValidationResult,
  UiValidationError,
  WireNormalizerConfig,
  WireStreamEvent,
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

/** Conservative POSIX read-only check for `/bin/sh` commands. */
export function isReadOnlyShellCommand(command: string): boolean {
  const wasm = requireHarnessCoreWasmSync();
  return wasm.is_read_only_shell_command(command);
}

/** Stateful Rust/WASM session control-plane FSM handle. */
export interface WasmSessionEngine {
  step(event: CoreEvent): CoreCommand[];
  phase(): SessionPhase;
  revision(): Revision;
  isAdmissionHeld(): boolean;
  hasTurn(turnId: TurnId): boolean;
  snapshot(): SessionControlState;
  free(): void;
}

/** Create a stateful Rust/WASM session control-plane FSM handle held in linear memory. */
export function createSessionEngine(initialState: SessionControlState): WasmSessionEngine {
  const wasm = requireHarnessCoreWasmSync();
  const handle = new wasm.SessionEngine(JSON.stringify(initialState));
  return {
    step(event) {
      return unwrapEnvelope<CoreCommand[]>("SessionEngine.step_json", handle.step_json(JSON.stringify(event)));
    },
    phase() {
      return handle.phase() as SessionPhase;
    },
    revision() {
      return handle.revision();
    },
    isAdmissionHeld() {
      return handle.is_admission_held();
    },
    hasTurn(turnId) {
      return handle.has_turn(turnId);
    },
    snapshot() {
      return unwrapEnvelope<SessionControlState>("SessionEngine.snapshot_json", handle.snapshot_json());
    },
    free() {
      handle.free();
    },
  };
}

/** Stateful Rust/WASM effect-lane scheduler handle. */
export interface WasmLaneScheduler {
  acquire(call: LaneCall): LaneAcquireResult;
  recordOutcome(index: number, failed: boolean): void;
  isTainted(call: LaneCall): boolean;
  free(): void;
}

/** Create a stateful Rust/WASM effect-lane scheduler handle held in linear memory. */
export function createLaneScheduler(): WasmLaneScheduler {
  const wasm = requireHarnessCoreWasmSync();
  const handle = new wasm.LaneSchedulerHandle();
  return {
    acquire(call) {
      return unwrapEnvelope<LaneAcquireResult>(
        "LaneSchedulerHandle.acquire_json",
        handle.acquire_json(JSON.stringify(call)),
      );
    },
    recordOutcome(index, failed) {
      handle.record_outcome(index, failed);
    },
    isTainted(call) {
      return handle.is_tainted_json(JSON.stringify(call));
    },
    free() {
      handle.free();
    },
  };
}

/** Pure Sans-I/O MIT-licensed shell command disassembler and attack-shape analyzer. */
export function analyzeShellCommand(command: string): ShellAnalysis {
  const wasm = requireHarnessCoreWasmSync();
  return unwrapEnvelope<ShellAnalysis>("analyze_shell_command_json", wasm.analyze_shell_command_json(command));
}

/** Pure Sans-I/O sensitive path & lexical brace/glob expansion policy floor check. */
export function checkPathAccess(path: string, write: boolean): PolicyDisposition {
  const wasm = requireHarnessCoreWasmSync();
  return unwrapEnvelope<PolicyDisposition>("check_path_access_json", wasm.check_path_access_json(path, write));
}

/** Stateful Rust/WASM streaming multi-dialect tool-call normalizer FST handle. */
export interface WasmWireStreamNormalizer {
  ingestChunk(delta: string): WireStreamEvent[];
  finish(finishReason?: string | null): WireStreamEvent[];
  free(): void;
}

/** Create a stateful Rust/WASM streaming tool-call normalizer FST handle held in linear memory. */
export function createWireStreamNormalizer(config: WireNormalizerConfig = {}): WasmWireStreamNormalizer {
  const wasm = requireHarnessCoreWasmSync();
  const handle = new wasm.WireStreamNormalizer(JSON.stringify(config));
  return {
    ingestChunk(delta) {
      return unwrapEnvelope<WireStreamEvent[]>(
        "WireStreamNormalizer.ingest_chunk_json",
        handle.ingest_chunk_json(delta),
      );
    },
    finish(finishReason) {
      return unwrapEnvelope<WireStreamEvent[]>(
        "WireStreamNormalizer.finish_json",
        handle.finish_json(finishReason ?? undefined),
      );
    },
    free() {
      handle.free();
    },
  };
}

/** Batch-normalize a complete wire message using the exact same FST as `createWireStreamNormalizer`. */
export function normalizeWireMessage(
  content: string,
  config: WireNormalizerConfig = {},
  finishReason?: string | null,
): NormalizedWireMessage {
  const wasm = requireHarnessCoreWasmSync();
  return unwrapEnvelope<NormalizedWireMessage>(
    "normalize_wire_message_json",
    wasm.normalize_wire_message_json(content, JSON.stringify(config), finishReason ?? undefined),
  );
}
