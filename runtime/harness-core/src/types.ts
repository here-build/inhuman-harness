/**
 * TypeScript mirrors of the serde JSON contracts in `packages/inhuman/rust/harness-core`.
 *
 * Top-level structs use `camelCase`. Enum variant fields keep Rust's `snake_case`
 * field names because serde's `rename_all` on an enum renames variant tags only.
 */

// ============================================================================
// Session / turn control-plane FSM (`session.rs`)
// ============================================================================

export type SessionId = string;
export type Incarnation = string;
export type TurnId = string;
export type CommandId = string;
export type OperationId = string;
export type CallbackId = string;
export type InputDigest = string;
export type Revision = number;

export type SessionPhase = "hydrated" | "ready" | "active" | "parked" | "disposed";

export type ParkReason =
  "host_park" | "ownership_lost" | "replaced" | "destroyed" | "mutation_failed" | "command_failed" | "storage_error";

export type SessionLifecycle =
  | { phase: "hydrated" }
  | { phase: "ready" }
  | { phase: "active" }
  | { phase: "parked"; reason: ParkReason }
  | { phase: "disposed" };

export type RecoveryPolicy = "resume" | "interrupt";

export type CancelReason = "user" | "interrupt" | "rewind" | "ownership_lost";

export type AbortReason = "cancel" | "interrupt" | "rewind" | { park: ParkReason } | "disposed";

export type TurnEndOutcome =
  | { kind: "completed" }
  | { kind: "cancelled"; reason: CancelReason }
  | { kind: "failed"; message: string }
  | { kind: "interrupted"; message: string };

export type TurnStatus =
  | { kind: "running" }
  | { kind: "cancel_requested"; reason: CancelReason }
  | { kind: "settled"; outcome: TurnEndOutcome };

export interface TurnRecord {
  turnId: TurnId;
  status: TurnStatus;
  compactionHold: Revision | null;
}

export type CheckpointPurpose =
  | { kind: "flush" }
  | { kind: "compaction"; turn_id: TurnId; cancel_requested: boolean }
  | { kind: "command"; command_id: CommandId }
  | { kind: "cancel"; turn_id: TurnId; reason: CancelReason }
  | { kind: "rewind"; target_turn_id: TurnId }
  | { kind: "effect_intent"; operation_id: OperationId }
  | { kind: "effect_result"; operation_id: OperationId }
  | { kind: "callback_parent"; callback_id: CallbackId };

export interface Checkpoint {
  sessionId: SessionId;
  incarnation: Incarnation;
  fromRevision: Revision;
  revision: Revision;
  purpose: CheckpointPurpose;
}

export interface Receipt {
  sessionId: SessionId;
  incarnation: Incarnation;
  revision: Revision;
}

export type EffectOutcome =
  { kind: "success"; payload: string } | { kind: "refused"; message: string } | { kind: "unknown"; message: string };

export type IntentState =
  | { state: "pending"; intent_revision: Revision }
  | { state: "dispatched" }
  | { state: "settled"; outcome: EffectOutcome }
  | { state: "unknown_no_replay"; message: string };

export interface EffectRecord {
  operationId: OperationId;
  method: string;
  inputDigest: InputDigest;
  state: IntentState;
  intentRevision: Revision | null;
  resultRevision: Revision | null;
  turnId: TurnId | null;
}

export interface CommandRecord {
  commandId: CommandId;
  inputDigest: InputDigest;
  resultJson: string;
}

export type CallbackState =
  | { state: "open" }
  | { state: "awaiting_parent_receipt"; parent_revision: Revision }
  | { state: "parent_committed"; receipt_revision: Revision };

export interface CallbackObligation {
  callbackId: CallbackId;
  parentTurnId: TurnId;
  workerId: string;
  state: CallbackState;
}

export interface CompactionHold {
  turnId: TurnId;
  checkpointRevision: Revision;
  cancelRequested: boolean;
  cancelRevision: Revision | null;
}

