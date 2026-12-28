import { ShapeStream } from "@electric-sql/client";
import { DisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";
import {
  shapeSubscribeFrameSchema,
  tables,
  type ShapeDeltaFrame,
  type ShapeSubscribeFrame,
  type TableName,
} from "@inhuman.tools/harness-contract/schema";
import {
  LANE_PRIMARY_KEYS,
  compareOrder,
  mintInitialCommitOffset,
  type HarnessKvStore,
  type ScanOrder,
  type ShapeSource,
} from "../index.js";

/**
 * Transport-agnostic ElectricSQL `/v1/shape` message shape (`@electric-sql/client` compatible).
 */
export type ElectricShapeMessage<TRow extends Record<string, unknown> = Record<string, unknown>> = {
  readonly headers: {
    readonly operation?: "insert" | "update" | "delete";
    readonly control?: "up-to-date" | "must-refetch" | "snapshot-end";
    readonly [key: string]: unknown;
  };
  readonly key?: string;
  readonly value?: Partial<TRow>;
  readonly offset?: string;
};

export type ElectricLaneOrderBy = {
  readonly column: string;
  readonly direction: "asc" | "desc";
};

export type ElectricLaneQuerySpec = {
  readonly table: TableName;
  readonly where: string;
  readonly params: readonly string[];
  readonly schema?: string;
  readonly orderBy?: readonly ElectricLaneOrderBy[];
  readonly limit?: number;
};

export type ElectricShapeStreamLike = {
  subscribe(callback: (messages: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void): () => void;
};

export type ElectricShapeStreamFactory = (
  spec: ElectricLaneQuerySpec & {
    readonly shapeUrl: string;
    readonly headers?: Record<string, string>;
    readonly signal: AbortSignal;
    readonly onError: (error: unknown) => void;
  },
) => ElectricShapeStreamLike;

export type ElectricShapeSourceOptions = {
  /** Base Electric server URL (e.g. `http://electric:3000` or `/v1/shape` prefix root). */
  readonly shapeUrl: string;
  /** PostgreSQL schema prefix passed to Electric (`table = "schema.table"` when not `"public"`). */
  readonly schema?: string;
  /** Default kernel ID when `frame.params.kernelId` is omitted (default `"local"`). */
  readonly defaultKernelId?: string;
  /** Optional static headers or dynamic header provider sent to Electric `/v1/shape`. */
  readonly headers?: Record<string, string>;
  /** Optional `HarnessKvStore` used for synchronous `evaluateLane()` point-in-time queries. */
  readonly store?: HarnessKvStore;
  /** Optional error callback when an Electric shape stream reports a transport/protocol error. */
  readonly onError?: (error: unknown, subscriptionId: string) => void;
  /** Optional custom stream factory (primarily for tests or proxies). */
  readonly streamFactory?: ElectricShapeStreamFactory;
};

type StreamState = {
  readonly spec: ElectricLaneQuerySpec;
  materialized: Map<string, Record<string, unknown>>;
  refetchBuffer: Map<string, Record<string, unknown>> | null;
  initialized: boolean;
  refetching: boolean;
  unsub: (() => void) | null;
};

type ActiveSubscription = {
  readonly key: string;
  readonly subscriptionId: string;
  readonly targetKernelId: string;
  readonly frame: ShapeSubscribeFrame;
  readonly spec: ElectricLaneQuerySpec;
  readonly sink: (delta: ShapeDeltaFrame) => void;
  readonly abortController: AbortController;
  readonly primary: StreamState;
  emittedRows: Map<string, Record<string, unknown>>;
  hasEmittedInitial: boolean;
  disposed: boolean;
};

function subscriptionKey(clientId: string, subscriptionId: string): string {
  return `${clientId}\n${subscriptionId}`;
}

export function compileElectricLaneQuery(
  frame: ShapeSubscribeFrame,
  options?: { readonly defaultKernelId?: string; readonly schema?: string },
): ElectricLaneQuerySpec {
  const kernelId = frame.params.kernelId ?? options?.defaultKernelId ?? "local";
  const schema = options?.schema;

  switch (frame.lane) {
    case "kernel_meta":
      return { table: "kernel_state", where: "kernel_id = $1", params: [kernelId], schema };

    case "projects":
      return {
        table: "projects",
        where: "kernel_id = $1",
        params: [kernelId],
        schema,
        orderBy: [{ column: "updatedAtMs", direction: "desc" }],
      };

    case "connections":
      return {
        table: "connections",
        where: "kernel_id = $1",
        params: [kernelId],
        schema,
        orderBy: [{ column: "connectionId", direction: "asc" }],
      };

    case "scope_nodes":
      return {
        table: "scope_nodes",
        where: "kernel_id = $1 AND scope_id = $2",
        params: [kernelId, frame.params.scopeId],
        schema,
      };

    case "session_nodes": {
      const clauses = ["kernel_id = $1", "session_id = $2"];
      const params: string[] = [kernelId, frame.params.sessionId];
      if (frame.params.tag !== undefined) {
        params.push(frame.params.tag);
        clauses.push(`tag = $${params.length}`);
      }
      if (frame.params.isRoot !== undefined) {
        params.push(String(frame.params.isRoot));
        clauses.push(`is_root = $${params.length}`);
      }
      return {
        table: "session_nodes",
        where: clauses.join(" AND "),
        params,
        schema,
      };
    }

    case "active_sessions": {
      const clauses = ["kernel_id = $1", "is_active = $2"];
      const params: string[] = [kernelId, "true"];
      if (frame.params.projectId) {
        params.push(frame.params.projectId);
        clauses.push(`project_id = $${params.length}`);
      }
      if (frame.params.workspacePath) {
        params.push(frame.params.workspacePath);
        clauses.push(`workspace_path = $${params.length}`);
      }
      return {
        table: "sessions",
        where: clauses.join(" AND "),
        params,
        schema,
        orderBy: [{ column: "lastActiveAtMs", direction: "desc" }],
      };
    }

    case "recent_sessions": {
      const clauses = ["kernel_id = $1", "archived_at_ms IS NULL"];
      const params: string[] = [kernelId];
      if (frame.params.projectId) {
        params.push(frame.params.projectId);
        clauses.push(`project_id = $${params.length}`);
      }
      if (frame.params.workspacePath) {
        params.push(frame.params.workspacePath);
        clauses.push(`workspace_path = $${params.length}`);
      }
      if (frame.params.beforeMs !== undefined) {
        params.push(String(frame.params.beforeMs));
        clauses.push(`last_active_at_ms < $${params.length}`);
      }
      return {
        table: "sessions",
        where: clauses.join(" AND "),
        params,
        schema,
        orderBy: [{ column: "lastActiveAtMs", direction: "desc" }],
        ...(frame.params.limit !== undefined ? { limit: frame.params.limit } : {}),
      };
    }

    case "child_sessions":
      return {
        table: "sessions",
        where: "kernel_id = $1 AND parent_session_id = $2",
        params: [kernelId, frame.params.parentSessionId],
        schema,
        orderBy: [{ column: "createdAtMs", direction: "asc" }],
      };

    case "pending_approvals": {
      if (frame.params.sessionId) {
        return {
          table: "pending_approvals",
          where: "kernel_id = $1 AND session_id = $2",
          params: [kernelId, frame.params.sessionId],
          schema,
          orderBy: [{ column: "createdAtMs", direction: "asc" }],
        };
      }
      return {
        table: "pending_approvals",
        where: "kernel_id = $1",
        params: [kernelId],
        schema,
        orderBy: [{ column: "createdAtMs", direction: "asc" }],
      };
    }

    case "grants": {
      const clauses = ["kernel_id = $1"];
      const params: string[] = [kernelId];
      if (frame.params.kind) {
        params.push(frame.params.kind);
        clauses.push(`kind = $${params.length}`);
      }
      if (frame.params.scope) {
        params.push(frame.params.scope);
        clauses.push(`scope = $${params.length}`);
      }
      if (frame.params.scopeKey !== undefined) {
        params.push(frame.params.scopeKey);
        clauses.push(`scope_key = $${params.length}`);
      }
      if (frame.params.sessionId) {
        params.push(frame.params.sessionId);
        clauses.push(`session_id = $${params.length}`);
      }
      return {
        table: "grants",
        where: clauses.join(" AND "),
        params,
        schema,
        orderBy: [{ column: "createdAtMs", direction: "desc" }],
      };
    }

    case "scm_resources": {
      const clauses = ["kernel_id = $1"];
      const params: string[] = [kernelId];
      if (frame.params.scope) {
        params.push(frame.params.scope);
        clauses.push(`scope = $${params.length}`);
      }
      if (frame.params.scopeId) {
        params.push(frame.params.scopeId);
        clauses.push(`scope_id = $${params.length}`);
      }
      if (frame.params.kind) {
        params.push(frame.params.kind);
        clauses.push(`kind = $${params.length}`);
      }
      return {
        table: "scm_resources",
        where: clauses.join(" AND "),
        params,
        schema,
        orderBy: [{ column: "name", direction: "asc" }],
      };
    }

    case "ui_slots": {
      const clauses = ["kernel_id = $1", "session_id = $2"];
      const params: string[] = [kernelId, frame.params.sessionId];
      if (frame.params.slotId) {
        params.push(frame.params.slotId);
        clauses.push(`slot_id = $${params.length}`);
      }
      return {
        table: "ui_slots",
        where: clauses.join(" AND "),
        params,
        schema,
        orderBy: [{ column: "id", direction: "asc" }],
      };
    }
  }
}

function normalizeElectricRow(
  table: TableName,
  raw: Record<string, unknown>,
  keyFallback?: string,
  existing?: Record<string, unknown>,
): { readonly pk: string; readonly row: Record<string, unknown> } {
  const def = tables[table];
  const rawPk = raw[def.keySql] ?? raw[def.key] ?? existing?.[def.key] ?? keyFallback ?? "";
  const pk = String(rawPk);
  const out: Record<string, unknown> = existing !== undefined ? { ...existing, [def.key]: pk } : { [def.key]: pk };

  for (const col of def.columns) {
    const hasSql = Object.hasOwn(raw, col.sql);
    const hasName = Object.hasOwn(raw, col.name);
    if (existing !== undefined && !hasSql && !hasName) {
      continue;
    }
    const rawVal = hasSql ? raw[col.sql] : raw[col.name];
    if (rawVal === undefined || rawVal === null) {
      out[col.name] = null;
    } else if (col.kind === "boolean") {
      out[col.name] = rawVal === true || rawVal === "true" || rawVal === "t" || rawVal === 1;
    } else if (col.kind === "number") {
      out[col.name] = Number(rawVal);
    } else {
      out[col.name] = String(rawVal);
    }
  }

  return { pk, row: out };
}

function extractElectricPrimaryKey(table: TableName, msg: ElectricShapeMessage<Record<string, unknown>>): string {
  const def = tables[table];
  const val = msg.value;
  if (val !== undefined) {
    const rawPk = val[def.keySql] ?? val[def.key];
    if (rawPk !== undefined && rawPk !== null) {
      return String(rawPk);
    }
  }
  const key = msg.key ?? "";
  const slashIdx = key.lastIndexOf("/");
  const rawSegment = slashIdx !== -1 ? key.slice(slashIdx + 1) : key;
  return rawSegment.replaceAll(/^"+|"+$/g, "");
}

function rowsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !Object.is(a[key], b[key])) {
      return false;
    }
  }
  return true;
}

