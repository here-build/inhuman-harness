import { getTableName, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  foreignKey,
  getTableConfig,
  getViewConfig,
  index,
  integer,
  PgDialect,
  pgSchema,
  pgTable,
  pgView,
  primaryKey,
  text,
  uniqueIndex,
  type AnyPgTable,
  type PgTableFn,
  type PgView,
} from "drizzle-orm/pg-core";

import { buildTableDdlStatements, buildViewDdlStatement, extractColumnNameList, type TableDdlSpec } from "./ddl.js";
import { SLOT_IDS } from "./ui.js";

/**
 * Canonical Drizzle PostgreSQL schema factory for the Harness Agent DB runtime (14 tables + 2 views).
 * Uses `pgTable` for `"public"` and `pgSchema(name).table` for tenant-isolated schemas.
 */
export function createHarnessPgTables(schemaName = "public") {
  const table = (schemaName === "public" ? pgTable : pgSchema(schemaName).table) as PgTableFn<string | undefined>;

  const kernel_state = table(
    "kernel_state",
    {
      id: text("id").notNull().default("local"),
      kernelId: text("kernel_id").notNull().default("local"),
      defaultModel: text("default_model").notNull().default(""),
      permissionMode: text("permission_mode").notNull().default("manual"),
      enabledPluginsJson: text("enabled_plugins_json").notNull().default("[]"),
      kvsJson: text("kvs_json").notNull().default("{}"),
      remoteStatusJson: text("remote_status_json").notNull().default("{}"),
      policyWarningsJson: text("policy_warnings_json").notNull().default("[]"),
      projectionJson: text("projection_json").notNull().default("{}"),
      updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
    },
    (t) => [primaryKey({ columns: [t.kernelId, t.id] }), index("idx_kernel_state_kernel").on(t.kernelId)],
  );

  const projects = table(
    "projects",
    {
      projectId: text("project_id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      title: text("title").notNull().default(""),
      kind: text("kind", { enum: ["local", "remote", "virtual"] })
        .notNull()
        .default("local"),
      workspacePath: text("workspace_path"),
      defaultPermissionMode: text("default_permission_mode").notNull().default("manual"),
      authorizationJson: text("authorization_json").notNull().default("{}"),
      repoAuthorizationJson: text("repo_authorization_json").notNull().default(""),
      policyWarningsJson: text("policy_warnings_json").notNull().default("[]"),
      kvsJson: text("kvs_json").notNull().default("{}"),
      lastUsedModelJson: text("last_used_model_json").notNull().default("{}"),
      enabledPluginsJson: text("enabled_plugins_json").notNull().default("[]"),
      pluginConfigsJson: text("plugin_configs_json").notNull().default("{}"),
      botsRosterJson: text("bots_roster_json").notNull().default("{}"),
      trusted: boolean("trusted").notNull().default(false),
      contentHash: text("content_hash"),
      revision: integer("revision").notNull().default(0),
      updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.projectId] }),
      index("idx_projects_kernel").on(t.kernelId, t.updatedAtMs),
      uniqueIndex("idx_projects_kernel_workspace").on(t.kernelId, t.workspacePath),
    ],
  );

  const connections = table(
    "connections",
    {
      id: text("id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      connectionId: text("connection_id").notNull(),
      name: text("name").notNull(),
      driver: text("driver").notNull(),
      abilityClaimJson: text("ability_claim_json").notNull().default("[]"),
      enabled: boolean("enabled").notNull().default(true),
      status: text("status", { enum: ["idle", "connecting", "ready", "needs-auth", "failed", "disabled"] })
        .notNull()
        .default("idle"),
      toolCount: integer("tool_count").notNull().default(0),
      error: text("error").notNull().default(""),
      settingsJson: text("settings_json").notNull().default("{}"),
      modelsJson: text("models_json").notNull().default("[]"),
      modelCapabilitiesJson: text("model_capabilities_json").notNull().default("{}"),
      modelsError: text("models_error").notNull().default(""),
      updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.id] }),
      index("idx_connections_kernel").on(t.kernelId, t.connectionId),
    ],
  );

  const scope_nodes = table(
    "scope_nodes",
    {
      id: text("id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      scopeId: text("scope_id").notNull(),
      nodeId: text("node_id").notNull(),
      tag: text("tag").notNull(),
      isRoot: boolean("is_root").notNull().default(false),
      revision: integer("revision").notNull(),
      rowJson: text("row_json").notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.id] }),
      index("idx_scope_nodes_scope").on(t.scopeId),
      index("idx_scope_nodes_kernel_scope").on(t.kernelId, t.scopeId),
    ],
  );

  const sessions = table(
    "sessions",
    {
      sessionId: text("session_id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      projectId: text("project_id").notNull().default(""),
      title: text("title").notNull().default(""),
      workspacePath: text("workspace_path").notNull().default(""),
      mode: text("mode", { enum: ["assistant", "agentic"] })
        .notNull()
        .default("assistant"),
      permissionMode: text("permission_mode").notNull().default("manual"),
      running: boolean("running").notNull().default(false),
      headTurnId: text("head_turn_id"),
      parentSessionId: text("parent_session_id"),
      parentCallId: text("parent_call_id"),
      depth: integer("depth").notNull().default(0),
      revision: integer("revision").notNull().default(0),
      createdAtMs: bigint("created_at_ms", { mode: "number" }).notNull(),
      lastActiveAtMs: bigint("last_active_at_ms", { mode: "number" }).notNull(),
      archivedAtMs: bigint("archived_at_ms", { mode: "number" }),
      pendingApprovalCount: integer("pending_approval_count").notNull().default(0),
      isActive: boolean("is_active").notNull().default(false),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.sessionId] }),
      index("idx_sessions_active_recent").on(t.archivedAtMs, t.running, t.lastActiveAtMs),
      index("idx_sessions_kernel_active_recent").on(t.kernelId, t.archivedAtMs, t.running, t.lastActiveAtMs),
      index("idx_sessions_kernel_is_active").on(t.kernelId, t.isActive, t.lastActiveAtMs),
      index("idx_sessions_parent").on(t.parentSessionId, t.parentCallId),
      index("idx_sessions_workspace").on(t.workspacePath, t.lastActiveAtMs),
      index("idx_sessions_kernel_project").on(t.kernelId, t.projectId, t.lastActiveAtMs),
    ],
  );

  const pending_approvals = table(
    "pending_approvals",
    {
      approvalId: text("approval_id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      sessionId: text("session_id").notNull(),
      turnId: text("turn_id").notNull(),
      kind: text("kind", { enum: ["ask", "ack", "combined"] }).notNull(),
      tool: text("tool").notNull().default(""),
      object: text("object").notNull(),
      summary: text("summary").notNull(),
      detail: text("detail").notNull().default(""),
      verdictJson: text("verdict_json").notNull().default("{}"),
      flagsJson: text("flags_json").notNull().default("[]"),
      grantOptionsJson: text("grant_options_json").notNull().default("[]"),
      ackOptionsJson: text("ack_options_json").notNull().default("[]"),
      widenPath: text("widen_path"),
      escalatedFromSessionId: text("escalated_from_session_id"),
      createdAtMs: bigint("created_at_ms", { mode: "number" }).notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.approvalId] }),
      foreignKey({
        columns: [t.kernelId, t.sessionId],
        foreignColumns: [sessions.kernelId, sessions.sessionId],
        name: "pending_approvals_kernel_id_session_id_sessions_fk",
      }).onDelete("cascade"),
      index("idx_pending_approvals_session").on(t.sessionId),
      index("idx_pending_approvals_kernel_session").on(t.kernelId, t.sessionId),
    ],
  );

  const grants = table(
    "grants",
    {
      id: text("id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      kind: text("kind", { enum: ["grant", "ack"] })
        .notNull()
        .default("grant"),
      scope: text("scope", { enum: ["session", "project", "bot", "global"] }).notNull(),
      scopeKey: text("scope_key").notNull().default(""),
      sessionId: text("session_id"),
      subjectJson: text("subject_json").notNull(),
      label: text("label").notNull().default(""),
      source: text("source", { enum: ["prompt", "settings"] })
        .notNull()
        .default("prompt"),
      createdAtMs: bigint("created_at_ms", { mode: "number" }).notNull(),
      expiresAtMs: bigint("expires_at_ms", { mode: "number" }),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.id] }),
      foreignKey({
        columns: [t.kernelId, t.sessionId],
        foreignColumns: [sessions.kernelId, sessions.sessionId],
        name: "grants_kernel_id_session_id_sessions_fk",
      }).onDelete("cascade"),
      index("idx_grants_kernel_scope").on(t.kernelId, t.scope, t.scopeKey),
      index("idx_grants_kernel_session").on(t.kernelId, t.sessionId),
    ],
  );

  const session_turns = table(
    "session_turns",
    {
      turnId: text("turn_id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      sessionId: text("session_id").notNull(),
      ordinal: integer("ordinal").notNull(),
      prompt: text("prompt").notNull(),
      status: text("status", { enum: ["running", "completed", "cancelled", "failed", "interrupted"] }).notNull(),
      cancelRequested: boolean("cancel_requested").notNull().default(false),
      reducerExited: boolean("reducer_exited").notNull().default(false),
      startedAtMs: bigint("started_at_ms", { mode: "number" }).notNull(),
      endedAtMs: bigint("ended_at_ms", { mode: "number" }),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.turnId] }),
      foreignKey({
        columns: [t.kernelId, t.sessionId],
        foreignColumns: [sessions.kernelId, sessions.sessionId],
        name: "session_turns_kernel_id_session_id_sessions_fk",
      }).onDelete("cascade"),
      index("idx_session_turns_order").on(t.sessionId, t.ordinal),
      index("idx_session_turns_kernel_order").on(t.kernelId, t.sessionId, t.ordinal),
    ],
  );

  const session_nodes = table(
    "session_nodes",
    {
      id: text("id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      sessionId: text("session_id").notNull(),
      nodeId: text("node_id").notNull(),
      tag: text("tag").notNull(),
      isRoot: boolean("is_root").notNull().default(false),
      revision: integer("revision").notNull(),
      rowJson: text("row_json").notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.id] }),
      foreignKey({
        columns: [t.kernelId, t.sessionId],
        foreignColumns: [sessions.kernelId, sessions.sessionId],
        name: "session_nodes_kernel_id_session_id_sessions_fk",
      }).onDelete("cascade"),
      index("idx_session_nodes_session").on(t.sessionId),
      index("idx_session_nodes_kernel_session").on(t.kernelId, t.sessionId),
    ],
  );

  const session_effects = table(
    "session_effects",
    {
      id: text("id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      sessionId: text("session_id").notNull(),
      effectKey: text("effect_key").notNull(),
      kind: text("kind", { enum: ["commit", "command", "effect"] }).notNull(),
      phase: text("phase", { enum: ["intent", "result", "committed"] })
        .notNull()
        .default("committed"),
      inputHash: text("input_hash").notNull(),
      outcomeJson: text("outcome_json").notNull(),
      revision: integer("revision").notNull(),
      createdAtMs: bigint("created_at_ms", { mode: "number" }).notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.id] }),
      foreignKey({
        columns: [t.kernelId, t.sessionId],
        foreignColumns: [sessions.kernelId, sessions.sessionId],
        name: "session_effects_kernel_id_session_id_sessions_fk",
      }).onDelete("cascade"),
      index("idx_session_effects_session").on(t.sessionId),
      index("idx_session_effects_kernel_session").on(t.kernelId, t.sessionId),
    ],
  );

  const session_blobs = table(
    "session_blobs",
    {
      id: text("id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      sessionId: text("session_id").notNull(),
      blobId: text("blob_id").notNull(),
      turnId: text("turn_id"),
      createdAtMs: bigint("created_at_ms", { mode: "number" }).notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.id] }),
      foreignKey({
        columns: [t.kernelId, t.sessionId],
        foreignColumns: [sessions.kernelId, sessions.sessionId],
        name: "session_blobs_kernel_id_session_id_sessions_fk",
      }).onDelete("cascade"),
      index("idx_session_blobs_session").on(t.sessionId),
      index("idx_session_blobs_kernel_session").on(t.kernelId, t.sessionId),
      index("idx_session_blobs_blob_id").on(t.blobId),
    ],
  );

  const scm_resources = table(
    "scm_resources",
    {
      id: text("id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      scope: text("scope", { enum: ["kernel", "project"] }).notNull(),
      scopeId: text("scope_id").notNull(),
      kind: text("kind", { enum: ["policy", "bot", "command", "behavior", "skill"] }).notNull(),
      name: text("name").notNull(),
      source: text("source").notNull(),
      sha256: text("sha256").notNull(),
      updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.id] }),
      index("idx_scm_resources_kernel_scope").on(t.kernelId, t.scope, t.scopeId, t.kind),
    ],
  );

  const plugin_state_logs = table(
    "plugin_state_logs",
    {
      id: text("id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      plugin: text("plugin").notNull(),
      scope: text("scope", { enum: ["global", "project"] }).notNull(),
      scopeId: text("scope_id").notNull(),
      namespace: text("namespace").notNull().default("default"),
      logJson: text("log_json").notNull().default("[]"),
      updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.id] }),
      index("idx_plugin_state_logs_kernel_scope").on(t.kernelId, t.plugin, t.scope, t.scopeId),
    ],
  );

  const ui_slots = table(
    "ui_slots",
    {
      /** Canonical key: `${sessionId}:${slotId}:${ownerId}`. */
      id: text("id").notNull(),
      kernelId: text("kernel_id").notNull().default("local"),
      sessionId: text("session_id").notNull(),
      slotId: text("slot_id", { enum: SLOT_IDS }).notNull(),
      ownerId: text("owner_id").notNull(),
      revision: integer("revision").notNull().default(0),
      nodeJson: text("node_json").notNull(),
      updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.kernelId, t.id] }),
      foreignKey({
        columns: [t.kernelId, t.sessionId],
        foreignColumns: [sessions.kernelId, sessions.sessionId],
        name: "ui_slots_kernel_id_session_id_sessions_fk",
      }).onDelete("cascade"),
      index("idx_ui_slots_kernel_session").on(t.kernelId, t.sessionId),
      index("idx_ui_slots_session_slot").on(t.sessionId, t.slotId),
    ],
  );

  return {
    kernel_state,
    projects,
    connections,
    scope_nodes,
    sessions,
    pending_approvals,
    grants,
    session_turns,
    session_nodes,
    session_effects,
    session_blobs,
    scm_resources,
    plugin_state_logs,
    ui_slots,
  } as const;
}

