import type { AnyColumn } from "drizzle-orm";

export type TableDdlColumn = {
  readonly name: string;
  readonly sqlType: string;
  readonly primary: boolean;
  readonly notNull: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue: unknown;
};

export type TableDdlForeignKey = {
  readonly columnName: string;
  readonly foreignTableName: string;
  readonly foreignColumnName: string;
  readonly onDelete?: string;
};

export type TableDdlCompositeForeignKey = {
  readonly name?: string;
  readonly columnNames: readonly string[];
  readonly foreignTableName: string;
  readonly foreignColumnNames: readonly string[];
  readonly onDelete?: string;
};

export type TableDdlIndex = {
  readonly name: string;
  readonly unique: boolean;
  readonly columnNames: readonly string[];
};

export type TableDdlSpec = {
  readonly name: string;
  readonly columns: readonly TableDdlColumn[];
  readonly primaryKeyColumns?: readonly string[];
  readonly foreignKeys: readonly TableDdlForeignKey[];
  readonly compositeForeignKeys?: readonly TableDdlCompositeForeignKey[];
  readonly indexes: readonly TableDdlIndex[];
};

function formatSqlDefault(value: unknown): string {
  if (typeof value === "string") {
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  if (typeof value === "number") {
    return String(value);
  }
  throw new TypeError(`Unsupported DDL default literal: ${String(value)}`);
}

/**
 * Render idempotent PostgreSQL `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`,
 * and `ALTER TABLE ... REPLICA IDENTITY FULL;` statements directly from Drizzle table metadata.
 */
export function buildTableDdlStatements(
  spec: TableDdlSpec,
  options?: { readonly replicaIdentityFull?: boolean },
): string[] {
  const fkByCol = new Map<string, TableDdlForeignKey>();
  for (const fk of spec.foreignKeys) {
    fkByCol.set(fk.columnName, fk);
  }

  const hasCompositePk = spec.primaryKeyColumns !== undefined && spec.primaryKeyColumns.length > 1;
  const colLines = spec.columns.map((col) => {
    const parts = [col.name, col.sqlType.toUpperCase()];
    if (col.primary && !hasCompositePk) {
      parts.push("PRIMARY KEY");
    } else if (col.notNull) {
      parts.push("NOT NULL");
    }
    const fk = fkByCol.get(col.name);
    if (fk !== undefined) {
      const onDelete = fk.onDelete !== undefined ? ` ON DELETE ${fk.onDelete.toUpperCase()}` : "";
      parts.push(`REFERENCES ${fk.foreignTableName}(${fk.foreignColumnName})${onDelete}`);
    }
    if (col.hasDefault && col.defaultValue !== undefined) {
      parts.push(`DEFAULT ${formatSqlDefault(col.defaultValue)}`);
    }
    return `  ${parts.join(" ")}`;
  });

  if (hasCompositePk) {
    colLines.push(`  PRIMARY KEY (${spec.primaryKeyColumns!.join(", ")})`);
  }

  for (const cfk of spec.compositeForeignKeys ?? []) {
    const onDelete = cfk.onDelete !== undefined ? ` ON DELETE ${cfk.onDelete.toUpperCase()}` : "";
    const constraintPrefix = cfk.name !== undefined && cfk.name !== "" ? `CONSTRAINT ${cfk.name} ` : "";
    colLines.push(
      `  ${constraintPrefix}FOREIGN KEY (${cfk.columnNames.join(", ")}) REFERENCES ${cfk.foreignTableName}(${cfk.foreignColumnNames.join(", ")})${onDelete}`,
    );
  }

  const statements = [`CREATE TABLE IF NOT EXISTS ${spec.name} (\n${colLines.join(",\n")}\n);`];
  for (const idx of spec.indexes) {
    const uniqueKw = idx.unique ? "UNIQUE " : "";
    statements.push(
      `CREATE ${uniqueKw}INDEX IF NOT EXISTS ${idx.name} ON ${spec.name} (${idx.columnNames.join(", ")});`,
    );
  }
  if (options?.replicaIdentityFull === true) {
    statements.push(`ALTER TABLE ${spec.name} REPLICA IDENTITY FULL;`);
  }
  return statements;
}

/** Render an idempotent PostgreSQL `CREATE OR REPLACE VIEW` statement from a Drizzle view definition. */
export function buildViewDdlStatement(name: string, selectSql: string): string {
  const normalizedSql = selectSql.trim().replace(/;+\s*$/, "");
  return `CREATE OR REPLACE VIEW ${name} AS\n${normalizedSql};`;
}

export function extractColumnNameList(columns: readonly ({ name: string } | AnyColumn | unknown)[]): string[] {
  return columns.map((col) => {
    if (typeof col === "object" && col !== null && "name" in col && typeof col.name === "string") {
      return col.name;
    }
    throw new TypeError(`Unsupported index column in Drizzle table definition: ${String(col)}`);
  });
}
