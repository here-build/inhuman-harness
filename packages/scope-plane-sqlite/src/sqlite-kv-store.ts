import { AsyncDisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";
import {
  bootstrapHarnessSqliteSql,
  HARNESS_TABLE_NAMES,
  harnessSqliteSchema,
  sessionNodesTable,
  sessionsTable,
  type HarnessSqliteSchema,
  type TableName,
} from "@inhuman.tools/harness-contract/schema";
import {
  collectBatchOps,
  deduplicateBatchUpserts,
  mintInitialCommitOffset,
  MutableCommitAccumulator,
  SESSION_CASCADE_TABLES,
  type BatchKeySpace,
  type BatchOp,
  type CommitDiff,
  type HarnessKvStore,
  type HarnessRowInsertMap,
  type HarnessRowMap,
  type ScanOrder,
  type ScanQuery,
  type ScanWhere,
  type SetOptions,
} from "@inhuman.tools/scope-plane";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  not,
  notInArray,
  sql,
  type SQL,
} from "drizzle-orm";
import { BetterSQLiteSession } from "drizzle-orm/better-sqlite3/session";
import { createTableRelationsHelpers, extractTablesRelationalConfig } from "drizzle-orm/relations";
import {
  BaseSQLiteDatabase,
  SQLiteSyncDialect,
  type AnySQLiteColumn,
  type AnySQLiteTable,
} from "drizzle-orm/sqlite-core";

import { openSqliteDriver, type SqliteDriverOptions, type SqliteSyncDriver } from "./driver.js";
import {
  CURRENT_SQLITE_SCHEMA_VERSION,
  migrateLegacySqliteSchema,
  readSqliteSchemaVersion,
  writeSqliteSchemaVersion,
} from "./sqlite-migration.js";

const SQLITE_PARAM_CHUNK = 400;

type RunResult = { readonly changes: number };
type SqliteDrizzleDb = BaseSQLiteDatabase<"sync", RunResult, HarnessSqliteSchema>;
type SqliteDrizzleTx = Parameters<Parameters<SqliteDrizzleDb["transaction"]>[0]>[0];

type SqliteTableMeta = {
  readonly table: AnySQLiteTable;
  readonly pkJs: string;
  readonly pkCol: AnySQLiteColumn;
  readonly revCol: AnySQLiteColumn | undefined;
  readonly cols: ReadonlyMap<string, AnySQLiteColumn>;
  readonly excludedSet: Readonly<Record<string, SQL>>;
  readonly insertChunkSize: number;
};

const TABLE_META = new Map<TableName, SqliteTableMeta>();
for (const name of HARNESS_TABLE_NAMES) {
  const table = harnessSqliteSchema[name] as AnySQLiteTable;
  const colEntries = Object.entries(getTableColumns(table)) as [string, AnySQLiteColumn][];
  const pkEntry = colEntries.find(([, col]) => col.primary);
  if (pkEntry === undefined) {
    throw new Error(`Missing primary key on Drizzle SQLite table ${name}`);
  }
  const cols = new Map<string, AnySQLiteColumn>();
  const excludedSet: Record<string, SQL> = {};
  for (const [jsName, col] of colEntries) {
    cols.set(jsName, col);
    if (!col.primary) {
      excludedSet[jsName] = sql.raw(`excluded."${col.name}"`);
    }
  }
  TABLE_META.set(name, {
    table,
    pkJs: pkEntry[0],
    pkCol: pkEntry[1],
    revCol: cols.get("revision"),
    cols,
    excludedSet,
    insertChunkSize: Math.max(1, Math.floor(SQLITE_PARAM_CHUNK / colEntries.length)),
  });
}

function metaOf(table: TableName): SqliteTableMeta {
  const meta = TABLE_META.get(table);
  if (meta === undefined) {
    throw new Error(`Unknown harness table: ${table}`);
  }
  return meta;
}

