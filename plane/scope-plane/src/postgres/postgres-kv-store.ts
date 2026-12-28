import { readFileSync } from "node:fs";
import { join } from "node:path";

import { AsyncDisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";
import { HARNESS_PG_MIGRATIONS_DIR } from "@inhuman.tools/harness-contract/migrations";
import {
  createHarnessPgTables,
  HARNESS_TABLE_NAMES,
  splitRowPairId,
  type HarnessPgSchema,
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
  type KeyOptions,
  type ScanOrder,
  type ScanQuery,
  type ScanWhere,
  type SetOptions,
} from "../index.js";
import {
  and,
  asc,
  Column,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  is,
  isNotNull,
  isNull,
  lt,
  lte,
  notInArray,
  sql,
  SQL,
  type Query,
} from "drizzle-orm";
import { NoopCache } from "drizzle-orm/cache/core";
import type { WithCacheConfig } from "drizzle-orm/cache/core/types";
import { entityKind } from "drizzle-orm/entity";
import { TransactionRollbackError } from "drizzle-orm/errors";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  getTableConfig,
  PgDatabase,
  PgDialect,
  PgPreparedQuery,
  PgSession,
  PgTransaction,
  type AnyPgColumn,
  type AnyPgTable,
  type PgQueryResultHKT,
  type PgTransactionConfig,
  type SelectedFieldsOrdered,
} from "drizzle-orm/pg-core";
import {
  createTableRelationsHelpers,
  extractTablesRelationalConfig,
  type RelationalSchemaConfig,
  type TablesRelationalConfig,
} from "drizzle-orm/relations";
import { fillPlaceholders } from "drizzle-orm/sql/sql";

import {
  assertPgIdentifier,
  pgPoolDriver,
  quotePgIdent,
  type PgDriverPort,
  type PgExecutor,
  type PgPoolLike,
} from "./driver.js";

const PG_INSERT_PARAM_BUDGET = 32_000;
const PG_IN_CLAUSE_CHUNK = 10_000;
const GLOBAL_WRITE_SCOPE_KEY = "*";

const SESSION_SCOPED_TABLES = new Set<TableName>([
  "sessions",
  "pending_approvals",
  "grants",
  "session_turns",
  "session_nodes",
  "session_effects",
  "session_blobs",
  "ui_slots",
]);

function exactStringFilter(value: unknown): string | undefined {
  if (typeof value === "string" && value !== "") return value;
  if (isFilterObject(value) && typeof value.eq === "string" && value.eq !== "") {
    return value.eq;
  }
  return undefined;
}

type BatchWriteScope = { readonly kind: "global" } | { readonly kind: "scoped"; readonly keys: readonly string[] };

function extractBatchWriteScope(ops: readonly BatchOp[], defaultKernelId?: string): BatchWriteScope {
  const kernelIds = new Set<string>();
  const sessionIds = new Set<string>();
  const scopeIds = new Set<string>();
  let allSessionScoped = true;
  let allScopeNodeScoped = true;

  for (const op of ops) {
    if (!SESSION_SCOPED_TABLES.has(op.table)) {
      allSessionScoped = false;
    }
    if (op.table !== "scope_nodes") {
      allScopeNodeScoped = false;
    }

    switch (op.kind) {
      case "setMany": {
        for (const raw of op.rows) {
          const row = raw as Record<string, unknown>;
          const kernelId =
            typeof row.kernelId === "string" && row.kernelId !== "" ? row.kernelId : (defaultKernelId ?? "local");
          kernelIds.add(kernelId);
          if (allSessionScoped) {
            const sessionId = typeof row.sessionId === "string" && row.sessionId !== "" ? row.sessionId : undefined;
            if (sessionId !== undefined) {
              sessionIds.add(sessionId);
            } else {
              allSessionScoped = false;
            }
          }
          if (allScopeNodeScoped) {
            const scopeId = typeof row.scopeId === "string" && row.scopeId !== "" ? row.scopeId : undefined;
            if (scopeId !== undefined) {
              scopeIds.add(scopeId);
            } else {
              allScopeNodeScoped = false;
            }
          }
        }
        break;
      }

      case "deleteMany": {
        const opKernelId = op.kernelId ?? defaultKernelId;
        if (opKernelId !== undefined) {
          kernelIds.add(opKernelId);
        }
        if (op.table === "session_nodes") {
          for (const key of op.keys) {
            const pair = splitRowPairId(key);
            if (pair === null || pair[0] === "") return { kind: "global" };
            sessionIds.add(pair[0]);
          }
        } else if (op.table === "scope_nodes") {
          for (const key of op.keys) {
            const pair = splitRowPairId(key);
            if (pair === null || pair[0] === "") return { kind: "global" };
            const owner = pair[0];
            const colonIdx = owner.indexOf(":");
            if (colonIdx !== -1 && !owner.startsWith("project:")) {
              kernelIds.add(owner.slice(0, colonIdx));
              scopeIds.add(owner.slice(colonIdx + 1));
            } else {
              scopeIds.add(owner);
            }
          }
        } else if (opKernelId !== undefined) {
          allSessionScoped = false;
          allScopeNodeScoped = false;
        } else {
          return { kind: "global" };
        }
        break;
      }

      case "deleteWhere":
      case "retainOnly": {
        const kernelId = exactStringFilter(op.where.kernelId) ?? defaultKernelId;
        const sessionId = exactStringFilter(op.where.sessionId);
        const scopeId = exactStringFilter(op.where.scopeId);
        if (kernelId !== undefined) {
          kernelIds.add(kernelId);
        }
        if (sessionId !== undefined) {
          sessionIds.add(sessionId);
        } else if (allSessionScoped) {
          allSessionScoped = false;
        }
        if (scopeId !== undefined) {
          scopeIds.add(scopeId);
        } else if (allScopeNodeScoped) {
          allScopeNodeScoped = false;
        }
        if (kernelId === undefined && sessionId === undefined && scopeId === undefined) {
          return { kind: "global" };
        }
        break;
      }
    }
  }

  if (kernelIds.size === 0) {
    return { kind: "global" };
  }
  if (kernelIds.size === 1) {
    const [kernelId] = kernelIds;
    if (allSessionScoped && sessionIds.size === 1) {
      const [sessionId] = sessionIds;
      return { kind: "scoped", keys: [`k:${kernelId}:s:${sessionId}`] };
    }
    if (allScopeNodeScoped && scopeIds.size === 1) {
      const [scopeId] = scopeIds;
      return { kind: "scoped", keys: [`k:${kernelId}:scope:${scopeId}`] };
    }
    return { kind: "scoped", keys: [`k:${kernelId}`] };
  }
  return { kind: "scoped", keys: [...kernelIds].map((kid) => `k:${kid}`) };
}