export interface SessionControlState {
  sessionId: SessionId;
  incarnation: Incarnation;
  lifecycle: SessionLifecycle;
  revision: Revision;
  lastCommittedRevision: Revision;
  blockedCheckpoint: Checkpoint | null;
  compactionHold: CompactionHold | null;
  turns: Record<TurnId, TurnRecord>;
  commands: Record<CommandId, CommandRecord>;
  effects: Record<OperationId, EffectRecord>;
  callbacks: Record<CallbackId, CallbackObligation>;
}

export type CommandKind =
  | { kind: "start_turn"; turn_id: TurnId; result_json: string }
  | { kind: "admit_turn"; turn_id: TurnId; result_json: string }
  | { kind: "compact"; turn_id: TurnId; result_json: string }
  | { kind: "enqueue"; result_json: string }
  | { kind: "steer"; result_json: string };

export type ReconciledEffect =
  { kind: "committed_result"; outcome: EffectOutcome } | { kind: "committed_intent_only" } | { kind: "not_found" };

export type CoreEvent =
  | {
      type: "recover";
      incarnation: Incarnation;
      policy: RecoveryPolicy;
      interrupt_message?: string | null;
    }
  | { type: "activate"; incarnation: Incarnation }
  | {
      type: "admit_command";
      incarnation: Incarnation;
      command_id: CommandId;
      input_digest: InputDigest;
      command: CommandKind;
    }
  | {
      type: "begin_compaction_checkpoint";
      incarnation: Incarnation;
      turn_id: TurnId;
      revision?: Revision | null;
    }
  | {
      type: "request_cancel";
      incarnation: Incarnation;
      turn_id: TurnId;
      reason: CancelReason;
    }
  | {
      type: "rewind";
      incarnation: Incarnation;
      target_turn_id: TurnId;
      invalidated_turn_ids: TurnId[];
    }
  | {
      type: "record_effect_intent";
      incarnation: Incarnation;
      operation_id: OperationId;
      method: string;
      input_digest: InputDigest;
      turn_id?: TurnId | null;
    }
  | {
      type: "record_effect_outcome";
      incarnation: Incarnation;
      operation_id: OperationId;
      outcome: EffectOutcome;
    }
  | { type: "receipt_ack"; receipt: Receipt }
  | {
      type: "storage_failed_before_commit";
      incarnation: Incarnation;
      checkpoint_revision: Revision;
      reason: string;
    }
  | {
      type: "storage_ack_lost";
      incarnation: Incarnation;
      checkpoint_revision: Revision;
    }
  | {
      type: "reconcile_effect";
      incarnation: Incarnation;
      operation_id: OperationId;
      observed: ReconciledEffect;
    }
  | {
      type: "register_callback";
      incarnation: Incarnation;
      callback_id: CallbackId;
      parent_turn_id: TurnId;
      worker_id: string;
    }
  | {
      type: "callback_delivered";
      incarnation: Incarnation;
      callback_id: CallbackId;
    }
  | {
      type: "callback_cleanup_requested";
      incarnation: Incarnation;
      callback_id: CallbackId;
    }
  | {
      type: "completion_finished";
      incarnation: Incarnation;
      turn_id: TurnId;
      outcome: TurnEndOutcome;
    }
  | { type: "park"; incarnation: Incarnation; reason: ParkReason }
  | { type: "dispose"; incarnation: Incarnation };

