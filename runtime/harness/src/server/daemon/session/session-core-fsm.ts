/**
 * Thin stateful adapter over the pure Sans-I/O Rust FSM in `@inhuman.tools/harness-core`.
 * Keeps `SessionDaemon` and `SessionOrchestrator` control-plane phase, turn,
 * checkpoint-hold, and callback transitions driven by `stepSession`.
 */
import {
  stepSession,
  type CancelReason,
  type Checkpoint,
  type CommandKind,
  type CoreCommand,
  type CoreEvent,
  type ParkReason,
  type RecoveryPolicy,
  type Revision,
  type SessionControlState,
  type SessionError,
  type SessionLifecycle,
  type SessionPhase,
  type TurnEndOutcome,
  type TurnRecord,
} from "@inhuman.tools/harness-core";
import { SessionTurn, type SessionDocument } from "@inhuman.tools/harness-model";

export interface FsmStepOutcome {
  readonly commands: readonly CoreCommand[];
  readonly checkpoint: Checkpoint | null;
  readonly rejected: SessionError | null;
}

function seedTurns(doc: SessionDocument): Record<string, TurnRecord> {
  const turns: Record<string, TurnRecord> = {};
  const head = doc.root.head;
  if (head instanceof SessionTurn && !head.completed && !head.cancelled && !head.reducerExited) {
    turns[head.uuid] = {
      turnId: head.uuid,
      status: head.cancelRequested ? { kind: "cancel_requested", reason: "user" } : { kind: "running" },
      compactionHold: null,
    };
  }
  return turns;
}

function checkpointOf(commands: readonly CoreCommand[]): Checkpoint | null {
  for (const cmd of commands) {
    if (cmd.type === "persist_checkpoint") return cmd.checkpoint;
  }
  return null;
}

function rejectedOf(commands: readonly CoreCommand[]): SessionError | null {
  for (const cmd of commands) {
    if (cmd.type === "reject") return cmd.error;
  }
  return null;
}

function summarize(commands: readonly CoreCommand[]): FsmStepOutcome {
  return {
    commands,
    checkpoint: checkpointOf(commands),
    rejected: rejectedOf(commands),
  };
}

export class SessionCoreFsm {
  #state: SessionControlState;
  #everActivated = false;

