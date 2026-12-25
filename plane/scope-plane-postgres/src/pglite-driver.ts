import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

import { PGlite, type PGliteOptions } from "@electric-sql/pglite";
import { NodeFS } from "@electric-sql/pglite/nodefs";

import { assertPgIdentifier, quotePgIdent, type PgDriverPort, type PgExecutor, type PgQueryResult } from "./driver.js";
import { PostgresKvStore } from "./postgres-kv-store.js";
import { PostgresSecretsBackend } from "./postgres-secrets-backend.js";

const DEFAULT_PGLITE_START_PARAMS: readonly string[] = [...PGlite.defaultStartParams, "-c", "shared_buffers=16MB"];

const REPLICA_IDENTITY_FULL_RE =
  /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"[^"]+"|[\w.$]+)\s+REPLICA\s+IDENTITY\s+FULL\s*;?\s*$/i;

const WRITE_SQL_RE =
  /^\s*(?:WITH\b[\s\S]*?\b(?:INSERT|UPDATE|DELETE)\b|INSERT|UPDATE|DELETE|TRUNCATE|CREATE|DROP|ALTER)\b/i;

export interface PgliteQueryResultLike {
  readonly rows: readonly Record<string, unknown>[];
}

export interface PgliteTransactionLike {
  query(text: string, values?: unknown[]): Promise<PgliteQueryResultLike>;
}

