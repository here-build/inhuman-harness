import type { PendingApprovalRow, SessionSummaryRow } from "@inhuman.tools/harness-contract";
import type { SessionOverview, SessionRoot } from "@inhuman.tools/harness-model";

import { overviewLight, rowLight, type RowLight } from "./light.js";

export type ShapeReadableDial = {
  readonly pendingApprovals?: { readonly list: readonly PendingApprovalRow[]; readonly synced?: boolean };
  readonly activeSessions?: { readonly list: readonly SessionSummaryRow[]; readonly synced?: boolean };
  readonly recentSessions?: { readonly list: readonly SessionSummaryRow[]; readonly synced?: boolean };
};

/** Session IDs currently blocked on at least one approval request (`ask` or `combined`). */
export function pendingApprovalSessionIds(dial: ShapeReadableDial): Set<string> {
  const ids = new Set<string>();
  for (const approval of dial.pendingApprovals?.list ?? []) {
    if (approval.kind === "ack") continue;
    if (approval.sessionId !== "") ids.add(approval.sessionId);
  }
  return ids;
}

/** Merge `recentSessions` + `activeSessions` LiveShapes (excluding archived rows and subagent children). */
export function shapeSessionsById(dial: ShapeReadableDial): Map<string, SessionSummaryRow> {
  const byId = new Map<string, SessionSummaryRow>();
  for (const row of dial.recentSessions?.list ?? []) {
    if (isTopLevelLiveRow(row)) byId.set(row.sessionId, row);
  }
  for (const row of dial.activeSessions?.list ?? []) {
    if (isTopLevelLiveRow(row)) byId.set(row.sessionId, row);
  }
  return byId;
}

export function anySessionShapeSynced(dial: ShapeReadableDial): boolean {
  return dial.activeSessions?.synced === true || dial.recentSessions?.synced === true;
}

export function shapeSessionsForProject(
  byId: ReadonlyMap<string, SessionSummaryRow>,
  path: string,
): SessionSummaryRow[] {
  const rows: SessionSummaryRow[] = [];
  for (const row of byId.values()) {
    if (row.workspacePath === path) rows.push(row);
  }
  return rows;
}

export function shapeRowLight(row: SessionSummaryRow, pendingIds: ReadonlySet<string>): RowLight {
  if (pendingIds.has(row.sessionId)) return "waiting-for-you";
  if (row.running) return "running";
  return "idle";
}

export function combinedSessionLight(
  attached: SessionRoot | null,
  overview: SessionOverview | undefined,
  shapeRow: SessionSummaryRow | undefined,
  pendingIds: ReadonlySet<string>,
  sessionId: string,
): RowLight {
  if (attached != null) return rowLight(attached, overview);
  if (pendingIds.has(sessionId)) return "waiting-for-you";
  if (overview != null) return overviewLight(overview);
  if (shapeRow != null) return shapeRowLight(shapeRow, pendingIds);
  return "idle";
}

export function isDisplayableShapeSession(
  row: SessionSummaryRow,
  pendingIds: ReadonlySet<string>,
  force: boolean,
): boolean {
  if (force) return true;
  if (pendingIds.has(row.sessionId)) return true;
  if (row.running) return true;
  if (row.title.trim() !== "") return true;
  return row.headTurnId != null && row.headTurnId !== "";
}

function isTopLevelLiveRow(row: SessionSummaryRow): boolean {
  if (row.archivedAtMs != null) return false;
  return row.parentSessionId == null || row.parentSessionId === "";
}