function compareOrderedRows(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  orderBy: readonly ElectricLaneOrderBy[],
  pkField: string,
): number {
  const ordered = compareOrder(a, b, orderBy as ScanOrder<Record<string, unknown>>);
  if (ordered !== 0) return ordered;
  const pkA = String(a[pkField] ?? "");
  const pkB = String(b[pkField] ?? "");
  if (pkA < pkB) return -1;
  if (pkA > pkB) return 1;
  return 0;
}

function sortRows(
  rows: Record<string, unknown>[],
  orderBy: readonly ElectricLaneOrderBy[] | undefined,
  pkField: string,
): Record<string, unknown>[] {
  if (orderBy === undefined || orderBy.length === 0) {
    return rows;
  }
  rows.sort((a, b) => compareOrderedRows(a, b, orderBy, pkField));
  return rows;
}

function createStreamState(spec: ElectricLaneQuerySpec): StreamState {
  return {
    spec,
    materialized: new Map(),
    refetchBuffer: null,
    initialized: false,
    refetching: false,
    unsub: null,
  };
}

function defaultStreamFactory(spec: {
  readonly table: TableName;
  readonly where: string;
  readonly params: readonly string[];
  readonly schema?: string;
  readonly shapeUrl: string;
  readonly headers?: Record<string, string>;
  readonly signal: AbortSignal;
  readonly onError: (error: unknown) => void;
}): ElectricShapeStreamLike {
  const root = spec.shapeUrl.replace(/\/+$/, "");
  const endpoint = root.endsWith("/v1/shape") ? root : `${root}/v1/shape`;
  const qualifiedTable =
    spec.schema !== undefined && spec.schema !== "public"
      ? `${spec.schema}.${tables[spec.table].sql}`
      : tables[spec.table].sql;

  return new ShapeStream<Record<string, unknown>>({
    url: endpoint,
    params: {
      table: qualifiedTable,
      where: spec.where,
      params: [...spec.params],
    },
    ...(spec.headers !== undefined ? { headers: spec.headers } : {}),
    signal: spec.signal,
    onError: (err) => {
      spec.onError(err);
    },
  }) as unknown as ElectricShapeStreamLike;
}

