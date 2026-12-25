import { DisposableClass } from "@inhuman.tools/harness-commons";
import {
  shapeSubscribeFrameSchema,
  splitRowPairId,
  type ShapeDeltaFrame,
  type ShapeSubscribeFrame,
  type TableName,
  type UpdateLaneName,
} from "@inhuman.tools/harness-contract/schema";

import { compareOrder, type CommitDiff, type HarnessKvStore, type ScanOrder, type SpaceDiff } from "./kv-store.js";

export const LANE_SOURCE_TABLES: Record<UpdateLaneName, readonly TableName[]> = {
  kernel_meta: ["kernel_state"],
  projects: ["projects"],
  connections: ["connections"],
  scope_nodes: ["scope_nodes"],
  session_nodes: ["session_nodes"],
  active_sessions: ["sessions", "pending_approvals"],
  recent_sessions: ["sessions"],
  child_sessions: ["sessions"],
  pending_approvals: ["pending_approvals"],
  grants: ["grants"],
  scm_resources: ["scm_resources"],
  ui_slots: ["ui_slots"],
};

export const LANE_PRIMARY_KEYS: Record<UpdateLaneName, string> = {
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

export interface ShapeSource extends Disposable {
  subscribe(frame: unknown, sink: (delta: ShapeDeltaFrame) => void, clientId?: string): () => void;
  unsubscribe(subscriptionId: string, clientId?: string): void;
  unsubscribeClient(clientId: string): void;
  evaluateLane?(frame: ShapeSubscribeFrame): Promise<Record<string, unknown>[]>;
}

export type CommitDiffShapeSourceOptions = {
  readonly defaultKernelId?: string;
  readonly onError?: (error: unknown, subscriptionId: string) => void;
};

type ListEvalResult = Map<string, Record<string, unknown>>;

interface ActiveSubscription {
  readonly key: string;
  readonly clientId: string;
  readonly subscriptionId: string;
  readonly frame: ShapeSubscribeFrame;
  readonly cacheKey: string;
  readonly sink: (delta: ShapeDeltaFrame) => void;
  lastRows: Map<string, Record<string, unknown>>;
  readonly bufferedDiffs: CommitDiff[];
  initialized: boolean;
  disposed: boolean;
  refreshing: boolean;
  pendingRefreshOffset: number | null;
}

function subscriptionMapKey(clientId: string, subscriptionId: string): string {
  return `${clientId}\n${subscriptionId}`;
}

function scopeRouteKey(kernelId: string, scopeId: string): string {
  return `${kernelId}\0${scopeId}`;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (!Object.hasOwn(recB, key) || !valuesEqual(recA[key], recB[key])) return false;
  }
  return true;
}

function rowsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (!Object.hasOwn(b, key) || !valuesEqual(a[key], b[key])) return false;
  }
  return true;
}

function buildRowMap(rows: readonly Record<string, unknown>[], pkField: string): ListEvalResult {
  const map: ListEvalResult = new Map();
  for (const row of rows) {
    map.set(String(row[pkField]), row);
  }
  return map;
}

const LANE_ORDER_BY: Partial<Record<UpdateLaneName, ScanOrder<Record<string, unknown>>>> = {
  projects: [{ column: "updatedAtMs", direction: "desc" }],
  connections: [{ column: "connectionId", direction: "asc" }],
  active_sessions: [{ column: "lastActiveAtMs", direction: "desc" }],
  recent_sessions: [{ column: "lastActiveAtMs", direction: "desc" }],
  child_sessions: [{ column: "createdAtMs", direction: "asc" }],
  pending_approvals: [{ column: "createdAtMs", direction: "asc" }],
  grants: [{ column: "createdAtMs", direction: "desc" }],
  scm_resources: [{ column: "name", direction: "asc" }],
  ui_slots: [{ column: "id", direction: "asc" }],
};

function sortLaneUpserts(lane: UpdateLaneName, upserts: Record<string, unknown>[]): Record<string, unknown>[] {
  if (upserts.length > 1) {
    const orderBy = LANE_ORDER_BY[lane];
    if (orderBy !== undefined) {
      upserts.sort((a, b) => compareOrder(a, b, orderBy));
    }
  }
  return upserts;
}

function resolveSpaceDeletes(
  space: SpaceDiff,
  pkField: string,
  targetKernelId: string,
  lastRows: ReadonlyMap<string, Record<string, unknown>>,
): { readonly ok: true; readonly deletedPks: string[] } | { readonly ok: false } {
  if (space.deletes.length === 0) {
    return { ok: true, deletedPks: [] };
  }
  const resolvedDeleteIds = new Set<string>();
  const deletedPks: string[] = [];
  if (space.deletedRows !== undefined) {
    for (const row of space.deletedRows) {
      const rec = row as Record<string, unknown>;
      const pk = String(rec[pkField]);
      resolvedDeleteIds.add(pk);
      if (rec.kernelId === targetKernelId && lastRows.has(pk)) {
        deletedPks.push(pk);
      }
    }
  }
  for (const id of space.deletes) {
    if (!resolvedDeleteIds.has(id) && lastRows.has(id)) {
      return { ok: false };
    }
  }
  return { ok: true, deletedPks };
}

