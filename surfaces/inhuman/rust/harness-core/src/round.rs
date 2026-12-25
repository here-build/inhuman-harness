//! Pure, order-independent round continuation arbitration and exhaustive job
//! recovery classification.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ContinuationKind {
    Input,
    Observation,
    CallRepair,
    LengthRepair,
    ThoughtRepair,
    AuxiliaryRepair,
    Callback,
    Intent,
    Plugin,
    User,
    Recovery,
}

impl ContinuationKind {
    fn label(self) -> &'static str {
        match self {
            Self::Input => "new input",
            Self::Observation => "failed tool observations",
            Self::CallRepair => "incomplete tool calls",
            Self::LengthRepair => "the output limit",
            Self::ThoughtRepair => "reasoning without an answer",
            Self::AuxiliaryRepair => "auxiliary-only responses",
            Self::Callback => "an unanswered agent request",
            Self::Intent => "unfulfilled promised work",
            Self::Plugin => "plugin requests",
            Self::User => "user requests",
            Self::Recovery => "recovery",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinuationCause {
    pub kind: ContinuationKind,
    pub sources: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinuationBudget {
    pub used: u64,
    pub limit: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinuationCandidate {
    pub cause: ContinuationCause,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<ContinuationBudget>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TriggerDisposition {
    Eligible,
    Exhausted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerAssessment {
    pub cause: ContinuationCause,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<ContinuationBudget>,
    pub disposition: TriggerDisposition,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum IntentVerdict {
    Continue,
    Question,
    Seal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum IntentStatus {
    Judged,
    Disabled,
    Unconfigured,
    Unsupported,
    Failed,
    Invalid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntentAssessment {
    pub verdict: Option<IntentVerdict>,
    pub status: IntentStatus,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RoundGateReason {
    ProviderFailed,
    ContentFilter,
    LengthNoAnswer,
    RoundLimit,
    NoConnection,
    PluginRefused,
    ContinuationUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundGate {
    pub reason: RoundGateReason,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AdvanceReason {
    Triggered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HaltReason {
    TriggerBudget,
    AwaitingUser,
    NoTrigger,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum RoundDecisionOutcome {
    Advance { reason: AdvanceReason },
    Halt { reason: HaltReason },
    Blocked { reason: RoundGateReason },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundDecision {
    #[serde(flatten)]
    pub outcome: RoundDecisionOutcome,
    pub causes: Vec<ContinuationCause>,
    pub assessments: Vec<TriggerAssessment>,
    pub detail: String,
    pub intent: Option<IntentAssessment>,
    pub next_round_id: Option<String>,
}

/// Pure, order-independent round arbitration matching `decideRound` in TypeScript.
/// A negative intent verdict never vetoes an eligible continuation trigger.
pub fn decide_round(
    candidates: &[ContinuationCandidate],
    gate: Option<RoundGate>,
    intent: Option<IntentAssessment>,
) -> RoundDecision {
    let mut assessments = Vec::with_capacity(candidates.len());
    let mut causes = Vec::new();
    let mut exhausted_labels = Vec::new();

    for candidate in candidates {
        let exhausted = candidate
            .budget
            .is_some_and(|budget| budget.used >= budget.limit);
        let disposition = if exhausted {
            exhausted_labels.push(candidate.cause.kind.label());
            TriggerDisposition::Exhausted
        } else {
            causes.push(candidate.cause.clone());
            TriggerDisposition::Eligible
        };
        assessments.push(TriggerAssessment {
            cause: candidate.cause.clone(),
            budget: candidate.budget,
            disposition,
        });
    }

    if let Some(gate) = gate {
        return RoundDecision {
            outcome: RoundDecisionOutcome::Blocked { reason: gate.reason },
            causes,
            assessments,
            detail: gate.detail,
            intent,
            next_round_id: None,
        };
    }

    if !causes.is_empty() {
        return RoundDecision {
            outcome: RoundDecisionOutcome::Advance {
                reason: AdvanceReason::Triggered,
            },
            causes,
            assessments,
            detail: String::new(),
            intent,
            next_round_id: None,
        };
    }

    if !exhausted_labels.is_empty() {
        let joined = exhausted_labels.join(", ");
        return RoundDecision {
            outcome: RoundDecisionOutcome::Halt {
                reason: HaltReason::TriggerBudget,
            },
            causes,
            assessments,
            detail: format!(
                "Stopped: continuation budget exhausted for {joined}. Send another message to continue."
            ),
            intent,
            next_round_id: None,
        };
    }

    let awaiting_user = intent
        .as_ref()
        .is_some_and(|item| item.verdict == Some(IntentVerdict::Question));
    let detail = intent
        .as_ref()
        .map(|item| item.detail.clone())
        .unwrap_or_default();

    RoundDecision {
        outcome: RoundDecisionOutcome::Halt {
            reason: if awaiting_user {
                HaltReason::AwaitingUser
            } else {
                HaltReason::NoTrigger
            },
        },
        causes,
        assessments,
        detail,
        intent,
        next_round_id: None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum UnknownRecoveryPolicy {
    UnknownNoReplay,
    ResumeInner,
    ResumeQueued,
    Unspecified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum JobRecoveryAction {
    Settled,
    Dispatch,
    Unknown,
    Cancel,
    ResumeInner,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum JobRecoveryState {
    Open,
    Completed,
    Cancelled,
}

/// Discriminated job shape replacing `instanceof` checks in `classifyJobRecovery`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum JobSubject {
    SessionTurn {
        cancel_requested: bool,
    },
    Receipted {
        has_receipt: bool,
        #[serde(default)]
        in_flight_attempt: bool,
    },
    Completion {
        attempt_done: bool,
    },
    Attempt {
        in_flight_attempt: bool,
    },
    Generic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRecoveryFacts {
    pub subject: JobSubject,
    pub state: JobRecoveryState,
    pub orchestrated: bool,
    pub unknown_recovery: UnknownRecoveryPolicy,
}

impl JobRecoveryFacts {
    fn has_settlement(self) -> bool {
        if self.state == JobRecoveryState::Completed {
            return true;
        }
        match self.subject {
            JobSubject::Receipted { has_receipt, .. } => has_receipt,
            JobSubject::Completion { attempt_done } => attempt_done,
            JobSubject::SessionTurn { .. } | JobSubject::Attempt { .. } | JobSubject::Generic => {
                false
            }
        }
    }

    fn has_recorded_intent(self) -> bool {
        if self.orchestrated {
            return true;
        }
        match self.subject {
            JobSubject::Receipted {
                in_flight_attempt, ..
            }
            | JobSubject::Attempt { in_flight_attempt } => in_flight_attempt,
            JobSubject::SessionTurn { .. } | JobSubject::Completion { .. } | JobSubject::Generic => {
                false
            }
        }
    }
}

/// Exhaustive recovery classification matching `classifyJobRecovery` without `instanceof`.
pub fn classify_job_recovery(facts: JobRecoveryFacts) -> JobRecoveryAction {
    match (facts.subject, facts.state, facts.unknown_recovery) {
        (JobSubject::SessionTurn { cancel_requested: true }, _, _) => JobRecoveryAction::Cancel,
        (_, JobRecoveryState::Completed, _) => JobRecoveryAction::Settled,
        (_, JobRecoveryState::Cancelled, _) => JobRecoveryAction::Cancel,
        (_, JobRecoveryState::Open, UnknownRecoveryPolicy::UnknownNoReplay) => {
            if facts.has_settlement() {
                JobRecoveryAction::Settled
            } else if facts.has_recorded_intent() {
                JobRecoveryAction::Unknown
            } else {
                JobRecoveryAction::Dispatch
            }
        }
        (_, JobRecoveryState::Open, UnknownRecoveryPolicy::ResumeInner) => {
            JobRecoveryAction::ResumeInner
        }
        (_, JobRecoveryState::Open, UnknownRecoveryPolicy::ResumeQueued) => {
            JobRecoveryAction::Dispatch
        }
        (_, JobRecoveryState::Open, UnknownRecoveryPolicy::Unspecified) => {
            if facts.has_recorded_intent() {
                JobRecoveryAction::Unknown
            } else {
                JobRecoveryAction::Dispatch
            }
        }
    }
}
