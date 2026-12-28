import type {
  ConnectionRow,
  KernelStateRow,
  PendingApprovalRow,
  ProjectRow,
  ScmResourceRow,
  SessionSummaryRow,
  StoredGrantRow,
  UiSlotRow,
} from "@inhuman.tools/harness-contract/schema";
import { reaction } from "mobx";

import { LiveShape, type ReadonlyTableProjection, type ShapeTransport } from "./live-shape.js";

export type ProjectIndexName = "workspacePath" | "kind";
export type ActiveSessionIndexName = "projectId" | "workspacePath" | "parentSessionId";
export type RecentSessionIndexName = "projectId" | "workspacePath";
export type PendingApprovalIndexName = "sessionId";
export type GrantIndexName = "scope" | "sessionId" | "kind";
export type ScmResourceIndexName = "kind" | "scope" | "scopeId";
export type UiSlotIndexName = "slotId" | "ownerId";

export interface ReadonlyPlaneOptions {
  readonly kernelId?: string;
  readonly graceMs?: number;
  readonly recentSessionsLimit?: number;
  readonly connectAll?: boolean;
}

export interface ReadonlyHarnessPlane extends Disposable {
  readonly kernelMeta: ReadonlyTableProjection<KernelStateRow>;
  readonly projects: ReadonlyTableProjection<ProjectRow, ProjectIndexName>;
  readonly connections: ReadonlyTableProjection<ConnectionRow>;
  readonly activeSessions: ReadonlyTableProjection<SessionSummaryRow, ActiveSessionIndexName>;
  readonly recentSessions: ReadonlyTableProjection<SessionSummaryRow, RecentSessionIndexName>;
  readonly pendingApprovals: ReadonlyTableProjection<PendingApprovalRow, PendingApprovalIndexName>;
  readonly grants: ReadonlyTableProjection<StoredGrantRow, GrantIndexName>;
  readonly scmResources: ReadonlyTableProjection<ScmResourceRow, ScmResourceIndexName>;
  uiSlots(sessionId: string): ReadonlyTableProjection<UiSlotRow, UiSlotIndexName>;
  childSessions(parentSessionId: string): ReadonlyTableProjection<SessionSummaryRow>;
  dispose(): void;
  [Symbol.dispose](): void;
}