type PgDrizzleDb = PgDatabase<PgQueryResultHKT, HarnessPgSchema>;
type PgDrizzleTx = Parameters<Parameters<PgDrizzleDb["transaction"]>[0]>[0];

type PgTableMeta = {
  readonly table: AnyPgTable;
  readonly pkJs: string;
  readonly pkCol: AnyPgColumn;
  readonly kernelIdCol: AnyPgColumn;
  readonly conflictTarget: AnyPgColumn | AnyPgColumn[];
  readonly revCol: AnyPgColumn | undefined;
  readonly cols: ReadonlyMap<string, AnyPgColumn>;
  readonly numberCols: readonly string[];
  readonly excludedSet: Readonly<Record<string, SQL>>;
  readonly insertChunkSize: number;
};

function buildTableMetaMap(schemaTables: HarnessPgSchema): Map<TableName, PgTableMeta> {
  const map = new Map<TableName, PgTableMeta>();
  for (const name of HARNESS_TABLE_NAMES) {
    const table = schemaTables[name] as AnyPgTable;
    const cfg = getTableConfig(table);
    const colEntries = Object.entries(getTableColumns(table)) as [string, AnyPgColumn][];
    const pkColNames = new Set<string>();
    let pkCols: AnyPgColumn[] = [];
    if (cfg.primaryKeys.length > 0) {
      pkCols = [...cfg.primaryKeys[0]!.columns];
      for (const col of pkCols) pkColNames.add(col.name);
    } else {
      const single = colEntries.find(([, col]) => col.primary);
      if (single !== undefined) {
        pkCols = [single[1]];
        pkColNames.add(single[1].name);
      }
    }
    const itemPkCol = pkCols.find((col) => col.name !== "kernel_id") ?? pkCols[0];
    const pkEntry = itemPkCol !== undefined ? colEntries.find(([, col]) => col.name === itemPkCol.name) : undefined;
    if (pkEntry === undefined) {
      throw new Error(`Missing primary key on Drizzle PG table ${name}`);
    }
    const cols = new Map<string, AnyPgColumn>();
    const numberCols: string[] = [];
    const excludedSet: Record<string, SQL> = {};
    for (const [jsName, col] of colEntries) {
      cols.set(jsName, col);
      if (col.dataType === "number") {
        numberCols.push(jsName);
      }
      const isTriggerMaintainedSessionCol =
        name === "sessions" && (col.name === "pending_approval_count" || col.name === "is_active");
      if (!pkColNames.has(col.name) && col.name !== "kernel_id" && !isTriggerMaintainedSessionCol) {
        excludedSet[jsName] = sql.raw(`excluded."${col.name}"`);
      }
    }
    const kernelIdCol = cols.get("kernelId");
    if (kernelIdCol === undefined) {
      throw new Error(`Missing kernelId column on Drizzle PG table ${name}`);
    }
    map.set(name, {
      table,
      pkJs: pkEntry[0],
      pkCol: pkEntry[1],
      kernelIdCol,
      conflictTarget: pkCols.length > 1 ? pkCols : pkEntry[1],
      revCol: cols.get("revision"),
      cols,
      numberCols,
      excludedSet,
      insertChunkSize: Math.max(1, Math.floor(PG_INSERT_PARAM_BUDGET / colEntries.length)),
    });
  }
  return map;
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

function coercePgFilterValue(col: AnyPgColumn, value: unknown): unknown {
  if (col.dataType === "number" && typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : 0;
  }
  return value;
}

function buildPgWhere(
  table: TableName,
  meta: PgTableMeta,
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
      clauses.push(filter === null ? isNull(col) : eq(col, coercePgFilterValue(col, filter)));
      continue;
    }

    if (filter.isNull === true) {
      clauses.push(isNull(col));
    } else if (filter.isNull === false) {
      clauses.push(isNotNull(col));
    }

    if (filter.eq !== undefined) {
      clauses.push(filter.eq === null ? isNull(col) : eq(col, coercePgFilterValue(col, filter.eq)));
    }

    if (filter.in !== undefined) {
      clauses.push(
        filter.in.length === 0
          ? sql`FALSE`
          : inArray(
              col,
              filter.in.map((item) => coercePgFilterValue(col, item)),
            ),
      );
    }

    if (filter.lt !== undefined) clauses.push(lt(col, coercePgFilterValue(col, filter.lt)));
    if (filter.lte !== undefined) clauses.push(lte(col, coercePgFilterValue(col, filter.lte)));
    if (filter.gt !== undefined) clauses.push(gt(col, coercePgFilterValue(col, filter.gt)));
    if (filter.gte !== undefined) clauses.push(gte(col, coercePgFilterValue(col, filter.gte)));
  }

  return clauses.length > 0 ? and(...clauses) : undefined;
}

