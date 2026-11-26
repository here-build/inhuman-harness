import { sql } from "drizzle-orm";
import {
  SQLiteSyncDialect,
  getTableConfig,
  getViewConfig,
  index,
  integer,
  sqliteTable,
  sqliteView,
  text,
  uniqueIndex,
  type AnySQLiteTable,
  type SQLiteView,
} from "drizzle-orm/sqlite-core";

import { buildTableDdlStatements, buildViewDdlStatement, extractColumnNameList, type TableDdlSpec } from "./ddl.js";
import type {
  ConnectionRow,
  ConnectionRowInsert,
  KernelStateRow,
  KernelStateRowInsert,
  PendingApprovalRow,
  PendingApprovalRowInsert,
  PluginStateLogRow,
  PluginStateLogRowInsert,
  ProjectRow,
  ProjectRowInsert,
  ScmResourceRow,
  ScmResourceRowInsert,
  ScopeNodeRow,
  ScopeNodeRowInsert,
  SessionBlobRow,
  SessionBlobRowInsert,
  SessionEffectRow,
  SessionEffectRowInsert,
  SessionNodeRow,
  SessionNodeRowInsert,
  SessionRow,
  SessionRowInsert,
  SessionTurnRow,
  SessionTurnRowInsert,
  StoredGrantRow,
  StoredGrantRowInsert,
} from "./rows.js";

function getTableName(table: unknown): string {
  return getTableConfig(table as AnySQLiteTable).name;
}

/**
 * Canonical Drizzle SQLite schema for the Harness Agent DB runtime (13 tables + 2 views).
 * Every table uses a single-column string primary key without NUL bytes and carries
 * `kernel_id` (default `'local'`) so the exact same row model works over local
 * SQLite WAL (`harness.db`) and multi-tenant PostgreSQL + ElectricSQL / PGlite.
 */