  constructor(doc: SessionDocument, incarnation: string) {
    this.#state = {
      sessionId: doc.root.sessionId,
      incarnation,
      lifecycle: { phase: "hydrated" },
      revision: doc.revision,
      lastCommittedRevision: doc.revision,
      blockedCheckpoint: null,
      compactionHold: null,
      turns: seedTurns(doc),
      commands: {},
      effects: {},
      callbacks: {},
    };
  }

  get state(): SessionControlState {
    return this.#state;
  }

  get phase(): SessionPhase {
    return this.#state.lifecycle.phase;
  }

  get lifecycle(): SessionLifecycle {
    return this.#state.lifecycle;
  }

  get recovered(): boolean {
    return this.phase !== "hydrated";
  }

  get activated(): boolean {
    return this.#everActivated;
  }

  get parked(): boolean {
    return this.phase === "parked" || this.phase === "disposed";
  }

  get admissionHeld(): boolean {
    return this.#state.blockedCheckpoint !== null || this.#state.compactionHold !== null;
  }

  hasTurn(turnId: string): boolean {
    return Object.hasOwn(this.#state.turns, turnId);
  }

  #step(event: CoreEvent): FsmStepOutcome {
    const next = stepSession(this.#state, event);
    this.#state = next.state;
    return summarize(next.commands);
  }

  recover(policy: RecoveryPolicy = "resume", interruptMessage?: string): FsmStepOutcome {
    if (this.phase !== "hydrated") return summarize([]);
    return this.#step({
      type: "recover",
      incarnation: this.#state.incarnation,
      policy,
      ...(interruptMessage === undefined ? {} : { interrupt_message: interruptMessage }),
    });
  }

  activate(): FsmStepOutcome {
    if (this.phase === "parked" || this.phase === "disposed") return summarize([]);
    if (this.phase === "hydrated") this.recover("resume");
    const outcome = this.#step({
      type: "activate",
      incarnation: this.#state.incarnation,
    });
    if (outcome.rejected === null) this.#everActivated = true;
    return outcome;
  }

  admitCommand(commandId: string, inputDigest: string, command: CommandKind): FsmStepOutcome {
    return this.#step({
      type: "admit_command",
      incarnation: this.#state.incarnation,
      command_id: commandId,
      input_digest: inputDigest,
      command,
    });
  }

  /** Register a turn opened directly on the document (outside `SessionDaemon.startTurn`). */
  ensureTurn(turnId: string): void {
    if (this.phase !== "active" || this.hasTurn(turnId) || this.#state.blockedCheckpoint !== null) return;
    const admitted = this.admitCommand(`direct-turn:${turnId}`, `turn:${turnId}`, {
      kind: "start_turn",
      turn_id: turnId,
      result_json: JSON.stringify({ turnId }),
    });
    if (admitted.checkpoint !== null) {
      this.ackCheckpoint(admitted.checkpoint);
    }
  }

  beginCompaction(turnId: string, revision?: Revision): FsmStepOutcome {
    return this.#step({
      type: "begin_compaction_checkpoint",
      incarnation: this.#state.incarnation,
      turn_id: turnId,
      ...(revision === undefined ? {} : { revision }),
    });
  }

  requestCancel(turnId: string, reason: CancelReason): FsmStepOutcome {
    if (this.parked) return summarize([]);
    return this.#step({
      type: "request_cancel",
      incarnation: this.#state.incarnation,
      turn_id: turnId,
      reason,
    });
  }

  rewind(targetTurnId: string, invalidatedTurnIds: readonly string[]): FsmStepOutcome {
    if (this.phase !== "active") return summarize([]);
    return this.#step({
      type: "rewind",
      incarnation: this.#state.incarnation,
      target_turn_id: targetTurnId,
      invalidated_turn_ids: [...invalidatedTurnIds],
    });
  }

  finishTurn(turnId: string, outcome: TurnEndOutcome): FsmStepOutcome {
    if (this.phase !== "active") return summarize([]);
    const record = this.#state.turns[turnId];
    if (record === undefined || record.status.kind !== "running") return summarize([]);
    const result = this.#step({
      type: "completion_finished",
      incarnation: this.#state.incarnation,
      turn_id: turnId,
      outcome,
    });
    if (result.checkpoint !== null) {
      this.ackCheckpoint(result.checkpoint);
    }
    return result;
  }

  ackCheckpoint(checkpoint: Checkpoint | null, revision?: number): FsmStepOutcome {
    const target = checkpoint ?? this.#state.blockedCheckpoint;
    if (target === null) return summarize([]);
    return this.#step({
      type: "receipt_ack",
      receipt: {
        sessionId: target.sessionId,
        incarnation: target.incarnation,
        revision: Math.max(target.revision, revision ?? target.revision),
      },
    });
  }

  storageFailed(checkpoint: Checkpoint | null, reason: string): FsmStepOutcome {
    const target = checkpoint ?? this.#state.blockedCheckpoint;
    if (target === null || this.parked) return summarize([]);
    return this.#step({
      type: "storage_failed_before_commit",
      incarnation: this.#state.incarnation,
      checkpoint_revision: target.revision,
      reason,
    });
  }

  registerCallback(callbackId: string, parentTurnId: string, workerId: string): FsmStepOutcome {
    if (this.phase !== "active") return summarize([]);
    return this.#step({
      type: "register_callback",
      incarnation: this.#state.incarnation,
      callback_id: callbackId,
      parent_turn_id: parentTurnId,
      worker_id: workerId,
    });
  }

  callbackDelivered(callbackId: string): FsmStepOutcome {
    if (this.phase !== "active") return summarize([]);
    return this.#step({
      type: "callback_delivered",
      incarnation: this.#state.incarnation,
      callback_id: callbackId,
    });
  }

  releaseCallback(callbackId: string): FsmStepOutcome {
    if (this.parked) return summarize([]);
    return this.#step({
      type: "callback_cleanup_requested",
      incarnation: this.#state.incarnation,
      callback_id: callbackId,
    });
  }

  park(reason: ParkReason = "host_park"): FsmStepOutcome {
    if (this.parked) return summarize([]);
    return this.#step({
      type: "park",
      incarnation: this.#state.incarnation,
      reason,
    });
  }

  dispose(): FsmStepOutcome {
    if (this.phase === "disposed") return summarize([]);
    return this.#step({
      type: "dispose",
      incarnation: this.#state.incarnation,
    });
  }
}
