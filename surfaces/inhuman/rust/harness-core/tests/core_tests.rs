use harness_core::{
    classify_job_recovery, decide_round, evaluate_compact, is_read_only_shell_command,
    keep_floors, lanes_overlap, need_deficit, need_feasible, parse_update_metadata_args,
    plan_round_lanes,
    project_round_facts, slice_compact_zones, step, validate_ui_node, validate_ui_slot,
    AbortReason, AccessKind, ApprovalDecision, CallbackId, CallbackState, CancelReason,
    CommandId, CommandKind, CompactInput, CompactRejectReason, ContextNeed, ContextNeedPreserve,
    ContinuationBudget, ContinuationCandidate, ContinuationCause, ContinuationKind, CoreCommand,
    CoreEvent, DeclaredFact, EffectOutcome, HaltReason, Incarnation, InputDigest,
    IntentAssessment, IntentState, IntentStatus, IntentVerdict, JobRecoveryAction,
    JobRecoveryFacts, JobRecoveryState, JobSubject, LaneCall, LaneDecision, LaneKey,
    LanePlanInput, LaneScheduler, OperationId, ParkReason, ProjectRoundFactsInput, Receipt,
    ReconciledEffect, RecoveryPolicy, ResponseCallFact, Revision, RoundDecisionOutcome, RoundFacts,
    RoundGate, RoundGateReason, SessionControlState, SessionError, SessionId, SessionLifecycle,
    SessionPhase, SlotId, StackDirection, TailCompactCandidate, TurnEndOutcome, TurnId,
    TurnMetadata, TurnStatus, UiActionTarget, UiGap, UiNode, UiSlotPayload, UiStatus, UiTone,
    UiValidationError, UnknownRecoveryPolicy,
};

fn active_state(session: &str, inc: &str) -> SessionControlState {
    let s = SessionControlState::new(SessionId::new(session), Incarnation::new(inc));
    let (s, cmds) = step(
        s,
        CoreEvent::Recover {
            incarnation: Incarnation::new(inc),
            policy: RecoveryPolicy::Resume,
            interrupt_message: None,
        },
    );
    assert!(cmds.is_empty());
    assert_eq!(s.phase(), SessionPhase::Ready);

    let (s, cmds) = step(
        s,
        CoreEvent::Activate {
            incarnation: Incarnation::new(inc),
        },
    );
    assert!(cmds.is_empty());
    assert_eq!(s.phase(), SessionPhase::Active);
    s
}

#[test]
fn cannot_activate_before_recover() {
    let s = SessionControlState::new(SessionId::new("s1"), Incarnation::new("inc1"));
    let (s, cmds) = step(
        s,
        CoreEvent::Activate {
            incarnation: Incarnation::new("inc1"),
        },
    );
    assert_eq!(s.phase(), SessionPhase::Hydrated);
    assert!(matches!(
        cmds.as_slice(),
        [CoreCommand::Reject {
            error: SessionError::InvalidPhase { .. }
        }]
    ));
}

#[test]
fn command_idempotency_replays_matching_and_rejects_conflict() {
    let s = active_state("s1", "inc1");
    let (s, cmds) = step(
        s,
        CoreEvent::AdmitCommand {
            incarnation: Incarnation::new("inc1"),
            command_id: CommandId::new("cmd1"),
            input_digest: InputDigest::new("sha256:aaa"),
            command: CommandKind::StartTurn {
                turn_id: TurnId::new("t1"),
                result_json: r#"{"ok":true,"turnId":"t1"}"#.to_owned(),
            },
        },
    );
    assert!(s.is_admission_held());
    let cp_rev = match cmds.as_slice() {
        [CoreCommand::PersistCheckpoint { checkpoint }] => checkpoint.revision,
        other => panic!("unexpected cmds: {other:?}"),
    };

    // Matching retry while blocked re-persists and replays without advancing revision.
    let (s, cmds) = step(
        s,
        CoreEvent::AdmitCommand {
            incarnation: Incarnation::new("inc1"),
            command_id: CommandId::new("cmd1"),
            input_digest: InputDigest::new("sha256:aaa"),
            command: CommandKind::StartTurn {
                turn_id: TurnId::new("t1"),
                result_json: r#"{"ok":true,"turnId":"t1"}"#.to_owned(),
            },
        },
    );
    assert_eq!(s.revision, cp_rev);
    assert!(matches!(
        cmds.as_slice(),
        [
            CoreCommand::PersistCheckpoint { .. },
            CoreCommand::IdempotentReplay { .. }
        ]
    ));

    // Different digest with same command_id must conflict.
    let (s, cmds) = step(
        s,
        CoreEvent::AdmitCommand {
            incarnation: Incarnation::new("inc1"),
            command_id: CommandId::new("cmd1"),
            input_digest: InputDigest::new("sha256:bbb"),
            command: CommandKind::Enqueue {
                result_json: "{}".to_owned(),
            },
        },
    );
    assert!(matches!(
        cmds.as_slice(),
        [CoreCommand::Reject {
            error: SessionError::CommandIdConflict { .. }
        }]
    ));

    // Receipt releases hold.
    let (s, cmds) = step(
        s,
        CoreEvent::ReceiptAck {
            receipt: Receipt {
                session_id: SessionId::new("s1"),
                incarnation: Incarnation::new("inc1"),
                revision: cp_rev,
            },
        },
    );
    assert!(!s.is_admission_held());
    assert_eq!(cmds, vec![CoreCommand::ReleaseAdmissionHold]);
}

