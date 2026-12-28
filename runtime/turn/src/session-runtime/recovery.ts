/** Session job recovery is shared by local and embedded hosts. */
import { Job, WorkExpectation } from "@inhuman.tools/harness-model/expectations";
import {
  classifyJobRecovery as coreClassifyJobRecovery,
  type JobRecoveryAction,
  type JobRecoveryFacts,
  type UnknownRecoveryPolicy,
} from "@inhuman.tools/harness-core";
import {
  CallJob,
  ApprovableJob,
  CompletionJob,
  FailureOutcome,
  MCPToolJob,
  ProgrammaticJob,
  cancelUnstarted,
  SessionRoot,
  SessionTurn,
  ToolCallJob,
  WebExtractToolJob,
  WebSearchToolJob,
} from "@inhuman.tools/harness-model/session";
import { getModelTag } from "@inhuman.tools/model";
import { runInAction } from "mobx";

import { closeTurn, restorePendingRound, settleCancelledTurn, type CallsCatalog } from "../agent-calls/index.js";

const UNKNOWN_TEXT = "interrupted by restart; execution outcome unknown";

export type RecoveredJob = {
  readonly job: Job;
  readonly kind: string;
  readonly action: JobRecoveryAction;
};

export type JobRecoveryOptions = {
  readonly catalog?: CallsCatalog;
  readonly releaseCall?: (call: CallJob) => void;
};

function leftoverInFlight(job: Job): boolean {
  if (job instanceof MCPToolJob && job.dispatched) return true;
  if (job instanceof MCPToolJob || job instanceof WebSearchToolJob || job instanceof WebExtractToolJob) {
    const attempt = job.expectation;
    return !attempt.isDone && attempt.startedAtMs != null;
  }
  return false;
}

function toUnknownRecoveryPolicy(policy: unknown): UnknownRecoveryPolicy {
  if (policy === "unknown-no-replay" || policy === "resume-inner" || policy === "resume-queued") return policy;
  return "unspecified";
}

function failOpen(job: Job, code: "crash" | "cancel", text: string): void {
  for (const node of job.work) {
    if (node instanceof WorkExpectation && !node.isDone) node.fail(code, text, "null");
  }
}

function stampUnknown(job: Job): void {
  if (job instanceof CallJob) {
    job.settleResult(new FailureOutcome({ code: "error", message: UNKNOWN_TEXT }));
    return;
  }
  if (job instanceof ToolCallJob || job instanceof ProgrammaticJob) {
    job.outcomeSnap ??= { ok: false, text: UNKNOWN_TEXT };
  }
  failOpen(job, "crash", UNKNOWN_TEXT);
  if (!job.completed) job.markComplete();
}

/** A cancelled job the crash left open closes with a cancel receipt and no open attempt. */
function settleCancelled(job: Job): void {
  if (job instanceof ApprovableJob) cancelUnstarted(job);
  else if (job instanceof ProgrammaticJob) job.outcomeSnap ??= { ok: false, text: "cancelled" };
  failOpen(job, "cancel", "terminated by recovery; outcome unknown");
  if (!job.completed) job.markComplete();
}

/** Classify one job by delegating to `@inhuman.tools/harness-core`. */
function classifyJobRecovery(job: Job): JobRecoveryAction {
  const subject: JobRecoveryFacts["subject"] =
    job instanceof SessionTurn
      ? { kind: "session-turn", cancel_requested: job.cancelRequested }
      : job instanceof ToolCallJob || job instanceof ProgrammaticJob
        ? {
            kind: "receipted",
            has_receipt: job.receiptJson != null && job.receiptJson !== "",
            in_flight_attempt: leftoverInFlight(job),
          }
        : job instanceof CompletionJob
          ? { kind: "completion", attempt_done: job.expectation.isDone }
          : { kind: "generic" };
  return coreClassifyJobRecovery({
    subject,
    state: job.completed ? "completed" : job.cancelled ? "cancelled" : "open",
    orchestrated: job.orchestrated,
    unknownRecovery: toUnknownRecoveryPolicy(job.unknownRecovery),
  });
}

function applyJobRecovery(
  job: Job,
  action: JobRecoveryAction,
  catalog: CallsCatalog | undefined,
  releaseCall?: (call: CallJob) => void,
  session?: SessionRoot,
): void {
  switch (action) {
    case "settled":
    case "dispatch":
      return;
    case "unknown":
      stampUnknown(job);
      return;
    case "cancel":
      if (job instanceof SessionTurn) settleCancelledTurn(job, catalog, releaseCall, session);
      else settleCancelled(job);
      return;
    case "resume-inner":
      if (job instanceof SessionTurn) {
        restorePendingRound(job, { catalog, releaseCall, session });
        // A tape that owes no round has nothing to resume.
        if (!job.reducerExited && !job.openWork && !job.queuedContinuation) {
          closeTurn(job, { kind: "finish" }, { catalog, releaseCall, session });
        }
      }
      return;
  }
}

export function recoverSessionJobs(root: SessionRoot, options: JobRecoveryOptions = {}): RecoveredJob[] {
  const nodes: Job[] = [];
  for (const node of root.motionWork()) {
    if (node instanceof Job) nodes.push(node);
  }
  // A turn re-enters before its children are classified: it reads the round
  // the interruption left open, and the child's recovery closes that round.
  nodes.sort((a, b) => Number(b instanceof SessionTurn) - Number(a instanceof SessionTurn));
  const recovered: RecoveredJob[] = [];
  runInAction(() => {
    for (const job of nodes) {
      const action = classifyJobRecovery(job);
      applyJobRecovery(job, action, options.catalog, options.releaseCall, root);
      recovered.push({ job, kind: getModelTag(job.constructor) ?? job.constructor.name, action });
    }
  });
  return recovered;
}