function matchesSimpleListRow(
  frame: Extract<
    ShapeSubscribeFrame,
    { lane: "projects" | "connections" | "child_sessions" | "pending_approvals" | "grants" | "scm_resources" | "ui_slots" }
  >,
  targetKernelId: string,
  row: Record<string, unknown>,
): boolean {
  if (row.kernelId !== targetKernelId) return false;
  switch (frame.lane) {
    case "projects":
    case "connections":
      return true;
    case "child_sessions":
      return row.parentSessionId === frame.params.parentSessionId;
    case "pending_approvals":
      return !frame.params.sessionId || row.sessionId === frame.params.sessionId;
    case "grants":
      return (
        (!frame.params.kind || row.kind === frame.params.kind) &&
        (!frame.params.scope || row.scope === frame.params.scope) &&
        (frame.params.scopeKey === undefined || row.scopeKey === frame.params.scopeKey) &&
        (!frame.params.sessionId || row.sessionId === frame.params.sessionId)
      );
    case "scm_resources":
      return (
        (!frame.params.scope || row.scope === frame.params.scope) &&
        (!frame.params.scopeId || row.scopeId === frame.params.scopeId) &&
        (!frame.params.kind || row.kind === frame.params.kind)
      );
    case "ui_slots":
      return row.sessionId === frame.params.sessionId && (!frame.params.slotId || row.slotId === frame.params.slotId);
  }
}

function matchesRecentSession(
  frame: Extract<ShapeSubscribeFrame, { lane: "recent_sessions" }>,
  targetKernelId: string,
  row: Record<string, unknown>,
): boolean {
  if (row.kernelId !== targetKernelId) return false;
  if (row.archivedAtMs !== null) return false;
  if (frame.params.projectId && row.projectId !== frame.params.projectId) return false;
  if (frame.params.workspacePath && row.workspacePath !== frame.params.workspacePath) return false;
  if (
    frame.params.beforeMs !== undefined &&
    (typeof row.lastActiveAtMs !== "number" || row.lastActiveAtMs >= frame.params.beforeMs)
  ) {
    return false;
  }
  return true;
}

function matchesActiveSessionBase(
  frame: Extract<ShapeSubscribeFrame, { lane: "active_sessions" }>,
  targetKernelId: string,
  row: Record<string, unknown>,
): boolean {
  if (row.kernelId !== targetKernelId) return false;
  if (row.archivedAtMs !== null) return false;
  if (frame.params.projectId && row.projectId !== frame.params.projectId) return false;
  if (frame.params.workspacePath && row.workspacePath !== frame.params.workspacePath) return false;
  return true;
}

function findMinLastActiveRow(
  rows: ReadonlyMap<string, Record<string, unknown>>,
  excludePk?: string,
): { readonly pk: string; readonly lastActiveAtMs: number } | undefined {
  let minPk: string | undefined;
  let minMs = Infinity;
  for (const [pk, row] of rows) {
    if (pk === excludePk) continue;
    const ms = Number(row.lastActiveAtMs ?? 0);
    if (minPk === undefined || ms < minMs) {
      minPk = pk;
      minMs = ms;
    }
  }
  return minPk === undefined ? undefined : { pk: minPk, lastActiveAtMs: minMs };
}

function extractDirectNodeDelta(
  space: SpaceDiff<"scope_nodes" | "session_nodes">,
  scopeField: "scopeId" | "sessionId",
): {
  readonly byRoute: Map<string, { readonly upserts: Record<string, unknown>[]; readonly deletes: string[] }>;
  readonly unknownDeleteIds: string[];
} {
  const byRoute = new Map<string, { readonly upserts: Record<string, unknown>[]; readonly deletes: string[] }>();
  const ensure = (key: string) => {
    let entry = byRoute.get(key);
    if (entry === undefined) {
      entry = { upserts: [], deletes: [] };
      byRoute.set(key, entry);
    }
    return entry;
  };

  for (const row of space.upserts) {
    const rec = row as Record<string, unknown>;
    ensure(scopeRouteKey(String(rec.kernelId), String(rec[scopeField]))).upserts.push(rec);
  }

  const resolvedDeleteIds = new Set<string>();
  const pkField = "id";
  if (space.deletedRows !== undefined) {
    for (const row of space.deletedRows) {
      const rec = row as Record<string, unknown>;
      const id = String(rec[pkField]);
      resolvedDeleteIds.add(id);
      ensure(scopeRouteKey(String(rec.kernelId), String(rec[scopeField]))).deletes.push(id);
    }
  }

  const unknownDeleteIds: string[] = [];
  for (const id of space.deletes) {
    if (!resolvedDeleteIds.has(id)) {
      unknownDeleteIds.push(id);
    }
  }

  return { byRoute, unknownDeleteIds };
}

