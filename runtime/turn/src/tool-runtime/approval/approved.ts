/**
 * Cancel and generic outcome stamps on the leaf. Payload construction lives
 * in harness-model. Cancel writes `cancelled`, not `approved`. Human
 * `approvalComment` is a `TurnApprovalNoteChunk`, not this receipt.
 */
import { ApprovableJob, cancelUnstarted } from "@inhuman.tools/harness-model/session";
import { action } from "mobx";

/**
 * Unstarted (or allow-side but not yet BODY) cancel. Does not write
 * `approved` or `orchestrationResult`.
 */
export const cancelUnstartedTool = action((leaf: ApprovableJob, reason?: unknown): void => {
  if (leaf.completed || leaf.cancelled) return;
  cancelUnstarted(leaf, reason);
});
