import { getTableColumns } from "drizzle-orm";
import { getTableConfig, type AnyPgTable } from "drizzle-orm/pg-core";

import { harnessPgSchema } from "./pg.js";
import { bootstrapHarnessPostgresSql } from "./postgres.js";

/**
 * Canonical runtime table and column metadata derived directly from the
 * Drizzle PostgreSQL table definitions in `pg.ts` so `scope-plane`,
 * `scope-plane-electric`, and `scope-plane-postgres` consume the exact same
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
  "ui_slots",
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

function deriveTableDef(name: TableName, table: AnyPgTable): TableDef {
  const cfg = getTableConfig(table);
  const cols = Object.entries(getTableColumns(table));
  let pkEntry = cols.find(([, col]) => col.primary);
  if (pkEntry === undefined && cfg.primaryKeys.length > 0) {
    const pkCols = cfg.primaryKeys[0]!.columns;
    const itemCol = pkCols.find((col) => col.name !== "kernel_id") ?? pkCols[0];
    if (itemCol !== undefined) {
      pkEntry = cols.find(([, col]) => col.name === itemCol.name);
    }
  }
  if (pkEntry === undefined) {
    throw new Error(`Missing primary key column on Drizzle table ${cfg.name}`);
  }
  const [key, pkCol] = pkEntry;
  const columns: Column[] = [];
  for (const [jsName, col] of cols) {
    if (jsName === key) continue;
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

function deriveTableDefaults(table: AnyPgTable): Readonly<Record<string, unknown>> {
  const defaults: Record<string, unknown> = {};
  for (const [jsName, col] of Object.entries(getTableColumns(table))) {
    if (col.hasDefault && col.default !== undefined) {
      defaults[jsName] = col.default;
    }
  }
  return defaults;
}

export const tables: { readonly [Name in TableName]: TableDef } = {
  kernel_state: deriveTableDef("kernel_state", harnessPgSchema.kernel_state),
  projects: deriveTableDef("projects", harnessPgSchema.projects),
  connections: deriveTableDef("connections", harnessPgSchema.connections),
  scope_nodes: deriveTableDef("scope_nodes", harnessPgSchema.scope_nodes),
  sessions: deriveTableDef("sessions", harnessPgSchema.sessions),
  pending_approvals: deriveTableDef("pending_approvals", harnessPgSchema.pending_approvals),
  grants: deriveTableDef("grants", harnessPgSchema.grants),
  session_turns: deriveTableDef("session_turns", harnessPgSchema.session_turns),
  session_nodes: deriveTableDef("session_nodes", harnessPgSchema.session_nodes),
  session_effects: deriveTableDef("session_effects", harnessPgSchema.session_effects),
  session_blobs: deriveTableDef("session_blobs", harnessPgSchema.session_blobs),
  scm_resources: deriveTableDef("scm_resources", harnessPgSchema.scm_resources),
  plugin_state_logs: deriveTableDef("plugin_state_logs", harnessPgSchema.plugin_state_logs),
  ui_slots: deriveTableDef("ui_slots", harnessPgSchema.ui_slots),
};

export const HARNESS_ROW_DEFAULTS: Record<TableName, Readonly<Record<string, unknown>>> = {
  kernel_state: deriveTableDefaults(harnessPgSchema.kernel_state),
  projects: deriveTableDefaults(harnessPgSchema.projects),
  connections: deriveTableDefaults(harnessPgSchema.connections),
  scope_nodes: deriveTableDefaults(harnessPgSchema.scope_nodes),
  sessions: deriveTableDefaults(harnessPgSchema.sessions),
  pending_approvals: deriveTableDefaults(harnessPgSchema.pending_approvals),
  grants: deriveTableDefaults(harnessPgSchema.grants),
  session_turns: deriveTableDefaults(harnessPgSchema.session_turns),
  session_nodes: deriveTableDefaults(harnessPgSchema.session_nodes),
  session_effects: deriveTableDefaults(harnessPgSchema.session_effects),
  session_blobs: deriveTableDefaults(harnessPgSchema.session_blobs),
  scm_resources: deriveTableDefaults(harnessPgSchema.scm_resources),
  plugin_state_logs: deriveTableDefaults(harnessPgSchema.plugin_state_logs),
  ui_slots: deriveTableDefaults(harnessPgSchema.ui_slots),
};

export function columnOf(table: TableName, name: string): Column | undefined {
  return tables[table].columns.find((field) => field.name === name);
}

/** Canonical PostgreSQL DDL for server/cloud Agent DB & ElectricSQL / PGlite runtimes. */
export function schemaSql(): string {
  return bootstrapHarnessPostgresSql;
}