export type HarnessPgSchema = ReturnType<typeof createHarnessPgTables>;

export const harnessPgSchema: HarnessPgSchema = createHarnessPgTables("public");

export const kernelStatePgTable = harnessPgSchema.kernel_state;
export const projectsPgTable = harnessPgSchema.projects;
export const connectionsPgTable = harnessPgSchema.connections;
export const scopeNodesPgTable = harnessPgSchema.scope_nodes;
export const sessionsPgTable = harnessPgSchema.sessions;
export const pendingApprovalsPgTable = harnessPgSchema.pending_approvals;
export const grantsPgTable = harnessPgSchema.grants;
export const sessionTurnsPgTable = harnessPgSchema.session_turns;
export const sessionNodesPgTable = harnessPgSchema.session_nodes;
export const sessionEffectsPgTable = harnessPgSchema.session_effects;
export const sessionBlobsPgTable = harnessPgSchema.session_blobs;
export const scmResourcesPgTable = harnessPgSchema.scm_resources;
export const pluginStateLogsPgTable = harnessPgSchema.plugin_state_logs;
export const uiSlotsPgTable = harnessPgSchema.ui_slots;

export const ALL_PG_TABLES = [
  kernelStatePgTable,
  projectsPgTable,
  connectionsPgTable,
  scopeNodesPgTable,
  sessionsPgTable,
  pendingApprovalsPgTable,
  grantsPgTable,
  sessionTurnsPgTable,
  sessionNodesPgTable,
  sessionEffectsPgTable,
  sessionBlobsPgTable,
  scmResourcesPgTable,
  pluginStateLogsPgTable,
  uiSlotsPgTable,
] as const;