export type SessionError =
  | { code: "incarnation_mismatch"; expected: Incarnation; got: Incarnation }
  | { code: "invalid_phase"; expected: string; got: SessionPhase }
  | { code: "ownership_revoked"; phase: SessionPhase }
  | { code: "admission_held"; blocking_revision: Revision }
  | { code: "command_id_conflict"; command_id: CommandId }
  | { code: "effect_id_conflict"; operation_id: OperationId }
  | { code: "effect_not_found"; operation_id: OperationId }
  | { code: "effect_not_dispatched"; operation_id: OperationId; state: string }
  | {
      code: "receipt_does_not_cover";
      expected_session_id: SessionId;
      expected_incarnation: Incarnation;
      expected_revision: Revision;
      got_session_id: SessionId;
      got_incarnation: Incarnation;
      got_revision: Revision;
    }
  | { code: "turn_not_found"; turn_id: TurnId }
  | { code: "turn_not_revivable"; turn_id: TurnId; status: TurnStatus }
  | { code: "callback_already_registered"; callback_id: CallbackId }
  | { code: "callback_not_found"; callback_id: CallbackId }
  | {
      code: "callback_missing_parent_receipt";
      callback_id: CallbackId;
      state: CallbackState;
    }
  | { code: "no_pending_checkpoint" }
  | {
      code: "storage_failed_before_commit";
      checkpoint_revision: Revision;
      reason: string;
    };

export type CoreCommand =
  | { type: "persist_checkpoint"; checkpoint: Checkpoint }
  | {
      type: "dispatch_effect";
      operation_id: OperationId;
      method: string;
      input_digest: InputDigest;
    }
  | {
      type: "reconcile_effect";
      operation_id: OperationId;
      method: string;
      input_digest: InputDigest;
    }
  | {
      type: "reconcile_storage";
      from_revision: Revision;
      target_revision: Revision;
    }
  | { type: "abort_interpreter"; reason: AbortReason }
  | { type: "release_admission_hold" }
  | { type: "release_callback"; callback_id: CallbackId; worker_id: string }
  | { type: "record_turn_end"; turn_id: TurnId; outcome: TurnEndOutcome }
  | { type: "idempotent_replay"; command_id: CommandId; result_json: string }
  | { type: "reject"; error: SessionError };

export interface StepSessionRequest {
  state: SessionControlState;
  event: CoreEvent;
}

export interface StepSessionResponse {
  state: SessionControlState;
  commands: CoreCommand[];
}

// ============================================================================
// Round arbitration and job recovery (`round.rs`)
// ============================================================================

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

export interface ContinuationCause {
  kind: ContinuationKind;
  sources: string[];
}

export interface ContinuationBudget {
  used: number;
  limit: number;
}

export interface ContinuationCandidate {
  cause: ContinuationCause;
  budget?: ContinuationBudget | null;
}

export type TriggerDisposition = "eligible" | "exhausted";

export interface TriggerAssessment {
  cause: ContinuationCause;
  budget?: ContinuationBudget;
  disposition: TriggerDisposition;
}

export type IntentVerdict = "continue" | "question" | "seal";

export type IntentStatus = "judged" | "disabled" | "unconfigured" | "unsupported" | "failed" | "invalid";

export interface IntentAssessment {
  verdict: IntentVerdict | null;
  status: IntentStatus;
  detail: string;
}

export type RoundGateReason =
  | "provider-failed"
  | "content-filter"
  | "length-no-answer"
  | "round-limit"
  | "no-connection"
  | "plugin-refused"
  | "continuation-unavailable";

export interface RoundGate {
  reason: RoundGateReason;
  detail: string;
}

export type AdvanceReason = "triggered";

export type HaltReason = "trigger-budget" | "awaiting-user" | "no-trigger";

export type RoundDecisionOutcome =
  | { kind: "advance"; reason: AdvanceReason }
  | { kind: "halt"; reason: HaltReason }
  | { kind: "blocked"; reason: RoundGateReason };

export type RoundDecision = RoundDecisionOutcome & {
  causes: ContinuationCause[];
  assessments: TriggerAssessment[];
  detail: string;
  intent: IntentAssessment | null;
  nextRoundId: string | null;
};

export interface DecideRoundRequest {
  candidates: ContinuationCandidate[];
  gate?: RoundGate | null;
  intent?: IntentAssessment | null;
}

export type UnknownRecoveryPolicy = "unknown-no-replay" | "resume-inner" | "resume-queued" | "unspecified";