/**
 * `ShapeSource` implementation backed by ElectricSQL `/v1/shape` streams.
 * Converts Electric control/change batches into canonical harness `ShapeDeltaFrame`s
 * matching `CommitDiffShapeSource`, preserving partial updates (`REPLICA IDENTITY DEFAULT`),
 * single-table `active_sessions` (`is_active = true`), and optional bounded `recent_sessions`.
 */
export class ElectricShapeSource extends DisposableClass implements ShapeSource {
  readonly #options: ElectricShapeSourceOptions;
  readonly #streamFactory: ElectricShapeStreamFactory;
  readonly #subscriptions = new Map<string, ActiveSubscription>();
  #offset = mintInitialCommitOffset();

  constructor(options: ElectricShapeSourceOptions) {
    super();
    this.#options = options;
    this.#streamFactory = options.streamFactory ?? defaultStreamFactory;
  }

  @disposableGuard
  subscribe(rawFrame: unknown, sink: (delta: ShapeDeltaFrame) => void, clientId = "local"): () => void {
    const frame = shapeSubscribeFrameSchema.parse(rawFrame);
    const key = subscriptionKey(clientId, frame.subscriptionId);

    const existing = this.#subscriptions.get(key);
    if (existing !== undefined) {
      this.#disposeSubscription(existing);
    }

    const targetKernelId = frame.params.kernelId ?? this.#options.defaultKernelId ?? "local";
    const spec = compileElectricLaneQuery(frame, {
      defaultKernelId: this.#options.defaultKernelId,
      schema: this.#options.schema,
    });
    const abortController = new AbortController();
    const primary = createStreamState(spec);
    const sub: ActiveSubscription = {
      key,
      subscriptionId: frame.subscriptionId,
      targetKernelId,
      frame,
      spec,
      sink,
      abortController,
      primary,
      emittedRows: new Map(),
      hasEmittedInitial: false,
      disposed: false,
    };
    this.#subscriptions.set(key, sub);

    this.#bindStream(sub, primary);

    return () => {
      this.unsubscribe(frame.subscriptionId, clientId);
    };
  }