export function createReadonlyPlane(transport: ShapeTransport, options?: ReadonlyPlaneOptions): ReadonlyHarnessPlane {
  const kernelParams = options?.kernelId !== undefined ? { kernelId: options.kernelId } : {};
  const shapeOptions = options?.graceMs !== undefined ? { graceMs: options.graceMs } : {};
  const recentSessionsParams =
    options?.recentSessionsLimit !== undefined ? { ...kernelParams, limit: options.recentSessionsLimit } : kernelParams;

  const kernelMetaShape = new LiveShape<string, KernelStateRow>(
    "kernel_meta",
    kernelParams,
    "id",
    undefined,
    transport,
    shapeOptions,
  );
  const projectsShape = new LiveShape<string, ProjectRow, ProjectRow, ProjectIndexName>(
    "projects",
    kernelParams,
    "projectId",
    undefined,
    transport,
    {
      ...shapeOptions,
      indexes: {
        workspacePath: (row) => row.workspacePath,
        kind: (row) => row.kind,
      },
    },
  );
  const connectionsShape = new LiveShape<string, ConnectionRow>(
    "connections",
    kernelParams,
    "id",
    undefined,
    transport,
    shapeOptions,
  );
  const activeSessionsShape = new LiveShape<string, SessionSummaryRow, SessionSummaryRow, ActiveSessionIndexName>(
    "active_sessions",
    kernelParams,
    "sessionId",
    undefined,
    transport,
    {
      ...shapeOptions,
      indexes: {
        projectId: (row) => row.projectId,
        workspacePath: (row) => row.workspacePath,
        parentSessionId: (row) => row.parentSessionId,
      },
    },
  );
  const recentSessionsShape = new LiveShape<string, SessionSummaryRow, SessionSummaryRow, RecentSessionIndexName>(
    "recent_sessions",
    recentSessionsParams,
    "sessionId",
    undefined,
    transport,
    {
      ...shapeOptions,
      indexes: {
        projectId: (row) => row.projectId,
        workspacePath: (row) => row.workspacePath,
      },
    },
  );
  const pendingApprovalsShape = new LiveShape<string, PendingApprovalRow, PendingApprovalRow, PendingApprovalIndexName>(
    "pending_approvals",
    kernelParams,
    "approvalId",
    undefined,
    transport,
    {
      ...shapeOptions,
      indexes: {
        sessionId: (row) => row.sessionId,
      },
    },
  );
  const grantsShape = new LiveShape<string, StoredGrantRow, StoredGrantRow, GrantIndexName>(
    "grants",
    kernelParams,
    "id",
    undefined,
    transport,
    {
      ...shapeOptions,
      indexes: {
        scope: (row) => row.scope,
        sessionId: (row) => row.sessionId,
        kind: (row) => row.kind,
      },
    },
  );
  const scmResourcesShape = new LiveShape<string, ScmResourceRow, ScmResourceRow, ScmResourceIndexName>(
    "scm_resources",
    kernelParams,
    "id",
    undefined,
    transport,
    {
      ...shapeOptions,
      indexes: {
        kind: (row) => row.kind,
        scope: (row) => row.scope,
        scopeId: (row) => row.scopeId,
      },
    },
  );

  const staticShapes = [
    kernelMetaShape,
    projectsShape,
    connectionsShape,
    activeSessionsShape,
    recentSessionsShape,
    pendingApprovalsShape,
    grantsShape,
    scmResourcesShape,
  ] as const;

  if (options?.connectAll === true) {
    for (const shape of staticShapes) {
      shape.connect();
    }
  }

  const uiSlotShapes = new Map<string, LiveShape<string, UiSlotRow, UiSlotRow, UiSlotIndexName>>();
  const childSessionShapes = new Map<string, LiveShape<string, SessionSummaryRow>>();
  let disposed = false;

  const kernelMeta = kernelMetaShape.asReadonly();
  const projects = projectsShape.asReadonly();
  const connections = connectionsShape.asReadonly();
  const activeSessions = activeSessionsShape.asReadonly();
  const recentSessions = recentSessionsShape.asReadonly();
  const pendingApprovals = pendingApprovalsShape.asReadonly();
  const grants = grantsShape.asReadonly();
  const scmResources = scmResourcesShape.asReadonly();

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const shape of staticShapes) {
      shape.dispose();
    }
    for (const shape of uiSlotShapes.values()) {
      shape.dispose();
    }
    uiSlotShapes.clear();
    for (const shape of childSessionShapes.values()) {
      shape.dispose();
    }
    childSessionShapes.clear();
  };

  return Object.freeze({
    kernelMeta,
    projects,
    connections,
    activeSessions,
    recentSessions,
    pendingApprovals,
    grants,
    scmResources,
    uiSlots(sessionId: string): ReadonlyTableProjection<UiSlotRow, UiSlotIndexName> {
      if (disposed) {
        throw new Error("ReadonlyHarnessPlane has been disposed");
      }
      let shape = uiSlotShapes.get(sessionId);
      if (shape === undefined) {
        shape = new LiveShape<string, UiSlotRow, UiSlotRow, UiSlotIndexName>(
          "ui_slots",
          { ...kernelParams, sessionId },
          "id",
          undefined,
          transport,
          {
            ...shapeOptions,
            indexes: {
              slotId: (row) => row.slotId,
              ownerId: (row) => row.ownerId,
            },
          },
        );
        uiSlotShapes.set(sessionId, shape);
      }
      return shape.asReadonly();
    },
    childSessions(parentSessionId: string): ReadonlyTableProjection<SessionSummaryRow> {
      if (disposed) {
        throw new Error("ReadonlyHarnessPlane has been disposed");
      }
      let shape = childSessionShapes.get(parentSessionId);
      if (shape === undefined) {
        shape = new LiveShape<string, SessionSummaryRow>(
          "child_sessions",
          { ...kernelParams, parentSessionId },
          "sessionId",
          undefined,
          transport,
          shapeOptions,
        );
        childSessionShapes.set(parentSessionId, shape);
      }
      return shape.asReadonly();
    },
    dispose,
    [Symbol.dispose]: dispose,
  });
}