function buildPgOrder(
  table: TableName,
  meta: PgTableMeta,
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

function extractFieldValues(row: Record<string, unknown>, fields: SelectedFieldsOrdered): unknown[] {
  const rowValues = Object.values(row);
  return fields.map(({ path, field }, index) => {
    if (is(field, Column)) {
      return row[field.name];
    }
    if (is(field, SQL.Aliased)) {
      return row[field.fieldAlias];
    }
    const key = path.at(-1);
    if (key !== undefined && Object.hasOwn(row, key)) {
      return row[key];
    }
    return rowValues[index];
  });
}

type DriverDecoder = { readonly mapFromDriverValue?: (val: unknown) => unknown };

function getSqlDecoder(expr: SQL): DriverDecoder | undefined {
  return (expr as unknown as { readonly decoder?: DriverDecoder }).decoder;
}

function mapPgRow(row: Record<string, unknown>, fields: SelectedFieldsOrdered): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const rowValues = Object.values(row);
  for (const [index, { path, field }] of fields.entries()) {
    let rawValue: unknown;
    let decoder: DriverDecoder | undefined;
    if (is(field, Column)) {
      rawValue = row[field.name];
      decoder = field;
    } else if (is(field, SQL.Aliased)) {
      rawValue = row[field.fieldAlias];
      decoder = getSqlDecoder(field.sql);
    } else {
      const key = path.at(-1);
      rawValue = key !== undefined && Object.hasOwn(row, key) ? row[key] : rowValues[index];
      decoder = is(field, SQL) ? getSqlDecoder(field) : undefined;
    }
    const decoded =
      rawValue === null || rawValue === undefined
        ? null
        : decoder?.mapFromDriverValue !== undefined
          ? decoder.mapFromDriverValue(rawValue)
          : rawValue;
    let cursor = out;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i]!;
      const next = cursor[seg];
      if (typeof next !== "object" || next === null) {
        cursor[seg] = {};
      }
      cursor = cursor[seg] as Record<string, unknown>;
    }
    const leaf = path.at(-1);
    if (leaf !== undefined) {
      cursor[leaf] = decoded;
    }
  }
  return out;
}

class PgPortPreparedQuery extends PgPreparedQuery<{
  execute: unknown;
  all: unknown;
  values: unknown[][];
}> {
  static override readonly [entityKind] = "PgPortPreparedQuery";

  readonly #executor: PgExecutor;
  readonly #fields: SelectedFieldsOrdered | undefined;
  readonly #isArrayMode: boolean;
  readonly #customResultMapper: ((rows: unknown[][]) => unknown) | undefined;

  constructor(
    executor: PgExecutor,
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    isArrayMode: boolean,
    customResultMapper: ((rows: unknown[][]) => unknown) | undefined,
    queryMetadata?: {
      readonly type: "select" | "update" | "delete" | "insert";
      readonly tables: string[];
    },
    cacheConfig?: WithCacheConfig,
  ) {
    super(query, new NoopCache(), queryMetadata, cacheConfig);
    this.#executor = executor;
    this.#fields = fields;
    this.#isArrayMode = isArrayMode;
    this.#customResultMapper = customResultMapper;
  }

  override async execute(placeholderValues: Record<string, unknown> = {}): Promise<unknown> {
    const params = fillPlaceholders(this.query.params, placeholderValues);
    const result = await this.#executor.query(this.query.sql, params);
    if (!this.#fields && !this.#customResultMapper) {
      return result.rows;
    }
    const orderedFields = this.#fields ?? [];
    if (this.#customResultMapper) {
      const arrayRows = result.rows.map((row) => extractFieldValues(row, orderedFields));
      return this.#customResultMapper(arrayRows);
    }
    return result.rows.map((row) => mapPgRow(row, orderedFields));
  }

  async all(placeholderValues: Record<string, unknown> = {}): Promise<unknown> {
    const params = fillPlaceholders(this.query.params, placeholderValues);
    const result = await this.#executor.query(this.query.sql, params);
    return result.rows;
  }

  isResponseInArrayMode(): boolean {
    return this.#isArrayMode;
  }
}

class PgPortTransaction<
  TFullSchema extends Record<string, unknown> = HarnessPgSchema,
  TSchema extends TablesRelationalConfig = TablesRelationalConfig,
> extends PgTransaction<PgQueryResultHKT, TFullSchema, TSchema> {
  static override readonly [entityKind] = "PgPortTransaction";

  readonly #dialect: PgDialect;
  readonly #session: PgSession<PgQueryResultHKT, TFullSchema, TSchema>;

  constructor(
    dialect: PgDialect,
    session: PgSession<PgQueryResultHKT, TFullSchema, TSchema>,
    schema: RelationalSchemaConfig<TSchema> | undefined,
    nestedIndex = 0,
  ) {
    super(dialect, session, schema, nestedIndex);
    this.#dialect = dialect;
    this.#session = session;
  }

  override async transaction<T>(
    transaction: (tx: PgTransaction<PgQueryResultHKT, TFullSchema, TSchema>) => Promise<T>,
  ): Promise<T> {
    const savepointName = `sp_${this.nestedIndex + 1}`;
    const tx = new PgPortTransaction<TFullSchema, TSchema>(
      this.#dialect,
      this.#session,
      this.schema,
      this.nestedIndex + 1,
    );
    await this.#session.execute(sql.raw(`SAVEPOINT ${savepointName}`));
    try {
      const result = await transaction(tx);
      await this.#session.execute(sql.raw(`RELEASE SAVEPOINT ${savepointName}`));
      return result;
    } catch (error) {
      try {
        await this.#session.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${savepointName}`));
        await this.#session.execute(sql.raw(`RELEASE SAVEPOINT ${savepointName}`));
      } catch {
        // Surface original transaction error.
      }
      throw error;
    }
  }
}

class PgPortSession<
  TFullSchema extends Record<string, unknown> = HarnessPgSchema,
  TSchema extends TablesRelationalConfig = TablesRelationalConfig,
