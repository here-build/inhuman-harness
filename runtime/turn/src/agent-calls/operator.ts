/**
 * Operator views over child invocations and bot requests. Same Calls as the graph — no telemetry DB.
 */
import {
  CallJob,
  FailureOutcome,
  SessionRoot,
  SuccessfulOutcome,
  BotCallJob,
} from "@inhuman.tools/harness-model/session";

import { isCallPaused } from "./acceptance.js";
import { completeCallExceptionally } from "./runtime.js";
import type { AgentRuntimeHost, CallsCatalog } from "./types.js";

export type OperatorCallView = {
  readonly requestId: string;
  readonly callerSessionId: string;
  readonly tool: string;
  readonly workerSessionId: string;
  readonly contributionRevision: string;
  readonly state: "admitted" | "accepted" | "running" | "paused" | "terminal";
  readonly blocker: string | null;
  readonly delivery: "pending" | "delivered";
  readonly outcome: unknown | null;
};

export function operatorCallView(call: CallJob, callerSessionId: string, catalog: CallsCatalog): OperatorCallView {
  const stamped = call.outcome;
  const terminal =
    stamped instanceof SuccessfulOutcome
      ? { ok: true as const, value: stamped.value }
      : stamped instanceof FailureOutcome
        ? { ok: false as const, code: stamped.code, message: stamped.message }
        : null;
  const paused = isCallPaused(call, catalog);
  const state: OperatorCallView["state"] = call.completed
    ? "terminal"
    : paused
      ? "paused"
      : call instanceof BotCallJob && call.acceptedAt != null
        ? call.orchestrated
          ? "running"
          : "accepted"
        : call.orchestrated
          ? "running"
          : "admitted";
  const blocker = paused
    ? "disabled"
    : call instanceof BotCallJob && call.diagnostic != null
      ? call.diagnostic.message
      : null;
  return {
    requestId: call.uuid,
    callerSessionId,
    tool: call.name,
    workerSessionId: call.workerSessionId,
    contributionRevision: call instanceof BotCallJob ? call.contributionRevision : "",
    state,
    blocker,
    delivery: call.completed ? "delivered" : "pending",
    outcome: terminal,
  };
}

export function listAgentCalls(root: SessionRoot, catalog: CallsCatalog): OperatorCallView[] {
  const out: OperatorCallView[] = [];
  for (const node of root.motionWork()) {
    if (node instanceof CallJob) out.push(operatorCallView(node, root.sessionId, catalog));
  }
  return out;
}

export function inspectAgentCall(
  root: SessionRoot,
  requestId: string,
  catalog: CallsCatalog,
  load?: (id: string) => CallJob | undefined,
): OperatorCallView | undefined {
  const found = load?.(requestId);
  if (found instanceof CallJob) return operatorCallView(found, root.sessionId, catalog);
  for (const view of listAgentCalls(root, catalog)) {
    if (view.requestId === requestId) return view;
  }
  return undefined;
}

export function cancelAgentCall(
  host: AgentRuntimeHost,
  requestId: string,
  load?: (id: string) => CallJob | undefined,
): boolean {
  let call = load?.(requestId);
  if (call == null) {
    for (const node of host.caller.motionWork()) {
      if (node instanceof CallJob && node.uuid === requestId) {
        call = node;
        break;
      }
    }
  }
  if (!(call instanceof CallJob) || call.completed) return false;
  completeCallExceptionally(call, host, "cancelled");
  return true;
}
