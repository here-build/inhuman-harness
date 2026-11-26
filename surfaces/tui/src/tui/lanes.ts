import { DisposableClass } from "@inhuman.tools/harness-commons";
import type {
  ConnectionRow,
  KernelStateRow,
  ProjectRow,
  ScmResourceRow,
  SessionRow,
  ShapeDeltaFrame,
  StoredGrantRow,
} from "@inhuman.tools/harness-contract";
import { type GrantRow, grantSubjectSchema } from "@inhuman.tools/harness-model";
import type { Client } from "@inhuman.tools/harness-sdk";
import { observable, runInAction } from "mobx";

export class LaneShape<TRow extends Record<string, unknown>> extends DisposableClass {
  readonly #rows = observable.map<string, TRow>([], { deep: false });
  @observable accessor synced = false;
  @observable accessor offset = 0;
  readonly #unsubscribe: () => void;
  readonly #keyField: keyof TRow & string;

  constructor(keyField: keyof TRow & string, subscribe: (onDelta: (delta: ShapeDeltaFrame) => void) => () => void) {
    super();
    this.#keyField = keyField;
    this.#unsubscribe = subscribe((delta) => this.applyDelta(delta));
  }

  get list(): readonly TRow[] {
    return [...this.#rows.values()];
  }

  get(key: string): TRow | undefined {
    return this.#rows.get(key);
  }

  applyDelta(delta: ShapeDeltaFrame): void {
    runInAction(() => {
      if (delta.reset === true) {
        this.#rows.clear();
      }
      for (const deletedKey of delta.deletes) {
        this.#rows.delete(deletedKey);
      }
      for (const row of delta.upserts) {
        const key = row[this.#keyField];
        if (typeof key === "string" && key !== "") {
          this.#rows.set(key, row as TRow);
        }
      }
      this.offset = delta.offset;
      this.synced = true;
    });
  }

  protected override dispose(): void {
    this.#unsubscribe();
  }
}

export type TuiLanes = {
  readonly kernelMeta: LaneShape<KernelStateRow>;
  readonly projects: LaneShape<ProjectRow>;
  readonly connections: LaneShape<ConnectionRow>;
  readonly grants: LaneShape<StoredGrantRow>;
  readonly scmResources: LaneShape<ScmResourceRow>;
  readonly activeSessions: LaneShape<SessionRow>;
  readonly recentSessions: LaneShape<SessionRow>;
} & Disposable;

let nextSubscriptionSeq = 0;

function subId(lane: string): string {
  return `tui-${lane}-${++nextSubscriptionSeq}`;
}

/**
 * Open MobX-backed Electric LiveShape subscriptions across the kernel & runtime
 * lanes consumed by Tea. Safe offline when unit tests construct `Client` without rooms.
 */
export function openTuiLanes(client: Client): TuiLanes {
  const hasKernel = client.kernelProvider !== null;
  const hasSession = client.sessionProvider !== null;

  const kernelMeta = new LaneShape<KernelStateRow>("kernelId", (onDelta) =>
    hasKernel
      ? client.subscribeLane({ subscriptionId: subId("kernel_meta"), lane: "kernel_meta", params: {} }, onDelta)
      : () => undefined,
  );
  const projects = new LaneShape<ProjectRow>("projectId", (onDelta) =>
    hasKernel
      ? client.subscribeLane({ subscriptionId: subId("projects"), lane: "projects", params: {} }, onDelta)
      : () => undefined,
  );
  const connections = new LaneShape<ConnectionRow>("connectionId", (onDelta) =>
    hasKernel
      ? client.subscribeLane({ subscriptionId: subId("connections"), lane: "connections", params: {} }, onDelta)
      : () => undefined,
  );
  const grants = new LaneShape<StoredGrantRow>("id", (onDelta) => {
    if (hasKernel) {
      return client.subscribeLane({ subscriptionId: subId("grants"), lane: "grants", params: {} }, onDelta);
    }
    if (hasSession) {
      return client.subscribeLane(
        { subscriptionId: subId("grants"), lane: "grants", params: { scope: "session", sessionId: client.sessionId } },
        onDelta,
      );
    }
    return () => undefined;
  });
  const scmResources = new LaneShape<ScmResourceRow>("id", (onDelta) =>
    hasKernel
      ? client.subscribeLane({ subscriptionId: subId("scm_resources"), lane: "scm_resources", params: {} }, onDelta)
      : () => undefined,
  );
  const activeSessions = new LaneShape<SessionRow>("sessionId", (onDelta) =>
    hasKernel
      ? client.subscribeLane({ subscriptionId: subId("active_sessions"), lane: "active_sessions", params: {} }, onDelta)
      : () => undefined,
  );
  const recentSessions = new LaneShape<SessionRow>("sessionId", (onDelta) =>
    hasKernel
      ? client.subscribeLane(
          { subscriptionId: subId("recent_sessions"), lane: "recent_sessions", params: { limit: 50 } },
          onDelta,
        )
      : () => undefined,
  );

  return {
    kernelMeta,
    projects,
    connections,
    grants,
    scmResources,
    activeSessions,
    recentSessions,
    [Symbol.dispose](): void {
      kernelMeta[Symbol.dispose]();
      projects[Symbol.dispose]();
      connections[Symbol.dispose]();
      grants[Symbol.dispose]();
      scmResources[Symbol.dispose]();
      activeSessions[Symbol.dispose]();
      recentSessions[Symbol.dispose]();
    },
  };
}

export function storedGrantToGrantRow(row: StoredGrantRow): GrantRow | null {
  try {
    const rawSubject: unknown = JSON.parse(row.subjectJson);
    const parsedSubject = grantSubjectSchema.safeParse(rawSubject);
    if (!parsedSubject.success) return null;
    return {
      id: row.id,
      ...(row.kind === "ack" ? { kind: "ack" as const } : {}),
      scope: row.scope,
      scopeKey: row.scopeKey,
      subject: parsedSubject.data,
      createdAtMs: row.createdAtMs,
      expiresAtMs: row.expiresAtMs,
      source: row.source,
      label: row.label,
    };
  } catch {
    return null;
  }
}

export function grantsForSession(
  rows: readonly StoredGrantRow[],
  args: {
    readonly sessionId: string;
    readonly projectKeys: ReadonlySet<string>;
    readonly kind: "grant" | "ack";
    readonly nowMs: number;
  },
): GrantRow[] {
  const out: GrantRow[] = [];
  for (const row of rows) {
    if (row.kind !== args.kind) continue;
    if (row.expiresAtMs !== null && row.expiresAtMs <= args.nowMs) continue;
    const matches =
      row.scope === "global" ||
      (row.scope === "session" && (row.sessionId === args.sessionId || row.scopeKey === args.sessionId)) ||
      (row.scope === "project" && args.projectKeys.has(row.scopeKey));
    if (!matches) continue;
    const converted = storedGrantToGrantRow(row);
    if (converted !== null) out.push(converted);
  }
  return out;
}

export function skillDescriptionFromScm(source: string): string {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source);
  if (fm === null) return "";
  for (const line of fm[1]!.split(/\r?\n/)) {
    const match = /^description\s*:\s*(.*)$/.exec(line);
    if (match === null) continue;
    let raw = match[1]!.trim();
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      raw = raw.slice(1, -1);
    }
    return raw;
  }
  return "";
}

export function skillsFromScmRows(
  rows: readonly ScmResourceRow[],
  projectScopeIds: ReadonlySet<string>,
): { readonly scope: "home" | "project"; readonly name: string; readonly description: string }[] {
  const out: { readonly scope: "home" | "project"; readonly name: string; readonly description: string }[] = [];
  for (const row of rows) {
    if (row.kind !== "skill" || row.name === "") continue;
    if (row.scope === "kernel") {
      out.push({
        scope: "home",
        name: row.name,
        description: skillDescriptionFromScm(row.source),
      });
    } else if (row.scope === "project" && projectScopeIds.has(row.scopeId)) {
      out.push({
        scope: "project",
        name: row.name,
        description: skillDescriptionFromScm(row.source),
      });
    }
  }
  return out;
}