export interface PgliteLike extends PgliteTransactionLike {
  readonly waitReady?: Promise<void>;
  readonly closed?: boolean;
  transaction<T>(fn: (tx: PgliteTransactionLike) => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}

export interface PgliteDriverPort extends PgDriverPort {
  /** Run PostgreSQL `VACUUM` when idle and dirty writes occurred (or when `force: true`). Returns true if `VACUUM` executed. */
  vacuum(options?: { readonly force?: boolean }): Promise<boolean>;
}

export interface PgliteDriver extends PgliteDriverPort {
  readonly waitReady: Promise<void>;
  readonly client: PGlite;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export type PgliteDriverOptions = Omit<PGliteOptions, "dataDir" | "fs">;

async function executeQuery<TRow extends Record<string, unknown>>(
  executor: PgliteTransactionLike,
  text: string,
  values?: readonly unknown[],
  onWrite?: () => void,
): Promise<PgQueryResult<TRow>> {
  // PGlite has no ElectricSQL logical replication server; skipping REPLICA IDENTITY FULL
  // avoids logging full old+new TOAST row images to WAL on every streaming update.
  if ((values === undefined || values.length === 0) && REPLICA_IDENTITY_FULL_RE.test(text)) {
    return { rows: [] };
  }
  const result =
    values !== undefined && values.length > 0 ? await executor.query(text, [...values]) : await executor.query(text);
  if (onWrite !== undefined && WRITE_SQL_RE.test(text)) {
    onWrite();
  }
  return { rows: result.rows as readonly TRow[] };
}

/**
 * Wraps an existing `PGlite` instance as a `PgliteDriverPort` (structurally compatible
 * with `PgDriverPort` and `offload-tingle`'s `PgExecutorPort`).
 */
export function pgliteDriver(pg: PgliteLike, options?: { readonly vacuumOnClose?: boolean }): PgliteDriverPort {
  const waitReady = pg.waitReady ?? Promise.resolve();
  const vacuumOnClose = options?.vacuumOnClose ?? false;
  let closePromise: Promise<void> | undefined;
  let dirtyWrites = false;
  let activeTransactions = 0;

  const markDirty = (): void => {
    dirtyWrites = true;
  };

  const vacuum = async (vacuumOptions?: { readonly force?: boolean }): Promise<boolean> => {
    await waitReady;
    if (pg.closed === true) return false;
    if (activeTransactions > 0) return false;
    if (vacuumOptions?.force !== true && !dirtyWrites) return false;
    await pg.query("VACUUM");
    dirtyWrites = false;
    return true;
  };

  return {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      values?: readonly unknown[],
    ): Promise<PgQueryResult<TRow>> {
      await waitReady;
      return executeQuery<TRow>(pg, text, values, markDirty);
    },

    async transaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T> {
      await waitReady;
      activeTransactions += 1;
      try {
        return await pg.transaction(async (rawTx) => {
          const tx: PgExecutor = {
            query<TRow extends Record<string, unknown> = Record<string, unknown>>(
              text: string,
              values?: readonly unknown[],
            ): Promise<PgQueryResult<TRow>> {
              return executeQuery<TRow>(rawTx, text, values, markDirty);
            },
          };
          return fn(tx);
        });
      } finally {
        activeTransactions -= 1;
      }
    },

    vacuum,

    close(): Promise<void> {
      if (closePromise === undefined) {
        closePromise = (async () => {
          await waitReady.catch(() => undefined);
          if (vacuumOnClose && dirtyWrites && activeTransactions === 0 && pg.closed !== true) {
            await vacuum().catch(() => false);
          }
          if (pg.close !== undefined && pg.closed !== true) {
            await pg.close();
          }
        })();
      }
      return closePromise;
    },
  };
}

function isMemoryTarget(dataDirOrMemory: string | undefined): boolean {
  return dataDirOrMemory === undefined || dataDirOrMemory === ":memory:" || dataDirOrMemory === "memory://";
}

function resolvePgliteOptions(options?: PgliteDriverOptions): PGliteOptions {
  if (options?.startParams !== undefined) {
    return { ...options };
  }
  return { ...options, startParams: [...DEFAULT_PGLITE_START_PARAMS] };
}

/**
 * Synchronously constructs a lazily-awaited embedded PGlite driver backed by either
 * in-memory storage (`undefined`, `":memory:"`, `"memory://"`) or a persistent
 * `NodeFS` directory path. `waitReady` is awaited inside `query()` and `transaction()`.
 * Defaults `startParams` to `[...PGlite.defaultStartParams, "-c", "shared_buffers=16MB"]`
 * unless the caller explicitly provides `options.startParams`.
 */
export function openPgliteDriver(dataDirOrMemory?: string, options?: PgliteDriverOptions): PgliteDriver {
  const resolvedOptions = resolvePgliteOptions(options);
  let pg: PGlite;
  if (isMemoryTarget(dataDirOrMemory)) {
    pg = new PGlite(resolvedOptions);
  } else if (dataDirOrMemory !== undefined && dataDirOrMemory.startsWith("idb://")) {
    pg = new PGlite({ ...resolvedOptions, dataDir: dataDirOrMemory });
  } else {
    const resolvedDir = resolve(dataDirOrMemory!);
    // PGlite's NodeFS uses non-recursive mkdirSync; ensure nested parent dirs exist first.
    mkdirSync(resolvedDir, { recursive: true });
    pg = new PGlite({ ...resolvedOptions, fs: new NodeFS(resolvedDir) });
  }

  const persistent = !isMemoryTarget(dataDirOrMemory);
  const base = pgliteDriver(pg, { vacuumOnClose: persistent });
  const close = (): Promise<void> => base.close!();
  return {
    waitReady: pg.waitReady,
    client: pg,
    query: base.query.bind(base),
    transaction: base.transaction.bind(base),
    vacuum: base.vacuum.bind(base),
    close,
    [Symbol.asyncDispose]: close,
  };
}

export type IsolatedPgliteSchema = {
  readonly schema: string;
  readonly cleanup: () => Promise<void>;
};

/**
 * Creates a unique PostgreSQL schema on a shared PGlite (or any `PgDriverPort`)
 * instance so tests avoid spinning up one WASM Postgres runtime per test case.
 */
export async function createIsolatedPgliteSchema(
  driver: PgDriverPort,
  prefix = "harness_test",
): Promise<IsolatedPgliteSchema> {
  const safePrefix = assertPgIdentifier(prefix, "PostgreSQL schema prefix");
  const schema = `${safePrefix}_${randomUUID().replaceAll("-", "_")}`;
  await driver.query(`CREATE SCHEMA ${quotePgIdent(schema)}`);
  return {
    schema,
    cleanup: async () => {
      await driver.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    },
  };
}

let sharedPgliteDriver: PgliteDriver | undefined;

/**
 * Returns the process-wide shared in-memory PGlite driver, lazily constructing
 * it on first use (and reopening if a previous instance was explicitly closed).
 */
export function getSharedPgliteDriver(): PgliteDriver {
  if (sharedPgliteDriver === undefined || sharedPgliteDriver.client.closed) {
    sharedPgliteDriver = openPgliteDriver(":memory:");
  }
  return sharedPgliteDriver;
}

function createSchemaScopedDriver(sharedDriver: PgliteDriver, iso: IsolatedPgliteSchema): PgDriverPort {
  let cleanedUp = false;
  return {
    query: sharedDriver.query,
    transaction: sharedDriver.transaction,
    async close(): Promise<void> {
      if (cleanedUp) return;
      cleanedUp = true;
      await iso.cleanup();
    },
  };
}

/**
 * Creates a bootstrapped `PostgresKvStore` backed by the process-wide shared
 * in-memory PGlite instance inside an isolated schema. Calling `store.close()`
 * drops only that schema and leaves the shared PGlite runtime open.
 */
export async function createSharedPgliteKvStore(prefix = "harness_test"): Promise<PostgresKvStore> {
  const sharedDriver = getSharedPgliteDriver();
  const iso = await createIsolatedPgliteSchema(sharedDriver, prefix);
  const scopedDriver = createSchemaScopedDriver(sharedDriver, iso);
  const store = new PostgresKvStore(scopedDriver, { schema: iso.schema, ownsDriver: true });
  try {
    await store.bootstrap();
  } catch (error) {
    await scopedDriver.close?.().catch(() => undefined);
    throw error;
  }
  return store;
}

/**
 * Creates a bootstrapped `PostgresSecretsBackend` backed by the process-wide
 * shared in-memory PGlite instance inside an isolated schema. Calling
 * `backend.close()` drops only that schema and leaves the shared PGlite runtime open.
 */
export async function createSharedPgliteSecretsBackend(
  prefix = "harness_secrets_test",
): Promise<PostgresSecretsBackend> {
  const sharedDriver = getSharedPgliteDriver();
  const iso = await createIsolatedPgliteSchema(sharedDriver, prefix);
  const scopedDriver = createSchemaScopedDriver(sharedDriver, iso);
  const backend = new PostgresSecretsBackend(scopedDriver, { schema: iso.schema, ownsDriver: true });
  try {
    await backend.bootstrap();
  } catch (error) {
    await scopedDriver.close?.().catch(() => undefined);
    throw error;
  }
  return backend;
}