#[test]
fn cancellation_during_compaction_checkpoint_holds_until_cancel_receipt() {
    let s = active_state("s1", "inc1");
    let (s, _) = step(
        s,
        CoreEvent::AdmitCommand {
            incarnation: Incarnation::new("inc1"),
            command_id: CommandId::new("c1"),
            input_digest: InputDigest::new("d1"),
            command: CommandKind::StartTurn {
                turn_id: TurnId::new("t1"),
                result_json: "{}".to_owned(),
            },
        },
    );
    let rev1 = s.revision;
    let (s, _) = step(
        s,
        CoreEvent::ReceiptAck {
            receipt: Receipt {
                session_id: SessionId::new("s1"),
                incarnation: Incarnation::new("inc1"),
                revision: rev1,
            },
        },
    );

    // Begin compaction checkpoint.
    let (s, cmds) = step(
        s,
        CoreEvent::BeginCompactionCheckpoint {
            incarnation: Incarnation::new("inc1"),
            turn_id: TurnId::new("t1"),
            revision: None,
        },
    );
    let compact_rev = match cmds.as_slice() {
        [CoreCommand::PersistCheckpoint { checkpoint }] => checkpoint.revision,
        other => panic!("unexpected: {other:?}"),
    };
    assert!(s.is_admission_held());

    // Cancel arrives before the first compaction checkpoint receipt returns.
    let (s, cmds) = step(
        s,
        CoreEvent::RequestCancel {
            incarnation: Incarnation::new("inc1"),
            turn_id: TurnId::new("t1"),
            reason: CancelReason::User,
        },
    );
    let cancel_rev = s.revision;
    assert!(cancel_rev > compact_rev);
    assert!(s.is_admission_held());
    assert!(matches!(
        cmds.as_slice(),
        [
            CoreCommand::AbortInterpreter {
                reason: AbortReason::Cancel
            },
            CoreCommand::PersistCheckpoint { .. }
        ]
    ));
    assert!(s.compaction_hold.as_ref().is_some_and(|h| h.cancel_requested));

    // Queued prompt cannot start between compaction and cancellation checkpoints.
    let (s, cmds) = step(
        s,
        CoreEvent::AdmitCommand {
            incarnation: Incarnation::new("inc1"),
            command_id: CommandId::new("c2"),
            input_digest: InputDigest::new("d2"),
            command: CommandKind::StartTurn {
                turn_id: TurnId::new("t2"),
                result_json: "{}".to_owned(),
            },
        },
    );
    assert!(matches!(
        cmds.as_slice(),
        [CoreCommand::Reject {
            error: SessionError::AdmissionHeld { .. }
        }]
    ));

    // Stale receipt covering only the pre-cancel compaction revision is rejected.
    let (s, cmds) = step(
        s,
        CoreEvent::ReceiptAck {
            receipt: Receipt {
                session_id: SessionId::new("s1"),
                incarnation: Incarnation::new("inc1"),
                revision: compact_rev,
            },
        },
    );
    assert!(s.is_admission_held());
    assert!(matches!(
        cmds.as_slice(),
        [CoreCommand::Reject {
            error: SessionError::ReceiptDoesNotCover { .. }
        }]
    ));

    // Receipt covering cancel_rev settles cancellation and releases hold.
    let (s, cmds) = step(
        s,
        CoreEvent::ReceiptAck {
            receipt: Receipt {
                session_id: SessionId::new("s1"),
                incarnation: Incarnation::new("inc1"),
                revision: cancel_rev,
            },
        },
    );
    assert!(!s.is_admission_held());
    assert_eq!(
        s.turns[&TurnId::new("t1")].status,
        TurnStatus::Settled {
            outcome: TurnEndOutcome::Cancelled {
                reason: CancelReason::User
            }
        }
    );
    assert!(cmds.contains(&CoreCommand::ReleaseAdmissionHold));
    assert!(cmds.iter().any(|c| matches!(c, CoreCommand::RecordTurnEnd { .. })));

    // Late completion cannot revive the cancelled turn.
    let (s, cmds) = step(
        s,
        CoreEvent::CompletionFinished {
            incarnation: Incarnation::new("inc1"),
            turn_id: TurnId::new("t1"),
            outcome: TurnEndOutcome::Completed,
        },
    );
    assert!(matches!(
        cmds.as_slice(),
        [CoreCommand::Reject {
            error: SessionError::TurnNotRevivable { .. }
        }]
    ));
    assert_eq!(
        s.turns[&TurnId::new("t1")].status,
        TurnStatus::Settled {
            outcome: TurnEndOutcome::Cancelled {
                reason: CancelReason::User
            }
        }
    );
}