export class CommitDiffShapeSource extends DisposableClass implements ShapeSource {
  readonly #store: HarnessKvStore;
  readonly #defaultKernelId: string;
  readonly #onError?: (error: unknown, subscriptionId: string) => void;
  readonly #subscriptions = new Map<string, ActiveSubscription>();
  readonly #unsubscribeCommit: () => void;

  constructor(store: HarnessKvStore, options?: CommitDiffShapeSourceOptions) {
    super();
    this.#store = store;
    this.#defaultKernelId = options?.defaultKernelId ?? "local";
    this.#onError = options?.onError;
    this.#unsubscribeCommit = this.#store.onCommit((diff) => this.#handleCommit(diff));
  }

  get store(): HarnessKvStore {
    return this.#store;
  }

  get subscriptionCount(): number {
    return this.#subscriptions.size;
  }

  hasSubscription(subscriptionId: string, clientId = "local"): boolean {
    return this.#subscriptions.has(subscriptionMapKey(clientId, subscriptionId));
  }

  subscribe(rawFrame: unknown, sink: (delta: ShapeDeltaFrame) => void, clientId = "local"): () => void {
    const frame = shapeSubscribeFrameSchema.parse(rawFrame);
    const key = subscriptionMapKey(clientId, frame.subscriptionId);

    const existing = this.#subscriptions.get(key);
    if (existing !== undefined) {
      existing.disposed = true;
    }

    const targetKernelId = frame.params.kernelId ?? this.#defaultKernelId;
    const sub: ActiveSubscription = {
      key,
      clientId,
      subscriptionId: frame.subscriptionId,
      frame,
      cacheKey: `${frame.lane}\0${targetKernelId}\0${JSON.stringify(frame.params)}`,
      sink,
      lastRows: new Map(),
      bufferedDiffs: [],
      initialized: false,
      disposed: false,
      refreshing: false,
      pendingRefreshOffset: null,
    };
    this.#subscriptions.set(key, sub);

    void this.#initializeSubscription(sub);

    return () => {
      this.unsubscribe(frame.subscriptionId, clientId);
    };
  }

  unsubscribe(subscriptionId: string, clientId = "local"): void {
    const key = subscriptionMapKey(clientId, subscriptionId);
    const sub = this.#subscriptions.get(key);
    if (sub !== undefined) {
      sub.disposed = true;
      this.#subscriptions.delete(key);
    }
  }

