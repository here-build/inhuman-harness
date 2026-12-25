import { prompt } from "@inhuman.tools/harness-commons";
import {
  CompactJob,
  CompletionExpectation,
  CompletionJob,
  DEFAULT_LENGTH_CONTINUATIONS,
  isDeclarativeRoundTool,
  SystemToolJob,
  parseCompactTrigger,
  ProgrammaticJob,
  ReACTChunk,
  reasoningEffortOf,
  SessionRoot,
  SessionTurn,
  ToolCallJob,
  TurnPromptChunk,
  type TurnChunk,
  type RoundGate,
} from "@inhuman.tools/harness-model/session";
import { type ToolCall } from "@inhuman.tools/tool-call-normalize";
import { runInAction } from "mobx";

import {
  ambientConnection,
  ambientCutoff,
  ambientModel,
  isAmbientCompactEnabled,
  type startAmbientCompact,
} from "./ambient-compact.js";
import type { RuntimeDiagnostics, RuntimeNoteLog, TurnSettle } from "./ports.js";
import { assessBoundary, boundaryNote, refreshBoundaryEvents } from "./round-boundary.js";
import { runRoundPipeline } from "./round-pipeline.js";
import { CONTENT_FILTER_STOP, maxRoundsMessage, refusalText, roundCapReached } from "./round-stop.js";
import { toolCallFromResponse } from "./tool-call.js";
import type { TurnResolvers } from "./turn-resolvers.js";
import {
  compactDecision,
  historyBehind,
  stampRetentionClock,
  keepFloors,
  stampCompactInputs,
  sliceCompactZones,
  tailCompactCandidate,
  Transcript,
} from "../context/index.js";
import { isWorkReachable, turnLoopStopped } from "../session/cancel.js";
import {
  joinSystemNotes,
  sealedActorRounds,
  SIDE_CHANNEL_REMINDER_EVERY,
  sideChannelReminderNote,
} from "../session/side-channel-reminder.js";
import { catalogOf } from "../tool-catalog/bindings.js";

/** Sequence rules depend on document data and explicit ports, never a daemon. */
export interface TurnIteratorHost {
  readonly session: SessionRoot;
  readonly resolvers: TurnResolvers;
  readonly notes: RuntimeNoteLog;
  readonly diagnostics?: RuntimeDiagnostics;
  readonly compactKeepTurns: number;
  readonly hardCompactTrigger: string;
  admit(call: ToolCall): ToolCallJob | ProgrammaticJob;
  waitInbound(signal: AbortSignal): Promise<boolean>;
  openRound(resumed: boolean): Promise<boolean>;
  closeRound(settle: TurnSettle): Promise<void>;
  startAmbientCompact(options: Omit<Parameters<typeof startAmbientCompact>[0], "complete" | "inflight">): void;
  /**
   * The loop limits to record on this turn when it starts. Absent means unlimited rounds and
   * the default number of length continuations.
   */
  loopLimits?(turn: SessionTurn): { readonly maxRounds: number; readonly lengthContinuations: number };
  /** True for a third-party MCP server. Absent, or an unknown connection, is local and claims `["local"]`. */
  remoteMcp?(connectionKey: string): boolean;
  /** Optional canonical path resolver (e.g. symlink-aware workspace path resolution) for lane claims. */
  resolvePath?(rawPath: string): string | null;
}

/**
 * Append-and-iterate view of the persisted tape. The doneWork/queue
 * split is the durable cursor; entering a cell is independent of resolving it.
 * No snapshot iterator: appends are visited in this same pass.
 */
function* turnSequence(turn: SessionTurn, signal: AbortSignal): Generator<TurnChunk> {
  while (!turnLoopStopped(turn, signal)) {
    const cell = turn.take();
    if (cell == null) return;
    yield cell;
  }
}