#[test]
fn ownership_loss_parks_and_preserves_open_attempts_without_cancelling() {
    let s = active_state("s1", "inc1");
    let (s, _) = step(
        s,
        CoreEvent::AdmitCommand {
            incarnation: Incarnation::new("inc1"),
            command_id: CommandId::new("c1"),
            input_digest: InputDigest::new("d1"),
            command: CommandKind::StartTurn {
                turn_id: TurnId::new("t1"),
                result_json: "{}".to_owned(),
            },
        },
    );
    let rev = s.revision;
    let (s, _) = step(
        s,
        CoreEvent::ReceiptAck {
            receipt: Receipt {
                session_id: SessionId::new("s1"),
                incarnation: Incarnation::new("inc1"),
                revision: rev,
            },
        },
    );
    let (s, _) = step(
        s,
        CoreEvent::RecordEffectIntent {
            incarnation: Incarnation::new("inc1"),
            operation_id: OperationId::new("op1"),
            method: "mcp.call".to_owned(),
            input_digest: InputDigest::new("opd1"),
            turn_id: Some(TurnId::new("t1")),
        },
    );
    let rev = s.revision;
    let (s, cmds) = step(
        s,
        CoreEvent::ReceiptAck {
            receipt: Receipt {
                session_id: SessionId::new("s1"),
                incarnation: Incarnation::new("inc1"),
                revision: rev,
            },
        },
    );
    assert!(cmds
        .iter()
        .any(|c| matches!(c, CoreCommand::DispatchEffect { .. })));

    // Ownership loss during completion parks instead of recording cancellation.
    let (s, cmds) = step(
        s,
        CoreEvent::RequestCancel {
            incarnation: Incarnation::new("inc1"),
            turn_id: TurnId::new("t1"),
            reason: CancelReason::OwnershipLost,
        },
    );
    assert_eq!(
        s.lifecycle,
        SessionLifecycle::Parked {
            reason: ParkReason::OwnershipLost
        }
    );
    assert_eq!(s.turns[&TurnId::new("t1")].status, TurnStatus::Running);
    assert!(matches!(
        s.effects[&OperationId::new("op1")].state,
        IntentState::UnknownNoReplay { .. }
    ));
    assert_eq!(
        cmds,
        vec![CoreCommand::AbortInterpreter {
            reason: AbortReason::Park(ParkReason::OwnershipLost)
        }]
    );

    // Late resolver with revoked ownership cannot mutate.
    let (s, cmds) = step(
        s,
        CoreEvent::RecordEffectOutcome {
            incarnation: Incarnation::new("inc1"),
            operation_id: OperationId::new("op1"),
            outcome: EffectOutcome::Success {
                payload: "late".to_owned(),
            },
        },
    );
    assert!(matches!(
        cmds.as_slice(),
        [CoreCommand::Reject {
            error: SessionError::OwnershipRevoked {
                phase: SessionPhase::Parked
            }
        }]
    ));
    assert!(matches!(
        s.effects[&OperationId::new("op1")].state,
        IntentState::UnknownNoReplay { .. }
    ));
}

