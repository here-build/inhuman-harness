import {
  planeWireFrameSchema,
  storedModelRowSchema,
  type PingFrame,
  type PlaneWireFrame,
  type PongFrame,
  type PresenceEntryTuple,
  type PresenceQueryFrame,
  type PresenceStateFrame,
  type PresenceUpdateFrame,
  type ShapeDeltaFrame,
  type ShapeSubscribeFrame,
  type ShapeUnsubscribeFrame,
} from "@inhuman.tools/harness-contract/schema";
import type { DocumentContainer, Model, PresenceEntry, SerializedModelRow } from "@inhuman.tools/model";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function encodePlaneFrame(frame: PlaneWireFrame): string {
  return JSON.stringify(frame);
}

/** Validate an already-parsed JSON object record as a plane wire frame without re-parsing JSON. */
export function decodePlaneRecord(record: Record<string, unknown>): PlaneWireFrame | null {
  if (typeof record.kind !== "string") return null;
  if (record.kind === "shape/delta") {
    if (
      typeof record.subscriptionId !== "string" ||
      record.subscriptionId === "" ||
      typeof record.offset !== "number" ||
      !Number.isInteger(record.offset) ||
      record.offset < 0 ||
      !Array.isArray(record.upserts) ||
      !Array.isArray(record.deletes) ||
      (record.reset !== undefined && typeof record.reset !== "boolean") ||
      (record.lane !== undefined && typeof record.lane !== "string")
    ) {
      return null;
    }
    return record as unknown as ShapeDeltaFrame;
  }
  const parsed = planeWireFrameSchema.safeParse(record);
  return parsed.success ? parsed.data : null;
}

export function decodePlaneFrame(raw: unknown): PlaneWireFrame | null {
  let value = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed === "ping" || trimmed === "pong" || trimmed[0] !== "{") return null;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  return decodePlaneRecord(value);
}

export function encodePresenceQuery(room?: string): string {
  const frame: PresenceQueryFrame = room ? { kind: "presence/query", room } : { kind: "presence/query" };
  return JSON.stringify(frame);
}

function toPresenceTuples(entries: readonly PresenceEntry[]): PresenceEntryTuple[] {
  return entries.map(([clientId, state, clock]) =>
    clock === undefined ? [clientId, state] : [clientId, state, clock],
  );
}

export function encodePresenceUpdate(entries: readonly PresenceEntry[], room?: string): string {
  const normalized = toPresenceTuples(entries);
  const frame: PresenceUpdateFrame = room
    ? { kind: "presence/update", room, entries: normalized }
    : { kind: "presence/update", entries: normalized };
  return JSON.stringify(frame);
}

export function encodePresenceState(entries: readonly PresenceEntry[], room?: string): string {
  const normalized = toPresenceTuples(entries);
  const frame: PresenceStateFrame = room
    ? { kind: "presence/state", room, entries: normalized }
    : { kind: "presence/state", entries: normalized };
  return JSON.stringify(frame);
}

export function encodePing(ts?: number): string {
  const frame: PingFrame = ts === undefined ? { kind: "ping" } : { kind: "ping", ts };
  return JSON.stringify(frame);
}

export function encodePong(ts?: number): string {
  const frame: PongFrame = ts === undefined ? { kind: "pong" } : { kind: "pong", ts };
  return JSON.stringify(frame);
}

export function encodeShapeSubscribe(frame: ShapeSubscribeFrame): string {
  return JSON.stringify(frame);
}

export function encodeShapeUnsubscribe(subscriptionId: string): string {
  const frame: ShapeUnsubscribeFrame = { kind: "shape/unsubscribe", subscriptionId };
  return JSON.stringify(frame);
}

export function encodeShapeDelta(frame: ShapeDeltaFrame): string {
  return JSON.stringify(frame);
}

export function applyNodeShapeDelta<TRoot extends Model>(
  container: DocumentContainer<TRoot, any>,
  delta: Pick<ShapeDeltaFrame, "upserts" | "deletes" | "reset">,
): void {
  let rootId: string | undefined;
  let maxRevision: number | undefined;
  const modelUpserts: SerializedModelRow[] = [];

  for (const raw of delta.upserts) {
    const rawRowJson = raw.rowJson ?? raw.row_json;
    if (typeof rawRowJson !== "string") continue;
    const parsedRow = storedModelRowSchema.parse(JSON.parse(rawRowJson));
    modelUpserts.push(parsedRow);

    const isRoot =
      raw.isRoot === true ||
      raw.isRoot === 1 ||
      raw.is_root === true ||
      raw.is_root === 1 ||
      raw.is_root === "true" ||
      raw.is_root === "t";
    if (isRoot) {
      rootId = parsedRow.uuid;
    }
    const rev = typeof raw.revision === "number" ? raw.revision : Number(raw.revision);
    if (Number.isFinite(rev)) {
      maxRevision = maxRevision === undefined ? rev : Math.max(maxRevision, rev);
    }
  }

  container.applyNodeRows({
    rootId,
    revision: maxRevision,
    upserts: modelUpserts,
    deletes: delta.deletes,
    reset: delta.reset,
  });
}

export {
  UPDATE_LANE_NAMES,
  pingFrameSchema,
  planeWireFrameSchema,
  pongFrameSchema,
  presenceFrameSchema,
  presenceQueryFrameSchema,
  presenceStateFrameSchema,
  presenceUpdateFrameSchema,
  shapeDeltaFrameSchema,
  shapeFrameSchema,
  shapeSubscribeFrameSchema,
  shapeUnsubscribeFrameSchema,
  updateLaneNameSchema,
  type ActiveSessionsLaneParams,
  type ActiveSessionsSubscribeFrame,
  type ChildSessionsLaneParams,
  type ChildSessionsSubscribeFrame,
  type ConnectionsLaneParams,
  type ConnectionsSubscribeFrame,
  type GrantsLaneParams,
  type GrantsSubscribeFrame,
  type KernelMetaLaneParams,
  type KernelMetaSubscribeFrame,
  type PendingApprovalsLaneParams,
  type PendingApprovalsSubscribeFrame,
  type PingFrame,
  type PlaneWireFrame,
  type PongFrame,
  type PresenceEntryTuple,
  type PresenceFrame,
  type PresenceQueryFrame,
  type PresenceStateFrame,
  type PresenceUpdateFrame,
  type ProjectsLaneParams,
  type ProjectsSubscribeFrame,
  type RecentSessionsLaneParams,
  type RecentSessionsSubscribeFrame,
  type ScmResourcesLaneParams,
  type ScmResourcesSubscribeFrame,
  type ScopeNodesLaneParams,
  type ScopeNodesSubscribeFrame,
  type SessionNodesLaneParams,
  type SessionNodesSubscribeFrame,
  type ShapeDeltaFrame,
  type ShapeFrame,
  type ShapeSubscribeFrame,
  type ShapeUnsubscribeFrame,
  type UpdateLaneName,
  type UpdateLaneParamsMap,
} from "@inhuman.tools/harness-contract/schema";
