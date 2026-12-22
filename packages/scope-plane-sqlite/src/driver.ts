import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";

export type SqliteDriverKind = "better-sqlite3" | "node:sqlite";

export interface SqliteRawStatement {
  get(...params: unknown[]): unknown[] | undefined;
  all(...params: unknown[]): unknown[][];
}

export interface SqliteStatement {
  run(...params: unknown[]): { readonly changes: number };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
  raw?(): SqliteRawStatement;
}

export interface SqliteTransactionFn<T, A extends unknown[] = []> {
  (...args: A): T;
  deferred(...args: A): T;
  immediate(...args: A): T;
  exclusive(...args: A): T;
}

export interface SqliteSyncDriver extends Disposable {
  readonly kind: SqliteDriverKind;
  exec(sql: string): void;
  pragma(statement: string): unknown;
  prepare(sql: string): SqliteStatement;
  transaction<T, A extends unknown[] = []>(fn: (...args: A) => T): SqliteTransactionFn<T, A>;
  close(): void;
}

export type SqliteDriverOptions = {
  readonly readonly?: boolean;
  readonly fileMustExist?: boolean;
  readonly preferNodeSqlite?: boolean;
};

type BetterSqliteStatement = {
  run(...params: unknown[]): { readonly changes: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  raw(raw?: boolean): BetterSqliteStatement;
};

type BetterSqliteInstance = {
  exec(sql: string): unknown;
  pragma(statement: string): unknown;
  prepare(sql: string): BetterSqliteStatement;
  transaction<T, A extends unknown[]>(fn: (...args: A) => T): SqliteTransactionFn<T, A>;
  close(): void;
};

type NodeSqliteStatement = {
  run(...params: unknown[]): { readonly changes: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
  columns?(): readonly { readonly name: string }[];
  setReturnArrays?(enabled: boolean): void;
};

type NodeSqliteInstance = {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
};

const require = createRequire(import.meta.url);

function normalizeRowPrototype(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v) : v;
  }
  return out;
}

const STATEMENT_CACHE_MAX = 256;