#[test]
fn failed_parent_commit_blocks_child_callback_cleanup_and_lost_ack_reconciles() {
    let s = active_state("s1", "inc1");
    let (s, _) = step(
        s,
        CoreEvent::RegisterCallback {
            incarnation: Incarnation::new("inc1"),
            callback_id: CallbackId::new("cb1"),
            parent_turn_id: TurnId::new("t1"),
            worker_id: "worker-1".to_owned(),
        },
    );

    // Cleanup before parent receipt fails.
    let (s, cmds) = step(
        s,
        CoreEvent::CallbackCleanupRequested {
            incarnation: Incarnation::new("inc1"),
            callback_id: CallbackId::new("cb1"),
        },
    );
    assert!(matches!(
        cmds.as_slice(),
        [CoreCommand::Reject {
            error: SessionError::CallbackMissingParentReceipt {
                state: CallbackState::Open,
                ..
            }
        }]
    ));
    assert!(s.callbacks.contains_key(&CallbackId::new("cb1")));

    // Deliver callback -> awaiting parent receipt.
    let (s, _) = step(
        s,
        CoreEvent::CallbackDelivered {
            incarnation: Incarnation::new("inc1"),
            callback_id: CallbackId::new("cb1"),
        },
    );
    let cb_rev = s.revision;

    // Storage failure before commit keeps obligation intact.
    let (s, cmds) = step(
        s,
        CoreEvent::StorageFailedBeforeCommit {
            incarnation: Incarnation::new("inc1"),
            checkpoint_revision: cb_rev,
            reason: "disk full".to_owned(),
        },
    );
    assert!(cmds.iter().any(|c| matches!(
        c,
        CoreCommand::Reject {
            error: SessionError::StorageFailedBeforeCommit { .. }
        }
    )));
    assert!(cmds
        .iter()
        .any(|c| matches!(c, CoreCommand::PersistCheckpoint { .. })));

    // Child cleanup still denied!
    let (s, cmds) = step(
        s,
        CoreEvent::CallbackCleanupRequested {
            incarnation: Incarnation::new("inc1"),
            callback_id: CallbackId::new("cb1"),
        },
    );
    assert!(matches!(
        cmds.as_slice(),
        [CoreCommand::Reject {
            error: SessionError::CallbackMissingParentReceipt {
                state: CallbackState::AwaitingParentReceipt { .. },
                ..
            }
        }]
    ));

    // Lost ack triggers reconciliation without releasing obligation.
    let (s, cmds) = step(
        s,
        CoreEvent::StorageAckLost {
            incarnation: Incarnation::new("inc1"),
            checkpoint_revision: cb_rev,
        },
    );
    assert!(cmds.contains(&CoreCommand::ReconcileStorage {
        from_revision: Revision(0),
        target_revision: cb_rev,
    }));
    assert!(matches!(
        s.callbacks[&CallbackId::new("cb1")].state,
        CallbackState::AwaitingParentReceipt { .. }
    ));

    // Covering parent receipt unlocks cleanup.
    let (s, _) = step(
        s,
        CoreEvent::ReceiptAck {
            receipt: Receipt {
                session_id: SessionId::new("s1"),
                incarnation: Incarnation::new("inc1"),
                revision: cb_rev,
            },
        },
    );
    assert_eq!(
        s.callbacks[&CallbackId::new("cb1")].state,
        CallbackState::ParentCommitted {
            receipt_revision: cb_rev
        }
    );
    let (s, cmds) = step(
        s,
        CoreEvent::CallbackCleanupRequested {
            incarnation: Incarnation::new("inc1"),
            callback_id: CallbackId::new("cb1"),
        },
    );
    assert!(s.callbacks.is_empty());
    assert_eq!(
        cmds,
        vec![CoreCommand::ReleaseCallback {
            callback_id: CallbackId::new("cb1"),
            worker_id: "worker-1".to_owned(),
        }]
    );
}

#[test]
fn stale_incarnation_and_effect_lost_ack_no_replay() {
    let s = active_state("s1", "inc2");
    let (s, cmds) = step(
        s,
        CoreEvent::RecordEffectIntent {
            incarnation: Incarnation::new("inc1"),
            operation_id: OperationId::new("op1"),
            method: "write".to_owned(),
            input_digest: InputDigest::new("d1"),
            turn_id: None,
        },
    );
    assert!(matches!(
        cmds.as_slice(),
        [CoreCommand::Reject {
            error: SessionError::IncarnationMismatch { .. }
        }]
    ));
    assert!(s.effects.is_empty());

    // Record intent with current incarnation, then lose storage ack -> UnknownNoReplay.
    let (s, _) = step(
        s,
        CoreEvent::RecordEffectIntent {
            incarnation: Incarnation::new("inc2"),
            operation_id: OperationId::new("op1"),
            method: "write".to_owned(),
            input_digest: InputDigest::new("d1"),
            turn_id: None,
        },
    );
    let intent_rev = s.revision;
    let (s, cmds) = step(
        s,
        CoreEvent::StorageAckLost {
            incarnation: Incarnation::new("inc2"),
            checkpoint_revision: intent_rev,
        },
    );
    assert!(matches!(
        s.effects[&OperationId::new("op1")].state,
        IntentState::UnknownNoReplay { .. }
    ));
    assert!(cmds
        .iter()
        .any(|c| matches!(c, CoreCommand::ReconcileEffect { .. })));

    // Receipt arriving after lost ack must NOT blindly dispatch the effect.
    let (s, cmds) = step(
        s,
        CoreEvent::ReceiptAck {
            receipt: Receipt {
                session_id: SessionId::new("s1"),
                incarnation: Incarnation::new("inc2"),
                revision: intent_rev,
            },
        },
    );
    assert!(!cmds
        .iter()
        .any(|c| matches!(c, CoreCommand::DispatchEffect { .. })));

    // Reconciliation finding committed result adopts it once; second reconcile does not overwrite.
    let first = EffectOutcome::Success {
        payload: "first".to_owned(),
    };
    let (s, _) = step(
        s,
        CoreEvent::ReconcileEffect {
            incarnation: Incarnation::new("inc2"),
            operation_id: OperationId::new("op1"),
            observed: ReconciledEffect::CommittedResult {
                outcome: first.clone(),
            },
        },
    );
    let (s, cmds) = step(
        s,
        CoreEvent::ReconcileEffect {
            incarnation: Incarnation::new("inc2"),
            operation_id: OperationId::new("op1"),
            observed: ReconciledEffect::CommittedResult {
                outcome: EffectOutcome::Refused {
                    message: "overwrite".to_owned(),
                },
            },
        },
    );
    assert!(cmds.is_empty());
    assert_eq!(
        s.effects[&OperationId::new("op1")].state,
        IntentState::Settled { outcome: first }
    );
}