export type JobRecoveryAction = "settled" | "dispatch" | "unknown" | "cancel" | "resume-inner";

export type JobRecoveryState = "open" | "completed" | "cancelled";

export type JobSubject =
  | { kind: "session-turn"; cancel_requested: boolean }
  | { kind: "receipted"; has_receipt: boolean; in_flight_attempt?: boolean }
  | { kind: "completion"; attempt_done: boolean }
  | { kind: "attempt"; in_flight_attempt: boolean }
  | { kind: "generic" };

export interface JobRecoveryFacts {
  subject: JobSubject;
  state: JobRecoveryState;
  orchestrated: boolean;
  unknownRecovery: UnknownRecoveryPolicy;
}

// ============================================================================
// Effect lanes (`lanes.rs`)
// ============================================================================

export type LaneKey =
  | { kind: "local_path"; value: string[] }
  | { kind: "local_root" }
  | { kind: "mcp"; value: string }
  | { kind: "plugin"; value: string };

export type AccessKind = "read" | "mutate" | "destructive";

export type LaneDecision =
  | { decision: "run"; deps: number[] }
  | {
      decision: "lane_tainted";
      tainted_by_index: number;
      tainted_by_tool: string;
      tainted_by_lane: LaneKey;
    };

export interface LaneCall {
  tool: string;
  lane: LaneKey | null;
  access: AccessKind;
}

export interface LanePlanInput {
  tool: string;
  lane: LaneKey | null;
  access: AccessKind;
  failedOrDenied?: boolean;
}

export type LanePlanEntry = {
  index: number;
} & LaneDecision;

export type LaneAcquireResult = LanePlanEntry;

// ============================================================================
// Round projection and compaction (`projection.rs`)
// ============================================================================

export interface TurnMetadata {
  title: string;
  description: string;
}

export interface ContextNeedPreserve {
  user_turns?: number;
  rounds?: number;
}

export interface ContextNeed {
  min_remaining_tokens?: number;
  preserve?: ContextNeedPreserve;
  focus?: string;
  current_phase_settled?: boolean;
}

export interface RoundFacts {
  metadata: TurnMetadata | null;
  contextNeed: ContextNeed | null;
}

export interface ResponseCallFact {
  name: string;
  argsJson: string;
  dropReason?: string;
}

export type DeclaredFact =
  { type: "metadata-updated"; title: string; description: string } | { type: "context-need"; need: ContextNeed };

export interface ProjectRoundFactsInput {
  completionFailed?: boolean;
  finishReason?: string;
  responseCalls?: ResponseCallFact[];
  declaredFacts?: DeclaredFact[];
  prior?: RoundFacts;
}

export interface KeepFloors {
  userTurns: number;
  rounds: number;
}

export interface CompactZones {
  prefixEnd: number;
  squeezeEnd: number;
  totalRounds: number;
}

export type CompactRejectReason = "empty" | "already-compacted";

export type TailCompactCandidate = "overflow";

export interface AmbientCompact {
  focus: string;
}

export interface CompactInput {
  usedTokens: number;
  limitTokens: number;
  softRatio?: number | null;
  hardRatio?: number | null;
  explicitUserRequest?: boolean;
  configFloor?: number;
  kvKeepTurns?: number;
  contextNeed?: ContextNeed | null;
  roundHasUserInput?: boolean[];
  rejectReason?: CompactRejectReason | null;
}

export interface CompactDecision {
  floors: KeepFloors;
  zones: CompactZones;
  softDue: boolean;
  hardDue: boolean;
  needDeficit: boolean;
  tailCandidate: TailCompactCandidate | null;
  ambientDecision: AmbientCompact | null;
}

// ============================================================================
// Closed semantic UI slot AST (`ui.rs`)
// ============================================================================

export type SlotId =
  | "statusline_left"
  | "statusline_right"
  | "session_header"
  | "turn_progress"
  | "composer_cover"
  | "approval_card"
  | "sidebar_panel"
  | "transcript_inline";

