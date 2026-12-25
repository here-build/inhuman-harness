use harness_core::{
    step, CallbackId, CallbackState, CancelReason, CommandId, CommandKind, CoreCommand, CoreEvent,
    EffectOutcome, Incarnation, InputDigest, IntentState, OperationId, ParkReason, Receipt,
    ReconciledEffect, RecoveryPolicy, Revision, SessionControlState, SessionId, SessionPhase,
    TurnEndOutcome, TurnId, TurnStatus,
};
use std::collections::BTreeSet;

/// Deterministic SplitMix64 PRNG so fuzz runs reproduce identically offline.
struct SplitMix64(u64);

impl SplitMix64 {
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn gen_range(&mut self, upper: usize) -> usize {
        usize::try_from(self.next_u64() % u64::try_from(upper).unwrap()).unwrap()
    }
}

#[test]
fn state_machine_fuzz_25000_interleavings() {
    let mut rng = SplitMix64(0x5eed_cafe_1234_5678);
    let mut state = SessionControlState::new(SessionId::new("fuzz"), Incarnation::new("inc-A"));
    let mut dispatched_before_receipt = 0usize;
    let mut cancelled_or_settled_turns = BTreeSet::new();
    let mut callbacks_released = BTreeSet::new();
    let mut settled_effects = std::collections::BTreeMap::<OperationId, EffectOutcome>::new();

    let turns = ["t0", "t1", "t2"];
    let ops = ["op0", "op1", "op2"];
    let cbs = ["cb0", "cb1"];
    let cmds_pool = ["cmd0", "cmd1", "cmd2"];

    for step_idx in 0..25_000usize {
        if step_idx % 250 == 0 {
            state = SessionControlState::new(SessionId::new("fuzz"), Incarnation::new("inc-A"));
            cancelled_or_settled_turns.clear();
            callbacks_released.clear();
            settled_effects.clear();
        }

        let inc = if rng.gen_range(8) == 0 {
            Incarnation::new("inc-STALE")
        } else {
            Incarnation::new("inc-A")
        };
        let prev_phase = state.phase();
        let prev_rev = state.revision;
        let prev_committed = state.last_committed_revision;
        let prev_callbacks = state.callbacks.clone();
        let prev_blocked = state.blocked_checkpoint.clone();
        let prev_effects = state.effects.clone();

        let event = match rng.gen_range(18) {
            0 => CoreEvent::Recover {
                incarnation: inc.clone(),
                policy: if rng.gen_range(2) == 0 {
                    RecoveryPolicy::Resume
                } else {
                    RecoveryPolicy::Interrupt
                },
                interrupt_message: Some("restart".to_owned()),
            },
            1 => CoreEvent::Activate {
                incarnation: inc.clone(),
            },
            2 => CoreEvent::AdmitCommand {
                incarnation: inc.clone(),
                command_id: CommandId::new(cmds_pool[rng.gen_range(cmds_pool.len())]),
                input_digest: InputDigest::new(if rng.gen_range(2) == 0 { "d0" } else { "d1" }),
                command: CommandKind::StartTurn {
                    turn_id: TurnId::new(turns[rng.gen_range(turns.len())]),
                    result_json: "{}".to_owned(),
                },
            },
            3 => CoreEvent::BeginCompactionCheckpoint {
                incarnation: inc.clone(),
                turn_id: TurnId::new(turns[rng.gen_range(turns.len())]),
                revision: None,
            },
            4 => CoreEvent::RequestCancel {
                incarnation: inc.clone(),
                turn_id: TurnId::new(turns[rng.gen_range(turns.len())]),
                reason: match rng.gen_range(4) {
                    0 => CancelReason::User,
                    1 => CancelReason::Interrupt,
                    2 => CancelReason::Rewind,
                    _ => CancelReason::OwnershipLost,
                },
            },
            5 => CoreEvent::Rewind {
                incarnation: inc.clone(),
                target_turn_id: TurnId::new(turns[0]),
                invalidated_turn_ids: vec![TurnId::new(turns[rng.gen_range(turns.len())])],
            },
            6 => CoreEvent::RecordEffectIntent {
                incarnation: inc.clone(),
                operation_id: OperationId::new(ops[rng.gen_range(ops.len())]),
                method: "tool.call".to_owned(),
                input_digest: InputDigest::new(if rng.gen_range(2) == 0 { "od0" } else { "od1" }),
                turn_id: Some(TurnId::new(turns[rng.gen_range(turns.len())])),
            },
            7 => CoreEvent::RecordEffectOutcome {
                incarnation: inc.clone(),
                operation_id: OperationId::new(ops[rng.gen_range(ops.len())]),
                outcome: EffectOutcome::Success {
                    payload: format!("res-{step_idx}"),
                },
            },
            8 | 9 => {
                let rev = match rng.gen_range(3) {
                    0 => state.revision,
                    1 => Revision(state.revision.0.saturating_sub(1)),
                    _ => state.revision.next(),
                };
                CoreEvent::ReceiptAck {
                    receipt: Receipt {
                        session_id: if rng.gen_range(10) == 0 {
                            SessionId::new("wrong-session")
                        } else {
                            SessionId::new("fuzz")
                        },
                        incarnation: inc.clone(),
                        revision: rev,
                    },
                }
            }
            10 => CoreEvent::StorageFailedBeforeCommit {
                incarnation: inc.clone(),
                checkpoint_revision: state.revision,
                reason: "io".to_owned(),
            },
            11 => CoreEvent::StorageAckLost {
                incarnation: inc.clone(),
                checkpoint_revision: state.revision,
            },
            12 => CoreEvent::ReconcileEffect {
                incarnation: inc.clone(),
                operation_id: OperationId::new(ops[rng.gen_range(ops.len())]),
                observed: match rng.gen_range(3) {
                    0 => ReconciledEffect::CommittedResult {
                        outcome: EffectOutcome::Success {
                            payload: format!("rec-{step_idx}"),
                        },
                    },
                    1 => ReconciledEffect::CommittedIntentOnly,
                    _ => ReconciledEffect::NotFound,
                },
            },
            13 => CoreEvent::RegisterCallback {
                incarnation: inc.clone(),
                callback_id: CallbackId::new(cbs[rng.gen_range(cbs.len())]),
                parent_turn_id: TurnId::new(turns[rng.gen_range(turns.len())]),
                worker_id: "w".to_owned(),
            },
            14 => CoreEvent::CallbackDelivered {
                incarnation: inc.clone(),
                callback_id: CallbackId::new(cbs[rng.gen_range(cbs.len())]),
            },
            15 => CoreEvent::CallbackCleanupRequested {
                incarnation: inc.clone(),
                callback_id: CallbackId::new(cbs[rng.gen_range(cbs.len())]),
            },
            16 => CoreEvent::CompletionFinished {
                incarnation: inc.clone(),
                turn_id: TurnId::new(turns[rng.gen_range(turns.len())]),
                outcome: if rng.gen_range(4) == 0 {
                    TurnEndOutcome::Cancelled {
                        reason: CancelReason::OwnershipLost,
                    }
                } else {
                    TurnEndOutcome::Completed
                },
            },
            _ => {
                if rng.gen_range(2) == 0 {
                    CoreEvent::Park {
                        incarnation: inc.clone(),
                        reason: ParkReason::HostPark,
                    }
                } else {
                    CoreEvent::Dispose {
                        incarnation: inc.clone(),
                    }
                }
            }
        };

        let is_receipt_ack = matches!(&event, CoreEvent::ReceiptAck { .. });
        let (next, out_cmds) = step(state.clone(), event);

        // Law 1: monotonic revisions and committed revisions.
        assert!(next.revision >= prev_rev);
        assert!(next.last_committed_revision >= prev_committed);

        // Law 2: stale incarnation never mutates state.
        if inc != state.incarnation {
            assert_eq!(next, state);
            assert_eq!(out_cmds.len(), 1);
            assert!(matches!(out_cmds[0], CoreCommand::Reject { .. }));
        }

        // Law 3: parked/disposed cannot return to Active/Ready/Hydrated.
        if matches!(prev_phase, SessionPhase::Parked | SessionPhase::Disposed) {
            assert!(matches!(
                next.phase(),
                SessionPhase::Parked | SessionPhase::Disposed
            ));
        }

        // Law 4: DispatchEffect only happens on a covering ReceiptAck for a Pending intent.
        for cmd in &out_cmds {
            if let CoreCommand::DispatchEffect { operation_id, .. } = cmd {
                let was_pending = prev_effects
                    .get(operation_id)
                    .is_some_and(|e| matches!(e.state, IntentState::Pending { .. }));
                if !is_receipt_ack || !was_pending || prev_blocked.is_none() {
                    dispatched_before_receipt += 1;
                }
            }
            // Law 5: ReleaseCallback only happens when previously ParentCommitted.
            if let CoreCommand::ReleaseCallback { callback_id, .. } = cmd {
                let was_committed = prev_callbacks
                    .get(callback_id)
                    .is_some_and(|cb| matches!(cb.state, CallbackState::ParentCommitted { .. }));
                assert!(was_committed, "released callback without covering parent receipt");
                callbacks_released.insert(callback_id.clone());
            }
        }

        // Law 6: cancelled or settled turns never return to Running.
        for tid in &cancelled_or_settled_turns {
            if let Some(turn) = next.turns.get(tid) {
                assert!(
                    !matches!(turn.status, TurnStatus::Running),
                    "turn {tid} revived to Running"
                );
            }
        }
        for (tid, turn) in &next.turns {
            if turn.status.is_cancelled_or_settled() {
                cancelled_or_settled_turns.insert(tid.clone());
            }
        }

        // Law 7: settled effects never revert or overwrite their first settled outcome.
        for (op_id, outcome) in &settled_effects {
            assert_eq!(
                next.effects[op_id].state,
                IntentState::Settled {
                    outcome: outcome.clone()
                }
            );
        }
        for (op_id, eff) in &next.effects {
            if let IntentState::Settled { outcome } = &eff.state {
                settled_effects
                    .entry(op_id.clone())
                    .or_insert_with(|| outcome.clone());
            }
        }

        state = next;
    }

    assert_eq!(dispatched_before_receipt, 0);
}