#[test]
fn decide_round_matches_ts_semantics_and_order_independence() {
    let seal_intent = IntentAssessment {
        verdict: Some(IntentVerdict::Seal),
        status: IntentStatus::Judged,
        detail: "done".to_owned(),
    };
    let candidates = vec![
        ContinuationCandidate {
            cause: ContinuationCause {
                kind: ContinuationKind::Observation,
                sources: vec!["tool-1".to_owned()],
            },
            budget: Some(ContinuationBudget { used: 1, limit: 3 }),
        },
        ContinuationCandidate {
            cause: ContinuationCause {
                kind: ContinuationKind::LengthRepair,
                sources: vec!["c1".to_owned()],
            },
            budget: Some(ContinuationBudget { used: 2, limit: 2 }),
        },
    ];
    let dec = decide_round(&candidates, None, Some(seal_intent.clone()));
    assert!(matches!(dec.outcome, RoundDecisionOutcome::Advance { .. }));
    assert_eq!(dec.causes.len(), 1);
    assert_eq!(dec.causes[0].kind, ContinuationKind::Observation);

    // Exhausted-only halts with trigger-budget and exact TS message format.
    let exhausted_only = vec![ContinuationCandidate {
        cause: ContinuationCause {
            kind: ContinuationKind::CallRepair,
            sources: vec!["c1".to_owned()],
        },
        budget: Some(ContinuationBudget { used: 2, limit: 2 }),
    }];
    let dec = decide_round(&exhausted_only, None, None);
    assert_eq!(
        dec.outcome,
        RoundDecisionOutcome::Halt {
            reason: HaltReason::TriggerBudget
        }
    );
    assert_eq!(
        dec.detail,
        "Stopped: continuation budget exhausted for incomplete tool calls. Send another message to continue."
    );

    // Gate blocks even with eligible triggers.
    let dec = decide_round(
        &candidates,
        Some(RoundGate {
            reason: RoundGateReason::ContentFilter,
            detail: "filtered".to_owned(),
        }),
        None,
    );
    assert_eq!(
        dec.outcome,
        RoundDecisionOutcome::Blocked {
            reason: RoundGateReason::ContentFilter
        }
    );

    // Question verdict without triggers yields awaiting-user.
    let dec = decide_round(
        &[],
        None,
        Some(IntentAssessment {
            verdict: Some(IntentVerdict::Question),
            status: IntentStatus::Judged,
            detail: "need answer".to_owned(),
        }),
    );
    assert_eq!(
        dec.outcome,
        RoundDecisionOutcome::Halt {
            reason: HaltReason::AwaitingUser
        }
    );
}

#[test]
fn classify_job_recovery_exhaustive_matrix() {
    assert_eq!(
        classify_job_recovery(JobRecoveryFacts {
            subject: JobSubject::SessionTurn {
                cancel_requested: true
            },
            state: JobRecoveryState::Completed,
            orchestrated: false,
            unknown_recovery: UnknownRecoveryPolicy::ResumeInner,
        }),
        JobRecoveryAction::Cancel
    );
    assert_eq!(
        classify_job_recovery(JobRecoveryFacts {
            subject: JobSubject::Receipted {
                has_receipt: true,
                in_flight_attempt: true
            },
            state: JobRecoveryState::Open,
            orchestrated: true,
            unknown_recovery: UnknownRecoveryPolicy::UnknownNoReplay,
        }),
        JobRecoveryAction::Settled
    );
    assert_eq!(
        classify_job_recovery(JobRecoveryFacts {
            subject: JobSubject::Receipted {
                has_receipt: false,
                in_flight_attempt: true
            },
            state: JobRecoveryState::Open,
            orchestrated: false,
            unknown_recovery: UnknownRecoveryPolicy::UnknownNoReplay,
        }),
        JobRecoveryAction::Unknown
    );
    assert_eq!(
        classify_job_recovery(JobRecoveryFacts {
            subject: JobSubject::Receipted {
                has_receipt: false,
                in_flight_attempt: false
            },
            state: JobRecoveryState::Open,
            orchestrated: false,
            unknown_recovery: UnknownRecoveryPolicy::UnknownNoReplay,
        }),
        JobRecoveryAction::Dispatch
    );
    assert_eq!(
        classify_job_recovery(JobRecoveryFacts {
            subject: JobSubject::SessionTurn {
                cancel_requested: false
            },
            state: JobRecoveryState::Open,
            orchestrated: false,
            unknown_recovery: UnknownRecoveryPolicy::ResumeInner,
        }),
        JobRecoveryAction::ResumeInner
    );
    assert_eq!(
        classify_job_recovery(JobRecoveryFacts {
            subject: JobSubject::Generic,
            state: JobRecoveryState::Open,
            orchestrated: true,
            unknown_recovery: UnknownRecoveryPolicy::Unspecified,
        }),
        JobRecoveryAction::Unknown
    );
}