export type UiTone = "neutral" | "info" | "success" | "warning" | "danger" | "muted";

export type UiStatus = "pending" | "active" | "limbo" | "completed" | "dropped" | "blocked" | "exhausted" | "failed";

export type StackDirection = "vertical" | "horizontal";

export type UiGap = "none" | "tight" | "normal";

export type ApprovalDecision = "allow_once" | "allow_session" | "allow_always" | "deny";

export type UiActionTarget =
  | {
      type: "plugin_invoke";
      plugin: string;
      action: string;
      args_json?: string;
    }
  | {
      type: "approval_decide";
      approval_id: string;
      decision: ApprovalDecision;
    };

export type UiNode =
  | { type: "empty" }
  | { type: "text"; content: string; tone?: UiTone }
  | { type: "badge"; label: string; tone?: UiTone }
  | { type: "status_item"; label: string; status: UiStatus; detail?: string }
  | { type: "key_value"; key: string; value: string; tone?: UiTone }
  | {
      type: "progress";
      label: string;
      current: number;
      total?: number;
      status?: UiStatus;
    }
  | { type: "list"; items: UiNode[]; ordered?: boolean }
  | { type: "diff"; before: string; after: string; label?: string }
  | {
      type: "action";
      label: string;
      target: UiActionTarget;
      tone?: UiTone;
      disabled?: boolean;
    }
  | {
      type: "stack";
      direction: StackDirection;
      gap?: UiGap;
      children: UiNode[];
    };

export interface UiSlotPayload {
  slot: SlotId;
  node: UiNode;
  maxDepth: number;
  maxNodes: number;
}

export type UiValidationError =
  | { code: "max_depth_exceeded"; depth: number; max_depth: number }
  | { code: "max_nodes_exceeded"; nodes: number; max_nodes: number }
  | { code: "empty_action_field"; field: string }
  | { code: "invalid_action_args_json"; detail: string };

export type UiSlotValidationResult = { readonly ok: true } | { readonly ok: false; readonly error: UiValidationError };

// ============================================================================
// Shell & path policy analysis (`harness-policy`)
// ============================================================================

export type PolicyDisposition = "approve" | "ask" | "softDeny" | "hardBlock";

export type PolicyRuleSeverity = "info" | "ask" | "coarse" | "hard_block";

export interface PolicyFinding {
  rule_id: string;
  severity: PolicyRuleSeverity;
  title: string;
  description: string;
  matched?: string;
  remediation?: string;
}

export interface PolicyEvaluation {
  disposition: PolicyDisposition;
  findings: PolicyFinding[];
}

export interface ShellAnalysis {
  evaluation: PolicyEvaluation;
  is_read_only: boolean;
  peeled_units: string[];
  parse_error?: string;
}

// ============================================================================
// Streaming multi-dialect tool-call normalizer FST (`harness-wire-fst`)
// ============================================================================

export type WireDialectKind = "open_ai" | "hermes" | "qwen_xml" | "longcat";

export interface WireToolDef {
  name: string;
  parameters?: Record<string, unknown> | null;
}

export interface WireNormalizerConfig {
  dialect?: WireDialectKind | null;
  tools?: WireToolDef[];
  require_known_tool?: boolean;
  tools_in_thinking?: boolean;
  max_buffer_bytes?: number;
}

export interface NormalizedToolCall {
  id: string;
  name: string;
  arguments: string;
  dialect: WireDialectKind;
}

export type WireStreamEvent =
  | { Text: string }
  | { Reasoning: string }
  | { ToolCallStart: { id: string; name: string } }
  | { ToolCallDelta: { id: string; args_delta: string } }
  | { ToolCallComplete: NormalizedToolCall }
  | { Dropped: { len: number } };

export interface NormalizedWireMessage {
  content: string | null;
  reasoning: string | null;
  tool_calls: NormalizedToolCall[];
  dropped_bytes: number;
}
