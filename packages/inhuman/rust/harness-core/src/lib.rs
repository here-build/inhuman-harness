//! Pure Sans-I/O control plane for session/turn lifecycle, round arbitration,
//! effect-lane conflict scheduling, declarative round projection, compaction
//! math, and the closed semantic UI slot AST.
//!
//! No I/O, no clocks, no filesystem, no async, and no `unsafe`.

pub mod lanes;
pub mod projection;
pub mod round;
pub mod session;
pub mod ui;

pub use lanes::{
    is_read_only_shell_command, lanes_overlap, plan_round_lanes, AccessKind, LaneCall, LaneDecision,
    LaneKey, LanePlanEntry, LanePlanInput, LaneScheduler, TaintRecord,
};
pub use projection::{
    compact_due, evaluate_compact, keep_floors, need_deficit, need_feasible,
    parse_context_need_args, parse_update_metadata_args, project_round_facts, slice_compact_zones,
    AmbientCompact, CompactDecision, CompactInput, CompactRejectReason, CompactZones, ContextNeed,
    ContextNeedPreserve, DeclaredFact, KeepFloors, ProjectRoundFactsInput, ResponseCallFact,
    RoundFacts, TailCompactCandidate, TurnMetadata, CONTEXT_NEED_FOCUS_MAX_CHARS,
    CONTEXT_NEED_PRESERVE_MAX, CONTEXT_NEED_TOKENS_MAX, CONTEXT_NEED_TOOL_NAME,
    DEFAULT_COMPACT_KEEP_TURNS_EXPLICIT, DEFAULT_COMPACT_KEEP_TURNS_MID_TURN,
    SESSION_DESCRIPTION_MAX_CHARS, SESSION_TITLE_MAX_CHARS, UPDATE_METADATA_TOOL_NAME,
};
pub use round::{
    classify_job_recovery, decide_round, AdvanceReason, ContinuationBudget, ContinuationCandidate,
    ContinuationCause, ContinuationKind, HaltReason, IntentAssessment, IntentStatus, IntentVerdict,
    JobRecoveryAction, JobRecoveryFacts, JobRecoveryState, JobSubject, RoundDecision,
    RoundDecisionOutcome, RoundGate, RoundGateReason, TriggerAssessment, TriggerDisposition,
    UnknownRecoveryPolicy,
};
pub use session::{
    step, AbortReason, CallbackId, CallbackObligation, CallbackState, CancelReason, Checkpoint,
    CheckpointPurpose, CommandId, CommandKind, CommandRecord, CoreCommand, CoreEvent,
    EffectOutcome, EffectRecord, Incarnation, InputDigest, IntentState, OperationId, ParkReason,
    Receipt, ReconciledEffect, RecoveryPolicy, Revision, SessionControlState, SessionError,
    SessionId, SessionLifecycle, SessionPhase, TurnEndOutcome, TurnId, TurnRecord, TurnStatus,
};
pub use ui::{
    validate_ui_node, validate_ui_slot, ApprovalDecision, SlotId, StackDirection,
    UiActionTarget, UiGap, UiNode, UiSlotPayload, UiStatus, UiTone, UiValidationError,
    MAX_UI_NODE_VARIANTS,
};
