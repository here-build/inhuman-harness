import type {
  ConnectionRow,
  KernelStateRow,
  PendingApprovalRow,
  ProjectRow,
  ScmResourceRow,
  ScopeNodeRow,
  SessionNodeRow,
  SessionRow,
  ShapeDeltaFrame,
  StoredGrantRow,
  UiSlotRow,
  UpdateLaneName,
} from "@inhuman.tools/harness-contract/schema";
import { DocumentContainer, Model, model } from "@inhuman.tools/model";

import { applyNodeShapeDelta } from "./frames.js";

@model("harness:peer:doc-root")
export class DocRoot extends Model {}

export type Doc = DocumentContainer<any, any>;
export { DocumentContainer } from "@inhuman.tools/model";

export type CreateDocOptions = {
  readonly guid?: string;
  readonly revision?: number;
  readonly clientId?: number;
  readonly meta?: Record<string, Record<string, unknown>>;
};

export function createDoc(options?: CreateDocOptions): DocumentContainer<DocRoot> {
  const root = new DocRoot();
  return new DocumentContainer<DocRoot>(root, {
    guid: options?.guid,
    revision: options?.revision,
    clientId: options?.clientId,
    meta: options?.meta,
  });
}

/** Canonical Electric / LiveShape row type for each of the 12 update lanes. */
export type UpdateLaneRowMap = {
  kernel_meta: KernelStateRow;
  projects: ProjectRow;
  connections: ConnectionRow;
  scope_nodes: ScopeNodeRow;
  session_nodes: SessionNodeRow;
  active_sessions: SessionRow;
  recent_sessions: SessionRow;
  child_sessions: SessionRow;
  pending_approvals: PendingApprovalRow;
  grants: StoredGrantRow;
  scm_resources: ScmResourceRow;
  ui_slots: UiSlotRow;
};

/** Primary key property name on normalized rows for each of the 12 Electric lanes. */
export const ELECTRIC_LANE_PRIMARY_KEYS: Readonly<Record<UpdateLaneName, string>> = {
  kernel_meta: "id",
  projects: "projectId",
  connections: "id",
  scope_nodes: "id",
  session_nodes: "id",
  active_sessions: "sessionId",
  recent_sessions: "sessionId",
  child_sessions: "sessionId",
  pending_approvals: "approvalId",
  grants: "id",
  scm_resources: "id",
  ui_slots: "id",
};

export type ElectricNodeLane = "scope_nodes" | "session_nodes";

/** True when `lane` carries serialized `@inhuman.tools/model` graph rows for a `DocumentContainer`. */
export function isNodeLane(lane: UpdateLaneName): lane is ElectricNodeLane {
  switch (lane) {
    case "scope_nodes":
    case "session_nodes":
      return true;
    case "kernel_meta":
    case "projects":
    case "connections":
    case "active_sessions":
    case "recent_sessions":
    case "child_sessions":
    case "pending_approvals":
    case "grants":
    case "scm_resources":
    case "ui_slots":
      return false;
  }
}

/**
 * Apply a `shape/delta` frame to `container` when `lane` is one of the two document-node lanes
 * (`scope_nodes` or `session_nodes`). Returns `false` for the 10 relational table/view lanes.
 */
export function applyDocumentLaneDelta<TRoot extends Model>(
  container: DocumentContainer<TRoot, any>,
  lane: UpdateLaneName,
  delta: Pick<ShapeDeltaFrame, "upserts" | "deletes" | "reset">,
): boolean {
  if (!isNodeLane(lane)) return false;
  applyNodeShapeDelta(container, delta);
  return true;
}
