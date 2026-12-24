import type {
  ConnectionRow,
  KernelStateRow,
  ProjectRow,
  ScmResourceRow,
  SessionRow,
  StoredGrantRow,
  UiSlotRow,
} from "@inhuman.tools/harness-contract";
import { type GrantRow, grantSubjectSchema } from "@inhuman.tools/harness-model";
import type { Client } from "@inhuman.tools/harness-sdk";
import { LiveShape, type ReadonlyTableProjection, type ShapeTransport } from "@inhuman.tools/harness-sdk/readonly";

export type TuiLanes = {
  readonly kernelMeta: ReadonlyTableProjection<KernelStateRow>;
  readonly projects: ReadonlyTableProjection<ProjectRow>;
  readonly connections: ReadonlyTableProjection<ConnectionRow>;
  readonly grants: ReadonlyTableProjection<StoredGrantRow, "scope">;
  readonly scmResources: ReadonlyTableProjection<ScmResourceRow, "kind">;
  readonly activeSessions: ReadonlyTableProjection<SessionRow, "projectId">;
  readonly recentSessions: ReadonlyTableProjection<SessionRow>;
  readonly uiSlots: ReadonlyTableProjection<UiSlotRow, "slotId">;
} & Disposable;

const NOOP_TRANSPORT: ShapeTransport = {
  subscribe: () => () => undefined,
};

function createClientTransport(client: Client): ShapeTransport {
  return {
    subscribe(frame, onDelta) {
      return client.subscribeLane(frame, onDelta);
    },
  };
}

/**
 * Open strictly read-only, MobX-backed Electric LiveShape projections across the
 * kernel & runtime lanes consumed by Tea. Safe offline when unit tests construct
 * `Client` without rooms.
 */
export function openTuiLanes(client: Client): TuiLanes {
  const hasKernel = client.kernelProvider !== null;
  const hasSession = client.sessionProvider !== null;
  const transport = createClientTransport(client);

  const kernelMetaShape = new LiveShape<string, KernelStateRow>(
    "kernel_meta",
    {},
    "kernelId",
    undefined,
    hasKernel ? transport : NOOP_TRANSPORT,
  );
  const projectsShape = new LiveShape<string, ProjectRow>(
    "projects",
    {},
    "projectId",
    undefined,
    hasKernel ? transport : NOOP_TRANSPORT,
  );
  const connectionsShape = new LiveShape<string, ConnectionRow>(
    "connections",
    {},
    "connectionId",
    undefined,
    hasKernel ? transport : NOOP_TRANSPORT,
  );
  const grantsActive = hasKernel || hasSession;
  const grantsParams = hasKernel ? {} : hasSession ? { scope: "session", sessionId: client.sessionId } : {};
  const grantsShape = new LiveShape<string, StoredGrantRow, StoredGrantRow, "scope">(
    "grants",
    grantsParams,
    "id",
    undefined,
    grantsActive ? transport : NOOP_TRANSPORT,
    {
      indexes: {
        scope: (row) => row.scope,
      },
    },
  );
  const scmResourcesShape = new LiveShape<string, ScmResourceRow, ScmResourceRow, "kind">(
    "scm_resources",
    {},
    "id",
    undefined,
    hasKernel ? transport : NOOP_TRANSPORT,
    {
      indexes: {
        kind: (row) => row.kind,
      },
    },
  );
  const activeSessionsShape = new LiveShape<string, SessionRow, SessionRow, "projectId">(
    "active_sessions",
    {},
    "sessionId",
    undefined,
    hasKernel ? transport : NOOP_TRANSPORT,
    {
      indexes: {
        projectId: (row) => row.projectId,
      },
    },
  );
  const recentSessionsShape = new LiveShape<string, SessionRow>(
    "recent_sessions",
    { limit: 50 },
    "sessionId",
    undefined,
    hasKernel ? transport : NOOP_TRANSPORT,
  );
  const uiSlotsActive = (hasSession || hasKernel) && client.sessionId !== "";
  const uiSlotsShape = new LiveShape<string, UiSlotRow, UiSlotRow, "slotId">(
    "ui_slots",
    uiSlotsActive ? { sessionId: client.sessionId } : {},
    "id",
    undefined,
    uiSlotsActive ? transport : NOOP_TRANSPORT,
    {
      indexes: {
        slotId: (row) => row.slotId,
      },
    },
  );

  const allShapes = [
    kernelMetaShape,
    projectsShape,
    connectionsShape,
    grantsShape,
    scmResourcesShape,
    activeSessionsShape,
    recentSessionsShape,
    uiSlotsShape,
  ] as const;

  if (hasKernel) {
    kernelMetaShape.connect();
    projectsShape.connect();
    connectionsShape.connect();
    scmResourcesShape.connect();
    activeSessionsShape.connect();
    recentSessionsShape.connect();
  }
  if (grantsActive) {
    grantsShape.connect();
  }
  if (uiSlotsActive) {
    uiSlotsShape.connect();
  }

  return {
    kernelMeta: kernelMetaShape.asReadonly(),
    projects: projectsShape.asReadonly(),
    connections: connectionsShape.asReadonly(),
    grants: grantsShape.asReadonly(),
    scmResources: scmResourcesShape.asReadonly(),
    activeSessions: activeSessionsShape.asReadonly(),
    recentSessions: recentSessionsShape.asReadonly(),
    uiSlots: uiSlotsShape.asReadonly(),
    [Symbol.dispose](): void {
      for (const shape of allShapes) {
        shape.dispose();
      }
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