  unsubscribeClient(clientId: string): void {
    const prefix = `${clientId}\n`;
    for (const key of [...this.#subscriptions.keys()]) {
      if (key.startsWith(prefix)) {
        const sub = this.#subscriptions.get(key);
        if (sub !== undefined) sub.disposed = true;
        this.#subscriptions.delete(key);
      }
    }
  }

  async evaluateLane(frame: ShapeSubscribeFrame): Promise<Record<string, unknown>[]> {
    const targetKernelId = frame.params.kernelId ?? this.#defaultKernelId;
    switch (frame.lane) {
      case "kernel_meta": {
        const rows = await this.#store.scan("kernel_state", {
          where: { kernelId: targetKernelId },
        });
        if (rows.length === 0 && targetKernelId === "local") {
          return [...(await this.#store.scan("kernel_state", { where: { id: "singleton" } }))];
        }
        return [...rows];
      }

      case "projects": {
        const rows = await this.#store.scan("projects", {
          where: { kernelId: targetKernelId },
          orderBy: [{ column: "updatedAtMs", direction: "desc" }],
        });
        return [...rows];
      }

      case "connections": {
        const rows = await this.#store.scan("connections", {
          where: { kernelId: targetKernelId },
          orderBy: [{ column: "connectionId", direction: "asc" }],
        });
        return [...rows];
      }

      case "scope_nodes": {
        const rows = await this.#store.scan("scope_nodes", {
          where: {
            kernelId: targetKernelId,
            scopeId: frame.params.scopeId,
          },
        });
        return [...rows];
      }

      case "session_nodes": {
        const rows = await this.#store.scan("session_nodes", {
          where: {
            kernelId: targetKernelId,
            sessionId: frame.params.sessionId,
          },
        });
        return [...rows];
      }

      case "active_sessions": {
        const projectId = frame.params.projectId;
        const workspacePath = frame.params.workspacePath;
        const baseWhere = {
          kernelId: targetKernelId,
          archivedAtMs: null,
          ...(projectId ? { projectId } : {}),
          ...(workspacePath ? { workspacePath } : {}),
        };
        const [runningRows, approvalRows] = await Promise.all([
          this.#store.scan("sessions", {
            where: { ...baseWhere, running: true },
            orderBy: [{ column: "lastActiveAtMs", direction: "desc" }],
          }),
          this.#store.scan("pending_approvals", {
            where: { kernelId: targetKernelId },
          }),
        ]);
        const runningIds = new Set(runningRows.map((row) => row.sessionId));
        const extraIds = [...new Set(approvalRows.map((row) => row.sessionId).filter((id) => !runningIds.has(id)))];
        if (extraIds.length === 0) {
          return [...runningRows];
        }
        const approvalSessionRows = await this.#store.scan("sessions", {
          where: { ...baseWhere, sessionId: { in: extraIds } },
        });
        const combined = [...runningRows, ...approvalSessionRows];
        combined.sort((a, b) => compareOrder(a, b, [{ column: "lastActiveAtMs", direction: "desc" }]));
        return combined;
      }

      case "recent_sessions": {
        const projectId = frame.params.projectId;
        const workspacePath = frame.params.workspacePath;
        const beforeMs = frame.params.beforeMs;
        const rows = await this.#store.scan("sessions", {
          where: {
            kernelId: targetKernelId,
            archivedAtMs: null,
            ...(projectId ? { projectId } : {}),
            ...(workspacePath ? { workspacePath } : {}),
            ...(beforeMs !== undefined ? { lastActiveAtMs: { lt: beforeMs } } : {}),
          },
          orderBy: [{ column: "lastActiveAtMs", direction: "desc" }],
          limit: frame.params.limit,
        });
        return [...rows];
      }

      case "child_sessions": {
        const rows = await this.#store.scan("sessions", {
          where: {
            kernelId: targetKernelId,
            parentSessionId: frame.params.parentSessionId,
          },
          orderBy: [{ column: "createdAtMs", direction: "asc" }],
        });
        return [...rows];
      }

      case "pending_approvals": {
        const rows = await this.#store.scan("pending_approvals", {
          where: {
            kernelId: targetKernelId,
            ...(frame.params.sessionId ? { sessionId: frame.params.sessionId } : {}),
          },
          orderBy: [{ column: "createdAtMs", direction: "asc" }],
        });
        return [...rows];
      }

      case "grants": {
        const rows = await this.#store.scan("grants", {
          where: {
            kernelId: targetKernelId,
            ...(frame.params.kind ? { kind: frame.params.kind } : {}),
            ...(frame.params.scope ? { scope: frame.params.scope } : {}),
            ...(frame.params.scopeKey !== undefined ? { scopeKey: frame.params.scopeKey } : {}),
            ...(frame.params.sessionId ? { sessionId: frame.params.sessionId } : {}),
          },
          orderBy: [{ column: "createdAtMs", direction: "desc" }],
        });
        return [...rows];
      }

      case "scm_resources": {
        const rows = await this.#store.scan("scm_resources", {
          where: {
            kernelId: targetKernelId,
            ...(frame.params.scope ? { scope: frame.params.scope } : {}),
            ...(frame.params.scopeId ? { scopeId: frame.params.scopeId } : {}),
            ...(frame.params.kind ? { kind: frame.params.kind } : {}),
          },
          orderBy: [{ column: "name", direction: "asc" }],
        });
        return [...rows];
      }

      case "ui_slots": {
        const rows = await this.#store.scan("ui_slots", {
          where: {
            kernelId: targetKernelId,
            sessionId: frame.params.sessionId,
            ...(frame.params.slotId ? { slotId: frame.params.slotId } : {}),
          },
          orderBy: [{ column: "id", direction: "asc" }],
        });
        return [...rows];
      }

      default: {
        const _exhaustive: never = frame;
        throw new Error(`Unhandled lane: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  protected override dispose(): void {
    this.#unsubscribeCommit();
    for (const sub of this.#subscriptions.values()) {
      sub.disposed = true;
    }
    this.#subscriptions.clear();
  }

  async #initializeSubscription(sub: ActiveSubscription): Promise<void> {
    try {
      const startOffset = this.#store.currentOffset;
      const rows = await this.evaluateLane(sub.frame);
      if (sub.disposed || this.disposed) return;

      const isDirectNodeLane = sub.frame.lane === "scope_nodes" || sub.frame.lane === "session_nodes";
      if (!isDirectNodeLane) {
        const pkField = LANE_PRIMARY_KEYS[sub.frame.lane];
        sub.lastRows = buildRowMap(rows, pkField);
      }

      const buffered = sub.bufferedDiffs.splice(0);
      const isResumingUnchanged = sub.frame.offset !== undefined && sub.frame.offset === startOffset;
      const latestBufferedOffset = buffered.length > 0 ? Math.max(...buffered.map((diff) => diff.offset)) : startOffset;

      sub.initialized = true;
      sub.sink({
        kind: "shape/delta",
        subscriptionId: sub.subscriptionId,
        offset: startOffset,
        upserts: isResumingUnchanged ? [] : rows,
        deletes: [],
        reset: !isResumingUnchanged,
      });

      if (buffered.length === 0) return;

      if (isDirectNodeLane) {
        for (const diff of buffered) {
          if (sub.disposed || this.disposed) return;
          this.#applyDirectNodeDiff(sub, diff);
        }
      } else {
        const sourceTables = LANE_SOURCE_TABLES[sub.frame.lane];
        const relevant = buffered.some((diff) => diff.spaces.some((space) => sourceTables.includes(space.table)));
        if (relevant) {
          this.#scheduleListRefresh(sub, latestBufferedOffset);
        }
      }
    } catch (error) {
      if (!sub.disposed && !this.disposed) {
        this.#onError?.(error, sub.subscriptionId);
      }
    }
  }

  #handleCommit(diff: CommitDiff): void {
    const sharedEval = new Map<string, Promise<ListEvalResult>>();
    const spaceByTable = new Map<TableName, SpaceDiff>();
    for (const space of diff.spaces) {
      spaceByTable.set(space.table, space);
    }

    const scopeSpace = spaceByTable.get("scope_nodes") as SpaceDiff<"scope_nodes"> | undefined;
    const sessionSpace = spaceByTable.get("session_nodes") as SpaceDiff<"session_nodes"> | undefined;

    const scopeDelta = scopeSpace !== undefined ? extractDirectNodeDelta(scopeSpace, "scopeId") : undefined;
    const sessionDelta = sessionSpace !== undefined ? extractDirectNodeDelta(sessionSpace, "sessionId") : undefined;

    for (const sub of this.#subscriptions.values()) {
      if (sub.disposed || this.disposed) continue;
      if (!sub.initialized) {
        sub.bufferedDiffs.push(diff);
        continue;
      }

      if (sub.frame.lane === "scope_nodes") {
        if (scopeDelta !== undefined) {
          this.#emitDirectNodeDelta(sub, diff.offset, scopeDelta, sub.frame.params.scopeId);
        }
        continue;
      }

      if (sub.frame.lane === "session_nodes") {
        if (sessionDelta !== undefined) {
          this.#emitDirectNodeDelta(sub, diff.offset, sessionDelta, sub.frame.params.sessionId);
        }
        continue;
      }

      const sourceTables = LANE_SOURCE_TABLES[sub.frame.lane];
      const touched = sourceTables.some((table) => spaceByTable.has(table));
      if (!touched) continue;

      if (!this.#tryApplyIncrementalListDiff(sub, diff.offset, spaceByTable)) {
        this.#scheduleListRefresh(sub, diff.offset, sharedEval);
      }
    }
  }

  #tryApplyIncrementalListDiff(
    sub: ActiveSubscription,
    offset: number,
    spaceByTable: ReadonlyMap<TableName, SpaceDiff>,
  ): boolean {
    if (sub.refreshing) return false;

    const frame = sub.frame;
    const targetKernelId = frame.params.kernelId ?? this.#defaultKernelId;
    const pkField = LANE_PRIMARY_KEYS[frame.lane];

    switch (frame.lane) {
      case "projects":
      case "connections":
      case "child_sessions":
      case "pending_approvals":
      case "grants":
      case "scm_resources":
      case "ui_slots": {
        const table = LANE_SOURCE_TABLES[frame.lane][0]!;
        const space = spaceByTable.get(table);
        if (space === undefined) return true;

        const delResult = resolveSpaceDeletes(space, pkField, targetKernelId, sub.lastRows);
        if (!delResult.ok) return false;

        const deletes = new Set<string>();
        const upserts = new Map<string, Record<string, unknown>>();

        for (const pk of delResult.deletedPks) {
          sub.lastRows.delete(pk);
          deletes.add(pk);
        }

        for (const row of space.upserts) {
          const rec = row as Record<string, unknown>;
          const pk = String(rec[pkField]);
          const prev = sub.lastRows.get(pk);
          if (matchesSimpleListRow(frame, targetKernelId, rec)) {
            if (prev === undefined || !rowsEqual(prev, rec)) {
              sub.lastRows.set(pk, rec);
              upserts.set(pk, rec);
              deletes.delete(pk);
            }
          } else if (prev !== undefined) {
            sub.lastRows.delete(pk);
            upserts.delete(pk);
            deletes.add(pk);
          }
        }

        if (upserts.size > 0 || deletes.size > 0) {
          sub.sink({
            kind: "shape/delta",
            subscriptionId: sub.subscriptionId,
            offset,
            upserts: sortLaneUpserts(frame.lane, [...upserts.values()]),
            deletes: [...deletes],
            reset: false,
          });
        }
        return true;
      }

      case "kernel_meta": {
        const space = spaceByTable.get("kernel_state");
        if (space === undefined) return true;

        if (targetKernelId === "local") {
          for (const existing of sub.lastRows.values()) {
            if (existing.kernelId !== "local") return false;
          }
        }

        const delResult = resolveSpaceDeletes(space, pkField, targetKernelId, sub.lastRows);
        if (!delResult.ok) return false;

        const nextRows = new Map(sub.lastRows);
        for (const pk of delResult.deletedPks) {
          nextRows.delete(pk);
        }
        for (const row of space.upserts) {
          const rec = row as Record<string, unknown>;
          const pk = String(rec[pkField]);
          if (rec.kernelId === targetKernelId) {
            nextRows.set(pk, rec);
          } else {
            nextRows.delete(pk);
          }
        }

        // For kernelId="local", an empty result may need the "singleton" fallback from DB.
        if (targetKernelId === "local" && nextRows.size === 0) {
          return false;
        }

        this.#commitIncrementalRowMapDiff(sub, offset, nextRows);
        return true;
      }

      case "recent_sessions": {
        const space = spaceByTable.get("sessions");
        if (space === undefined) return true;

        const limit = frame.params.limit;
        const wasFull = sub.lastRows.size >= limit;

        const delResult = resolveSpaceDeletes(space, pkField, targetKernelId, sub.lastRows);
        if (!delResult.ok) return false;
        if (delResult.deletedPks.length > 0 && wasFull) return false;

        // Fast path: single upsert, no deletes (hot path for session heartbeats / updates).
        if (delResult.deletedPks.length === 0 && space.upserts.length === 1) {
          const rec = space.upserts[0] as Record<string, unknown>;
          const pk = String(rec[pkField]);
          const prev = sub.lastRows.get(pk);
          const matches = matchesRecentSession(frame, targetKernelId, rec);

          if (prev === undefined && !matches) return true;

          if (prev !== undefined && !matches) {
            if (wasFull) return false;
            sub.lastRows.delete(pk);
            sub.sink({
              kind: "shape/delta",
              subscriptionId: sub.subscriptionId,
              offset,
              upserts: [],
              deletes: [pk],
              reset: false,
            });
            return true;
          }

          if (prev !== undefined && matches) {
            const newMs = Number(rec.lastActiveAtMs ?? 0);
            const prevMs = Number(prev.lastActiveAtMs ?? 0);
            if (wasFull && newMs < prevMs) {
              const minOther = findMinLastActiveRow(sub.lastRows, pk);
              if (minOther === undefined || newMs <= minOther.lastActiveAtMs) {
                return false;
              }
            }
            if (rowsEqual(prev, rec)) return true;
            sub.lastRows.set(pk, rec);
            sub.sink({
              kind: "shape/delta",
              subscriptionId: sub.subscriptionId,
              offset,
              upserts: [rec],
              deletes: [],
              reset: false,
            });
            return true;
          }

          // prev === undefined && matches
          if (!wasFull) {
            sub.lastRows.set(pk, rec);
            sub.sink({
              kind: "shape/delta",
              subscriptionId: sub.subscriptionId,
              offset,
              upserts: [rec],
              deletes: [],
              reset: false,
            });
            return true;
          }

          const minRow = findMinLastActiveRow(sub.lastRows);
          if (minRow === undefined) return false;
          const newMs = Number(rec.lastActiveAtMs ?? 0);
          if (newMs < minRow.lastActiveAtMs) return true;
          if (newMs === minRow.lastActiveAtMs) return false;

          sub.lastRows.delete(minRow.pk);
          sub.lastRows.set(pk, rec);
          sub.sink({
            kind: "shape/delta",
            subscriptionId: sub.subscriptionId,
            offset,
            upserts: [rec],
            deletes: [minRow.pk],
            reset: false,
          });
          return true;
        }

        // General multi-row path.
        const nextRows = new Map(sub.lastRows);
        for (const pk of delResult.deletedPks) {
          nextRows.delete(pk);
        }

        for (const row of space.upserts) {
          const rec = row as Record<string, unknown>;
          const pk = String(rec[pkField]);
          const prev = nextRows.get(pk);
          const matches = matchesRecentSession(frame, targetKernelId, rec);

          if (prev === undefined && !matches) continue;
          if (prev !== undefined && !matches) {
            if (wasFull) return false;
            nextRows.delete(pk);
            continue;
          }
          if (prev !== undefined && matches) {
            const newMs = Number(rec.lastActiveAtMs ?? 0);
            const prevMs = Number(prev.lastActiveAtMs ?? 0);
            if (wasFull && newMs < prevMs) {
              const minOther = findMinLastActiveRow(nextRows, pk);
              if (minOther === undefined || newMs <= minOther.lastActiveAtMs) {
                return false;
              }
            }
            nextRows.set(pk, rec);
            continue;
          }

          // prev === undefined && matches
          if (nextRows.size < limit) {
            nextRows.set(pk, rec);
            continue;
          }
          const minRow = findMinLastActiveRow(nextRows);
          if (minRow === undefined) return false;
          const newMs = Number(rec.lastActiveAtMs ?? 0);
          if (newMs < minRow.lastActiveAtMs) continue;
          if (newMs === minRow.lastActiveAtMs) return false;
          nextRows.delete(minRow.pk);
          nextRows.set(pk, rec);
        }

        this.#commitIncrementalRowMapDiff(sub, offset, nextRows);
        return true;
      }

      case "active_sessions": {
        if (spaceByTable.has("pending_approvals")) return false;
        const space = spaceByTable.get("sessions");
        if (space === undefined) return true;

        const delResult = resolveSpaceDeletes(space, pkField, targetKernelId, sub.lastRows);
        if (!delResult.ok) return false;

        const nextRows = new Map(sub.lastRows);
        for (const pk of delResult.deletedPks) {
          nextRows.delete(pk);
        }

        for (const row of space.upserts) {
          const rec = row as Record<string, unknown>;
          const pk = String(rec[pkField]);
          const matchesBase = matchesActiveSessionBase(frame, targetKernelId, rec);
          if (!matchesBase) {
            nextRows.delete(pk);
            continue;
          }
          if (rec.running === true) {
            nextRows.set(pk, rec);
            continue;
          }
          // Non-running session matching baseWhere might still qualify via pending_approvals.
          return false;
        }

        this.#commitIncrementalRowMapDiff(sub, offset, nextRows);
        return true;
      }

      case "scope_nodes":
      case "session_nodes":
        return false;
    }
  }

  #commitIncrementalRowMapDiff(
    sub: ActiveSubscription,
    offset: number,
    nextRows: Map<string, Record<string, unknown>>,
  ): void {
    const upserts: Record<string, unknown>[] = [];
    const deletes: string[] = [];

    for (const [pk, row] of nextRows) {
      const prevRow = sub.lastRows.get(pk);
      if (prevRow === undefined || !rowsEqual(prevRow, row)) {
        upserts.push(row);
      }
    }
    for (const pk of sub.lastRows.keys()) {
      if (!nextRows.has(pk)) {
        deletes.push(pk);
      }
    }

    if (upserts.length === 0 && deletes.length === 0) return;

    sub.lastRows = nextRows;
    sub.sink({
      kind: "shape/delta",
      subscriptionId: sub.subscriptionId,
      offset,
      upserts: sortLaneUpserts(sub.frame.lane, upserts),
      deletes,
      reset: false,
    });
  }

  #applyDirectNodeDiff(sub: ActiveSubscription, diff: CommitDiff): void {
    if (sub.frame.lane === "scope_nodes") {
      const space = diff.spaces.find((s) => s.table === "scope_nodes") as SpaceDiff<"scope_nodes"> | undefined;
      if (space === undefined) return;
      this.#emitDirectNodeDelta(sub, diff.offset, extractDirectNodeDelta(space, "scopeId"), sub.frame.params.scopeId);
      return;
    }
    if (sub.frame.lane === "session_nodes") {
      const space = diff.spaces.find((s) => s.table === "session_nodes") as SpaceDiff<"session_nodes"> | undefined;
      if (space === undefined) return;
      this.#emitDirectNodeDelta(
        sub,
        diff.offset,
        extractDirectNodeDelta(space, "sessionId"),
        sub.frame.params.sessionId,
      );
    }
  }

  #emitDirectNodeDelta(
    sub: ActiveSubscription,
    offset: number,
    extracted: ReturnType<typeof extractDirectNodeDelta>,
    targetScopeOrSessionId: string,
  ): void {
    const targetKernelId = sub.frame.params.kernelId ?? this.#defaultKernelId;
    const direct = extracted.byRoute.get(scopeRouteKey(targetKernelId, targetScopeOrSessionId));

    let extraDeletes: string[] | undefined;
    if (extracted.unknownDeleteIds.length > 0) {
      let needsFullRescan = false;
      const matched: string[] = [];
      for (const rawId of extracted.unknownDeleteIds) {
        const pair = splitRowPairId(rawId);
        if (pair === null) {
          needsFullRescan = true;
          break;
        }
        const pairScope = pair[0];
        const expectedScope =
          sub.frame.lane === "scope_nodes" && targetKernelId !== "local"
            ? `${targetKernelId}:${targetScopeOrSessionId}`
            : targetScopeOrSessionId;
        if (pairScope === expectedScope) {
          matched.push(rawId);
        }
      }
      if (needsFullRescan) {
        this.#scheduleNodeReset(sub, offset);
        return;
      }
      if (matched.length > 0) {
        extraDeletes = matched;
      }
    }

    const upserts = direct?.upserts ?? [];
    const deletes =
      extraDeletes !== undefined ? [...(direct?.deletes ?? []), ...extraDeletes] : (direct?.deletes ?? []);
    if (upserts.length === 0 && deletes.length === 0) return;

    sub.sink({
      kind: "shape/delta",
      subscriptionId: sub.subscriptionId,
      offset,
      upserts: [...upserts],
      deletes: [...deletes],
      reset: false,
    });
  }

  #scheduleNodeReset(sub: ActiveSubscription, offset: number): void {
    if (sub.refreshing) {
      sub.pendingRefreshOffset = Math.max(sub.pendingRefreshOffset ?? offset, offset);
      return;
    }
    sub.refreshing = true;
    void (async () => {
      let currentOffset = offset;
      while (!sub.disposed && !this.disposed) {
        try {
          const rows = await this.evaluateLane(sub.frame);
          if (sub.disposed || this.disposed) return;
          sub.sink({
            kind: "shape/delta",
            subscriptionId: sub.subscriptionId,
            offset: currentOffset,
            upserts: rows,
            deletes: [],
            reset: true,
          });
        } catch (error) {
          if (!sub.disposed && !this.disposed) {
            this.#onError?.(error, sub.subscriptionId);
          }
        }
        const nextOffset = sub.pendingRefreshOffset;
        sub.pendingRefreshOffset = null;
        if (nextOffset === null) break;
        currentOffset = nextOffset;
      }
      sub.refreshing = false;
    })();
  }

  #scheduleListRefresh(
    sub: ActiveSubscription,
    offset: number,
    sharedEval?: Map<string, Promise<ListEvalResult>>,
  ): void {
    if (sub.refreshing) {
      sub.pendingRefreshOffset = Math.max(sub.pendingRefreshOffset ?? offset, offset);
      return;
    }
    sub.refreshing = true;

    const runOne = async (runOffset: number, memoMap?: Map<string, Promise<ListEvalResult>>) => {
      let evalPromise = memoMap?.get(sub.cacheKey);
      if (evalPromise === undefined) {
        const pkField = LANE_PRIMARY_KEYS[sub.frame.lane];
        evalPromise = this.evaluateLane(sub.frame).then((rows) => buildRowMap(rows, pkField));
        memoMap?.set(sub.cacheKey, evalPromise);
      }
      const newRowMap = await evalPromise;
      if (sub.disposed || this.disposed) return;

      const upserts: Record<string, unknown>[] = [];
      const deletes: string[] = [];

      for (const [pk, row] of newRowMap) {
        const prevRow = sub.lastRows.get(pk);
        if (prevRow === undefined || !rowsEqual(prevRow, row)) {
          upserts.push(row);
        }
      }
      for (const pk of sub.lastRows.keys()) {
        if (!newRowMap.has(pk)) {
          deletes.push(pk);
        }
      }

      if (upserts.length === 0 && deletes.length === 0) return;

      sub.lastRows = newRowMap;

      sub.sink({
        kind: "shape/delta",
        subscriptionId: sub.subscriptionId,
        offset: runOffset,
        upserts,
        deletes,
        reset: false,
      });
    };

    void (async () => {
      let currentOffset = offset;
      let currentMemo = sharedEval;
      while (!sub.disposed && !this.disposed) {
        try {
          await runOne(currentOffset, currentMemo);
        } catch (error) {
          if (!sub.disposed && !this.disposed) {
            this.#onError?.(error, sub.subscriptionId);
          }
        }
        currentMemo = undefined;
        const nextOffset = sub.pendingRefreshOffset;
        sub.pendingRefreshOffset = null;
        if (nextOffset === null) break;
        currentOffset = nextOffset;
      }
      sub.refreshing = false;
    })();
  }
}

export { CommitDiffShapeSource as UpdateLaneHub };
