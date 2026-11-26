import { createAdapterFactory, type CleanedWhere } from "better-auth/adapters";

import { authStub } from "../stubs.js";
import type { SqlParam } from "../user-do.js";

const IDENTIFIER_RE = /^[a-z_]\w*$/i;

/** Validate and quote SQL table/column identifiers so dynamic model or field names cannot inject SQL. */
export function quoteIdent(name: string): string {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Invalid SQL identifier: ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
}

export function toSqlParam(value: unknown): SqlParam {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") return value;
  return JSON.stringify(value);
}

function compileClause(clause: CleanedWhere): { sql: string; params: SqlParam[] } {
  const col = quoteIdent(clause.field);
  const { operator, value, mode } = clause;
  const insensitive =
    mode === "insensitive" &&
    (typeof value === "string" || (Array.isArray(value) && value.every((item) => typeof item === "string")));

  switch (operator) {
    case "in": {
      const list = Array.isArray(value) ? value : [];
      if (list.length === 0) return { sql: "1 = 0", params: [] };
      if (insensitive) {
        return {
          sql: `LOWER(${col}) IN (${list.map(() => "LOWER(?)").join(", ")})`,
          params: list.map(toSqlParam),
        };
      }
      return { sql: `${col} IN (${list.map(() => "?").join(", ")})`, params: list.map(toSqlParam) };
    }
    case "not_in": {
      const list = Array.isArray(value) ? value : [];
      if (list.length === 0) return { sql: "1 = 1", params: [] };
      if (insensitive) {
        return {
          sql: `(LOWER(${col}) NOT IN (${list.map(() => "LOWER(?)").join(", ")}) OR ${col} IS NULL)`,
          params: list.map(toSqlParam),
        };
      }
      return {
        sql: `(${col} NOT IN (${list.map(() => "?").join(", ")}) OR ${col} IS NULL)`,
        params: list.map(toSqlParam),
      };
    }
    case "contains": {
      const param = toSqlParam(value);
      return insensitive
        ? { sql: `INSTR(LOWER(${col}), LOWER(?)) > 0`, params: [param] }
        : { sql: `INSTR(${col}, ?) > 0`, params: [param] };
    }
    case "starts_with": {
      const str = typeof value === "string" ? value : String(value ?? "");
      return insensitive
        ? { sql: `LOWER(SUBSTR(${col}, 1, ?)) = LOWER(?)`, params: [str.length, str] }
        : { sql: `SUBSTR(${col}, 1, ?) = ?`, params: [str.length, str] };
    }
    case "ends_with": {
      const str = typeof value === "string" ? value : String(value ?? "");
      if (str.length === 0) return { sql: `${col} IS NOT NULL`, params: [] };
      return insensitive
        ? {
            sql: `(LENGTH(${col}) >= ? AND LOWER(SUBSTR(${col}, LENGTH(${col}) - ? + 1)) = LOWER(?))`,
            params: [str.length, str.length, str],
          }
        : {
            sql: `(LENGTH(${col}) >= ? AND SUBSTR(${col}, LENGTH(${col}) - ? + 1) = ?)`,
            params: [str.length, str.length, str],
          };
    }
    case "ne": {
      if (value === null) return { sql: `${col} IS NOT NULL`, params: [] };
      return insensitive
        ? { sql: `(LOWER(${col}) != LOWER(?) OR ${col} IS NULL)`, params: [toSqlParam(value)] }
        : { sql: `(${col} != ? OR ${col} IS NULL)`, params: [toSqlParam(value)] };
    }
    case "gt":
      return { sql: `${col} > ?`, params: [toSqlParam(value)] };
    case "gte":
      return { sql: `${col} >= ?`, params: [toSqlParam(value)] };
    case "lt":
      return { sql: `${col} < ?`, params: [toSqlParam(value)] };
    case "lte":
      return { sql: `${col} <= ?`, params: [toSqlParam(value)] };
    default: {
      if (value === null) return { sql: `${col} IS NULL`, params: [] };
      return insensitive
        ? { sql: `LOWER(${col}) = LOWER(?)`, params: [toSqlParam(value)] }
        : { sql: `${col} = ?`, params: [toSqlParam(value)] };
    }
  }
}

export function compileWhere(where: readonly CleanedWhere[] | undefined): { clause: string; params: SqlParam[] } {
  if (!where || where.length === 0) return { clause: "", params: [] };
  const params: SqlParam[] = [];
  const first = compileClause(where[0]!);
  params.push(...first.params);
  let expr = first.sql;
  for (let i = 1; i < where.length; i++) {
    const item = where[i]!;
    const part = compileClause(item);
    params.push(...part.params);
    const connector = item.connector === "OR" ? "OR" : "AND";
    expr = `(${expr} ${connector} ${part.sql})`;
  }
  return { clause: ` WHERE ${expr}`, params };
}