export const kernelStateTable = sqliteTable(
  "kernel_state",
  {
    id: text("id").primaryKey().default("local"),
    kernelId: text("kernel_id").notNull().default("local"),
    defaultModel: text("default_model").notNull().default(""),
    permissionMode: text("permission_mode").notNull().default("manual"),
    enabledPluginsJson: text("enabled_plugins_json").notNull().default("[]"),
    kvsJson: text("kvs_json").notNull().default("{}"),
    remoteStatusJson: text("remote_status_json").notNull().default("{}"),
    policyWarningsJson: text("policy_warnings_json").notNull().default("[]"),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (t) => [index("idx_kernel_state_kernel").on(t.kernelId)],
);

export const projectsTable = sqliteTable(
  "projects",
  {
    projectId: text("project_id").primaryKey(),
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
    trusted: integer("trusted", { mode: "boolean" }).notNull().default(false),
    contentHash: text("content_hash"),
    revision: integer("revision").notNull().default(0),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (t) => [
    index("idx_projects_kernel").on(t.kernelId, t.updatedAtMs),
    uniqueIndex("idx_projects_kernel_workspace").on(t.kernelId, t.workspacePath),
  ],
);

export const connectionsTable = sqliteTable(
  "connections",
  {
    id: text("id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    connectionId: text("connection_id").notNull(),
    name: text("name").notNull(),
    driver: text("driver").notNull(),
    abilityClaimJson: text("ability_claim_json").notNull().default("[]"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    status: text("status", { enum: ["idle", "connecting", "ready", "needs-auth", "failed", "disabled"] })
      .notNull()
      .default("idle"),
    toolCount: integer("tool_count").notNull().default(0),
    error: text("error").notNull().default(""),
    settingsJson: text("settings_json").notNull().default("{}"),
    modelsJson: text("models_json").notNull().default("[]"),
    modelCapabilitiesJson: text("model_capabilities_json").notNull().default("{}"),
    modelsError: text("models_error").notNull().default(""),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (t) => [index("idx_connections_kernel").on(t.kernelId, t.connectionId)],
);

export const scopeNodesTable = sqliteTable(
  "scope_nodes",
  {
    id: text("id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    scopeId: text("scope_id").notNull(),
    nodeId: text("node_id").notNull(),
    tag: text("tag").notNull(),
    isRoot: integer("is_root", { mode: "boolean" }).notNull().default(false),
    revision: integer("revision").notNull(),
    rowJson: text("row_json").notNull(),
  },
  (t) => [
    index("idx_scope_nodes_scope").on(t.scopeId),
    index("idx_scope_nodes_kernel_scope").on(t.kernelId, t.scopeId),
  ],
);

export const sessionsTable = sqliteTable(
  "sessions",
  {
    sessionId: text("session_id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    projectId: text("project_id").notNull().default(""),
    title: text("title").notNull().default(""),
    workspacePath: text("workspace_path").notNull().default(""),
    mode: text("mode", { enum: ["assistant", "agentic"] })
      .notNull()
      .default("assistant"),
    permissionMode: text("permission_mode").notNull().default("manual"),
    running: integer("running", { mode: "boolean" }).notNull().default(false),
    headTurnId: text("head_turn_id"),
    parentSessionId: text("parent_session_id"),
    parentCallId: text("parent_call_id"),
    depth: integer("depth").notNull().default(0),
    revision: integer("revision").notNull().default(0),
    createdAtMs: integer("created_at_ms").notNull(),
    lastActiveAtMs: integer("last_active_at_ms").notNull(),
    archivedAtMs: integer("archived_at_ms"),
  },
  (t) => [
    index("idx_sessions_active_recent").on(t.archivedAtMs, t.running, t.lastActiveAtMs),
    index("idx_sessions_kernel_active_recent").on(t.kernelId, t.archivedAtMs, t.running, t.lastActiveAtMs),
    index("idx_sessions_parent").on(t.parentSessionId, t.parentCallId),
    index("idx_sessions_workspace").on(t.workspacePath, t.lastActiveAtMs),
    index("idx_sessions_kernel_project").on(t.kernelId, t.projectId, t.lastActiveAtMs),
  ],
);

export const pendingApprovalsTable = sqliteTable(
  "pending_approvals",
  {
    approvalId: text("approval_id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessionsTable.sessionId, { onDelete: "cascade" }),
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
    createdAtMs: integer("created_at_ms").notNull(),
  },
  (t) => [
    index("idx_pending_approvals_session").on(t.sessionId),
    index("idx_pending_approvals_kernel_session").on(t.kernelId, t.sessionId),
  ],
);

export const grantsTable = sqliteTable(
  "grants",
  {
    id: text("id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    kind: text("kind", { enum: ["grant", "ack"] })
      .notNull()
      .default("grant"),
    scope: text("scope", { enum: ["session", "project", "bot", "global"] }).notNull(),
    scopeKey: text("scope_key").notNull().default(""),
    sessionId: text("session_id").references(() => sessionsTable.sessionId, { onDelete: "cascade" }),
    subjectJson: text("subject_json").notNull(),
    label: text("label").notNull().default(""),
    source: text("source", { enum: ["prompt", "settings"] })
      .notNull()
      .default("prompt"),
    createdAtMs: integer("created_at_ms").notNull(),
    expiresAtMs: integer("expires_at_ms"),
  },
  (t) => [
    index("idx_grants_kernel_scope").on(t.kernelId, t.scope, t.scopeKey),
    index("idx_grants_kernel_session").on(t.kernelId, t.sessionId),
  ],
);

export const sessionTurnsTable = sqliteTable(
  "session_turns",
  {
    turnId: text("turn_id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessionsTable.sessionId, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    prompt: text("prompt").notNull(),
    status: text("status", { enum: ["running", "completed", "cancelled", "failed", "interrupted"] }).notNull(),
    cancelRequested: integer("cancel_requested", { mode: "boolean" }).notNull().default(false),
    reducerExited: integer("reducer_exited", { mode: "boolean" }).notNull().default(false),
    startedAtMs: integer("started_at_ms").notNull(),
    endedAtMs: integer("ended_at_ms"),
  },
  (t) => [
    index("idx_session_turns_order").on(t.sessionId, t.ordinal),
    index("idx_session_turns_kernel_order").on(t.kernelId, t.sessionId, t.ordinal),
  ],
);

export const sessionNodesTable = sqliteTable(
  "session_nodes",
  {
    id: text("id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessionsTable.sessionId, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    tag: text("tag").notNull(),
    isRoot: integer("is_root", { mode: "boolean" }).notNull().default(false),
    revision: integer("revision").notNull(),
    rowJson: text("row_json").notNull(),
  },
  (t) => [
    index("idx_session_nodes_session").on(t.sessionId),
    index("idx_session_nodes_kernel_session").on(t.kernelId, t.sessionId),
  ],
);

export const sessionEffectsTable = sqliteTable(
  "session_effects",
  {
    id: text("id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessionsTable.sessionId, { onDelete: "cascade" }),
    effectKey: text("effect_key").notNull(),
    kind: text("kind", { enum: ["commit", "command", "effect"] }).notNull(),
    phase: text("phase", { enum: ["intent", "result", "committed"] })
      .notNull()
      .default("committed"),
    inputHash: text("input_hash").notNull(),
    outcomeJson: text("outcome_json").notNull(),
    revision: integer("revision").notNull(),
    createdAtMs: integer("created_at_ms").notNull(),
  },
  (t) => [
    index("idx_session_effects_session").on(t.sessionId),
    index("idx_session_effects_kernel_session").on(t.kernelId, t.sessionId),
  ],
);

export const sessionBlobsTable = sqliteTable(
  "session_blobs",
  {
    id: text("id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessionsTable.sessionId, { onDelete: "cascade" }),
    blobId: text("blob_id").notNull(),
    turnId: text("turn_id"),
    createdAtMs: integer("created_at_ms").notNull(),
  },
  (t) => [
    index("idx_session_blobs_session").on(t.sessionId),
    index("idx_session_blobs_kernel_session").on(t.kernelId, t.sessionId),
    index("idx_session_blobs_blob_id").on(t.blobId),
  ],
);

export const scmResourcesTable = sqliteTable(
  "scm_resources",
  {
    id: text("id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    scope: text("scope", { enum: ["kernel", "project"] }).notNull(),
    scopeId: text("scope_id").notNull(),
    kind: text("kind", { enum: ["policy", "bot", "command", "behavior", "skill"] }).notNull(),
    name: text("name").notNull(),
    source: text("source").notNull(),
    sha256: text("sha256").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (t) => [index("idx_scm_resources_kernel_scope").on(t.kernelId, t.scope, t.scopeId, t.kind)],
);

export const pluginStateLogsTable = sqliteTable(
  "plugin_state_logs",
  {
    id: text("id").primaryKey(),
    kernelId: text("kernel_id").notNull().default("local"),
    plugin: text("plugin").notNull(),
    scope: text("scope", { enum: ["global", "project"] }).notNull(),
    scopeId: text("scope_id").notNull(),
    namespace: text("namespace").notNull().default("default"),
    logJson: text("log_json").notNull().default("[]"),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (t) => [index("idx_plugin_state_logs_kernel_scope").on(t.kernelId, t.plugin, t.scope, t.scopeId)],
);

export const harnessSqliteSchema = {
  kernel_state: kernelStateTable,
  projects: projectsTable,
  connections: connectionsTable,
  scope_nodes: scopeNodesTable,
  sessions: sessionsTable,
  pending_approvals: pendingApprovalsTable,
  grants: grantsTable,
  session_turns: sessionTurnsTable,
  session_nodes: sessionNodesTable,
  session_effects: sessionEffectsTable,
  session_blobs: sessionBlobsTable,
  scm_resources: scmResourcesTable,
  plugin_state_logs: pluginStateLogsTable,
} as const;

export type HarnessSqliteSchema = typeof harnessSqliteSchema;

export const ALL_SQLITE_TABLES = [
  kernelStateTable,
  projectsTable,
  connectionsTable,
  scopeNodesTable,
  sessionsTable,
  pendingApprovalsTable,
  grantsTable,
  sessionTurnsTable,
  sessionNodesTable,
  sessionEffectsTable,
  sessionBlobsTable,
  scmResourcesTable,
  pluginStateLogsTable,
] as const;

export function sqliteTableDdlSpec(table: AnySQLiteTable): TableDdlSpec {
  const cfg = getTableConfig(table);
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
    indexes: cfg.indexes.map((idx) => ({
      name: idx.config.name,
      unique: idx.config.unique,
      columnNames: extractColumnNameList(idx.config.columns),
    })),
  };
}

export const activeSessionsView = sqliteView("active_sessions_view", {
  sessionId: text("session_id").notNull(),
  kernelId: text("kernel_id").notNull(),
  projectId: text("project_id").notNull(),
  title: text("title").notNull(),
  workspacePath: text("workspace_path").notNull(),
  mode: text("mode", { enum: ["assistant", "agentic"] }).notNull(),
  permissionMode: text("permission_mode").notNull(),
  running: integer("running", { mode: "boolean" }).notNull(),
  headTurnId: text("head_turn_id"),
  parentSessionId: text("parent_session_id"),
  parentCallId: text("parent_call_id"),
  depth: integer("depth").notNull(),
  revision: integer("revision").notNull(),
  createdAtMs: integer("created_at_ms").notNull(),
  lastActiveAtMs: integer("last_active_at_ms").notNull(),
  archivedAtMs: integer("archived_at_ms"),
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
  SELECT session_id, COUNT(*) AS pending_approval_count
  FROM pending_approvals
  GROUP BY session_id
) AS pa ON pa.session_id = s.session_id
WHERE s.archived_at_ms IS NULL
  AND (s.running = 1 OR COALESCE(pa.pending_approval_count, 0) > 0)
`);

export const projectSummaryView = sqliteView("project_summary_view", {
  projectId: text("project_id").notNull(),
  kernelId: text("kernel_id").notNull(),
  title: text("title").notNull(),
  kind: text("kind", { enum: ["local", "remote", "virtual"] }).notNull(),
  workspacePath: text("workspace_path"),
  defaultPermissionMode: text("default_permission_mode").notNull(),
  trusted: integer("trusted", { mode: "boolean" }).notNull(),
  revision: integer("revision").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull(),
  sessionCount: integer("session_count").notNull(),
  activeSessionCount: integer("active_session_count").notNull(),
  lastActiveAtMs: integer("last_active_at_ms"),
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
    SUM(CASE WHEN s.archived_at_ms IS NULL AND (s.running = 1 OR COALESCE(pa.pending_approval_count, 0) > 0) THEN 1 ELSE 0 END) AS active_session_count,
    MAX(s.last_active_at_ms) AS last_active_at_ms
  FROM sessions AS s
  LEFT JOIN (
    SELECT session_id, COUNT(*) AS pending_approval_count
    FROM pending_approvals
    GROUP BY session_id
  ) AS pa ON pa.session_id = s.session_id
  WHERE s.project_id <> ''
  GROUP BY s.kernel_id, s.project_id
) AS sc ON sc.kernel_id = p.kernel_id AND sc.project_id = p.project_id
`);

export const harnessSqliteViews = {
  active_sessions_view: activeSessionsView,
  project_summary_view: projectSummaryView,
} as const;

export type HarnessSqliteViews = typeof harnessSqliteViews;

export const ALL_SQLITE_VIEWS = [activeSessionsView, projectSummaryView] as const;

const sqliteDialect = new SQLiteSyncDialect();

/** Generate an idempotent `CREATE VIEW IF NOT EXISTS` statement for one Drizzle SQLite view. */
export function buildSqliteViewDdl(view: SQLiteView): string {
  const cfg = getViewConfig(view);
  if (cfg.query === undefined) {
    throw new TypeError(`SQLite view ${cfg.name} is marked existing and has no SQL definition`);
  }
  const query = sqliteDialect.sqlToQuery(cfg.query);
  return buildViewDdlStatement(cfg.name, query.sql, "sqlite");
}

export const HARNESS_SQLITE_VIEW_DDL: readonly string[] = ALL_SQLITE_VIEWS.map((view) => buildSqliteViewDdl(view));

/** Generate `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` statements for one Drizzle SQLite table. */
export function buildSqliteTableDdl(table: AnySQLiteTable): string[] {
  return buildTableDdlStatements(sqliteTableDdlSpec(table), "sqlite");
}

export const HARNESS_SQLITE_DDL: readonly string[] = [
  ...ALL_SQLITE_TABLES.flatMap((table) => buildSqliteTableDdl(table)),
  ...HARNESS_SQLITE_VIEW_DDL,
];

export const bootstrapHarnessSqliteSql = `${HARNESS_SQLITE_DDL.join("\n\n")}\n`;

type RowParityEqual<A, B> =
  (<T>() => T extends { [K in keyof A]: A[K] } ? 1 : 2) extends <T>() => T extends { [K in keyof B]: B[K] } ? 1 : 2
    ? true
    : false;
type AssertTrue<T extends true> = T;

type _ParityChecks = [
  AssertTrue<RowParityEqual<KernelStateRow, typeof kernelStateTable.$inferSelect>>,
  AssertTrue<RowParityEqual<KernelStateRowInsert, typeof kernelStateTable.$inferInsert>>,
  AssertTrue<RowParityEqual<ProjectRow, typeof projectsTable.$inferSelect>>,
  AssertTrue<RowParityEqual<ProjectRowInsert, typeof projectsTable.$inferInsert>>,
  AssertTrue<RowParityEqual<ConnectionRow, typeof connectionsTable.$inferSelect>>,
  AssertTrue<RowParityEqual<ConnectionRowInsert, typeof connectionsTable.$inferInsert>>,
  AssertTrue<RowParityEqual<ScopeNodeRow, typeof scopeNodesTable.$inferSelect>>,
  AssertTrue<RowParityEqual<ScopeNodeRowInsert, typeof scopeNodesTable.$inferInsert>>,
  AssertTrue<RowParityEqual<SessionRow, typeof sessionsTable.$inferSelect>>,
  AssertTrue<RowParityEqual<SessionRowInsert, typeof sessionsTable.$inferInsert>>,
  AssertTrue<RowParityEqual<PendingApprovalRow, typeof pendingApprovalsTable.$inferSelect>>,
  AssertTrue<RowParityEqual<PendingApprovalRowInsert, typeof pendingApprovalsTable.$inferInsert>>,
  AssertTrue<RowParityEqual<StoredGrantRow, typeof grantsTable.$inferSelect>>,
  AssertTrue<RowParityEqual<StoredGrantRowInsert, typeof grantsTable.$inferInsert>>,
  AssertTrue<RowParityEqual<SessionTurnRow, typeof sessionTurnsTable.$inferSelect>>,
  AssertTrue<RowParityEqual<SessionTurnRowInsert, typeof sessionTurnsTable.$inferInsert>>,
  AssertTrue<RowParityEqual<SessionNodeRow, typeof sessionNodesTable.$inferSelect>>,
  AssertTrue<RowParityEqual<SessionNodeRowInsert, typeof sessionNodesTable.$inferInsert>>,
  AssertTrue<RowParityEqual<SessionEffectRow, typeof sessionEffectsTable.$inferSelect>>,
  AssertTrue<RowParityEqual<SessionEffectRowInsert, typeof sessionEffectsTable.$inferInsert>>,
  AssertTrue<RowParityEqual<SessionBlobRow, typeof sessionBlobsTable.$inferSelect>>,
  AssertTrue<RowParityEqual<SessionBlobRowInsert, typeof sessionBlobsTable.$inferInsert>>,
  AssertTrue<RowParityEqual<ScmResourceRow, typeof scmResourcesTable.$inferSelect>>,
  AssertTrue<RowParityEqual<ScmResourceRowInsert, typeof scmResourcesTable.$inferInsert>>,
  AssertTrue<RowParityEqual<PluginStateLogRow, typeof pluginStateLogsTable.$inferSelect>>,
  AssertTrue<RowParityEqual<PluginStateLogRowInsert, typeof pluginStateLogsTable.$inferInsert>>,
];
void (0 as unknown as _ParityChecks);
