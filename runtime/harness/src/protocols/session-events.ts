import type { PendingApprovalRow, UiSlotRow } from "@inhuman.tools/harness-contract/schema";
import type { UiNode } from "@inhuman.tools/harness-core";
import {
  CompletionJob,
  ProgrammaticJob,
  ToolCallJob,
  type SessionDocument,
  type SessionTurn,
} from "@inhuman.tools/harness-model/session";
import { autorun } from "mobx";

import type { HarnessProtocolEvent, HarnessToolCallStatus } from "./port.js";

type ToolEventState = {
  readonly status: HarnessToolCallStatus;
  readonly hasOutput: boolean;
  readonly outputJson: string;
};

function toolStatusOf(job: ToolCallJob | ProgrammaticJob): HarnessToolCallStatus {
  if (job.cancelled) return "failed";
  if (job.completed || job.endedAtMs != null) {
    return job.outcomeSnap?.ok === false ? "failed" : "completed";
  }
  return "in_progress";
}

function isTurnSettled(turn: SessionTurn): boolean {
  return turn.reducerExited || turn.completed || turn.cancelled;
}

function emitToolState(
  sessionId: string,
  turnId: string,
  job: ToolCallJob | ProgrammaticJob,
  seenToolCalls: Map<string, ToolEventState>,
  onEvent: (event: HarnessProtocolEvent) => void,
): void {
  const toolCallId = job.toolCallId !== "" ? job.toolCallId : job.uuid;
  const title = job instanceof ToolCallJob ? job.name : job.toolName;
  const status = toolStatusOf(job);
  const output = job.outcomeSnap;
  const hasOutput = output !== undefined;
  let outputJson = "";
  if (hasOutput) {
    try {
      outputJson = JSON.stringify(output);
    } catch {
      outputJson = String(output);
    }
  }
  const previous = seenToolCalls.get(job.uuid);
  if (previous === undefined) {
    seenToolCalls.set(job.uuid, { status, hasOutput, outputJson });
    onEvent({
      type: "tool_call",
      sessionId,
      turnId,
      toolCallId,
      title,
      status,
      ...(job.args === null ? {} : { rawInput: job.args }),
    });
    if (hasOutput || status === "completed" || status === "failed") {
      onEvent({
        type: "tool_call_update",
        sessionId,
        turnId,
        toolCallId,
        title,
        status,
        ...(hasOutput ? { rawOutput: output } : {}),
      });
    }
    return;
  }
  if (previous.status !== status || previous.hasOutput !== hasOutput || previous.outputJson !== outputJson) {
    seenToolCalls.set(job.uuid, { status, hasOutput, outputJson });
    onEvent({
      type: "tool_call_update",
      sessionId,
      turnId,
      toolCallId,
      title,
      status,
      ...(hasOutput ? { rawOutput: output } : {}),
    });
  }
}

/**
 * Observe a live `SessionDocument` via MobX and emit delta `HarnessProtocolEvent`s.
 * All tracking maps are ephemeral per-subscription framing cursors, never session truth.
 */
export function observeSessionDocumentEvents(
  doc: SessionDocument,
  sessionId: string,
  onEvent: (event: HarnessProtocolEvent) => void,
): () => void {
  let initialized = false;
  const skippedInitialTurns = new Set<string>();
  const seenTurnStarts = new Set<string>();
  const seenTurnFinishes = new Set<string>();
  const lastCompletionText = new Map<string, string>();
  const seenToolCalls = new Map<string, ToolEventState>();

  return autorun(() => {
    const chain = doc.root.liveChain;
    const isInitialPass = !initialized;
    initialized = true;

    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const turn = chain[index]!;
      const turnId = turn.uuid;
      if (isInitialPass && isTurnSettled(turn)) {
        skippedInitialTurns.add(turnId);
        continue;
      }
      if (skippedInitialTurns.has(turnId)) continue;

      if (!seenTurnStarts.has(turnId)) {
        seenTurnStarts.add(turnId);
        onEvent({ type: "turn_started", sessionId, turnId });
      }

      const seenJobs = new Set<string>();
      for (const chunk of [...turn.doneWork, ...turn.queue]) {
        if (chunk instanceof CompletionJob) {
          if (seenJobs.has(chunk.uuid)) continue;
          seenJobs.add(chunk.uuid);
          const nextText = chunk.expectation.responseText;
          const prevText = lastCompletionText.get(chunk.uuid) ?? "";
          if (nextText !== prevText && nextText !== "") {
            const delta = prevText !== "" && nextText.startsWith(prevText) ? nextText.slice(prevText.length) : nextText;
            lastCompletionText.set(chunk.uuid, nextText);
            if (delta !== "") {
              onEvent({ type: "assistant_chunk", sessionId, turnId, text: delta });
            }
          }
          continue;
        }
        if (chunk instanceof ToolCallJob) {
          if (seenJobs.has(chunk.uuid)) continue;
          seenJobs.add(chunk.uuid);
          emitToolState(sessionId, turnId, chunk, seenToolCalls, onEvent);
          continue;
        }
        if (chunk instanceof ProgrammaticJob) {
          if (!seenJobs.has(chunk.uuid)) {
            seenJobs.add(chunk.uuid);
            emitToolState(sessionId, turnId, chunk, seenToolCalls, onEvent);
          }
          for (const child of chunk.children) {
            if (child instanceof ToolCallJob && !seenJobs.has(child.uuid)) {
              seenJobs.add(child.uuid);
              emitToolState(sessionId, turnId, child, seenToolCalls, onEvent);
            }
          }
        }
      }

      if (isTurnSettled(turn) && !seenTurnFinishes.has(turnId)) {
        seenTurnFinishes.add(turnId);
        const outcome: Extract<HarnessProtocolEvent, { type: "turn_finished" }>["outcome"] =
          turn.cancelled || turn.cancelRequested
            ? { kind: "cancelled", reason: "user" }
            : turn.broke !== ""
              ? { kind: "failed", message: turn.broke }
              : { kind: "completed" };
        onEvent({
          type: "turn_finished",
          sessionId,
          turnId,
          outcome,
        });
      }
    }
  });
}

export function projectSlotRow(row: UiSlotRow): HarnessProtocolEvent | null {
  let node: UiNode | null = null;
  try {
    const parsed: unknown = JSON.parse(row.nodeJson);
    if (typeof parsed === "object" && parsed !== null && "type" in parsed && typeof parsed.type === "string") {
      node = parsed as UiNode;
    }
  } catch {
    node = null;
  }
  if (node === null) return null;
  return {
    type: "slot_updated",
    sessionId: row.sessionId,
    slot: row.slotId,
    ownerId: row.ownerId,
    revision: row.revision,
    node,
  };
}

export function projectApprovalRow(row: PendingApprovalRow): HarnessProtocolEvent {
  return {
    type: "approval_requested",
    sessionId: row.sessionId,
    turnId: row.turnId,
    approvalId: row.approvalId,
    title: row.summary || row.object || row.tool || "Approval required",
  };
}
