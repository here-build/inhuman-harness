import { getTableColumns } from "drizzle-orm";
import { getTableConfig, type AnySQLiteTable } from "drizzle-orm/sqlite-core";

import { bootstrapHarnessPostgresSql } from "./postgres.js";
import { harnessSqliteSchema } from "./sqlite.js";

/**
 * Canonical runtime table and column metadata derived directly from the
 * Drizzle table definitions in `sqlite.ts` so `scope-plane`, `scope-plane-electric`,
 * `scope-plane-sqlite`, and `scope-plane-postgres` consume the exact same
 * canonical table surface without duplicating column definitions.
 */
export const HARNESS_TABLE_NAMES = [
  "kernel_state",
  "projects",
  "connections",
  "scope_nodes",
  "sessions",
  "pending_approvals",
  "grants",
  "session_turns",
  "session_nodes",
  "session_effects",
  "session_blobs",
  "scm_resources",
  "plugin_state_logs",
] as const;

export type TableName = (typeof HARNESS_TABLE_NAMES)[number];
export type HarnessTableName = TableName;

export const HARNESS_VIEW_NAMES = ["active_sessions_view", "project_summary_view"] as const;
export type ViewName = (typeof HARNESS_VIEW_NAMES)[number];

export type CellKind = "string" | "number" | "boolean";

export type Column = {
  readonly name: string;
  readonly sql: string;
  readonly kind: CellKind;
  readonly required: boolean;
};

export type TableDef = {
  readonly name: TableName;
  readonly sql: string;
  readonly key: string;
  readonly keySql: string;
  readonly columns: readonly Column[];
};

function deriveTableDef(name: TableName, table: AnySQLiteTable): TableDef {
  const cfg = getTableConfig(table);
  const cols = Object.entries(getTableColumns(table));
  const pkEntry = cols.find(([, col]) => col.primary);
  if (pkEntry === undefined) {
    throw new Error(`Missing primary key column on Drizzle table ${cfg.name}`);
  }
  const [key, pkCol] = pkEntry;
  const columns: Column[] = [];
  for (const [jsName, col] of cols) {
    if (col.primary) continue;
    const kind = col.dataType;
    if (kind !== "string" && kind !== "number" && kind !== "boolean") {
      throw new TypeError(`Unsupported cell kind ${kind} for ${cfg.name}.${jsName}`);
    }
    columns.push({
      name: jsName,
      sql: col.name,
      kind,
      required: col.notNull,
    });
  }
  return {
    name,
    sql: cfg.name,
    key,
    keySql: pkCol.name,
    columns,
  };
}

function deriveTableDefaults(table: AnySQLiteTable): Readonly<Record<string, unknown>> {
  const defaults: Record<string, unknown> = {};
  for (const [jsName, col] of Object.entries(getTableColumns(table))) {
    if (col.hasDefault && col.default !== undefined) {
      defaults[jsName] = col.default;
    }
  }
  return defaults;
}

export const tables: { readonly [Name in TableName]: TableDef } = {
  kernel_state: deriveTableDef("kernel_state", harnessSqliteSchema.kernel_state),
  projects: deriveTableDef("projects", harnessSqliteSchema.projects),
  connections: deriveTableDef("connections", harnessSqliteSchema.connections),
  scope_nodes: deriveTableDef("scope_nodes", harnessSqliteSchema.scope_nodes),
  sessions: deriveTableDef("sessions", harnessSqliteSchema.sessions),
  pending_approvals: deriveTableDef("pending_approvals", harnessSqliteSchema.pending_approvals),
  grants: deriveTableDef("grants", harnessSqliteSchema.grants),
  session_turns: deriveTableDef("session_turns", harnessSqliteSchema.session_turns),
  session_nodes: deriveTableDef("session_nodes", harnessSqliteSchema.session_nodes),
  session_effects: deriveTableDef("session_effects", harnessSqliteSchema.session_effects),
  session_blobs: deriveTableDef("session_blobs", harnessSqliteSchema.session_blobs),
  scm_resources: deriveTableDef("scm_resources", harnessSqliteSchema.scm_resources),
  plugin_state_logs: deriveTableDef("plugin_state_logs", harnessSqliteSchema.plugin_state_logs),
};

export const HARNESS_ROW_DEFAULTS: Record<TableName, Readonly<Record<string, unknown>>> = {
  kernel_state: deriveTableDefaults(harnessSqliteSchema.kernel_state),
  projects: deriveTableDefaults(harnessSqliteSchema.projects),
  connections: deriveTableDefaults(harnessSqliteSchema.connections),
  scope_nodes: deriveTableDefaults(harnessSqliteSchema.scope_nodes),
  sessions: deriveTableDefaults(harnessSqliteSchema.sessions),
  pending_approvals: deriveTableDefaults(harnessSqliteSchema.pending_approvals),
  grants: deriveTableDefaults(harnessSqliteSchema.grants),
  session_turns: deriveTableDefaults(harnessSqliteSchema.session_turns),
  session_nodes: deriveTableDefaults(harnessSqliteSchema.session_nodes),
  session_effects: deriveTableDefaults(harnessSqliteSchema.session_effects),
  session_blobs: deriveTableDefaults(harnessSqliteSchema.session_blobs),
  scm_resources: deriveTableDefaults(harnessSqliteSchema.scm_resources),
  plugin_state_logs: deriveTableDefaults(harnessSqliteSchema.plugin_state_logs),
};

export function columnOf(table: TableName, name: string): Column | undefined {
  return tables[table].columns.find((field) => field.name === name);
}

/** Canonical PostgreSQL DDL for server/cloud Agent DB & ElectricSQL / PGlite runtimes. */
export function schemaSql(): string {
  return bootstrapHarnessPostgresSql;
}