function isFilterObject(value: unknown): value is {
  readonly eq?: unknown;
  readonly in?: readonly unknown[];
  readonly lt?: unknown;
  readonly lte?: unknown;
  readonly gt?: unknown;
  readonly gte?: unknown;
  readonly isNull?: boolean;
} {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildSqliteWhere(
  table: TableName,
  meta: SqliteTableMeta,
  where: ScanWhere<Record<string, unknown>> | undefined,
): SQL | undefined {
  if (where === undefined) return undefined;
  const clauses: SQL[] = [];

  for (const [jsName, filter] of Object.entries(where)) {
    if (filter === undefined) continue;
    const col = meta.cols.get(jsName);
    if (col === undefined) {
      throw new Error(`Unknown column ${table}.${jsName}`);
    }

    if (!isFilterObject(filter)) {
      clauses.push(filter === null ? isNull(col) : eq(col, filter));
      continue;
    }

    if (filter.isNull === true) {
      clauses.push(isNull(col));
    } else if (filter.isNull === false) {
      clauses.push(isNotNull(col));
    }

    if (filter.eq !== undefined) {
      clauses.push(filter.eq === null ? isNull(col) : eq(col, filter.eq));
    }

    if (filter.in !== undefined) {
      clauses.push(filter.in.length === 0 ? sql`1 = 0` : inArray(col, [...filter.in]));
    }

    if (filter.lt !== undefined) clauses.push(lt(col, filter.lt));
    if (filter.lte !== undefined) clauses.push(lte(col, filter.lte));
    if (filter.gt !== undefined) clauses.push(gt(col, filter.gt));
    if (filter.gte !== undefined) clauses.push(gte(col, filter.gte));
  }

  return clauses.length > 0 ? and(...clauses) : undefined;
}

function buildSqliteOrder(
  table: TableName,
  meta: SqliteTableMeta,
  orderBy: ScanOrder<Record<string, unknown>> | undefined,
): SQL[] {
  if (orderBy === undefined || orderBy.length === 0) return [];
  return orderBy.map((clause) => {
    const col = meta.cols.get(clause.column);
    if (col === undefined) {
      throw new Error(`Unknown order column ${table}.${clause.column}`);
    }
    return clause.direction === "desc" ? desc(col) : asc(col);
  });
}

function createSqliteDrizzleDb(driver: SqliteSyncDriver): SqliteDrizzleDb {
  const dialect = new SQLiteSyncDialect();
  const tablesConfig = extractTablesRelationalConfig(harnessSqliteSchema, createTableRelationsHelpers);
  const relationalSchema = {
    fullSchema: harnessSqliteSchema,
    schema: tablesConfig.tables,
    tableNamesMap: tablesConfig.tableNamesMap,
  };
  type BetterSqliteClient = ConstructorParameters<typeof BetterSQLiteSession>[0];
  const session = new BetterSQLiteSession(driver as unknown as BetterSqliteClient, dialect, relationalSchema);
  return new BaseSQLiteDatabase("sync", dialect, session, relationalSchema) as unknown as SqliteDrizzleDb;
}

export type SqliteKvStoreOptions = SqliteDriverOptions;

export class SqliteKvStore extends AsyncDisposableClass implements HarnessKvStore {
  readonly #driver: SqliteSyncDriver;
  readonly #db: SqliteDrizzleDb;
  readonly #listeners = new Set<(diff: CommitDiff) => void>();
  #offset = mintInitialCommitOffset();

  constructor(path = ":memory:", options?: SqliteKvStoreOptions) {
    super();
    this.#driver = openSqliteDriver(path, options);
    this.#db = createSqliteDrizzleDb(this.#driver);
    if (options?.readonly !== true && readSqliteSchemaVersion(this.#driver) < CURRENT_SQLITE_SCHEMA_VERSION) {
      const migratedLegacy = migrateLegacySqliteSchema(this.#driver);
      this.#driver.exec("DROP INDEX IF EXISTS idx_projects_workspace;");
      this.#driver.exec(bootstrapHarnessSqliteSql);
      this.#driver.exec(`
        CREATE INDEX IF NOT EXISTS idx_sessions_kernel_archived_recent ON sessions (kernel_id, archived_at_ms, last_active_at_ms);
        CREATE INDEX IF NOT EXISTS idx_sessions_kernel_running_recent ON sessions (kernel_id, running, last_active_at_ms);
        CREATE INDEX IF NOT EXISTS idx_session_effects_session_rev ON session_effects (session_id, revision);
      `);
      if (migratedLegacy) {
        const hasNodes = this.#db
          .select({ id: sessionNodesTable.id })
          .from(sessionNodesTable)
          .where(eq(sessionNodesTable.sessionId, sessionsTable.sessionId));
        this.#db
          .delete(sessionsTable)
          .where(not(exists(hasNodes)))
          .run();
      }
      writeSqliteSchemaVersion(this.#driver, CURRENT_SQLITE_SCHEMA_VERSION);
    }
  }

  get driver(): SqliteSyncDriver {
    return this.#driver;
  }

  get db(): SqliteDrizzleDb {
    return this.#db;
  }

  get currentOffset(): number {
    return this.#offset;
  }

  @disposableGuard
  setReadOnly(readOnly: boolean): void {
    this.#driver.pragma(`query_only = ${readOnly ? "ON" : "OFF"}`);
  }

  @disposableGuard
  async get<T extends TableName>(table: T, key: string): Promise<HarnessRowMap[T] | undefined> {
    const meta = metaOf(table);
    const rows = this.#db.select().from(meta.table).where(eq(meta.pkCol, key)).limit(1).all();
    return rows[0] as HarnessRowMap[T] | undefined;
  }

  @disposableGuard
  async scan<T extends TableName>(table: T, query?: ScanQuery<HarnessRowMap[T]>): Promise<readonly HarnessRowMap[T][]> {
    const meta = metaOf(table);
    const whereExpr = buildSqliteWhere(table, meta, query?.where as ScanWhere<Record<string, unknown>> | undefined);
    const orderExprs = buildSqliteOrder(table, meta, query?.orderBy as ScanOrder<Record<string, unknown>> | undefined);
    let q = this.#db.select().from(meta.table).$dynamic();
    if (whereExpr !== undefined) q = q.where(whereExpr);
    if (orderExprs.length > 0) q = q.orderBy(...orderExprs);
    if (query?.limit !== undefined) q = q.limit(Math.max(0, Math.floor(query.limit)));
    return q.all() as HarnessRowMap[T][];
  }

  @disposableGuard
  async keys<T extends TableName>(table: T, where?: ScanWhere<HarnessRowMap[T]>): Promise<readonly string[]> {
    const meta = metaOf(table);
    const whereExpr = buildSqliteWhere(table, meta, where as ScanWhere<Record<string, unknown>> | undefined);
    let q = this.#db.select({ pk: meta.pkCol }).from(meta.table).$dynamic();
    if (whereExpr !== undefined) q = q.where(whereExpr);
    return q.all().map((row) => String(row.pk));
  }

  @disposableGuard
  async count<T extends TableName>(table: T, where?: ScanWhere<HarnessRowMap[T]>): Promise<number> {
    const meta = metaOf(table);
    const whereExpr = buildSqliteWhere(table, meta, where as ScanWhere<Record<string, unknown>> | undefined);
    let q = this.#db.select({ cnt: count() }).from(meta.table).$dynamic();
    if (whereExpr !== undefined) q = q.where(whereExpr);
    const row = q.get();
    return Number(row?.cnt ?? 0);
  }

  async set<T extends TableName>(table: T, row: HarnessRowInsertMap[T], options?: SetOptions): Promise<CommitDiff> {
    return this.batch((tx) => tx.set(table, row, options));
  }

  async setMany<T extends TableName>(
    table: T,
    rows: readonly HarnessRowInsertMap[T][],
    options?: SetOptions,
  ): Promise<CommitDiff> {
    return this.batch((tx) => tx.setMany(table, rows, options));
  }

  async delete(table: TableName, key: string): Promise<CommitDiff> {
    return this.batch((tx) => tx.delete(table, key));
  }

  async deleteWhere<T extends TableName>(table: T, where: ScanWhere<HarnessRowMap[T]>): Promise<CommitDiff> {
    return this.batch((tx) => tx.deleteWhere(table, where));
  }

  @disposableGuard
  async batch(fn: (tx: BatchKeySpace) => void): Promise<CommitDiff> {
    const ops = collectBatchOps(fn);
    if (ops.length === 0) {
      return { offset: this.#offset, spaces: [] };
    }

    const acc = new MutableCommitAccumulator();
    this.#db.transaction(
      (tx) => {
        for (const op of ops) {
          this.#applyOp(tx, op, acc);
        }
      },
      { behavior: "immediate" },
    );

    if (!acc.hasChanges()) {
      return { offset: this.#offset, spaces: [] };
    }

    this.#offset += 1;
    const diff = acc.buildDiff(this.#offset);
    for (const listener of this.#listeners) {
      listener(diff);
    }
    return diff;
  }

  #applyOp(tx: SqliteDrizzleTx, op: BatchOp, acc: MutableCommitAccumulator): void {
    const meta = metaOf(op.table);
    switch (op.kind) {
      case "setMany": {
        const rows = deduplicateBatchUpserts(op.table, op.rows, op.options);
        if (rows.length === 0) return;
        for (let i = 0; i < rows.length; i += meta.insertChunkSize) {
          const chunk = rows.slice(i, i + meta.insertChunkSize) as Record<string, unknown>[];
          const insertQuery = tx.insert(meta.table).values(chunk);
          const returned =
            op.options?.ifAbsent === true
              ? insertQuery.onConflictDoNothing({ target: meta.pkCol }).returning().all()
              : op.options?.monotonicRevision === true && meta.revCol !== undefined
                ? insertQuery
                    .onConflictDoUpdate({
                      target: meta.pkCol,
                      set: meta.excludedSet,
                      setWhere: lte(meta.revCol, sql.raw(`excluded."${meta.revCol.name}"`)),
                    })
                    .returning()
                    .all()
                : insertQuery
                    .onConflictDoUpdate({
                      target: meta.pkCol,
                      set: meta.excludedSet,
                    })
                    .returning()
                    .all();
          for (const row of returned) {
            acc.recordUpsert(op.table, row);
          }
        }
        return;
      }

      case "deleteMany": {
        this.#deleteByKeys(tx, op.table, meta, op.keys, acc);
        return;
      }

      case "deleteWhere": {
        const whereExpr = buildSqliteWhere(op.table, meta, op.where);
        this.#deleteWhereExpr(tx, op.table, meta, whereExpr, acc);
        return;
      }

      case "retainOnly": {
        const baseWhere = buildSqliteWhere(op.table, meta, op.where);
        if (op.keepKeys.length === 0) {
          this.#deleteWhereExpr(tx, op.table, meta, baseWhere, acc);
          return;
        }
        if (op.keepKeys.length <= SQLITE_PARAM_CHUNK) {
          const notInExpr = notInArray(meta.pkCol, [...op.keepKeys]);
          const fullWhere = baseWhere !== undefined ? and(baseWhere, notInExpr) : notInExpr;
          this.#deleteWhereExpr(tx, op.table, meta, fullWhere, acc);
          return;
        }
        const keepSet = new Set(op.keepKeys);
        let q = tx.select({ pk: meta.pkCol }).from(meta.table).$dynamic();
        if (baseWhere !== undefined) q = q.where(baseWhere);
        const toDelete = q
          .all()
          .map((row) => String(row.pk))
          .filter((pk) => !keepSet.has(pk));
        if (toDelete.length > 0) {
          this.#deleteByKeys(tx, op.table, meta, toDelete, acc);
        }
        return;
      }
    }
  }

  #deleteByKeys(
    tx: SqliteDrizzleTx,
    table: TableName,
    meta: SqliteTableMeta,
    keys: readonly string[],
    acc: MutableCommitAccumulator,
  ): void {
    if (keys.length === 0) return;
    if (table === "sessions") {
      this.#cascadeDeleteSessionsByIds(tx, keys, acc);
    }
    for (let i = 0; i < keys.length; i += SQLITE_PARAM_CHUNK) {
      const chunk = keys.slice(i, i + SQLITE_PARAM_CHUNK);
      const deleted = tx.delete(meta.table).where(inArray(meta.pkCol, chunk)).returning().all();
      for (const row of deleted) {
        acc.recordDelete(table, row);
      }
    }
  }

  #deleteWhereExpr(
    tx: SqliteDrizzleTx,
    table: TableName,
    meta: SqliteTableMeta,
    whereExpr: SQL | undefined,
    acc: MutableCommitAccumulator,
  ): void {
    if (table === "sessions") {
      let sq = tx.select({ sessionId: meta.pkCol }).from(meta.table).$dynamic();
      if (whereExpr !== undefined) sq = sq.where(whereExpr);
      const sessionRows = sq.all();
      if (sessionRows.length === 0) return;
      this.#cascadeDeleteSessionsByIds(
        tx,
        sessionRows.map((row) => String(row.sessionId)),
        acc,
      );
    }
    let dq = tx.delete(meta.table).$dynamic();
    if (whereExpr !== undefined) dq = dq.where(whereExpr);
    const deleted = dq.returning().all();
    for (const row of deleted) {
      acc.recordDelete(table, row);
    }
  }

  #cascadeDeleteSessionsByIds(tx: SqliteDrizzleTx, sessionIds: readonly string[], acc: MutableCommitAccumulator): void {
    if (sessionIds.length === 0) return;
    for (let i = 0; i < sessionIds.length; i += SQLITE_PARAM_CHUNK) {
      const chunk = sessionIds.slice(i, i + SQLITE_PARAM_CHUNK);
      for (const childTable of SESSION_CASCADE_TABLES) {
        const childMeta = metaOf(childTable);
        const sessionCol = childMeta.cols.get("sessionId");
        if (sessionCol === undefined) {
          throw new Error(`Missing sessionId column on ${childTable}`);
        }
        const deleted = tx.delete(childMeta.table).where(inArray(sessionCol, chunk)).returning().all();
        for (const row of deleted) {
          acc.recordDelete(childTable, row);
        }
      }
    }
  }

  @disposableGuard
  onCommit(listener: (diff: CommitDiff) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  close(): Promise<void> {
    return this[Symbol.asyncDispose]();
  }

  protected override async disposeAsync(): Promise<void> {
    this.#listeners.clear();
    this.#driver.close();
  }
}