#[test]
fn shell_classifier_and_lane_overlap_and_mutation_only_tainting() {
    assert!(is_read_only_shell_command("ls -la && git status | head -n 5 2>/dev/null"));
    assert!(is_read_only_shell_command("git -C repo log --oneline 2>&1"));
    assert!(is_read_only_shell_command("find . -name '*.rs'"));
    assert!(is_read_only_shell_command("sort -u Cargo.toml"));
    assert!(is_read_only_shell_command("FOO=bar cat a.txt"));

    assert!(!is_read_only_shell_command(""));
    assert!(!is_read_only_shell_command("echo hi > out.txt"));
    assert!(!is_read_only_shell_command("cat $(whoami)"));
    assert!(!is_read_only_shell_command("find . -delete"));
    assert!(!is_read_only_shell_command("sort -o out.txt in.txt"));
    assert!(!is_read_only_shell_command("git branch -D foo"));
    assert!(!is_read_only_shell_command("git tag -a v1 -m msg"));
    assert!(!is_read_only_shell_command("git config --unset user.name"));
    assert!(!is_read_only_shell_command("ls &"));
    assert!(!is_read_only_shell_command("echo \"unterminated"));
    assert!(!is_read_only_shell_command("git -C"));

    let p_dir = LaneKey::local_path_from_str("/repo/src");
    let p_file = LaneKey::local_path_from_str("/repo/src/lib.rs");
    let p_other = LaneKey::local_path_from_str("/repo/tests/a.rs");
    let p_rel = LaneKey::local_path_from_str("src/lib.rs");
    assert!(lanes_overlap(&p_dir, &p_file));
    assert!(!lanes_overlap(&p_file, &p_other));
    assert!(lanes_overlap(&p_file, &p_rel));
    assert!(lanes_overlap(&LaneKey::LocalRoot, &p_other));
    assert!(!lanes_overlap(
        &p_file,
        &LaneKey::Mcp("github".to_owned())
    ));
    assert_eq!(
        LaneKey::local_path_from_str("/a/../.."),
        LaneKey::LocalRoot
    );

    // Locked tainting rule: mutating failure taints subsequent mutating/destructive
    // on overlapping lanes, while reads continue unaffected.
    let mut sched = LaneScheduler::new();
    let (i0, d0) = sched.schedule(LaneCall {
        tool: "read_file".to_owned(),
        lane: Some(p_file.clone()),
        access: AccessKind::Read,
    });
    assert_eq!(d0, LaneDecision::Run { deps: vec![] });
    sched.record_outcome(i0, true); // Read failure MUST NOT taint.

    let (i1, d1) = sched.schedule(LaneCall {
        tool: "write_file".to_owned(),
        lane: Some(p_file.clone()),
        access: AccessKind::Mutate,
    });
    assert_eq!(d1, LaneDecision::Run { deps: vec![i0] });
    sched.record_outcome(i1, true); // Mutate failure taints overlapping mutates!

    let (_, d2) = sched.schedule(LaneCall {
        tool: "edit_file".to_owned(),
        lane: Some(p_dir),
        access: AccessKind::Destructive,
    });
    assert!(matches!(
        d2,
        LaneDecision::LaneTainted {
            tainted_by_index: 1,
            ..
        }
    ));

    // Read on same lane MUST continue unaffected.
    assert!(sched.is_tainted(&LaneCall {
        tool: "edit_file".to_owned(),
        lane: Some(p_file.clone()),
        access: AccessKind::Mutate,
    }));
    assert!(!sched.is_tainted(&LaneCall {
        tool: "read_file".to_owned(),
        lane: Some(p_file.clone()),
        access: AccessKind::Read,
    }));
    assert!(!sched.is_tainted(&LaneCall {
        tool: "write_file".to_owned(),
        lane: Some(p_other.clone()),
        access: AccessKind::Mutate,
    }));

    let (_, d3) = sched.schedule(LaneCall {
        tool: "read_file".to_owned(),
        lane: Some(p_file),
        access: AccessKind::Read,
    });
    assert_eq!(d3, LaneDecision::Run { deps: vec![i1] });

    // Mutation on non-overlapping lane continues unaffected.
    let (_, d4) = sched.schedule(LaneCall {
        tool: "write_file".to_owned(),
        lane: Some(p_other),
        access: AccessKind::Mutate,
    });
    assert_eq!(d4, LaneDecision::Run { deps: vec![] });

    let batch = plan_round_lanes(&[
        LanePlanInput {
            tool: "shell".to_owned(),
            lane: Some(LaneKey::LocalRoot),
            access: AccessKind::Mutate,
            failed_or_denied: true,
        },
        LanePlanInput {
            tool: "write_file".to_owned(),
            lane: Some(LaneKey::local_path_from_str("/a/b")),
            access: AccessKind::Mutate,
            failed_or_denied: false,
        },
        LanePlanInput {
            tool: "read_file".to_owned(),
            lane: Some(LaneKey::local_path_from_str("/a/b")),
            access: AccessKind::Read,
            failed_or_denied: false,
        },
    ]);
    assert!(matches!(batch[1].decision, LaneDecision::LaneTainted { .. }));
    assert!(matches!(batch[2].decision, LaneDecision::Run { .. }));
}