export function pgTableDdlSpec(table: AnyPgTable): TableDdlSpec {
  const cfg = getTableConfig(table);
  const primaryKeyColumns =
    cfg.primaryKeys.length > 0 ? cfg.primaryKeys[0]!.columns.map((col) => col.name) : undefined;
  return {
    name: cfg.name,
    columns: cfg.columns.map((col) => ({
      name: col.name,
      sqlType: col.getSQLType(),
      primary: col.primary,
      notNull: col.notNull,
      hasDefault: col.hasDefault,
      defaultValue: col.default,
    })),
    ...(primaryKeyColumns !== undefined && primaryKeyColumns.length > 1 ? { primaryKeyColumns } : {}),
    foreignKeys: cfg.foreignKeys.flatMap((fk) => {
      const ref = fk.reference();
      if (ref.columns.length !== 1 || ref.foreignColumns.length !== 1) return [];
      return [
        {
          columnName: ref.columns[0]!.name,
          foreignTableName: getTableName(ref.foreignTable),
          foreignColumnName: ref.foreignColumns[0]!.name,
          onDelete: fk.onDelete,
        },
      ];
    }),
    compositeForeignKeys: cfg.foreignKeys.flatMap((fk) => {
      const ref = fk.reference();
      if (ref.columns.length <= 1 || ref.foreignColumns.length !== ref.columns.length) return [];
      return [
        {
          name: fk.getName(),
          columnNames: ref.columns.map((col) => col.name),
          foreignTableName: getTableName(ref.foreignTable),
          foreignColumnNames: ref.foreignColumns.map((col) => col.name),
          onDelete: fk.onDelete,
        },
      ];
    }),
    indexes: cfg.indexes.map((idx) => ({
      name: idx.config.name ?? "",
      unique: idx.config.unique,
      columnNames: extractColumnNameList(idx.config.columns),
    })),
  };
}