export async function iterateTurn(turn: SessionTurn, host: TurnIteratorHost, signal: AbortSignal): Promise<void> {
  if (turnLoopStopped(turn, signal)) return;
  const session = host.session;
  const connectionId = session.kvs.connection?.trim() ?? "";
  const model = session.kvs.model?.trim() ?? "";
  const reasoningEffort = reasoningEffortOf(session.kvs.reasoningEffort) ?? session.agent.spec.reasoningEffort;
  // Recorded once: a live setting change does not move a turn that is already running.
  turn.stampLoopLimits(host.loopLimits?.(turn) ?? { maxRounds: 0, lengthContinuations: DEFAULT_LENGTH_CONTINUATIONS });
  for (const chunk of turnSequence(turn, signal)) {
    if (turnLoopStopped(turn, signal)) return;
    switch (true) {
      case chunk instanceof CompactJob: {
        await host.resolvers.compact(chunk, signal);
        continue;
      }
      case chunk instanceof TurnPromptChunk:
      case chunk instanceof ReACTChunk: {
        if (chunk instanceof ReACTChunk) {
          if (chunk.decision == null) {
            if (!chunk.roundClosed) {
              const completion = chunk.source?.expectation;
              await host.closeRound(
                completion?.outcome === "failed"
                  ? { ok: false, error: completion.failReason ?? completion.endDetail ?? "model round failed" }
                  : { ok: true, value: completion?.responseText || false },
              );
              if (turnLoopStopped(turn, signal)) return;
              chunk.roundClosed = true;
            }
            const assessed = assessBoundary(turn, chunk, host);
            if (turnLoopStopped(turn, signal)) return;
            const decision = refreshBoundaryEvents(turn, host, assessed);
            turn.commitBoundary(chunk, decision, host.notes.peek(session.sessionId), "");
          }
          if (chunk.decision?.kind !== "advance") continue;
          if (chunk.decision.nextRoundId != null) continue;
        }
        if (turnLoopStopped(turn, signal)) return;
        if (connectionId === "") {
          blockAdmission(turn, chunk, {
            reason: "no-connection",
            detail: "no connection is configured for this session",
          });
          return;
        }
        if (chunk instanceof ReACTChunk && !isWorkReachable(session, turn)) return;
        if (roundCapReached(turn)) {
          blockAdmission(turn, chunk, { reason: "round-limit", detail: maxRoundsMessage(turn.maxRounds ?? 0) });
          return;
        }
        if (chunk instanceof ReACTChunk) chunk.waitingFor = "inbound";
        if (!(await host.waitInbound(signal)) || turnLoopStopped(turn, signal)) return;
        const resumed = turn.doneWork.some(
          (done) => done !== chunk && (done instanceof TurnPromptChunk || done instanceof ReACTChunk),
        );
        if (chunk instanceof ReACTChunk) chunk.waitingFor = "round-hook";
        const opened = await host.openRound(resumed);
        if (turnLoopStopped(turn, signal)) return;
        if (!opened) {
          blockAdmission(turn, chunk, { reason: "plugin-refused", detail: "a plugin refused to open the round" });
          return;
        }
        turn.claimApprovalNotes();
        session.claimSteers(turn);
        session.claimNotices(turn);
        const messages = historyBehind(turn, compactRead(host.compactKeepTurns, session.kvs));
        const completion = new CompletionExpectation({
          promptText: chunk instanceof TurnPromptChunk ? turn.completionMessage : prompt.user``,
          connectionId,
          model,
          messages,
          reasoningEffort,
        });
        const enrichment = boundaryNote(turn, chunk instanceof ReACTChunk ? chunk : null, host);
        completion.systemNote = enrichment.note;
        const frozenNames = turn.tools.entries.map((entry) => entry.name);
        completion.systemNote = joinSystemNotes([
          completion.systemNote,
          sideChannelReminderNote(
            sealedActorRounds(turn),
            SIDE_CHANNEL_REMINDER_EVERY,
            frozenNames.length > 0 ? frozenNames : null,
          ),
        ]);
        runInAction(() => {
          const next = new CompletionJob({ expectation: completion, managesResponse: true });
          turn.admitRound(chunk instanceof ReACTChunk ? chunk : null, next);
          host.notes.consume(session.sessionId, enrichment.noteIds, turn.uuid);
        });
        // R3: read the live inputs once (wall clock, prior warmUntilMs, estimated savings) and record them.
        stampRetentionClock(completion);
        host.diagnostics?.step?.(`turn round ${turn.doneWork.length + turn.queue.length} ${turn.prompt}`);
        host.diagnostics?.trace?.("harness:turn", `round ${turn.uuid} queued=${turn.queue.length}`);
        break;
      }
      case chunk instanceof CompletionJob: {
        const completion = chunk.expectation;
        if (completion == null) break;
        if (!completion.isDone) await host.resolvers.completion(chunk, signal);
        if (turnLoopStopped(turn, signal)) return;
        if (chunk.responseExpanded) break;
        if (completion.outcome !== "successful") {
          turn.finishResponseExpansion(chunk);
          break;
        }
        const filtered = completion.finishReason === CONTENT_FILTER_STOP;
        // Declarative round tools (`update_metadata`, `context_need`) are projection-only facts on
        // `responseCalls` — never admitted as imperative tool jobs.
        const actionCalls = completion.responseCalls.filter((call) => !isDeclarativeRoundTool(call.name));
        const refusals = actionCalls.filter((call) => filtered || call.dropReason !== "");
        const calls = actionCalls.filter((call) => !refusals.includes(call)).map(toolCallFromResponse);
        let cursor = 0;
        const record = (make: () => ToolCallJob | ProgrammaticJob) =>
          runInAction(() => {
            const existing = chunk.responseWork[cursor++];
            if (existing != null) return existing;
            const tool = make();
            turn.recordResponseWork(chunk, tool);
            return tool;
          });
        for (const call of refusals) {
          record(
            () =>
              new SystemToolJob({
                toolCallId: call.toolCallId,
                name: call.name,
                argsJson: "{}",
                humanApprove: false,
                completed: true,
                continuationJson: JSON.stringify({ kind: "none" }),
                triggersReactLoop: false,
                outcomeJson: JSON.stringify({ ok: false, text: refusalText(call.dropReason, filtered) }),
              }),
          );
        }
        for (const call of calls) {
          record(() => host.admit(call));
        }
        const read = compactRead(host.compactKeepTurns, session.kvs);
        const eat = Transcript.fromCells(historyBehind(turn, read));
        const zones = sliceCompactZones(eat, keepFloors(turn.contextNeed, session.kvs, false, read.configFloor));
        const zoneSlice = { prefix: zones.prefix, keep: zones.keep };
        const forced = tailCompactCandidate(turn, parseCompactTrigger(host.hardCompactTrigger), zoneSlice);
        let forcedCompact: CompactJob | null = null;
        if (forced != null) {
          const job = new CompactJob({ reason: forced });
          // F8: the cut's inputs are facts of this job from here on, not live settings.
          stampCompactInputs(job, read.configFloor, session.kvs);
          forcedCompact = job;
        }
        const option = compactDecision(turn, zoneSlice);
        const cutoff = option == null ? null : ambientCutoff(zones.keep);
        const summarizerConnection = ambientConnection(session.kvs, connectionId);
        const summarizer = ambientModel(session.kvs, model);
        if (
          isAmbientCompactEnabled(session.kvs) &&
          option != null &&
          cutoff != null &&
          summarizerConnection !== "" &&
          summarizer !== ""
        ) {
          host.startAmbientCompact({
            home: turn,
            cutoff,
            prefix: zones.prefix,
            focus: option.focus,
            connectionId: summarizerConnection,
            model: summarizer,
            enabled: true,
          });
        }
        turn.finishResponseExpansion(chunk, forcedCompact);
        break;
      }
      case chunk instanceof ToolCallJob:
      case chunk instanceof ProgrammaticJob: {
        const batch: Array<ToolCallJob | ProgrammaticJob> = [chunk];
        while (turn.queue[0] instanceof ToolCallJob || turn.queue[0] instanceof ProgrammaticJob) {
          const next = turn.take();
          if (next instanceof ToolCallJob || next instanceof ProgrammaticJob) batch.push(next);
        }
        for (const item of batch) {
          host.diagnostics?.trace?.(
            "harness:turn",
            `work ${turn.uuid} ${item instanceof ToolCallJob ? item.name : "scheme"} ${item.toolCallId}`,
          );
        }
        const catalog = catalogOf(session);
        const status = await runRoundPipeline(
          batch,
          {
            session,
            entryClass: (name) => catalog?.catalogEntry(name)?.class,
            entryOf: (name) => catalog?.catalogEntry(name),
            remoteMcp: host.remoteMcp,
            resolvePath: host.resolvePath,
            work: (job, workSignal, ctx) => host.resolvers.work(job, workSignal, ctx),
          },
          signal,
        );
        if (status === "aborted" || turnLoopStopped(turn, signal)) return;
        break;
      }
      default:
        break;
    }
  }
}

function blockAdmission(turn: SessionTurn, chunk: TurnPromptChunk | ReACTChunk, gate: RoundGate): void {
  runInAction(() => {
    if (chunk instanceof ReACTChunk && chunk.decision != null) {
      turn.commitBoundary(chunk, { ...chunk.decision, kind: "blocked", ...gate }, chunk.contextNotes, "");
    } else turn.stopLoop(gate.detail);
  });
}

function compactRead(
  configFloor: number,
  kv: Readonly<Record<string, string>>,
): { readonly configFloor: number; readonly kv: Readonly<Record<string, string>> } {
  return { configFloor: Math.max(configFloor, 1), kv };
}