export interface ReconcileHandlers<TKey extends string, TSpec> {
  readonly onAdd: (key: TKey, spec: TSpec) => void;
  readonly onUpdate?: (key: TKey, next: TSpec, prev: TSpec) => void;
  readonly onRemove: (key: TKey, prev: TSpec) => void;
}

export interface ReconcileOptions<TSpec = unknown> {
  readonly equals?: (prev: TSpec, next: TSpec) => boolean;
  readonly name?: string;
}

export interface ReconcileHandle extends Disposable {
  dispose(): void;
  [Symbol.dispose](): void;
}

export function reconcileProjection<TKey extends string, TSpec>(
  desired: () => ReadonlyMap<TKey, TSpec>,
  handlers: ReconcileHandlers<TKey, TSpec>,
  options?: ReconcileOptions<TSpec>,
): ReconcileHandle {
  const equals: (prev: TSpec, next: TSpec) => boolean = options?.equals ?? Object.is;
  const active = new Map<TKey, TSpec>();
  const order: TKey[] = [];
  let disposed = false;
  let reconciling = false;
  let pending: ReadonlyMap<TKey, TSpec> | null = null;

  const removeKey = (key: TKey): void => {
    const prev = active.get(key);
    if (prev === undefined && !active.has(key)) return;
    active.delete(key);
    const idx = order.indexOf(key);
    if (idx !== -1) order.splice(idx, 1);
    handlers.onRemove(key, prev as TSpec);
  };

  const apply = (initial: ReadonlyMap<TKey, TSpec>): void => {
    if (disposed) return;
    if (reconciling) {
      pending = new Map(initial);
      return;
    }
    reconciling = true;
    try {
      let current = initial;
      while (!disposed) {
        pending = null;
        for (const key of [...active.keys()]) {
          if (disposed) return;
          if (!current.has(key)) {
            removeKey(key);
          }
        }
        for (const [key, next] of current) {
          if (disposed) return;
          if (!active.has(key)) {
            active.set(key, next);
            order.push(key);
            handlers.onAdd(key, next);
          } else {
            const prev = active.get(key) as TSpec;
            if (!equals(prev, next)) {
              if (handlers.onUpdate !== undefined) {
                active.set(key, next);
                handlers.onUpdate(key, next, prev);
              } else {
                removeKey(key);
                if (disposed) return;
                active.set(key, next);
                order.push(key);
                handlers.onAdd(key, next);
              }
            }
          }
        }
        if (pending === null) break;
        current = pending;
      }
    } finally {
      reconciling = false;
      pending = null;
    }
  };

  const stop = reaction(
    () => new Map(desired()),
    (snapshot) => {
      apply(snapshot);
    },
    {
      fireImmediately: true,
      ...(options?.name !== undefined ? { name: options.name } : {}),
    },
  );

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    pending = null;
    stop();
    const toRemove = order.splice(0).toReversed();
    for (const key of toRemove) {
      const prev = active.get(key);
      if (prev === undefined && !active.has(key)) continue;
      active.delete(key);
      handlers.onRemove(key, prev as TSpec);
    }
    active.clear();
  };

  return Object.freeze({
    dispose,
    [Symbol.dispose]: dispose,
  });
}