#[test]
fn round_facts_projection_and_failed_keeps_and_compaction_zones() {
    let prior = RoundFacts {
        metadata: Some(TurnMetadata {
            title: "Prior title".to_owned(),
            description: "Prior desc".to_owned(),
        }),
        context_need: Some(ContextNeed {
            min_remaining_tokens: Some(4000),
            preserve: None,
            focus: Some("old focus".to_owned()),
            current_phase_settled: false,
        }),
    };

    // content_filter skips everything and keeps prior.
    let out = project_round_facts(&ProjectRoundFactsInput {
        completion_failed: false,
        finish_reason: "content_filter".to_owned(),
        response_calls: vec![ResponseCallFact {
            name: "update_metadata".to_owned(),
            args_json: r#"{"current_turn_title":"Bad partial"}"#.to_owned(),
            drop_reason: String::new(),
        }],
        declared_facts: vec![],
        prior: prior.clone(),
    });
    assert_eq!(out, prior);

    // Invalid JSON, blank title, dropped call, and invalid context_need keep prior.
    let out = project_round_facts(&ProjectRoundFactsInput {
        completion_failed: false,
        finish_reason: "stop".to_owned(),
        response_calls: vec![
            ResponseCallFact {
                name: "update_metadata".to_owned(),
                args_json: r#"{"current_turn_title":"   "}"#.to_owned(),
                drop_reason: String::new(),
            },
            ResponseCallFact {
                name: "update_metadata".to_owned(),
                args_json: r#"{"current_turn_title":"Dropped"}"#.to_owned(),
                drop_reason: "truncated".to_owned(),
            },
            ResponseCallFact {
                name: "context_need".to_owned(),
                args_json: r#"{"min_remaining_tokens":1.5}"#.to_owned(),
                drop_reason: String::new(),
            },
        ],
        declared_facts: vec![DeclaredFact::MetadataUpdated {
            title: "   ".to_owned(),
            description: "ignored".to_owned(),
        }],
        prior: prior.clone(),
    });
    assert_eq!(out, prior);

    // Declared facts take precedence over earlier response calls; clamping uses Unicode chars.
    assert_eq!(
        parse_update_metadata_args(
            r#"{"current_turn_title":"  Fix \n\t login   bug  ","current_turn_description":"  line 1\n  line 2  "}"#
        ),
        Some(TurnMetadata {
            title: "Fix login bug".to_owned(),
            description: "line 1\n  line 2".to_owned(),
        })
    );

    let long_title = "é".repeat(120);
    let out = project_round_facts(&ProjectRoundFactsInput {
        completion_failed: false,
        finish_reason: "stop".to_owned(),
        response_calls: vec![ResponseCallFact {
            name: "update_metadata".to_owned(),
            args_json: r#"{"current_turn_title":"From call","current_turn_description":"desc"}"#
                .to_owned(),
            drop_reason: String::new(),
        }],
        declared_facts: vec![
            DeclaredFact::MetadataUpdated {
                title: long_title,
                description: "from scheme".to_owned(),
            },
            DeclaredFact::ContextNeed {
                need: ContextNeed {
                    min_remaining_tokens: Some(999_999_999),
                    preserve: Some(ContextNeedPreserve {
                        user_turns: Some(50_000),
                        rounds: Some(2),
                    }),
                    focus: Some("  compact me  ".to_owned()),
                    current_phase_settled: true,
                },
            },
        ],
        prior,
    });
    assert_eq!(out.metadata.as_ref().map(|m| m.title.chars().count()), Some(80));
    assert_eq!(
        out.context_need.as_ref().and_then(|n| n.min_remaining_tokens),
        Some(100_000_000)
    );
    assert_eq!(
        out.context_need
            .as_ref()
            .and_then(|n| n.preserve.as_ref())
            .and_then(|p| p.user_turns),
        Some(10_000)
    );
    assert_eq!(
        out.context_need.as_ref().and_then(|n| n.focus.as_deref()),
        Some("compact me")
    );

    // Compaction formulas.
    let need = ContextNeed {
        min_remaining_tokens: Some(20_000),
        preserve: Some(ContextNeedPreserve {
            user_turns: Some(1),
            rounds: Some(1),
        }),
        focus: Some("auth".to_owned()),
        current_phase_settled: false,
    };
    assert!(!need_deficit(0, 100_000, Some(&need)));
    assert!(need_deficit(90_000, 100_000, Some(&need)));
    assert!(!need_feasible(100_000, Some(&need), 85_000));
    assert!(need_feasible(100_000, Some(&need), 75_000));

    let floors = keep_floors(Some(&need), 0, false, 1);
    assert_eq!(floors.user_turns, 1);
    assert_eq!(floors.rounds, 1);
    let zones = slice_compact_zones(&[true, false, true, false, false, true], floors);
    assert!(zones.prefix_end >= 1);
    assert_eq!(zones.keep_len(), 1);

    let decision = evaluate_compact(&CompactInput {
        used_tokens: 92_000,
        limit_tokens: 100_000,
        soft_ratio: Some(0.75),
        hard_ratio: Some(0.9),
        explicit_user_request: false,
        config_floor: 1,
        kv_keep_turns: 0,
        context_need: Some(need),
        round_has_user_input: vec![true, false, true, true],
        reject_reason: None,
    });
    assert!(decision.soft_due);
    assert!(decision.hard_due);
    assert_eq!(decision.tail_candidate, Some(TailCompactCandidate::Overflow));
    assert_eq!(
        decision.ambient_decision.as_ref().map(|a| a.focus.as_str()),
        Some("auth")
    );

    // Already-compacted blocks ambient decision.
    let blocked = evaluate_compact(&CompactInput {
        used_tokens: 92_000,
        limit_tokens: 100_000,
        soft_ratio: Some(0.75),
        hard_ratio: Some(0.9),
        explicit_user_request: false,
        config_floor: 1,
        kv_keep_turns: 0,
        context_need: Some(ContextNeed {
            min_remaining_tokens: Some(20_000),
            preserve: None,
            focus: None,
            current_phase_settled: false,
        }),
        round_has_user_input: vec![true],
        reject_reason: Some(CompactRejectReason::AlreadyCompacted),
    });
    assert_eq!(blocked.tail_candidate, None); // single round keep-all vetoes overflow
    assert_eq!(blocked.ambient_decision, None);
}