/** Generate `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, and `ALTER TABLE ... REPLICA IDENTITY FULL;` for a Drizzle PostgreSQL table. */
export function buildPostgresTableDdl(table: AnyPgTable): string[] {
  return buildTableDdlStatements(pgTableDdlSpec(table), { replicaIdentityFull: true });
}

export function createHarnessPgViews(schemaName = "public") {
  const view = (schemaName === "public" ? pgView : pgSchema(schemaName).view) as typeof pgView;

  const active_sessions_view = view("active_sessions_view", {
    sessionId: text("session_id").notNull(),
    kernelId: text("kernel_id").notNull(),
    projectId: text("project_id").notNull(),
    title: text("title").notNull(),
    workspacePath: text("workspace_path").notNull(),
    mode: text("mode", { enum: ["assistant", "agentic"] }).notNull(),
    permissionMode: text("permission_mode").notNull(),
    running: boolean("running").notNull(),
    headTurnId: text("head_turn_id"),
    parentSessionId: text("parent_session_id"),
    parentCallId: text("parent_call_id"),
    depth: integer("depth").notNull(),
    revision: integer("revision").notNull(),
    createdAtMs: bigint("created_at_ms", { mode: "number" }).notNull(),
    lastActiveAtMs: bigint("last_active_at_ms", { mode: "number" }).notNull(),
    archivedAtMs: bigint("archived_at_ms", { mode: "number" }),
    pendingApprovalCount: integer("pending_approval_count").notNull(),
  }).as(sql`
SELECT
  s.session_id,
  s.kernel_id,
  s.project_id,
  s.title,
  s.workspace_path,
  s.mode,
  s.permission_mode,
  s.running,
  s.head_turn_id,
  s.parent_session_id,
  s.parent_call_id,
  s.depth,
  s.revision,
  s.created_at_ms,
  s.last_active_at_ms,
  s.archived_at_ms,
  CAST(COALESCE(pa.pending_approval_count, 0) AS INTEGER) AS pending_approval_count
FROM sessions AS s
LEFT JOIN (
  SELECT kernel_id, session_id, COUNT(*) AS pending_approval_count
  FROM pending_approvals
  GROUP BY kernel_id, session_id
) AS pa ON pa.kernel_id = s.kernel_id AND pa.session_id = s.session_id
WHERE s.archived_at_ms IS NULL
  AND (s.running = TRUE OR COALESCE(pa.pending_approval_count, 0) > 0)
`);

  const project_summary_view = view("project_summary_view", {
    projectId: text("project_id").notNull(),
    kernelId: text("kernel_id").notNull(),
    title: text("title").notNull(),
    kind: text("kind", { enum: ["local", "remote", "virtual"] }).notNull(),
    workspacePath: text("workspace_path"),
    defaultPermissionMode: text("default_permission_mode").notNull(),
    trusted: boolean("trusted").notNull(),
    revision: integer("revision").notNull(),
    updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
    sessionCount: integer("session_count").notNull(),
    activeSessionCount: integer("active_session_count").notNull(),
    lastActiveAtMs: bigint("last_active_at_ms", { mode: "number" }),
  }).as(sql`
SELECT
  p.project_id,
  p.kernel_id,
  p.title,
  p.kind,
  p.workspace_path,
  p.default_permission_mode,
  p.trusted,
  p.revision,
  p.updated_at_ms,
  CAST(COALESCE(sc.session_count, 0) AS INTEGER) AS session_count,
  CAST(COALESCE(sc.active_session_count, 0) AS INTEGER) AS active_session_count,
  sc.last_active_at_ms
FROM projects AS p
LEFT JOIN (
  SELECT
    s.kernel_id,
    s.project_id,
    COUNT(*) AS session_count,
    SUM(CASE WHEN s.archived_at_ms IS NULL AND (s.running = TRUE OR COALESCE(pa.pending_approval_count, 0) > 0) THEN 1 ELSE 0 END) AS active_session_count,
    MAX(s.last_active_at_ms) AS last_active_at_ms
  FROM sessions AS s
  LEFT JOIN (
    SELECT kernel_id, session_id, COUNT(*) AS pending_approval_count
    FROM pending_approvals
    GROUP BY kernel_id, session_id
  ) AS pa ON pa.kernel_id = s.kernel_id AND pa.session_id = s.session_id
  WHERE s.project_id <> ''
  GROUP BY s.kernel_id, s.project_id
) AS sc ON sc.kernel_id = p.kernel_id AND sc.project_id = p.project_id
`);

  return {
    active_sessions_view,
    project_summary_view,
  } as const;
}

export type HarnessPgViews = ReturnType<typeof createHarnessPgViews>;

export const harnessPgViews: HarnessPgViews = createHarnessPgViews("public");

export const activeSessionsPgView = harnessPgViews.active_sessions_view;
export const projectSummaryPgView = harnessPgViews.project_summary_view;

export const ALL_PG_VIEWS = [activeSessionsPgView, projectSummaryPgView] as const;

const pgDialect = new PgDialect();

/** Generate an idempotent `CREATE OR REPLACE VIEW` statement for one Drizzle PostgreSQL view. */
export function buildPostgresViewDdl(view: PgView): string {
  const cfg = getViewConfig(view);
  if (cfg.query === undefined) {
    throw new TypeError(`PostgreSQL view ${cfg.name} is marked existing and has no SQL definition`);
  }
  const query = pgDialect.sqlToQuery(cfg.query);
  return buildViewDdlStatement(cfg.name, query.sql);
}

export const HARNESS_POSTGRES_VIEW_DDL: readonly string[] = ALL_PG_VIEWS.map((view) => buildPostgresViewDdl(view));
