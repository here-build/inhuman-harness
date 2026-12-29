//! Pure Sans-I/O session and turn control-plane finite state machine.
//!
//! All transitions run through [`step`], which validates execution incarnation,
//! lifecycle phase, idempotency digests, checkpoint receipt coverage, and
//! callback parent-receipt obligations before returning commands for the host.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;

macro_rules! string_id {
    ($name:ident) => {
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl $name {
            pub fn new(value: impl Into<String>) -> Self {
                Self(value.into())
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }
    };
}

string_id!(SessionId);
string_id!(Incarnation);
string_id!(TurnId);
string_id!(CommandId);
string_id!(OperationId);
string_id!(CallbackId);
string_id!(InputDigest);

#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(transparent)]
pub struct Revision(pub u64);

impl Revision {
    pub fn next(self) -> Self {
        Self(self.0.saturating_add(1))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionPhase {
    Hydrated,
    Ready,
    Active,
    Parked,
    Disposed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParkReason {
    HostPark,
    OwnershipLost,
    Replaced,
    Destroyed,
    MutationFailed,
    CommandFailed,
    StorageError,
}

/// Lifecycle state uniting phase with its revocation reason so a parked
/// runtime always records why mutation authority ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum SessionLifecycle {
    Hydrated,
    Ready,
    Active,
    Parked { reason: ParkReason },
    Disposed,
}

impl SessionLifecycle {
    pub fn phase(self) -> SessionPhase {
        match self {
            Self::Hydrated => SessionPhase::Hydrated,
            Self::Ready => SessionPhase::Ready,
            Self::Active => SessionPhase::Active,
            Self::Parked { .. } => SessionPhase::Parked,
            Self::Disposed => SessionPhase::Disposed,
        }
    }

    pub fn owns_mutations(self) -> bool {
        !matches!(self, Self::Parked { .. } | Self::Disposed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryPolicy {
    Resume,
    Interrupt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CancelReason {
    User,
    Interrupt,
    Rewind,
    OwnershipLost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AbortReason {
    Cancel,
    Interrupt,
    Rewind,
    Park(ParkReason),
    Disposed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TurnEndOutcome {
    Completed,
    Cancelled { reason: CancelReason },
    Failed { message: String },
    Interrupted { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TurnStatus {
    Running,
    CancelRequested { reason: CancelReason },
    Settled { outcome: TurnEndOutcome },
}

impl TurnStatus {
    pub fn is_open(&self) -> bool {
        matches!(self, Self::Running | Self::CancelRequested { .. })
    }

    pub fn is_cancelled_or_settled(&self) -> bool {
        !matches!(self, Self::Running)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRecord {
    pub turn_id: TurnId,
    pub status: TurnStatus,
    pub compaction_hold: Option<Revision>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CheckpointPurpose {
    Flush,
    Compaction {
        turn_id: TurnId,
        cancel_requested: bool,
    },
    Command {
        command_id: CommandId,
    },
    Cancel {
        turn_id: TurnId,
        reason: CancelReason,
    },
    Rewind {
        target_turn_id: TurnId,
    },
    EffectIntent {
        operation_id: OperationId,
    },
    EffectResult {
        operation_id: OperationId,
    },
    CallbackParent {
        callback_id: CallbackId,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub session_id: SessionId,
    pub incarnation: Incarnation,
    pub from_revision: Revision,
    pub revision: Revision,
    pub purpose: CheckpointPurpose,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub session_id: SessionId,
    pub incarnation: Incarnation,
    pub revision: Revision,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EffectOutcome {
    Success { payload: String },
    Refused { message: String },
    Unknown { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum IntentState {
    /// Intent written locally; dispatch is illegal until receipt covers `intent_revision`.
    Pending { intent_revision: Revision },
    /// Durable intent receipt acknowledged; external effect may have fired. Never blind-replay.
    Dispatched,
    /// Effect outcome durably settled.
    Settled { outcome: EffectOutcome },
    /// Outcome unknown after dispatch or lost storage ack; requires explicit reconciliation.
    UnknownNoReplay { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectRecord {
    pub operation_id: OperationId,
    pub method: String,
    pub input_digest: InputDigest,
    pub state: IntentState,
    pub intent_revision: Option<Revision>,
    pub result_revision: Option<Revision>,
    pub turn_id: Option<TurnId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRecord {
    pub command_id: CommandId,
    pub input_digest: InputDigest,
    pub result_json: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum CallbackState {
    Open,
    AwaitingParentReceipt { parent_revision: Revision },
    ParentCommitted { receipt_revision: Revision },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallbackObligation {
    pub callback_id: CallbackId,
    pub parent_turn_id: TurnId,
    pub worker_id: String,
    pub state: CallbackState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionHold {
    pub turn_id: TurnId,
    pub checkpoint_revision: Revision,
    pub cancel_requested: bool,
    pub cancel_revision: Option<Revision>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionControlState {
    pub session_id: SessionId,
    pub incarnation: Incarnation,
    pub lifecycle: SessionLifecycle,
    pub revision: Revision,
    pub last_committed_revision: Revision,
    pub blocked_checkpoint: Option<Checkpoint>,
    pub compaction_hold: Option<CompactionHold>,
    pub turns: BTreeMap<TurnId, TurnRecord>,
    pub commands: BTreeMap<CommandId, CommandRecord>,
    pub effects: BTreeMap<OperationId, EffectRecord>,
    pub callbacks: BTreeMap<CallbackId, CallbackObligation>,
}

impl SessionControlState {
    pub fn new(session_id: SessionId, incarnation: Incarnation) -> Self {
        Self {
            session_id,
            incarnation,
            lifecycle: SessionLifecycle::Hydrated,
            revision: Revision(0),
            last_committed_revision: Revision(0),
            blocked_checkpoint: None,
            compaction_hold: None,
            turns: BTreeMap::new(),
            commands: BTreeMap::new(),
            effects: BTreeMap::new(),
            callbacks: BTreeMap::new(),
        }
    }

    pub fn phase(&self) -> SessionPhase {
        self.lifecycle.phase()
    }

    pub fn is_admission_held(&self) -> bool {
        self.blocked_checkpoint.is_some() || self.compaction_hold.is_some()
    }

    fn advance_revision(&mut self, requested: Option<Revision>) -> Revision {
        let next = match requested {
            Some(rev) if rev > self.revision => rev,
            _ => self.revision.next(),
        };
        self.revision = next;
        next
    }

    fn make_checkpoint(&self, revision: Revision, purpose: CheckpointPurpose) -> Checkpoint {
        Checkpoint {
            session_id: self.session_id.clone(),
            incarnation: self.incarnation.clone(),
            from_revision: self.last_committed_revision,
            revision,
            purpose,
        }
    }

    fn open_attempts_to_unknown(&mut self, message: &str) {
        for effect in self.effects.values_mut() {
            if matches!(effect.state, IntentState::Dispatched) {
                effect.state = IntentState::UnknownNoReplay {
                    message: message.to_owned(),
                };
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CommandKind {
    StartTurn { turn_id: TurnId, result_json: String },
    AdmitTurn { turn_id: TurnId, result_json: String },
    Compact { turn_id: TurnId, result_json: String },
    Enqueue { result_json: String },
    Steer { result_json: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReconciledEffect {
    CommittedResult { outcome: EffectOutcome },
    CommittedIntentOnly,
    NotFound,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CoreEvent {
    Recover {
        incarnation: Incarnation,
        policy: RecoveryPolicy,
        #[serde(default)]
        interrupt_message: Option<String>,
    },
    Activate {
        incarnation: Incarnation,
    },
    AdmitCommand {
        incarnation: Incarnation,
        command_id: CommandId,
        input_digest: InputDigest,
        command: CommandKind,
    },
    BeginCompactionCheckpoint {
        incarnation: Incarnation,
        turn_id: TurnId,
        #[serde(default)]
        revision: Option<Revision>,
    },
    RequestCancel {
        incarnation: Incarnation,
        turn_id: TurnId,
        reason: CancelReason,
    },
    Rewind {
        incarnation: Incarnation,
        target_turn_id: TurnId,
        invalidated_turn_ids: Vec<TurnId>,
    },
    RecordEffectIntent {
        incarnation: Incarnation,
        operation_id: OperationId,
        method: String,
        input_digest: InputDigest,
        #[serde(default)]
        turn_id: Option<TurnId>,
    },
    RecordEffectOutcome {
        incarnation: Incarnation,
        operation_id: OperationId,
        outcome: EffectOutcome,
    },
    ReceiptAck {
        receipt: Receipt,
    },
    StorageFailedBeforeCommit {
        incarnation: Incarnation,
        checkpoint_revision: Revision,
        reason: String,
    },
    StorageAckLost {
        incarnation: Incarnation,
        checkpoint_revision: Revision,
    },
    ReconcileEffect {
        incarnation: Incarnation,
        operation_id: OperationId,
        observed: ReconciledEffect,
    },
    RegisterCallback {
        incarnation: Incarnation,
        callback_id: CallbackId,
        parent_turn_id: TurnId,
        worker_id: String,
    },
    CallbackDelivered {
        incarnation: Incarnation,
        callback_id: CallbackId,
    },
    CallbackCleanupRequested {
        incarnation: Incarnation,
        callback_id: CallbackId,
    },
    CompletionFinished {
        incarnation: Incarnation,
        turn_id: TurnId,
        outcome: TurnEndOutcome,
    },
    Park {
        incarnation: Incarnation,
        reason: ParkReason,
    },
    Dispose {
        incarnation: Incarnation,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum SessionError {
    IncarnationMismatch {
        expected: Incarnation,
        got: Incarnation,
    },
    InvalidPhase {
        expected: String,
        got: SessionPhase,
    },
    OwnershipRevoked {
        phase: SessionPhase,
    },
    AdmissionHeld {
        blocking_revision: Revision,
    },
    CommandIdConflict {
        command_id: CommandId,
    },
    EffectIdConflict {
        operation_id: OperationId,
    },
    EffectNotFound {
        operation_id: OperationId,
    },
    EffectNotDispatched {
        operation_id: OperationId,
        state: String,
    },
    ReceiptDoesNotCover {
        expected_session_id: SessionId,
        expected_incarnation: Incarnation,
        expected_revision: Revision,
        got_session_id: SessionId,
        got_incarnation: Incarnation,
        got_revision: Revision,
    },
    TurnNotFound {
        turn_id: TurnId,
    },
    TurnNotRevivable {
        turn_id: TurnId,
        status: TurnStatus,
    },
    CallbackAlreadyRegistered {
        callback_id: CallbackId,
    },
    CallbackNotFound {
        callback_id: CallbackId,
    },
    CallbackMissingParentReceipt {
        callback_id: CallbackId,
        state: CallbackState,
    },
    NoPendingCheckpoint,
    StorageFailedBeforeCommit {
        checkpoint_revision: Revision,
        reason: String,
    },
}

impl fmt::Display for SessionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::IncarnationMismatch { expected, got } => {
                write!(f, "incarnation mismatch: expected {expected}, got {got}")
            }
            Self::InvalidPhase { expected, got } => {
                write!(f, "invalid session phase: expected {expected}, got {got:?}")
            }
            Self::OwnershipRevoked { phase } => {
                write!(f, "session ownership revoked in phase {phase:?}")
            }
            Self::AdmissionHeld { blocking_revision } => {
                write!(f, "admission held pending revision {}", blocking_revision.0)
            }
            Self::CommandIdConflict { command_id } => {
                write!(f, "command id '{command_id}' already used for different input")
            }
            Self::EffectIdConflict { operation_id } => {
                write!(f, "effect operation id '{operation_id}' already used for different input")
            }
            Self::EffectNotFound { operation_id } => {
                write!(f, "effect operation '{operation_id}' not found")
            }
            Self::EffectNotDispatched { operation_id, state } => {
                write!(f, "effect '{operation_id}' is in state '{state}', not dispatched")
            }
            Self::ReceiptDoesNotCover { expected_revision, got_revision, .. } => {
                write!(
                    f,
                    "receipt revision {} does not cover checkpoint revision {}",
                    got_revision.0, expected_revision.0
                )
            }
            Self::TurnNotFound { turn_id } => write!(f, "turn '{turn_id}' not found"),
            Self::TurnNotRevivable { turn_id, .. } => {
                write!(f, "turn '{turn_id}' cannot be revived after cancellation or settlement")
            }
            Self::CallbackAlreadyRegistered { callback_id } => {
                write!(f, "callback '{callback_id}' already registered")
            }
            Self::CallbackNotFound { callback_id } => {
                write!(f, "callback '{callback_id}' not found")
            }
            Self::CallbackMissingParentReceipt { callback_id, .. } => {
                write!(f, "callback '{callback_id}' cannot be cleared without covering parent receipt")
            }
            Self::NoPendingCheckpoint => f.write_str("no pending checkpoint awaiting receipt"),
            Self::StorageFailedBeforeCommit { checkpoint_revision, reason } => {
                write!(f, "storage failed before committing revision {}: {reason}", checkpoint_revision.0)
            }
        }
    }
}

impl std::error::Error for SessionError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CoreCommand {
    PersistCheckpoint {
        checkpoint: Checkpoint,
    },
    DispatchEffect {
        operation_id: OperationId,
        method: String,
        input_digest: InputDigest,
    },
    ReconcileEffect {
        operation_id: OperationId,
        method: String,
        input_digest: InputDigest,
    },
    ReconcileStorage {
        from_revision: Revision,
        target_revision: Revision,
    },
    AbortInterpreter {
        reason: AbortReason,
    },
    ReleaseAdmissionHold,
    ReleaseCallback {
        callback_id: CallbackId,
        worker_id: String,
    },
    RecordTurnEnd {
        turn_id: TurnId,
        outcome: TurnEndOutcome,
    },
    IdempotentReplay {
        command_id: CommandId,
        result_json: String,
    },
    Reject {
        error: SessionError,
    },
}

fn check_owned(state: &SessionControlState, incarnation: &Incarnation) -> Result<(), SessionError> {
    if &state.incarnation != incarnation {
        return Err(SessionError::IncarnationMismatch {
            expected: state.incarnation.clone(),
            got: incarnation.clone(),
        });
    }
    if !state.lifecycle.owns_mutations() {
        return Err(SessionError::OwnershipRevoked {
            phase: state.phase(),
        });
    }
    Ok(())
}

fn check_active(state: &SessionControlState, incarnation: &Incarnation) -> Result<(), SessionError> {
    check_owned(state, incarnation)?;
    if state.phase() != SessionPhase::Active {
        return Err(SessionError::InvalidPhase {
            expected: "active".to_owned(),
            got: state.phase(),
        });
    }
    Ok(())
}

fn reject(error: SessionError) -> Vec<CoreCommand> {
    vec![CoreCommand::Reject { error }]
}

fn park_state(state: &mut SessionControlState, reason: ParkReason) -> Vec<CoreCommand> {
    if matches!(state.lifecycle, SessionLifecycle::Disposed | SessionLifecycle::Parked { .. }) {
        return Vec::new();
    }
    if reason == ParkReason::OwnershipLost {
        state.open_attempts_to_unknown("ownership lost while attempt was open");
    }
    state.lifecycle = SessionLifecycle::Parked { reason };
    vec![CoreCommand::AbortInterpreter { reason: AbortReason::Park(reason) }]
}

/// Pure transition function for the session/turn control plane.
pub fn step(mut state: SessionControlState, event: CoreEvent) -> (SessionControlState, Vec<CoreCommand>) {
    let cmds = 'step: {
        let state = &mut state;
        match event {
        CoreEvent::Recover { incarnation, policy, interrupt_message } => {
            if let Err(err) = check_owned(state, &incarnation) {
                break 'step reject(err);
            }
            if state.phase() != SessionPhase::Hydrated {
                break 'step Vec::new();
            }
            let mut cmds = Vec::new();
            match policy {
                RecoveryPolicy::Resume => {
                    state.open_attempts_to_unknown("interrupted by restart; execution outcome unknown");
                }
                RecoveryPolicy::Interrupt => {
                    let message = interrupt_message
                        .unwrap_or_else(|| "interrupted by restart".to_owned());
                    for turn in state.turns.values_mut() {
                        if turn.status.is_open() {
                            turn.status = TurnStatus::Settled {
                                outcome: TurnEndOutcome::Interrupted { message: message.clone() },
                            };
                            cmds.push(CoreCommand::RecordTurnEnd {
                                turn_id: turn.turn_id.clone(),
                                outcome: TurnEndOutcome::Interrupted { message: message.clone() },
                            });
                        }
                    }
                    state.open_attempts_to_unknown(&message);
                }
            }
            state.lifecycle = SessionLifecycle::Ready;
            cmds
        }

        CoreEvent::Activate { incarnation } => {
            if let Err(err) = check_owned(state, &incarnation) {
                break 'step reject(err);
            }
            match state.phase() {
                SessionPhase::Ready | SessionPhase::Active => {
                    state.lifecycle = SessionLifecycle::Active;
                    Vec::new()
                }
                other => reject(SessionError::InvalidPhase {
                    expected: "ready".to_owned(),
                    got: other,
                }),
            }
        }

        CoreEvent::AdmitCommand { incarnation, command_id, input_digest, command } => {
            if let Err(err) = check_active(state, &incarnation) {
                break 'step reject(err);
            }
            if let Some(existing) = state.commands.get(&command_id) {
                if existing.input_digest != input_digest {
                    break 'step reject(SessionError::CommandIdConflict { command_id });
                }
                let replay = existing.result_json.clone();
                if let Some(blocked) = state.blocked_checkpoint.clone() {
                    break 'step vec![
                        CoreCommand::PersistCheckpoint { checkpoint: blocked },
                        CoreCommand::IdempotentReplay { command_id, result_json: replay },
                    ];
                }
                break 'step vec![CoreCommand::IdempotentReplay { command_id, result_json: replay }];
            }
            if let Some(blocked) = &state.blocked_checkpoint {
                break 'step reject(SessionError::AdmissionHeld { blocking_revision: blocked.revision });
            }
            if let Some(hold) = &state.compaction_hold {
                let blocking = hold.cancel_revision.unwrap_or(hold.checkpoint_revision);
                break 'step reject(SessionError::AdmissionHeld { blocking_revision: blocking });
            }

            let rev = state.advance_revision(None);
            let result_json = match command {
                CommandKind::StartTurn { turn_id, result_json }
                | CommandKind::AdmitTurn { turn_id, result_json } => {
                    state.turns.entry(turn_id.clone()).or_insert(TurnRecord {
                        turn_id,
                        status: TurnStatus::Running,
                        compaction_hold: None,
                    });
                    result_json
                }
                CommandKind::Compact { turn_id, result_json } => {
                    state.turns.entry(turn_id.clone()).or_insert(TurnRecord {
                        turn_id: turn_id.clone(),
                        status: TurnStatus::Running,
                        compaction_hold: Some(rev),
                    });
                    if let Some(turn) = state.turns.get_mut(&turn_id) {
                        turn.compaction_hold = Some(rev);
                    }
                    state.compaction_hold = Some(CompactionHold {
                        turn_id,
                        checkpoint_revision: rev,
                        cancel_requested: false,
                        cancel_revision: None,
                    });
                    result_json
                }
                CommandKind::Enqueue { result_json } | CommandKind::Steer { result_json } => {
                    result_json
                }
            };
            state.commands.insert(
                command_id.clone(),
                CommandRecord {
                    command_id: command_id.clone(),
                    input_digest,
                    result_json,
                },
            );
            let checkpoint = state.make_checkpoint(rev, CheckpointPurpose::Command { command_id });
            state.blocked_checkpoint = Some(checkpoint.clone());
            vec![CoreCommand::PersistCheckpoint { checkpoint }]
        }

        CoreEvent::BeginCompactionCheckpoint { incarnation, turn_id, revision } => {
            if let Err(err) = check_active(state, &incarnation) {
                break 'step reject(err);
            }
            if let Some(turn) = state.turns.get(&turn_id) {
                if !turn.status.is_open() {
                    break 'step reject(SessionError::TurnNotRevivable {
                        turn_id,
                        status: turn.status.clone(),
                    });
                }
            }
            let rev = state.advance_revision(revision);
            let cancel_requested = state
                .turns
                .get(&turn_id)
                .map(|t| matches!(t.status, TurnStatus::CancelRequested { .. }))
                .unwrap_or(false);
            let turn = state.turns.entry(turn_id.clone()).or_insert_with(|| TurnRecord {
                turn_id: turn_id.clone(),
                status: TurnStatus::Running,
                compaction_hold: Some(rev),
            });
            turn.compaction_hold = Some(rev);
            state.compaction_hold = Some(CompactionHold {
                turn_id: turn_id.clone(),
                checkpoint_revision: rev,
                cancel_requested,
                cancel_revision: if cancel_requested { Some(rev) } else { None },
            });
            let checkpoint = state.make_checkpoint(
                rev,
                CheckpointPurpose::Compaction { turn_id, cancel_requested },
            );
            state.blocked_checkpoint = Some(checkpoint.clone());
            vec![CoreCommand::PersistCheckpoint { checkpoint }]
        }

        CoreEvent::RequestCancel { incarnation, turn_id, reason } => {
            if let Err(err) = check_owned(state, &incarnation) {
                break 'step reject(err);
            }
            // Completion ownership loss must park and preserve open attempts for recovery,
            // never record a caller cancellation.
            if reason == CancelReason::OwnershipLost {
                break 'step park_state(state, ParkReason::OwnershipLost);
            }
            if state.phase() != SessionPhase::Active {
                break 'step reject(SessionError::InvalidPhase {
                    expected: "active".to_owned(),
                    got: state.phase(),
                });
            }
            let rev = state.advance_revision(None);
            let turn = state.turns.entry(turn_id.clone()).or_insert_with(|| TurnRecord {
                turn_id: turn_id.clone(),
                status: TurnStatus::Running,
                compaction_hold: None,
            });
            if matches!(turn.status, TurnStatus::Running) {
                turn.status = TurnStatus::CancelRequested { reason };
            }
            // Preserve any pending compaction checkpoint while advancing the durable target
            // so queued prompts cannot enter between compaction checkpoints during cancel.
            let mut cmds = vec![CoreCommand::AbortInterpreter {
                reason: match reason {
                    CancelReason::Interrupt => AbortReason::Interrupt,
                    CancelReason::Rewind => AbortReason::Rewind,
                    CancelReason::User | CancelReason::OwnershipLost => AbortReason::Cancel,
                },
            }];
            if let Some(hold) = state.compaction_hold.as_mut() {
                hold.cancel_requested = true;
                hold.cancel_revision = Some(rev);
                if let Some(turn_ref) = state.turns.get_mut(&turn_id) {
                    turn_ref.compaction_hold = Some(rev);
                }
                let checkpoint = state.make_checkpoint(
                    rev,
                    CheckpointPurpose::Compaction {
                        turn_id,
                        cancel_requested: true,
                    },
                );
                state.blocked_checkpoint = Some(checkpoint.clone());
                cmds.push(CoreCommand::PersistCheckpoint { checkpoint });
            } else {
                let checkpoint = state.make_checkpoint(rev, CheckpointPurpose::Cancel { turn_id, reason });
                state.blocked_checkpoint = Some(checkpoint.clone());
                cmds.push(CoreCommand::PersistCheckpoint { checkpoint });
            }
            cmds
        }

        CoreEvent::Rewind { incarnation, target_turn_id, invalidated_turn_ids } => {
            if let Err(err) = check_active(state, &incarnation) {
                break 'step reject(err);
            }
            let rev = state.advance_revision(None);
            for tid in invalidated_turn_ids {
                if let Some(turn) = state.turns.get_mut(&tid) {
                    turn.status = TurnStatus::Settled {
                        outcome: TurnEndOutcome::Cancelled { reason: CancelReason::Rewind },
                    };
                    turn.compaction_hold = None;
                }
                for effect in state.effects.values_mut() {
                    if effect.turn_id.as_ref() == Some(&tid)
                        && matches!(effect.state, IntentState::Dispatched)
                    {
                        effect.state = IntentState::UnknownNoReplay {
                            message: "turn rewound while effect was dispatched".to_owned(),
                        };
                    }
                }
            }
            if let Some(hold) = &state.compaction_hold {
                if !state
                    .turns
                    .get(&hold.turn_id)
                    .map(|t| t.status.is_open())
                    .unwrap_or(false)
                {
                    state.compaction_hold = None;
                }
            }
            let checkpoint = state.make_checkpoint(rev, CheckpointPurpose::Rewind { target_turn_id });
            state.blocked_checkpoint = Some(checkpoint.clone());
            vec![
                CoreCommand::AbortInterpreter { reason: AbortReason::Rewind },
                CoreCommand::PersistCheckpoint { checkpoint },
            ]
        }

        CoreEvent::RecordEffectIntent {
            incarnation,
            operation_id,
            method,
            input_digest,
            turn_id,
        } => {
            if let Err(err) = check_active(state, &incarnation) {
                break 'step reject(err);
            }
            if let Some(existing) = state.effects.get(&operation_id) {
                if existing.method != method || existing.input_digest != input_digest {
                    break 'step reject(SessionError::EffectIdConflict { operation_id });
                }
                break 'step match &existing.state {
                    IntentState::Pending { intent_revision } => {
                        let cp = state.make_checkpoint(
                            *intent_revision,
                            CheckpointPurpose::EffectIntent { operation_id },
                        );
                        vec![CoreCommand::PersistCheckpoint { checkpoint: cp }]
                    }
                    IntentState::Settled { .. } => Vec::new(),
                    IntentState::Dispatched | IntentState::UnknownNoReplay { .. } => vec![
                        CoreCommand::ReconcileEffect {
                            operation_id,
                            method: existing.method.clone(),
                            input_digest: existing.input_digest.clone(),
                        },
                    ],
                };
            }
            if let Some(tid) = &turn_id {
                if let Some(turn) = state.turns.get(tid) {
                    if turn.status.is_cancelled_or_settled() {
                        break 'step reject(SessionError::TurnNotRevivable {
                            turn_id: tid.clone(),
                            status: turn.status.clone(),
                        });
                    }
                }
            }
            if let Some(blocked) = &state.blocked_checkpoint {
                break 'step reject(SessionError::AdmissionHeld { blocking_revision: blocked.revision });
            }
            let rev = state.advance_revision(None);
            state.effects.insert(
                operation_id.clone(),
                EffectRecord {
                    operation_id: operation_id.clone(),
                    method,
                    input_digest,
                    state: IntentState::Pending { intent_revision: rev },
                    intent_revision: Some(rev),
                    result_revision: None,
                    turn_id,
                },
            );
            let checkpoint = state.make_checkpoint(rev, CheckpointPurpose::EffectIntent { operation_id });
            state.blocked_checkpoint = Some(checkpoint.clone());
            vec![CoreCommand::PersistCheckpoint { checkpoint }]
        }

        CoreEvent::RecordEffectOutcome { incarnation, operation_id, outcome } => {
            if let Err(err) = check_active(state, &incarnation) {
                break 'step reject(err);
            }
            let Some(existing) = state.effects.get(&operation_id) else {
                break 'step reject(SessionError::EffectNotFound { operation_id });
            };
            // Recheck cancellation before committing an effect result.
            if let Some(tid) = &existing.turn_id {
                if let Some(turn) = state.turns.get(tid) {
                    if turn.status.is_cancelled_or_settled() {
                        break 'step reject(SessionError::TurnNotRevivable {
                            turn_id: tid.clone(),
                            status: turn.status.clone(),
                        });
                    }
                }
            }
            match &existing.state {
                IntentState::Dispatched | IntentState::UnknownNoReplay { .. } => {}
                IntentState::Settled { .. } => break 'step Vec::new(),
                IntentState::Pending { .. } => {
                    break 'step reject(SessionError::EffectNotDispatched {
                        operation_id,
                        state: "pending".to_owned(),
                    });
                }
            }
            let rev = state.advance_revision(None);
            if let Some(effect) = state.effects.get_mut(&operation_id) {
                effect.state = IntentState::Settled { outcome };
                effect.result_revision = Some(rev);
            }
            let checkpoint = state.make_checkpoint(rev, CheckpointPurpose::EffectResult { operation_id });
            state.blocked_checkpoint = Some(checkpoint.clone());
            vec![CoreCommand::PersistCheckpoint { checkpoint }]
        }

        CoreEvent::ReceiptAck { receipt } => {
            if receipt.incarnation != state.incarnation {
                break 'step reject(SessionError::IncarnationMismatch {
                    expected: state.incarnation.clone(),
                    got: receipt.incarnation,
                });
            }
            let Some(checkpoint) = state.blocked_checkpoint.clone() else {
                if receipt.session_id == state.session_id && receipt.revision >= state.last_committed_revision {
                    state.last_committed_revision = state.last_committed_revision.max(receipt.revision);
                    break 'step Vec::new();
                }
                break 'step reject(SessionError::NoPendingCheckpoint);
            };
            if !(receipt.session_id == checkpoint.session_id
                && receipt.incarnation == checkpoint.incarnation
                && receipt.revision >= checkpoint.revision)
            {
                break 'step reject(SessionError::ReceiptDoesNotCover {
                    expected_session_id: checkpoint.session_id,
                    expected_incarnation: checkpoint.incarnation,
                    expected_revision: checkpoint.revision,
                    got_session_id: receipt.session_id,
                    got_incarnation: receipt.incarnation,
                    got_revision: receipt.revision,
                });
            }
            state.last_committed_revision = state.last_committed_revision.max(receipt.revision);
            let mut cmds = Vec::new();

            match &checkpoint.purpose {
                CheckpointPurpose::EffectIntent { operation_id } => {
                    if let Some(effect) = state.effects.get_mut(operation_id) {
                        if matches!(effect.state, IntentState::Pending { .. }) {
                            effect.state = IntentState::Dispatched;
                            if state.lifecycle.owns_mutations() {
                                cmds.push(CoreCommand::DispatchEffect {
                                    operation_id: effect.operation_id.clone(),
                                    method: effect.method.clone(),
                                    input_digest: effect.input_digest.clone(),
                                });
                            }
                        }
                    }
                }
                CheckpointPurpose::CallbackParent { callback_id } => {
                    if let Some(cb) = state.callbacks.get_mut(callback_id) {
                        if let CallbackState::AwaitingParentReceipt { parent_revision } = cb.state {
                            if receipt.revision >= parent_revision {
                                cb.state = CallbackState::ParentCommitted {
                                    receipt_revision: receipt.revision,
                                };
                            }
                        }
                    }
                }
                CheckpointPurpose::Cancel { turn_id, reason } => {
                    if let Some(turn) = state.turns.get_mut(turn_id) {
                        if matches!(turn.status, TurnStatus::CancelRequested { .. }) {
                            let end = TurnEndOutcome::Cancelled { reason: *reason };
                            turn.status = TurnStatus::Settled { outcome: end.clone() };
                            cmds.push(CoreCommand::RecordTurnEnd {
                                turn_id: turn_id.clone(),
                                outcome: end,
                            });
                        }
                    }
                }
                CheckpointPurpose::Compaction { turn_id, cancel_requested } => {
                    if *cancel_requested {
                        if let Some(turn) = state.turns.get_mut(turn_id) {
                            if let TurnStatus::CancelRequested { reason } = turn.status {
                                let end = TurnEndOutcome::Cancelled { reason };
                                turn.status = TurnStatus::Settled { outcome: end.clone() };
                                cmds.push(CoreCommand::RecordTurnEnd {
                                    turn_id: turn_id.clone(),
                                    outcome: end,
                                });
                            }
                        }
                    }
                }
                CheckpointPurpose::Flush
                | CheckpointPurpose::Command { .. }
                | CheckpointPurpose::Rewind { .. }
                | CheckpointPurpose::EffectResult { .. } => {}
            }

            // Any callback waiting on a parent revision covered by this receipt promotes now.
            for cb in state.callbacks.values_mut() {
                if let CallbackState::AwaitingParentReceipt { parent_revision } = cb.state {
                    if receipt.revision >= parent_revision {
                        cb.state = CallbackState::ParentCommitted {
                            receipt_revision: receipt.revision,
                        };
                    }
                }
            }

            // Check whether a newer un-receipted cancellation still holds compaction.
            let mut still_held = false;
            if let Some(hold) = &state.compaction_hold {
                let target = hold.cancel_revision.unwrap_or(hold.checkpoint_revision);
                if receipt.revision < target {
                    still_held = true;
                    let next_cp = state.make_checkpoint(
                        target,
                        CheckpointPurpose::Compaction {
                            turn_id: hold.turn_id.clone(),
                            cancel_requested: hold.cancel_requested,
                        },
                    );
                    state.blocked_checkpoint = Some(next_cp.clone());
                    cmds.push(CoreCommand::PersistCheckpoint { checkpoint: next_cp });
                } else {
                    if let Some(turn) = state.turns.get_mut(&hold.turn_id) {
                        turn.compaction_hold = None;
                    }
                    state.compaction_hold = None;
                }
            }

            if !still_held {
                if state.revision > receipt.revision {
                    let next_cp = state.make_checkpoint(state.revision, CheckpointPurpose::Flush);
                    state.blocked_checkpoint = Some(next_cp.clone());
                    cmds.push(CoreCommand::PersistCheckpoint { checkpoint: next_cp });
                } else {
                    state.blocked_checkpoint = None;
                    cmds.push(CoreCommand::ReleaseAdmissionHold);
                }
            }
            cmds
        }

        CoreEvent::StorageFailedBeforeCommit { incarnation, checkpoint_revision, reason } => {
            if let Err(err) = check_owned(state, &incarnation) {
                break 'step reject(err);
            }
            // Keep blocked checkpoint and all callback/effect obligations intact.
            let mut cmds = vec![CoreCommand::Reject {
                error: SessionError::StorageFailedBeforeCommit { checkpoint_revision, reason },
            }];
            if let Some(cp) = state.blocked_checkpoint.clone() {
                cmds.push(CoreCommand::PersistCheckpoint { checkpoint: cp });
            }
            cmds
        }

        CoreEvent::StorageAckLost { incarnation, checkpoint_revision } => {
            if let Err(err) = check_owned(state, &incarnation) {
                break 'step reject(err);
            }
            // Lost ack means the write may already exist in storage; reconcile rather
            // than assuming failure or replaying dispatched effects.
            let from_revision = state.last_committed_revision;
            let mut cmds = vec![CoreCommand::ReconcileStorage {
                from_revision,
                target_revision: checkpoint_revision,
            }];
            if let Some(cp) = &state.blocked_checkpoint {
                if let CheckpointPurpose::EffectIntent { operation_id } = &cp.purpose {
                    if let Some(effect) = state.effects.get_mut(operation_id) {
                        if matches!(effect.state, IntentState::Pending { .. }) {
                            effect.state = IntentState::UnknownNoReplay {
                                message: "storage acknowledgement lost on intent commit".to_owned(),
                            };
                            cmds.push(CoreCommand::ReconcileEffect {
                                operation_id: effect.operation_id.clone(),
                                method: effect.method.clone(),
                                input_digest: effect.input_digest.clone(),
                            });
                        }
                    }
                }
            }
            cmds
        }

        CoreEvent::ReconcileEffect { incarnation, operation_id, observed } => {
            if let Err(err) = check_owned(state, &incarnation) {
                break 'step reject(err);
            }
            let Some(existing) = state.effects.get(&operation_id) else {
                break 'step reject(SessionError::EffectNotFound { operation_id });
            };
            // Never overwrite an already-settled result with a later retry observation.
            if matches!(existing.state, IntentState::Settled { .. }) {
                break 'step Vec::new();
            }
            match observed {
                ReconciledEffect::CommittedResult { outcome } => {
                    let rev = state.advance_revision(None);
                    if let Some(effect) = state.effects.get_mut(&operation_id) {
                        effect.state = IntentState::Settled { outcome };
                        effect.result_revision = Some(rev);
                    }
                    let cp = state.make_checkpoint(rev, CheckpointPurpose::EffectResult { operation_id });
                    state.blocked_checkpoint = Some(cp.clone());
                    vec![CoreCommand::PersistCheckpoint { checkpoint: cp }]
                }
                ReconciledEffect::CommittedIntentOnly => {
                    if let Some(effect) = state.effects.get_mut(&operation_id) {
                        effect.state = IntentState::UnknownNoReplay {
                            message: "intent committed with unknown external outcome; no replay".to_owned(),
                        };
                    }
                    Vec::new()
                }
                ReconciledEffect::NotFound => {
                    let cp_opt = state.effects.get(&operation_id).and_then(|effect| {
                        effect.intent_revision.map(|intent_revision| {
                            state.make_checkpoint(
                                intent_revision,
                                CheckpointPurpose::EffectIntent { operation_id: operation_id.clone() },
                            )
                        })
                    });
                    if let Some(cp) = cp_opt {
                        if let Some(effect) = state.effects.get_mut(&operation_id) {
                            effect.state = IntentState::Pending {
                                intent_revision: cp.revision,
                            };
                        }
                        state.blocked_checkpoint = Some(cp.clone());
                        vec![CoreCommand::PersistCheckpoint { checkpoint: cp }]
                    } else {
                        Vec::new()
                    }
                }
            }
        }

        CoreEvent::RegisterCallback { incarnation, callback_id, parent_turn_id, worker_id } => {
            if let Err(err) = check_active(state, &incarnation) {
                break 'step reject(err);
            }
            if state.callbacks.contains_key(&callback_id) {
                break 'step reject(SessionError::CallbackAlreadyRegistered { callback_id });
            }
            state.callbacks.insert(
                callback_id.clone(),
                CallbackObligation {
                    callback_id,
                    parent_turn_id,
                    worker_id,
                    state: CallbackState::Open,
                },
            );
            Vec::new()
        }

        CoreEvent::CallbackDelivered { incarnation, callback_id } => {
            if let Err(err) = check_active(state, &incarnation) {
                break 'step reject(err);
            }
            let Some(cb) = state.callbacks.get(&callback_id) else {
                break 'step reject(SessionError::CallbackNotFound { callback_id });
            };
            if matches!(cb.state, CallbackState::ParentCommitted { .. }) {
                break 'step Vec::new();
            }
            let parent_turn_id = cb.parent_turn_id.clone();
            let rev = state.advance_revision(None);
            if let Some(cb_mut) = state.callbacks.get_mut(&callback_id) {
                cb_mut.state = CallbackState::AwaitingParentReceipt { parent_revision: rev };
            }
            let checkpoint = state.make_checkpoint(rev, CheckpointPurpose::CallbackParent { callback_id });
            state.blocked_checkpoint = Some(checkpoint.clone());
            let mut cmds = vec![CoreCommand::PersistCheckpoint { checkpoint }];
            if let Some(turn) = state.turns.get(&parent_turn_id) {
                if turn.status.is_cancelled_or_settled() {
                    // Record obligation persistence without reviving the cancelled parent turn.
                    cmds.push(CoreCommand::Reject {
                        error: SessionError::TurnNotRevivable {
                            turn_id: parent_turn_id,
                            status: turn.status.clone(),
                        },
                    });
                }
            }
            cmds
        }

        CoreEvent::CallbackCleanupRequested { incarnation, callback_id } => {
            if let Err(err) = check_owned(state, &incarnation) {
                break 'step reject(err);
            }
            let Some(cb) = state.callbacks.get(&callback_id) else {
                break 'step reject(SessionError::CallbackNotFound { callback_id });
            };
            if !matches!(cb.state, CallbackState::ParentCommitted { .. }) {
                break 'step reject(SessionError::CallbackMissingParentReceipt {
                    callback_id,
                    state: cb.state.clone(),
                });
            }
            let worker_id = cb.worker_id.clone();
            state.callbacks.remove(&callback_id);
            vec![CoreCommand::ReleaseCallback { callback_id, worker_id }]
        }

        CoreEvent::CompletionFinished { incarnation, turn_id, outcome } => {
            if let Err(err) = check_active(state, &incarnation) {
                break 'step reject(err);
            }
            if matches!(
                outcome,
                TurnEndOutcome::Cancelled {
                    reason: CancelReason::OwnershipLost
                }
            ) {
                break 'step park_state(state, ParkReason::OwnershipLost);
            }
            let Some(turn) = state.turns.get(&turn_id) else {
                break 'step reject(SessionError::TurnNotFound { turn_id });
            };
            if !matches!(turn.status, TurnStatus::Running) {
                break 'step reject(SessionError::TurnNotRevivable {
                    turn_id,
                    status: turn.status.clone(),
                });
            }
            let rev = state.advance_revision(None);
            if let Some(turn_mut) = state.turns.get_mut(&turn_id) {
                turn_mut.status = TurnStatus::Settled { outcome: outcome.clone() };
            }
            let cp = state.make_checkpoint(rev, CheckpointPurpose::Flush);
            state.blocked_checkpoint = Some(cp.clone());
            vec![
                CoreCommand::RecordTurnEnd { turn_id, outcome },
                CoreCommand::PersistCheckpoint { checkpoint: cp },
            ]
        }

        CoreEvent::Park { incarnation, reason } => {
            if let Err(err) = check_owned(state, &incarnation) {
                break 'step reject(err);
            }
            park_state(state, reason)
        }

        CoreEvent::Dispose { incarnation } => {
            if state.incarnation != incarnation {
                break 'step reject(SessionError::IncarnationMismatch {
                    expected: state.incarnation.clone(),
                    got: incarnation,
                });
            }
            if state.lifecycle == SessionLifecycle::Disposed {
                break 'step Vec::new();
            }
            state.lifecycle = SessionLifecycle::Disposed;
            vec![CoreCommand::AbortInterpreter { reason: AbortReason::Disposed }]
        }
    }
    };
    (state, cmds)
}