#[test]
fn ui_ast_validation_and_serde_roundtrip() {
    let valid = UiNode::Stack {
        direction: StackDirection::Vertical,
        gap: Some(UiGap::Tight),
        children: vec![
            UiNode::Empty,
            UiNode::Text {
                content: "hello".to_owned(),
                tone: Some(UiTone::Neutral),
            },
            UiNode::Badge {
                label: "ok".to_owned(),
                tone: Some(UiTone::Success),
            },
            UiNode::StatusItem {
                label: "task-1".to_owned(),
                status: UiStatus::Active,
                detail: Some("working".to_owned()),
            },
            UiNode::KeyValue {
                key: "model".to_owned(),
                value: "test".to_owned(),
                tone: None,
            },
            UiNode::Progress {
                label: "steps".to_owned(),
                current: 2,
                total: Some(5),
                status: Some(UiStatus::Active),
            },
            UiNode::List {
                ordered: true,
                items: vec![UiNode::Diff {
                    before: "a".to_owned(),
                    after: "b".to_owned(),
                    label: None,
                }],
            },
            UiNode::Action {
                label: "Approve".to_owned(),
                target: UiActionTarget::ApprovalDecide {
                    approval_id: "apr-1".to_owned(),
                    decision: ApprovalDecision::AllowOnce,
                },
                tone: Some(UiTone::Info),
                disabled: false,
            },
        ],
    };
    let payload = UiSlotPayload {
        slot: SlotId::ApprovalCard,
        node: valid.clone(),
        max_depth: 3,
        max_nodes: 10,
    };
    assert_eq!(validate_ui_slot(&payload), Ok(()));

    let json = serde_json::to_string(&payload).expect("serialize payload");
    let decoded: UiSlotPayload = serde_json::from_str(&json).expect("deserialize payload");
    assert_eq!(decoded, payload);

    assert_eq!(
        validate_ui_node(&valid, 2, 10),
        Err(UiValidationError::MaxDepthExceeded {
            depth: 3,
            max_depth: 2
        })
    );
    assert_eq!(
        validate_ui_node(&valid, 5, 5),
        Err(UiValidationError::MaxNodesExceeded {
            nodes: 6,
            max_nodes: 5
        })
    );
    let bad_action = UiNode::Action {
        label: "Invoke".to_owned(),
        target: UiActionTarget::PluginInvoke {
            plugin: "tasks".to_owned(),
            action: "run".to_owned(),
            args_json: "{not-json".to_owned(),
        },
        tone: None,
        disabled: false,
    };
    assert!(matches!(
        validate_ui_node(&bad_action, 4, 4),
        Err(UiValidationError::InvalidActionArgsJson { .. })
    ));
    let blank_plugin = UiNode::Action {
        label: "Invoke".to_owned(),
        target: UiActionTarget::PluginInvoke {
            plugin: "  ".to_owned(),
            action: "run".to_owned(),
            args_json: String::new(),
        },
        tone: None,
        disabled: false,
    };
    assert_eq!(
        validate_ui_node(&blank_plugin, 4, 4),
        Err(UiValidationError::EmptyActionField {
            field: "plugin".to_owned()
        })
    );
}