export function createDoAdapter(env: Env) {
  return createAdapterFactory({
    config: {
      adapterId: "cf-user-do-sqlite",
      adapterName: "Cloudflare UserDO SQLite",
      supportsJSON: false,
      supportsDates: false,
      supportsBooleans: false,
      supportsNumericIds: false,
      supportsArrays: false,
      transaction: false,
    },
    adapter: () => ({
      async create({ model, data }) {
        const table = quoteIdent(model);
        const entries = Object.entries(data).filter(([, value]) => value !== undefined);
        const cols = entries.map(([key]) => quoteIdent(key)).join(", ");
        const placeholders = entries.map(() => "?").join(", ");
        const params = entries.map(([, value]) => toSqlParam(value));
        const rows = await authStub(env).authQuery(
          `INSERT INTO ${table} (${cols}) VALUES (${placeholders}) RETURNING *`,
          params,
        );
        return (rows[0] ?? data) as typeof data;
      },

      async findOne({ model, where }) {
        const table = quoteIdent(model);
        const { clause, params } = compileWhere(where);
        const rows = await authStub(env).authQuery(`SELECT * FROM ${table}${clause} LIMIT 1`, params);
        return (rows[0] ?? null) as never;
      },

      async findMany({ model, where, limit, sortBy, offset }) {
        const table = quoteIdent(model);
        const { clause, params } = compileWhere(where);
        const order =
          sortBy === undefined
            ? ""
            : ` ORDER BY ${quoteIdent(sortBy.field)} ${sortBy.direction === "desc" ? "DESC" : "ASC"}`;
        const tail: SqlParam[] = [limit];
        let paging = " LIMIT ?";
        if (offset !== undefined) {
          paging += " OFFSET ?";
          tail.push(offset);
        }
        const rows = await authStub(env).authQuery(`SELECT * FROM ${table}${clause}${order}${paging}`, [
          ...params,
          ...tail,
        ]);
        return rows as never;
      },

      async update({ model, where, update }) {
        if (where.length === 0) return null;
        const entries = Object.entries(update as Record<string, unknown>).filter(([, value]) => value !== undefined);
        if (entries.length === 0) return null;
        const table = quoteIdent(model);
        const { clause, params } = compileWhere(where);
        const existing = await authStub(env).authQuery(`SELECT rowid FROM ${table}${clause} LIMIT 1`, params);
        const rowid = existing[0]?.rowid;
        if (rowid === undefined || rowid === null) return null;
        const sets = entries.map(([key]) => `${quoteIdent(key)} = ?`).join(", ");
        const setParams = entries.map(([, value]) => toSqlParam(value));
        const rows = await authStub(env).authQuery(`UPDATE ${table} SET ${sets} WHERE rowid = ? RETURNING *`, [
          ...setParams,
          rowid,
        ]);
        return (rows[0] ?? null) as never;
      },

      async updateMany({ model, where, update }) {
        const entries = Object.entries(update).filter(([, value]) => value !== undefined);
        if (entries.length === 0) return 0;
        const table = quoteIdent(model);
        const sets = entries.map(([key]) => `${quoteIdent(key)} = ?`).join(", ");
        const setParams = entries.map(([, value]) => toSqlParam(value));
        const { clause, params } = compileWhere(where);
        const res = await authStub(env).authRun(`UPDATE ${table} SET ${sets}${clause}`, [...setParams, ...params]);
        return res.rowsWritten;
      },

      async delete({ model, where }) {
        if (where.length === 0) return;
        const table = quoteIdent(model);
        const { clause, params } = compileWhere(where);
        await authStub(env).authRun(
          `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table}${clause} LIMIT 1)`,
          params,
        );
      },

      async deleteMany({ model, where }) {
        const table = quoteIdent(model);
        const { clause, params } = compileWhere(where);
        const res = await authStub(env).authRun(`DELETE FROM ${table}${clause}`, params);
        return res.rowsWritten;
      },

      async count({ model, where }) {
        const table = quoteIdent(model);
        const { clause, params } = compileWhere(where);
        const rows = await authStub(env).authQuery(`SELECT COUNT(*) AS total FROM ${table}${clause}`, params);
        return Number(rows[0]?.total ?? 0);
      },
    }),
  });
}