function createStatementCache(compile: (sql: string) => SqliteStatement): {
  get(sql: string): SqliteStatement;
  clear(): void;
} {
  const cache = new Map<string, SqliteStatement>();
  return {
    get(sql: string): SqliteStatement {
      const hit = cache.get(sql);
      if (hit !== undefined) {
        cache.delete(sql);
        cache.set(sql, hit);
        return hit;
      }
      const stmt = compile(sql);
      if (cache.size >= STATEMENT_CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(sql, stmt);
      return stmt;
    },
    clear(): void {
      cache.clear();
    },
  };
}

function tryOpenBetterSqlite(path: string, options?: SqliteDriverOptions): SqliteSyncDriver | null {
  try {
    const BetterSqlite = require("better-sqlite3") as new (
      filename: string,
      opts?: { readonly?: boolean; fileMustExist?: boolean },
    ) => BetterSqliteInstance;
    const db = new BetterSqlite(path, {
      ...(options?.readonly !== undefined ? { readonly: options.readonly } : {}),
      ...(options?.fileMustExist !== undefined ? { fileMustExist: options.fileMustExist } : {}),
    });
    const stmtCache = createStatementCache((sql) => {
      const stmt = db.prepare(sql);
      let isRaw = false;
      return {
        run: (...params) => stmt.run(...params),
        get: (...params) => {
          if (isRaw) {
            stmt.raw(false);
            isRaw = false;
          }
          return stmt.get(...params) as Record<string, unknown> | undefined;
        },
        all: (...params) => {
          if (isRaw) {
            stmt.raw(false);
            isRaw = false;
          }
          return stmt.all(...params) as Record<string, unknown>[];
        },
        raw: () => {
          if (!isRaw) {
            stmt.raw(true);
            isRaw = true;
          }
          return {
            get: (...params) => stmt.get(...params) as unknown as unknown[] | undefined,
            all: (...params) => stmt.all(...params) as unknown as unknown[][],
          };
        },
      };
    });
    return {
      kind: "better-sqlite3",
      exec(sql) {
        stmtCache.clear();
        db.exec(sql);
      },
      pragma(statement) {
        return db.pragma(statement);
      },
      prepare(sql) {
        return stmtCache.get(sql);
      },
      transaction(fn) {
        return db.transaction(fn);
      },
      close() {
        stmtCache.clear();
        db.close();
      },
      [Symbol.dispose]() {
        stmtCache.clear();
        db.close();
      },
    };
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "";
    if (
      code === "MODULE_NOT_FOUND" ||
      code === "ERR_MODULE_NOT_FOUND" ||
      code === "ERR_DLOPEN_FAILED" ||
      (error instanceof Error && error.message.includes("Could not locate the bindings file"))
    ) {
      return null;
    }
    throw error;
  }
}

function openNodeSqlite(path: string, options?: SqliteDriverOptions): SqliteSyncDriver {
  if (options?.fileMustExist === true && path !== ":memory:" && !path.startsWith("file:") && !existsSync(path)) {
    throw new Error(`SQLite database file does not exist: ${path}`);
  }
  const { DatabaseSync } = require("node:sqlite") as {
    readonly DatabaseSync: new (filename: string, opts?: { readOnly?: boolean }) => NodeSqliteInstance;
  };
  const db =
    options?.readonly !== undefined ? new DatabaseSync(path, { readOnly: options.readonly }) : new DatabaseSync(path);

  let txDepth = 0;
  let savepointSeq = 0;

  const stmtCache = createStatementCache((sql) => {
    const stmt = db.prepare(sql);
    let isRaw = false;
    return {
      run: (...params) => {
        const res = stmt.run(...params);
        return { changes: Number(res.changes) };
      },
      get: (...params) => {
        if (isRaw && typeof stmt.setReturnArrays === "function") {
          stmt.setReturnArrays(false);
          isRaw = false;
        }
        const row = stmt.get(...params);
        return row !== undefined ? normalizeRowPrototype(row) : undefined;
      },
      all: (...params) => {
        if (isRaw && typeof stmt.setReturnArrays === "function") {
          stmt.setReturnArrays(false);
          isRaw = false;
        }
        return stmt.all(...params).map((row) => normalizeRowPrototype(row));
      },
      raw: () => {
        if (typeof stmt.setReturnArrays === "function") {
          if (!isRaw) {
            stmt.setReturnArrays(true);
            isRaw = true;
          }
          return {
            get: (...params) => stmt.get(...params) as unknown as unknown[] | undefined,
            all: (...params) => stmt.all(...params) as unknown as unknown[][],
          };
        }
        const cols = typeof stmt.columns === "function" ? stmt.columns().map((c) => c.name) : undefined;
        const toRowArray = (row: Record<string, unknown>): unknown[] =>
          cols !== undefined ? cols.map((name) => row[name]) : Object.values(row);
        return {
          get: (...params) => {
            const row = stmt.get(...params);
            return row !== undefined ? toRowArray(row) : undefined;
          },
          all: (...params) => stmt.all(...params).map(toRowArray),
        };
      },
    };
  });

  return {
    kind: "node:sqlite",
    exec(sql) {
      stmtCache.clear();
      db.exec(sql);
    },
    pragma(statement) {
      const trimmed = statement.trim();
      if (trimmed.includes("=")) {
        db.exec(`PRAGMA ${trimmed};`);
        return undefined;
      }
      return db
        .prepare(`PRAGMA ${trimmed}`)
        .all()
        .map((row) => normalizeRowPrototype(row));
    },
    prepare(sql) {
      return stmtCache.get(sql);
    },
    transaction<T, A extends unknown[] = []>(fn: (...args: A) => T): SqliteTransactionFn<T, A> {
      const runWithBehavior =
        (behavior: "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE") =>
        (...args: A): T => {
          const isOuter = txDepth === 0;
          const spName = isOuter ? "" : `sp_${++savepointSeq}`;
          db.exec(isOuter ? `BEGIN ${behavior}` : `SAVEPOINT ${spName}`);
          txDepth += 1;
          try {
            const result = fn(...args);
            txDepth -= 1;
            db.exec(isOuter ? "COMMIT" : `RELEASE SAVEPOINT ${spName}`);
            return result;
          } catch (error) {
            txDepth -= 1;
            try {
              db.exec(isOuter ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${spName}`);
              if (!isOuter) {
                db.exec(`RELEASE SAVEPOINT ${spName}`);
              }
            } catch {
              // Ignore rollback failures when transaction already aborted.
            }
            throw error;
          }
        };
      const defaultFn = runWithBehavior("IMMEDIATE") as SqliteTransactionFn<T, A>;
      defaultFn.deferred = runWithBehavior("DEFERRED");
      defaultFn.immediate = runWithBehavior("IMMEDIATE");
      defaultFn.exclusive = runWithBehavior("EXCLUSIVE");
      return defaultFn;
    },
    close() {
      db.close();
    },
    [Symbol.dispose]() {
      db.close();
    },
  };
}

export function openSqliteDriver(path = ":memory:", options?: SqliteDriverOptions): SqliteSyncDriver {
  if (options?.readonly !== true && path !== ":memory:" && !path.startsWith("file:")) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const driver =
    options?.preferNodeSqlite === true
      ? openNodeSqlite(path, options)
      : (tryOpenBetterSqlite(path, options) ?? openNodeSqlite(path, options));

  if (options?.readonly !== true) {
    driver.pragma("journal_mode = WAL");
    driver.pragma("synchronous = NORMAL");
  }
  driver.pragma("foreign_keys = ON");
  driver.pragma("busy_timeout = 5000");
  return driver;
}
