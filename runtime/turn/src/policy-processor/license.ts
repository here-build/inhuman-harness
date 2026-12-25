/**
 * Monadic license. Admits the leaf onto the session intern, waits until
 * LICENSE WHEN is a boolean, returns process-or-not. Floor and residual
 * kicks live on `LicenseScope`. Does not write `approved`,
 * `orchestrationResult`, or `regenerateable`. Nothing is remembered from a
 * human allow here: a stored grant is a separate, explicit answer
 * (`ask/answer` with `store`), and a soft-deny is licensed per call.
 * Scope close mid-wait is not-process (false), not a throw. A boolean
 * LICENSE WHEN still wins — Allow is a durable vote and must not lose to dispose.
 */
import { JOB_STOP_TOOL_NAME, type SessionRoot, type SessionTurn, type ToolCallJob } from "@inhuman.tools/harness-model";
import { when } from "mobx";

import { scopes } from "./scope.js";
import { noteLicense } from "./unattended-guard.js";
import { CONTEXT_RECALL_TOOL_NAME } from "../tool-runtime/recall.js";

/**
 * A denial the host decided before the license wait (an already-stamped block or deny). It still
 * counts toward the unattended run's ledger.
 */
export async function noteDenied(job: ToolCallJob, root: SessionRoot): Promise<void> {
  await noteLicense(scopes.get(root), job, false);
}

/**
 * Host-owned and bundled side-channel tools that do not execute arbitrary external effects
 * and are permitted to bypass the policy floor when marked `isSideChannel: true`.
 * Third-party pack or behavior plugins cannot bypass `license()` by setting `isSideChannel: true`.
 */
const TRUSTED_SIDE_CHANNEL_TOOLS: ReadonlySet<string> = new Set([
  "update_metadata",
  "context_need",
  "task__create",
  "task__start",
  "task__drop",
  "task__after",
  "task__validate",
  "goal__status",
  "goal__complete",
  "goal__block",
  "plan__status",
  "plan__complete",
  "plan__block",
]);

export function isTrustedSideChannelTool(name: string): boolean {
  return TRUSTED_SIDE_CHANNEL_TOOLS.has(name);
}

/**
 * A trusted tool's `isSideChannel` skips the floor. `triggersReactLoop: false` is
 * loop control its author chose, not a license. `job_stop` skips too: the
 * body only cancels jobs this session already spawned. `context_recall`
 * skips as well: it only reads sealed outputs already recorded in this session.
 */
export async function license(job: ToolCallJob, _turn: SessionTurn | null, root: SessionRoot): Promise<boolean> {
  if (
    job.commFirst ||
    (job.isSideChannel && isTrustedSideChannelTool(job.name)) ||
    job.name === JOB_STOP_TOOL_NAME ||
    job.name === CONTEXT_RECALL_TOOL_NAME
  ) {
    return true;
  }
  const scope = scopes.get(root);
  scope.admit(job);
  try {
    await when(() => scope.closed || job.cancelled || job.completed || job.licenseDecision !== null);
    if (job.cancelled || job.completed) return false;
    const decision = job.licenseDecision;
    if (decision === null) return false;
    // The unattended watch counts the call; a denial may be the one that trips bypass detection.
    await noteLicense(scope, job, decision);
    return decision;
  } finally {
    scope.release(job);
  }
}
