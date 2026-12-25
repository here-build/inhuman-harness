import type { PendingApprovalRowInsert } from "@inhuman.tools/harness-contract";
import {
  clusterOf,
  fileReadPreparedPath,
  readRootList,
  SessionTurn,
  ToolCallJob,
  type ApprovableJob,
  type SessionRoot,
} from "@inhuman.tools/harness-model/session";

import { glanceAskLine } from "./ask-line.js";

const DETAIL_MAX = 1200;
const HOME_TOP = new Set(["Users", "home", "Volumes", "private"]);

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function renderArgs(job: ApprovableJob): string {
  if (!(job instanceof ToolCallJob) || job.args == null) return "";
  try {
    return clip(JSON.stringify(job.args), DETAIL_MAX);
  } catch {
    return "";
  }
}

function licensedBy(job: ApprovableJob): "floor" | "grant" | "judge" | "resolver" | "pending" {
  if (job.baseLicenseDetail.decision !== true) return "pending";
  if (job.policyResult === "policyApprove") return "floor";
  if (job.grantCovers) return "grant";
  if (job.classifierResult === "allow") return "judge";
  return "resolver";
}

function parentReadFolder(prepared: string): string | undefined {
  if (prepared === "." || prepared === "/" || prepared === "") return undefined;
  const cut = prepared.lastIndexOf("/");
  if (cut <= 0) return undefined;
  const parent = prepared.slice(0, cut);
  if (parent === "/" || parent === "" || !parent.startsWith("/")) return undefined;
  const segs = parent.split("/").filter(Boolean);
  if (segs.length < 2) return undefined;
  if (segs.length === 2 && HOME_TOP.has(segs[0]!)) return undefined;
  return parent;
}

function collectObservedReadPaths(root: SessionRoot): string[] {
  const out = [...readRootList(root.readRoots)];
  if (root.path === "") return out;
  for (const workItem of root.work) {
    if (!(workItem instanceof SessionTurn)) continue;
    for (const leaf of workItem.approvalLeaves) {
      if (leaf.cancelled || !(leaf instanceof ToolCallJob)) continue;
      if (leaf.policyResult === "block") continue;
      const prepared = fileReadPreparedPath(root.path, leaf.name, leaf.args);
      if (prepared !== undefined) out.push(prepared);
    }
  }
  return out;
}

function inferWidenPath(root: SessionRoot, job: ApprovableJob, observedReads: readonly string[]): string | null {
  if (root.path === "" || !(job instanceof ToolCallJob) || clusterOf(job.name) !== "read") return null;
  const prepared = fileReadPreparedPath(root.path, job.name, job.args);
  if (prepared === undefined) return null;
  const parent = parentReadFolder(prepared);
  if (parent === undefined) return null;
  const hasSibling = observedReads.some(
    (other) => other !== prepared && (other === parent || parentReadFolder(other) === parent),
  );
  return hasSibling ? parent : null;
}

export type CollectPendingApprovalsOptions = {
  readonly kernelId?: string;
  readonly now: number;
  readonly previousCreatedAt?: ReadonlyMap<string, number>;
  readonly widenPathFor?: (job: ApprovableJob) => string | null;
  readonly escalatedFromSessionId?: string | null;
};

/**
 * Project every un-settled human ask, ack, or combined ask+ack on `root` into
 * deduplicated `pending_approvals` SQL rows, preserving first-seen `createdAtMs`.
 */
export function collectPendingApprovals(
  root: SessionRoot,
  options: CollectPendingApprovalsOptions,
): PendingApprovalRowInsert[] {
  const kernelId = options.kernelId ?? "local";
  const rows: PendingApprovalRowInsert[] = [];
  const seen = new Set<string>();
  let observedReads: readonly string[] | undefined;

  for (const workItem of root.work) {
    if (!(workItem instanceof SessionTurn)) continue;
    for (const job of workItem.approvalLeaves) {
      if (seen.has(job.uuid)) continue;
      if (job.completed || job.cancelled || job.humanApprove != null || job.commFirst) continue;
      if (job.policyResult === "block" || job.policyResult == null) continue;

      const isAsk = job.needsHumanForTier;
      const canPromptAck =
        job.ackState === "pending" && !job.unattended && (job.baseLicenseDetail.decision === true || isAsk);
      if (!isAsk && !canPromptAck) continue;

      seen.add(job.uuid);
      const kind = isAsk && canPromptAck ? "combined" : canPromptAck ? "ack" : "ask";
      const toolName = job instanceof ToolCallJob ? job.name : job.constructor.name;
      const tier = job.policyResult === "ask" ? "ask" : job.policyResult === "deny" ? "soft-deny" : "allow";
      let widenPath: string | null = null;
      if (isAsk) {
        if (options.widenPathFor !== undefined) {
          widenPath = options.widenPathFor(job);
        } else {
          observedReads ??= collectObservedReadPaths(root);
          widenPath = inferWidenPath(root, job, observedReads);
        }
      }

      rows.push({
        approvalId: job.uuid,
        kernelId,
        sessionId: root.sessionId,
        turnId: workItem.uuid,
        kind,
        tool: toolName,
        object: glanceAskLine(job) || toolName,
        summary: job.policyMessage ?? glanceAskLine(job) ?? "",
        detail: renderArgs(job),
        verdictJson: JSON.stringify({
          tier,
          classes: [...job.policyClasses],
          licensedBy: licensedBy(job),
        }),
        flagsJson: JSON.stringify(
          job.ackFlags.map((flag) => ({
            label: flag.label,
            ...(flag.why === undefined ? {} : { why: flag.why }),
            layer: flag.layer,
          })),
        ),
        grantOptionsJson: JSON.stringify(
          isAsk ? job.grantOptions.map((option) => ({ subject: option.subject, label: option.label })) : [],
        ),
        ackOptionsJson: JSON.stringify(
          canPromptAck ? job.ackOptions.map((option) => ({ subject: option.subject, label: option.label })) : [],
        ),
        widenPath,
        escalatedFromSessionId: options.escalatedFromSessionId ?? null,
        createdAtMs: options.previousCreatedAt?.get(job.uuid) ?? options.now,
      });
    }
  }
  return rows;
}