> extends PgSession<PgQueryResultHKT, TFullSchema, TSchema> {
  static override readonly [entityKind] = "PgPortSession";

  readonly #driver: PgDriverPort;
  readonly #executor: PgExecutor;
  readonly #schema: RelationalSchemaConfig<TSchema> | undefined;
  readonly #searchPathSchema: string | undefined;
  readonly #inTransaction: boolean;

  constructor(
    driver: PgDriverPort,
    executor: PgExecutor,
    dialect: PgDialect,
    schema: RelationalSchemaConfig<TSchema> | undefined,
    searchPathSchema?: string,
    inTransaction = false,
  ) {
    super(dialect);
    this.#driver = driver;
    this.#executor = executor;
    this.#schema = schema;
    this.#searchPathSchema = searchPathSchema;
    this.#inTransaction = inTransaction;
  }

  override prepareQuery(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    _name: string | undefined,
    isResponseInArrayMode: boolean,
    customResultMapper?: (rows: unknown[][]) => unknown,
    queryMetadata?: {
      readonly type: "select" | "update" | "delete" | "insert";
      readonly tables: string[];
    },
    cacheConfig?: WithCacheConfig,
  ): PgPreparedQuery<never> {
    return new PgPortPreparedQuery(
      this.#executor,
      query,
      fields,
      isResponseInArrayMode,
      customResultMapper,
      queryMetadata,
      cacheConfig,
    ) as unknown as PgPreparedQuery<never>;
  }

  override async transaction<T>(
    transaction: (tx: PgTransaction<PgQueryResultHKT, TFullSchema, TSchema>) => Promise<T>,
    config?: PgTransactionConfig,
  ): Promise<T> {
    if (this.#inTransaction) {
      const savepoint = "sp_migrate";
      await this.#executor.query(`SAVEPOINT ${savepoint}`);
      try {
        if (this.#searchPathSchema !== undefined) {
          await this.#executor.query(`SET LOCAL search_path TO ${quotePgIdent(this.#searchPathSchema)}`);
        }
        const tx = new PgPortTransaction<TFullSchema, TSchema>(this.dialect, this, this.#schema, 1);
        if (config !== undefined) {
          await tx.setTransaction(config);
        }
        const result = await transaction(tx);
        await this.#executor.query(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (error) {
        try {
          await this.#executor.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          await this.#executor.query(`RELEASE SAVEPOINT ${savepoint}`);
        } catch {
          // Surface original transaction error.
        }
        throw error;
      }
    }
    return this.#driver.transaction(async (txExecutor) => {
      if (this.#searchPathSchema !== undefined) {
        await txExecutor.query(`SET LOCAL search_path TO ${quotePgIdent(this.#searchPathSchema)}`);
      }
      const txSession = new PgPortSession<TFullSchema, TSchema>(
        this.#driver,
        txExecutor,
        this.dialect,
        this.#schema,
        this.#searchPathSchema,
        true,
      );
      const tx = new PgPortTransaction<TFullSchema, TSchema>(this.dialect, txSession, this.#schema);
      if (config !== undefined) {
        await tx.setTransaction(config);
      }
      try {
        return await transaction(tx);
      } catch (error) {
        if (error instanceof TransactionRollbackError) {
          throw error;
        }
        throw error;
      }
    });
  }
}

function createPgDrizzleContext(
  driver: PgDriverPort,
  schemaTables: HarnessPgSchema,
): {
  readonly dialect: PgDialect;
  readonly db: PgDrizzleDb;
} {
  const dialect = new PgDialect();
  const tablesConfig = extractTablesRelationalConfig(schemaTables, createTableRelationsHelpers);
  const relationalSchema: RelationalSchemaConfig<TablesRelationalConfig> = {
    fullSchema: schemaTables,
    schema: tablesConfig.tables,
    tableNamesMap: tablesConfig.tableNamesMap,
  };
  const session = new PgPortSession(driver, driver, dialect, relationalSchema);
  return {
    dialect,
    db: new PgDatabase(dialect, session, relationalSchema) as PgDrizzleDb,
  };
}

function isPgDriverPort(value: PgDriverPort | PgPoolLike): value is PgDriverPort {
  return "transaction" in value && typeof value.transaction === "function";
}

function sanitizePgInsertRows(meta: PgTableMeta, rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  if (meta.numberCols.length === 0) {
    return rows as Record<string, unknown>[];
  }
  return rows.map((row) => {
    const out = { ...row };
    for (const colName of meta.numberCols) {
      const val = out[colName];
      if (typeof val === "number" && !Number.isInteger(val)) {
        out[colName] = Number.isFinite(val) ? Math.trunc(val) : 0;
      }
    }
    return out;
  });
}

export type PostgresKvStoreOptions = {
  /** PostgreSQL schema containing harness tables (default `"public"`). */
  readonly schema?: string;
  /** Optional tenant kernel scope enforced on all reads and writes. */
  readonly kernelId?: string;
  /** Call `driver.close()` when `store.close()` runs (default `false`). */
  readonly ownsDriver?: boolean;
  /** Directory containing PostgreSQL Drizzle SQL migrations (default bundled `@inhuman.tools/harness-contract/migrations`). */
  readonly migrationsFolder?: string;
  /** Schema holding Drizzle's migration tracking table (default `options.schema ?? "public"`). */
  readonly migrationsSchema?: string;
  /** Migration tracking table name (default `"__drizzle_migrations"`). */
  readonly migrationsTable?: string;
};

const LEGACY_BASELINE_TAGS = new Set(["0000_initial", "0001_replica_identity_full"]);
const V2_13_TABLE_BASELINE_TAGS = new Set([
  "0000_initial",
  "0001_replica_identity_full",
  "0002_projects_unique_and_views",
  "0003_cqrs_rpc_v2",
]);
const V3_14_TABLE_BASELINE_TAGS = new Set([...V2_13_TABLE_BASELINE_TAGS, "0004_ui_slots"]);
const V4_PROJECTION_BASELINE_TAGS = new Set([...V3_14_TABLE_BASELINE_TAGS, "0005_kernel_state_projection"]);
const CURRENT_DDL_BASELINE_TAGS = new Set([...V4_PROJECTION_BASELINE_TAGS, "0006_tenant_isolation_and_ui_slots_fk"]);