  #bindStream(sub: ActiveSubscription, state: StreamState): void {
    const stream = this.#streamFactory({
      ...state.spec,
      shapeUrl: this.#options.shapeUrl,
      headers: this.#options.headers,
      signal: sub.abortController.signal,
      onError: (err) => {
        this.#options.onError?.(err, sub.subscriptionId);
      },
    });

    state.unsub = stream.subscribe((messages) => {
      if (sub.disposed || this.disposed) return;
      this.#handleStreamMessages(sub, state, messages);
    });
  }

  #handleStreamMessages(
    sub: ActiveSubscription,
    state: StreamState,
    messages: readonly ElectricShapeMessage<Record<string, unknown>>[],
  ): void {
    let sawReset = false;
    let mutated = false;
    const trackIncremental = sub.hasEmittedInitial && !sub.primary.refetching;
    const touchedPrimaryPks = trackIncremental ? new Set<string>() : undefined;

    for (const msg of messages) {
      if ("headers" in msg && msg.headers.control !== undefined) {
        const control = msg.headers.control;
        if (control === "must-refetch") {
          state.refetchBuffer = new Map();
          state.refetching = true;
          continue;
        }
        if (control === "up-to-date") {
          if (state.refetchBuffer !== null) {
            state.materialized = state.refetchBuffer;
            state.refetchBuffer = null;
            state.refetching = false;
            sawReset = true;
          }
          if (!state.initialized) {
            state.initialized = true;
            sawReset = true;
          }
        }
        continue;
      }

      const op = msg.headers.operation;
      const target = state.refetchBuffer ?? state.materialized;
      const isLiveTarget = state.refetchBuffer === null;
      if (op === "insert" || op === "update") {
        if (msg.value === undefined) continue;
        const keyFallback = extractElectricPrimaryKey(state.spec.table, msg);
        const existing = target.get(keyFallback);
        const { pk, row } = normalizeElectricRow(
          state.spec.table,
          msg.value,
          keyFallback,
          op === "update" ? existing : undefined,
        );
        if (pk !== "") {
          if (row.kernelId !== sub.targetKernelId) {
            if (existing !== undefined) {
              target.delete(pk);
              mutated = true;
              if (isLiveTarget) {
                touchedPrimaryPks?.add(pk);
              }
            }
            continue;
          }
          if (isLiveTarget) {
            touchedPrimaryPks?.add(pk);
          }
          target.set(pk, row);
          mutated = true;
        }
      } else if (op === "delete") {
        const rawKernelId = msg.value?.kernel_id ?? msg.value?.kernelId;
        if (rawKernelId !== undefined && rawKernelId !== null && String(rawKernelId) !== sub.targetKernelId) {
          continue;
        }
        const pk = extractElectricPrimaryKey(state.spec.table, msg);
        if (pk !== "") {
          const existing = target.get(pk);
          if (existing !== undefined) {
            target.delete(pk);
            mutated = true;
            if (isLiveTarget) {
              touchedPrimaryPks?.add(pk);
            }
          }
        }
      }
    }

    const ready = sub.primary.initialized && !sub.primary.refetching;
    if (!ready) {
      return;
    }

    if (!sub.hasEmittedInitial || sawReset) {
      this.#reconcileFull(sub);
    } else if (mutated && touchedPrimaryPks !== undefined && touchedPrimaryPks.size > 0) {
      this.#reconcileIncremental(sub, touchedPrimaryPks);
    }
  }

  #reconcileFull(sub: ActiveSubscription): void {
    const pkField = LANE_PRIMARY_KEYS[sub.frame.lane];
    const isActiveSessions = sub.frame.lane === "active_sessions";
    const rows = isActiveSessions
      ? [...sub.primary.materialized.values()].filter(
          (row) => row.archivedAtMs === null && row.isActive === true,
        )
      : [...sub.primary.materialized.values()];
    sortRows(rows, sub.spec.orderBy, pkField);

    const visible = sub.spec.limit !== undefined ? rows.slice(0, sub.spec.limit) : rows;

    const nextMap = new Map<string, Record<string, unknown>>();
    for (const row of visible) {
      nextMap.set(String(row[pkField]), row);
    }

    sub.hasEmittedInitial = true;
    sub.emittedRows = nextMap;
    this.#offset += 1;
    sub.sink({
      kind: "shape/delta",
      subscriptionId: sub.subscriptionId,
      offset: this.#offset,
      upserts: visible,
      deletes: [],
      reset: true,
    });
  }

  #reconcileIncremental(sub: ActiveSubscription, touchedPks: ReadonlySet<string>): void {
    const pkField = LANE_PRIMARY_KEYS[sub.frame.lane];

    if (sub.spec.limit !== undefined) {
      const visible = sortRows([...sub.primary.materialized.values()], sub.spec.orderBy, pkField).slice(
        0,
        sub.spec.limit,
      );
      const nextMap = new Map<string, Record<string, unknown>>();
      for (const row of visible) {
        nextMap.set(String(row[pkField]), row);
      }

      const deletes: string[] = [];
      for (const oldPk of sub.emittedRows.keys()) {
        if (!nextMap.has(oldPk)) {
          deletes.push(oldPk);
        }
      }

      const upserts: Record<string, unknown>[] = [];
      for (const [pk, row] of nextMap) {
        const prevRow = sub.emittedRows.get(pk);
        if (prevRow === undefined || !rowsEqual(prevRow, row)) {
          upserts.push(row);
        }
      }

      sub.emittedRows = nextMap;
      if (upserts.length === 0 && deletes.length === 0) return;

      this.#offset += 1;
      sub.sink({
        kind: "shape/delta",
        subscriptionId: sub.subscriptionId,
        offset: this.#offset,
        upserts,
        deletes,
      });
      return;
    }

    const deletes: string[] = [];
    const upserts: Record<string, unknown>[] = [];
    const isActiveSessions = sub.frame.lane === "active_sessions";

    for (const pk of touchedPks) {
      const candidate = sub.primary.materialized.get(pk);
      const nextRow =
        candidate !== undefined &&
        (!isActiveSessions || (candidate.archivedAtMs === null && candidate.isActive === true))
          ? candidate
          : undefined;
      const prevRow = sub.emittedRows.get(pk);

      if (nextRow === undefined) {
        if (prevRow !== undefined) {
          sub.emittedRows.delete(pk);
          deletes.push(pk);
        }
      } else if (prevRow === undefined || !rowsEqual(prevRow, nextRow)) {
        sub.emittedRows.set(pk, nextRow);
        upserts.push(nextRow);
      }
    }

    if (upserts.length === 0 && deletes.length === 0) return;
    if (upserts.length > 1) {
      sortRows(upserts, sub.spec.orderBy, pkField);
    }

    this.#offset += 1;
    sub.sink({
      kind: "shape/delta",
      subscriptionId: sub.subscriptionId,
      offset: this.#offset,
      upserts,
      deletes,
    });
  }

  unsubscribe(subscriptionId: string, clientId = "local"): void {
    const key = subscriptionKey(clientId, subscriptionId);
    const sub = this.#subscriptions.get(key);
    if (sub !== undefined) {
      this.#disposeSubscription(sub);
      this.#subscriptions.delete(key);
    }
  }

  unsubscribeClient(clientId: string): void {
    const prefix = `${clientId}\n`;
    for (const key of [...this.#subscriptions.keys()]) {
      if (key.startsWith(prefix)) {
        const sub = this.#subscriptions.get(key);
        if (sub !== undefined) {
          this.#disposeSubscription(sub);
        }
        this.#subscriptions.delete(key);
      }
    }
  }

  async evaluateLane(frame: ShapeSubscribeFrame): Promise<Record<string, unknown>[]> {
    if (this.#options.store === undefined) {
      throw new Error("ElectricShapeSource.evaluateLane requires options.store to be configured");
    }
    const targetKernelId = frame.params.kernelId ?? this.#options.defaultKernelId ?? "local";
    switch (frame.lane) {
      case "kernel_meta":
        return [...(await this.#options.store.scan("kernel_state", { where: { kernelId: targetKernelId } }))];
      case "projects":
        return [
          ...(await this.#options.store.scan("projects", {
            where: { kernelId: targetKernelId },
            orderBy: [{ column: "updatedAtMs", direction: "desc" }],
          })),
        ];
      case "connections":
        return [
          ...(await this.#options.store.scan("connections", {
            where: { kernelId: targetKernelId },
            orderBy: [{ column: "connectionId", direction: "asc" }],
          })),
        ];
      case "scope_nodes":
        return [
          ...(await this.#options.store.scan("scope_nodes", {
            where: { kernelId: targetKernelId, scopeId: frame.params.scopeId },
          })),
        ];
      case "session_nodes":
        return [
          ...(await this.#options.store.scan("session_nodes", {
            where: {
              kernelId: targetKernelId,
              sessionId: frame.params.sessionId,
              ...(frame.params.tag !== undefined ? { tag: frame.params.tag } : {}),
              ...(frame.params.isRoot !== undefined ? { isRoot: frame.params.isRoot } : {}),
            },
          })),
        ];
      case "recent_sessions":
        return [
          ...(await this.#options.store.scan("sessions", {
            where: {
              kernelId: targetKernelId,
              archivedAtMs: null,
              ...(frame.params.projectId ? { projectId: frame.params.projectId } : {}),
              ...(frame.params.workspacePath ? { workspacePath: frame.params.workspacePath } : {}),
              ...(frame.params.beforeMs !== undefined ? { lastActiveAtMs: { lt: frame.params.beforeMs } } : {}),
            },
            orderBy: [{ column: "lastActiveAtMs", direction: "desc" }],
            ...(frame.params.limit !== undefined ? { limit: frame.params.limit } : {}),
          })),
        ];
      case "child_sessions":
        return [
          ...(await this.#options.store.scan("sessions", {
            where: { kernelId: targetKernelId, parentSessionId: frame.params.parentSessionId },
            orderBy: [{ column: "createdAtMs", direction: "asc" }],
          })),
        ];
      case "pending_approvals":
        return [
          ...(await this.#options.store.scan("pending_approvals", {
            where: {
              kernelId: targetKernelId,
              ...(frame.params.sessionId ? { sessionId: frame.params.sessionId } : {}),
            },
            orderBy: [{ column: "createdAtMs", direction: "asc" }],
          })),
        ];
      case "grants":
        return [
          ...(await this.#options.store.scan("grants", {
            where: {
              kernelId: targetKernelId,
              ...(frame.params.kind ? { kind: frame.params.kind } : {}),
              ...(frame.params.scope ? { scope: frame.params.scope } : {}),
              ...(frame.params.scopeKey !== undefined ? { scopeKey: frame.params.scopeKey } : {}),
              ...(frame.params.sessionId ? { sessionId: frame.params.sessionId } : {}),
            },
            orderBy: [{ column: "createdAtMs", direction: "desc" }],
          })),
        ];
      case "scm_resources":
        return [
          ...(await this.#options.store.scan("scm_resources", {
            where: {
              kernelId: targetKernelId,
              ...(frame.params.scope ? { scope: frame.params.scope } : {}),
              ...(frame.params.scopeId ? { scopeId: frame.params.scopeId } : {}),
              ...(frame.params.kind ? { kind: frame.params.kind } : {}),
            },
            orderBy: [{ column: "name", direction: "asc" }],
          })),
        ];
      case "ui_slots":
        return [
          ...(await this.#options.store.scan("ui_slots", {
            where: {
              kernelId: targetKernelId,
              sessionId: frame.params.sessionId,
              ...(frame.params.slotId ? { slotId: frame.params.slotId } : {}),
            },
            orderBy: [{ column: "id", direction: "asc" }],
          })),
        ];
      case "active_sessions":
        return [
          ...(await this.#options.store.scan("sessions", {
            where: {
              kernelId: targetKernelId,
              isActive: true,
              ...(frame.params.projectId ? { projectId: frame.params.projectId } : {}),
              ...(frame.params.workspacePath ? { workspacePath: frame.params.workspacePath } : {}),
            },
            orderBy: [{ column: "lastActiveAtMs", direction: "desc" }],
          })),
        ];
    }
  }

  #disposeSubscription(sub: ActiveSubscription): void {
    sub.disposed = true;
    sub.primary.unsub?.();
    sub.primary.unsub = null;
    sub.abortController.abort();
  }

  protected override dispose(): void {
    for (const sub of this.#subscriptions.values()) {
      this.#disposeSubscription(sub);
    }
    this.#subscriptions.clear();
  }
}