export class PostgresKvStore extends AsyncDisposableClass implements HarnessKvStore {
  readonly #driver: PgDriverPort;
  readonly #schema: string;
  readonly #schemaIdent: string;
  readonly #kernelId: string | undefined;
  readonly #migrationsFolder: string;
  readonly #migrationsSchema: string;
  readonly #migrationsSchemaIdent: string;
  readonly #migrationsTable: string;
  readonly #migrationsTableIdent: string;
  readonly #ownsDriver: boolean;
  readonly #schemaTables: HarnessPgSchema;
  readonly #tableMeta: Map<TableName, PgTableMeta>;
  readonly #dialect: PgDialect;
  readonly #db: PgDrizzleDb;
  readonly #listeners = new Set<(diff: CommitDiff) => void>();
  #offset = mintInitialCommitOffset();
  readonly #writeChains = new Map<string, Promise<unknown>>();

  constructor(driver: PgDriverPort | PgPoolLike, options?: PostgresKvStoreOptions) {
    super();
    this.#driver = isPgDriverPort(driver) ? driver : pgPoolDriver(driver);
    this.#schema = assertPgIdentifier(options?.schema ?? "public", "PostgreSQL schema");
    this.#schemaIdent = quotePgIdent(this.#schema);
    this.#kernelId = options?.kernelId;
    this.#migrationsFolder = options?.migrationsFolder ?? HARNESS_PG_MIGRATIONS_DIR;
    this.#migrationsSchema = assertPgIdentifier(
      options?.migrationsSchema ?? this.#schema,
      "PostgreSQL migrations schema",
    );
    this.#migrationsSchemaIdent = quotePgIdent(this.#migrationsSchema);
    this.#migrationsTable = assertPgIdentifier(
      options?.migrationsTable ?? "__drizzle_migrations",
      "PostgreSQL migrations table",
    );
    this.#migrationsTableIdent = quotePgIdent(this.#migrationsTable);
    this.#ownsDriver = options?.ownsDriver === true;
    this.#schemaTables = createHarnessPgTables(this.#schema);
    this.#tableMeta = buildTableMetaMap(this.#schemaTables);
    const ctx = createPgDrizzleContext(this.#driver, this.#schemaTables);
    this.#dialect = ctx.dialect;
    this.#db = ctx.db;
  }

  get schema(): string {
    return this.#schema;
  }

  get kernelId(): string | undefined {
    return this.#kernelId;
  }

  get driver(): PgDriverPort {
    return this.#driver;
  }

  get db(): NodePgDatabase<HarnessPgSchema> {
    return this.#db as unknown as NodePgDatabase<HarnessPgSchema>;
  }

  get currentOffset(): number {
    return this.#offset;
  }

  #resolveKernelId(requested?: string): string | undefined {
    if (this.#kernelId !== undefined) {
      if (requested !== undefined && requested !== this.#kernelId) {
        throw new Error(
          `Cross-tenant access denied: store is scoped to kernel "${this.#kernelId}", got "${requested}"`,
        );
      }
      return this.#kernelId;
    }
    return requested;
  }

  #scopeWhereExpr(meta: PgTableMeta, whereExpr: SQL | undefined): SQL | undefined {
    if (this.#kernelId === undefined) return whereExpr;
    const tenantExpr = eq(meta.kernelIdCol, this.#kernelId);
    return whereExpr !== undefined ? and(tenantExpr, whereExpr) : tenantExpr;
  }

  #metaOf(table: TableName): PgTableMeta {
    const meta = this.#tableMeta.get(table);
    if (meta === undefined) {
      throw new Error(`Unknown harness table: ${table}`);
    }
    return meta;
  }

  /**
   * Idempotently create the target schema and run versioned Drizzle SQL migrations
   * (adopting pre-migration schemas that already contain `kernel_state` via baseline records).
   */
  @disposableGuard
  async bootstrap(): Promise<void> {
    const migrationConfig = {
      migrationsFolder: this.#migrationsFolder,
      migrationsSchema: this.#migrationsSchema,
      migrationsTable: this.#migrationsTable,
    };
    const migrations = readMigrationFiles(migrationConfig);

    await this.#driver.transaction(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('harness_pg_bootstrap'), hashtext($1))`, [this.#schema]);
      if (this.#schema !== "public") {
        await tx.query(`CREATE SCHEMA IF NOT EXISTS ${this.#schemaIdent}`);
      }
      if (this.#migrationsSchema !== "public" && this.#migrationsSchema !== this.#schema) {
        await tx.query(`CREATE SCHEMA IF NOT EXISTS ${this.#migrationsSchemaIdent}`);
      }
      const kernelTableReg = await tx.query<{ readonly reg: string | null }>(`SELECT to_regclass($1) AS reg`, [
        `${this.#schemaIdent}."kernel_state"`,
      ]);
      if (kernelTableReg.rows[0]?.reg !== null) {
        const migTableReg = await tx.query<{ readonly reg: string | null }>(`SELECT to_regclass($1) AS reg`, [
          `${this.#migrationsSchemaIdent}.${this.#migrationsTableIdent}`,
        ]);
        const hasMigTable = migTableReg.rows[0]?.reg !== null;
        let hasMigRows = false;
        if (hasMigTable) {
          const migRows = await tx.query(
            `SELECT 1 FROM ${this.#migrationsSchemaIdent}.${this.#migrationsTableIdent} LIMIT 1`,
          );
          hasMigRows = migRows.rows.length > 0;
        }
        if (!hasMigTable || !hasMigRows) {
          // Existing schema created by raw HARNESS_POSTGRES_DDL before Drizzle tracking: record baseline migrations.
          await tx.query(`SET LOCAL search_path TO ${this.#schemaIdent}`);
          const existingTablesRes = await tx.query<{ readonly tablename: string }>(
            `SELECT tablename FROM pg_tables WHERE schemaname = $1`,
            [this.#schema],
          );
          const existingTables = new Set(existingTablesRes.rows.map((row) => row.tablename));
          for (const table of [...HARNESS_TABLE_NAMES, "pending_asks"]) {
            if (existingTables.has(table)) {
              await tx.query(`ALTER TABLE ${quotePgIdent(table)} REPLICA IDENTITY FULL`);
            }
          }
          await tx.query(
            `CREATE TABLE IF NOT EXISTS ${this.#migrationsSchemaIdent}.${this.#migrationsTableIdent} (
              id SERIAL PRIMARY KEY,
              hash text NOT NULL,
              created_at bigint
            )`,
          );
          const hasProjectionJson =
            existingTables.has("ui_slots") &&
            (
              await tx.query<{ readonly exists: boolean }>(
                `SELECT EXISTS (
                   SELECT 1 FROM information_schema.columns
                   WHERE table_schema = $1
                     AND table_name = 'kernel_state'
                     AND column_name = 'projection_json'
                 ) AS exists`,
                [this.#schema],
              )
            ).rows[0]?.exists === true;
          const hasCompositeProjectPk =
            hasProjectionJson &&
            (
              await tx.query<{ readonly exists: boolean }>(
                `SELECT EXISTS (
                   SELECT 1
                   FROM pg_constraint c
                   JOIN pg_class t ON t.oid = c.conrelid
                   JOIN pg_namespace n ON n.oid = t.relnamespace
                   WHERE n.nspname = $1
                     AND t.relname = 'projects'
                     AND c.contype = 'p'
                     AND array_length(c.conkey, 1) >= 2
                 ) AS exists`,
                [this.#schema],
              )
            ).rows[0]?.exists === true;
          const baselineTags = existingTables.has("ui_slots")
            ? hasCompositeProjectPk
              ? CURRENT_DDL_BASELINE_TAGS
              : hasProjectionJson
                ? V4_PROJECTION_BASELINE_TAGS
                : V3_14_TABLE_BASELINE_TAGS
            : existingTables.has("pending_approvals")
              ? V2_13_TABLE_BASELINE_TAGS
              : LEGACY_BASELINE_TAGS;
          const journalRaw = readFileSync(join(this.#migrationsFolder, "meta/_journal.json"), "utf8");
          const journal = JSON.parse(journalRaw) as { readonly entries?: readonly { readonly tag: string }[] };
          const entries = journal.entries ?? [];
          for (let i = 0; i < entries.length && i < migrations.length; i++) {
            if (!baselineTags.has(entries[i]!.tag)) continue;
            const migration = migrations[i]!;
            await tx.query(
              `INSERT INTO ${this.#migrationsSchemaIdent}.${this.#migrationsTableIdent} ("hash", "created_at") VALUES ($1, $2)`,
              [migration.hash, migration.folderMillis],
            );
          }
        }
      }

      const migrationSession = new PgPortSession<Record<string, never>, Record<string, never>>(
        this.#driver,
        tx,
        this.#dialect,
        undefined,
        this.#schema,
        true,
      );
      await this.#dialect.migrate(migrations, migrationSession, migrationConfig);
    });
  }

  @disposableGuard
  async get<T extends TableName>(table: T, key: string, options?: KeyOptions): Promise<HarnessRowMap[T] | undefined> {
    const meta = this.#metaOf(table);
    const kernelId = this.#resolveKernelId(options?.kernelId);
    const whereExpr =
      kernelId !== undefined ? and(eq(meta.kernelIdCol, kernelId), eq(meta.pkCol, key)) : eq(meta.pkCol, key);
    const rows = await this.#db.select().from(meta.table).where(whereExpr).limit(1);
    return rows[0] as HarnessRowMap[T] | undefined;
  }

  @disposableGuard
  async scan<T extends TableName>(table: T, query?: ScanQuery<HarnessRowMap[T]>): Promise<readonly HarnessRowMap[T][]> {
    const meta = this.#metaOf(table);
    const whereExpr = this.#scopeWhereExpr(
      meta,
      buildPgWhere(table, meta, query?.where as ScanWhere<Record<string, unknown>> | undefined),
    );
    const orderExprs = buildPgOrder(table, meta, query?.orderBy as ScanOrder<Record<string, unknown>> | undefined);
    let q = this.#db.select().from(meta.table).$dynamic();
    if (whereExpr !== undefined) q = q.where(whereExpr);
    if (orderExprs.length > 0) q = q.orderBy(...orderExprs);
    if (query?.limit !== undefined) q = q.limit(Math.max(0, Math.floor(query.limit)));
    return (await q) as HarnessRowMap[T][];
  }

  @disposableGuard
  async keys<T extends TableName>(table: T, where?: ScanWhere<HarnessRowMap[T]>): Promise<readonly string[]> {
    const meta = this.#metaOf(table);
    const whereExpr = this.#scopeWhereExpr(
      meta,
      buildPgWhere(table, meta, where as ScanWhere<Record<string, unknown>> | undefined),
    );
    let q = this.#db.select({ pk: meta.pkCol }).from(meta.table).$dynamic();
    if (whereExpr !== undefined) q = q.where(whereExpr);
    const rows = await q;
    return rows.map((row) => String(row.pk));
  }

  @disposableGuard
  async distinctValues<T extends TableName, K extends keyof HarnessRowMap[T] & string>(
    table: T,
    column: K,
    where?: ScanWhere<HarnessRowMap[T]>,
  ): Promise<readonly HarnessRowMap[T][K][]> {
    const meta = this.#metaOf(table);
    const col = meta.cols.get(column);
    if (col === undefined) {
      throw new Error(`Unknown column ${table}.${column}`);
    }
    const whereExpr = this.#scopeWhereExpr(
      meta,
      buildPgWhere(table, meta, where as ScanWhere<Record<string, unknown>> | undefined),
    );
    let q = this.#db.selectDistinct({ val: col }).from(meta.table).$dynamic();
    if (whereExpr !== undefined) q = q.where(whereExpr);
    const rows = await q;
    return rows.map((row) => row.val as HarnessRowMap[T][K]);
  }

  @disposableGuard
  async count<T extends TableName>(table: T, where?: ScanWhere<HarnessRowMap[T]>): Promise<number> {
    const meta = this.#metaOf(table);
    const whereExpr = this.#scopeWhereExpr(
      meta,
      buildPgWhere(table, meta, where as ScanWhere<Record<string, unknown>> | undefined),
    );
    let q = this.#db
      .select({ cnt: count().as("cnt") })
      .from(meta.table)
      .$dynamic();
    if (whereExpr !== undefined) q = q.where(whereExpr);
    const rows = await q;
    return Number(rows[0]?.cnt ?? 0);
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

  async delete(table: TableName, key: string, options?: KeyOptions): Promise<CommitDiff> {
    return this.batch((tx) => tx.delete(table, key, options));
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

    const scope = extractBatchWriteScope(ops, this.#kernelId);
    const prevPromises: Promise<unknown>[] = [];
    const registerKeys: readonly string[] = scope.kind === "global" ? [GLOBAL_WRITE_SCOPE_KEY] : scope.keys;

    if (scope.kind === "global") {
      for (const chain of this.#writeChains.values()) {
        prevPromises.push(chain);
      }
    } else {
      const globalChain = this.#writeChains.get(GLOBAL_WRITE_SCOPE_KEY);
      if (globalChain !== undefined) prevPromises.push(globalChain);

      for (const key of scope.keys) {
        const direct = this.#writeChains.get(key);
        if (direct !== undefined) prevPromises.push(direct);

        const secondColon = key.indexOf(":", 2);
        if (secondColon !== -1) {
          // Sub-scope key (`k:<kid>:s:<sid>` or `k:<kid>:scope:<scopeId>`): wait for any kernel-wide barrier.
          const kernelChain = this.#writeChains.get(key.slice(0, secondColon));
          if (kernelChain !== undefined) prevPromises.push(kernelChain);
        } else {
          // Kernel-wide key (`k:<kid>`): wait for all in-flight sub-scopes of this kernel.
          const prefix = `${key}:`;
          for (const [existingKey, chain] of this.#writeChains) {
            if (existingKey.startsWith(prefix)) {
              prevPromises.push(chain);
            }
          }
        }
      }
    }

    const waitFor =
      prevPromises.length === 0
        ? Promise.resolve()
        : prevPromises.length === 1
          ? prevPromises[0]!
          : Promise.all(prevPromises);

    const run = waitFor.then(() => this.#executeBatch(ops));
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    for (const key of registerKeys) {
      this.#writeChains.set(key, settled);
    }
    void settled.then(() => {
      for (const key of registerKeys) {
        if (this.#writeChains.get(key) === settled) {
          this.#writeChains.delete(key);
        }
      }
      return undefined;
    });
    return run;
  }

  async #executeBatch(ops: readonly BatchOp[]): Promise<CommitDiff> {
    if (this.closed) {
      throw new Error("batch: disposed");
    }
    const acc = new MutableCommitAccumulator();
    await this.#db.transaction(async (tx) => {
      for (const op of ops) {
        await this.#applyOp(tx, op, acc);
      }
    });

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

  async #applyOp(tx: PgDrizzleTx, op: BatchOp, acc: MutableCommitAccumulator): Promise<void> {
    const meta = this.#metaOf(op.table);
    switch (op.kind) {
      case "setMany": {
        const preparedRows =
          this.#kernelId === undefined
            ? op.rows
            : op.rows.map((raw) => {
                const rec = raw as Record<string, unknown>;
                if (typeof rec.kernelId === "string" && rec.kernelId !== "" && rec.kernelId !== this.#kernelId) {
                  throw new Error(
                    `Cross-tenant write rejected: store is scoped to kernel "${this.#kernelId}", got "${rec.kernelId}"`,
                  );
                }
                return { ...rec, kernelId: this.#kernelId } as HarnessRowInsertMap[typeof op.table];
              });
        const rows = deduplicateBatchUpserts(op.table, preparedRows, op.options);
        if (rows.length === 0) return;
        const cleanRows = sanitizePgInsertRows(meta, rows as unknown as Record<string, unknown>[]);
        const tenantGuard = eq(meta.kernelIdCol, sql.raw(`excluded."${meta.kernelIdCol.name}"`));
        const updateGuard =
          op.options?.monotonicRevision === true && meta.revCol !== undefined
            ? and(tenantGuard, lte(meta.revCol, sql.raw(`excluded."${meta.revCol.name}"`)))
            : tenantGuard;
        for (let i = 0; i < cleanRows.length; i += meta.insertChunkSize) {
          const chunk = cleanRows.slice(i, i + meta.insertChunkSize);
          const insertQuery = tx.insert(meta.table).values(chunk);
          const returned =
            op.options?.ifAbsent === true
              ? await insertQuery.onConflictDoNothing({ target: meta.conflictTarget }).returning()
              : await insertQuery
                  .onConflictDoUpdate({
                    target: meta.conflictTarget,
                    set: meta.excludedSet,
                    setWhere: updateGuard,
                  })
                  .returning();
          for (const row of returned) {
            acc.recordUpsert(op.table, row);
          }
        }
        return;
      }

      case "deleteMany": {
        const kernelId = this.#resolveKernelId(op.kernelId);
        await this.#deleteByKeys(tx, op.table, meta, op.keys, acc, kernelId);
        return;
      }

      case "deleteWhere": {
        const whereExpr = this.#scopeWhereExpr(meta, buildPgWhere(op.table, meta, op.where));
        await this.#deleteWhereExpr(tx, op.table, meta, whereExpr, acc);
        return;
      }

      case "retainOnly": {
        const baseWhere = this.#scopeWhereExpr(meta, buildPgWhere(op.table, meta, op.where));
        if (op.keepKeys.length === 0) {
          await this.#deleteWhereExpr(tx, op.table, meta, baseWhere, acc);
          return;
        }
        if (op.keepKeys.length <= PG_IN_CLAUSE_CHUNK) {
          const notInExpr = notInArray(meta.pkCol, [...op.keepKeys]);
          const fullWhere = baseWhere !== undefined ? and(baseWhere, notInExpr) : notInExpr;
          await this.#deleteWhereExpr(tx, op.table, meta, fullWhere, acc);
          return;
        }
        const keepSet = new Set(op.keepKeys);
        let q = tx.select({ kernelId: meta.kernelIdCol, pk: meta.pkCol }).from(meta.table).$dynamic();
        if (baseWhere !== undefined) q = q.where(baseWhere);
        const qRows = await q;
        const toDeleteByKernel = new Map<string, string[]>();
        for (const row of qRows) {
          const pk = String(row.pk);
          if (keepSet.has(pk)) continue;
          const kid = String(row.kernelId);
          let list = toDeleteByKernel.get(kid);
          if (list === undefined) {
            list = [];
            toDeleteByKernel.set(kid, list);
          }
          list.push(pk);
        }
        for (const [kid, toDelete] of toDeleteByKernel) {
          await this.#deleteByKeys(tx, op.table, meta, toDelete, acc, kid);
        }
        return;
      }
    }
  }

  async #deleteByKeys(
    tx: PgDrizzleTx,
    table: TableName,
    meta: PgTableMeta,
    keys: readonly string[],
    acc: MutableCommitAccumulator,
    kernelId?: string,
  ): Promise<void> {
    if (keys.length === 0) return;
    if (table === "sessions") {
      if (kernelId !== undefined) {
        await this.#cascadeDeleteSessions(tx, new Map([[kernelId, keys]]), acc);
      } else {
        const byKernel = new Map<string, string[]>();
        for (let i = 0; i < keys.length; i += PG_IN_CLAUSE_CHUNK) {
          const chunk = keys.slice(i, i + PG_IN_CLAUSE_CHUNK);
          const matched = await tx
            .select({ kernelId: meta.kernelIdCol, sessionId: meta.pkCol })
            .from(meta.table)
            .where(inArray(meta.pkCol, chunk));
          for (const row of matched) {
            const kid = String(row.kernelId);
            let list = byKernel.get(kid);
            if (list === undefined) {
              list = [];
              byKernel.set(kid, list);
            }
            list.push(String(row.sessionId));
          }
        }
        await this.#cascadeDeleteSessions(tx, byKernel, acc);
      }
    }
    for (let i = 0; i < keys.length; i += PG_IN_CLAUSE_CHUNK) {
      const chunk = keys.slice(i, i + PG_IN_CLAUSE_CHUNK);
      const whereExpr =
        kernelId !== undefined
          ? and(eq(meta.kernelIdCol, kernelId), inArray(meta.pkCol, chunk))
          : inArray(meta.pkCol, chunk);
      const deleted = await tx.delete(meta.table).where(whereExpr).returning();
      for (const row of deleted) {
        acc.recordDelete(table, row);
      }
    }
  }

  async #deleteWhereExpr(
    tx: PgDrizzleTx,
    table: TableName,
    meta: PgTableMeta,
    whereExpr: SQL | undefined,
    acc: MutableCommitAccumulator,
  ): Promise<void> {
    if (table === "sessions") {
      let sq = tx.select({ kernelId: meta.kernelIdCol, sessionId: meta.pkCol }).from(meta.table).$dynamic();
      if (whereExpr !== undefined) sq = sq.where(whereExpr);
      const sessionRows = await sq;
      if (sessionRows.length === 0) return;
      const byKernel = new Map<string, string[]>();
      for (const row of sessionRows) {
        const kid = String(row.kernelId);
        let list = byKernel.get(kid);
        if (list === undefined) {
          list = [];
          byKernel.set(kid, list);
        }
        list.push(String(row.sessionId));
      }
      await this.#cascadeDeleteSessions(tx, byKernel, acc);
    }
    let dq = tx.delete(meta.table).$dynamic();
    if (whereExpr !== undefined) dq = dq.where(whereExpr);
    const deleted = await dq.returning();
    for (const row of deleted) {
      acc.recordDelete(table, row);
    }
  }

  async #cascadeDeleteSessions(
    tx: PgDrizzleTx,
    sessionsByKernel: ReadonlyMap<string, readonly string[]>,
    acc: MutableCommitAccumulator,
  ): Promise<void> {
    if (sessionsByKernel.size === 0) return;
    for (const [kernelId, sessionIds] of sessionsByKernel) {
      if (sessionIds.length === 0) continue;
      for (let i = 0; i < sessionIds.length; i += PG_IN_CLAUSE_CHUNK) {
        const chunk = sessionIds.slice(i, i + PG_IN_CLAUSE_CHUNK);
        for (const childTable of SESSION_CASCADE_TABLES) {
          const childMeta = this.#metaOf(childTable);
          const sessionCol = childMeta.cols.get("sessionId");
          if (sessionCol === undefined) {
            throw new Error(`Missing sessionId column on ${childTable}`);
          }
          const deleted = await tx
            .delete(childMeta.table)
            .where(and(eq(childMeta.kernelIdCol, kernelId), inArray(sessionCol, chunk)))
            .returning();
          for (const row of deleted) {
            acc.recordDelete(childTable, row);
          }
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
    await Promise.all(this.#writeChains.values());
    this.#writeChains.clear();
    this.#listeners.clear();
    if (this.#ownsDriver && this.#driver.close !== undefined) {
      await this.#driver.close();
    }
  }
}
