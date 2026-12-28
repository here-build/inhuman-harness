import { HARNESS_TABLE_NAMES, type TableName } from "@inhuman.tools/harness-contract/schema";

import { runWithEgressPolicy } from "#harness/providers/ssrf.js";

import type { PortablePrincipal } from "./portable-server.js";

export interface PortableElectricProxyOptions {
  /** Internal ElectricSQL base URL (e.g. `http://electric:3000`). Never exposed directly to clients. */
  readonly url: string;
  /** PostgreSQL schema containing the 14 Electric-replicated Harness tables (default `"public"`). */
  readonly schema?: string;
  /** Optional Electric `ELECTRIC_SECRET` appended only on upstream requests. */
  readonly secret?: string;
  /** Optional custom `fetch` implementation for upstream Electric requests. */
  readonly fetch?: typeof globalThis.fetch;
}

const REPLICATED_TABLES = new Set<string>(HARNESS_TABLE_NAMES);

const CLIENT_ALLOWED_TABLES = new Set<TableName>(["sessions", "session_nodes", "pending_approvals", "ui_slots"]);

const ALLOWED_FILTER_COLUMNS: Readonly<Record<TableName, ReadonlySet<string>>> = {
  kernel_state: new Set(["id"]),
  projects: new Set(["project_id", "workspace_path"]),
  connections: new Set(["id"]),
  scope_nodes: new Set(["scope_id"]),
  sessions: new Set([
    "session_id",
    "project_id",
    "workspace_path",
    "last_active_at_ms",
    "parent_session_id",
    "is_active",
    "running",
  ]),
  pending_approvals: new Set(["session_id", "approval_id"]),
  grants: new Set(["kind", "scope", "scope_key", "session_id"]),
  session_turns: new Set(["session_id", "turn_id"]),
  session_nodes: new Set(["session_id", "tag", "is_root"]),
  session_effects: new Set(["session_id"]),
  session_blobs: new Set(["session_id"]),
  scm_resources: new Set(["scope", "scope_id", "kind"]),
  plugin_state_logs: new Set(["scope", "scope_id", "plugin"]),
  ui_slots: new Set(["session_id", "slot_id"]),
};

const PASSTHROUGH_QUERY_KEYS = [
  "offset",
  "handle",
  "live",
  "cursor",
  "replica",
  "log",
  "experimental_live_sse",
] as const;

const SAFE_COLUMNS_LIST_RE = /^[a-z0-9_,]+$/;
const PARAM_KEY_RE = /^params\[(\d+)\]$/;
const SIMPLE_PREDICATE_RE = /^([a-z_]+)\s*(=|<)\s*\$(\d+)$/;
const SAFE_PG_SCHEMA_RE = /^[A-Z_]\w*$/i;

const FORWARDED_UPSTREAM_HEADERS = [
  "content-type",
  "electric-offset",
  "electric-handle",
  "electric-schema",
  "electric-cursor",
  "electric-up-to-date",
  "electric-internal-known-error",
  "cache-control",
  "etag",
] as const;

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function isReplicatedTable(name: string): name is TableName {
  return REPLICATED_TABLES.has(name);
}

type ValidatedWhere =
  | { readonly ok: true; readonly where: string; readonly params: readonly string[] }
  | { readonly ok: false; readonly status: 400 | 403; readonly error: string };

function validateAndBindShapeWhere(
  tableName: TableName,
  searchParams: URLSearchParams,
  principal: PortablePrincipal,
): ValidatedWhere {
  const incomingParams = new Map<number, string>();
  for (const [key, value] of searchParams.entries()) {
    if (key === "params") {
      return { ok: false, status: 400, error: "use indexed params[n] query parameters" };
    }
    const match = PARAM_KEY_RE.exec(key);
    if (match !== null) {
      const idx = Number.parseInt(match[1]!, 10);
      if (!Number.isInteger(idx) || idx < 1 || idx > 16) {
        return { ok: false, status: 400, error: `invalid shape parameter index: ${key}` };
      }
      incomingParams.set(idx, value);
    }
  }

  const rawWhere = searchParams.get("where")?.trim() ?? "";
  if (rawWhere === "") {
    if (incomingParams.size > 0) {
      return { ok: false, status: 400, error: "unexpected shape params without where clause" };
    }
    if (principal.role === "client" && (tableName === "session_nodes" || tableName === "ui_slots")) {
      return { ok: false, status: 403, error: `client shape on ${tableName} requires session_id predicate` };
    }
    const defaultWhere = tableName === "sessions" ? "kernel_id = $1 AND archived_at_ms IS NULL" : "kernel_id = $1";
    return {
      ok: true,
      where: defaultWhere,
      params: [principal.kernelId],
    };
  }

  // Reject SQL comments, semicolons, quotes, parentheses, and boolean OR tricks.
  if (/[;'"()/*]|--|\bOR\b/i.test(rawWhere)) {
    return { ok: false, status: 400, error: "disallowed SQL tokens in shape where clause" };
  }

  const parts = rawWhere.split(/\s+AND\s+/);
  if (parts[0]?.trim() !== "kernel_id = $1") {
    return { ok: false, status: 400, error: 'shape where clause must start with "kernel_id = $1"' };
  }

  const requestedKernel = incomingParams.get(1);
  if (requestedKernel !== undefined && requestedKernel !== principal.kernelId) {
    return { ok: false, status: 403, error: "cross-kernel shape subscription denied" };
  }

  const boundParams: string[] = [principal.kernelId];
  let expectedNextParam = 2;
  let hasSessionIdFilter = false;
  const allowedCols = ALLOWED_FILTER_COLUMNS[tableName];
  const canonicalClauses: string[] = ["kernel_id = $1"];

  for (let i = 1; i < parts.length; i += 1) {
    const clause = parts[i]!.trim();
    if (clause === "archived_at_ms IS NULL" && tableName === "sessions") {
      canonicalClauses.push("archived_at_ms IS NULL");
      continue;
    }
    const pred = SIMPLE_PREDICATE_RE.exec(clause);
    if (pred === null) {
      return { ok: false, status: 400, error: `disallowed shape predicate: ${clause}` };
    }
    const col = pred[1]!;
    const op = pred[2]!;
    const paramIdx = Number.parseInt(pred[3]!, 10);
    if (!allowedCols.has(col)) {
      return { ok: false, status: 400, error: `disallowed filter column ${tableName}.${col}` };
    }
    if (op === "<" && !(tableName === "sessions" && col === "last_active_at_ms")) {
      return { ok: false, status: 400, error: `operator "<" is not permitted on ${tableName}.${col}` };
    }
    if (paramIdx !== expectedNextParam) {
      return { ok: false, status: 400, error: `non-sequential parameter $${paramIdx}` };
    }
    const val = incomingParams.get(paramIdx);
    if (val === undefined) {
      return { ok: false, status: 400, error: `missing params[${paramIdx}]` };
    }
    if (col === "session_id") {
      hasSessionIdFilter = true;
    }
    boundParams.push(val);
    canonicalClauses.push(`${col} ${op} $${paramIdx}`);
    expectedNextParam += 1;
  }

  for (const idx of incomingParams.keys()) {
    if (idx >= expectedNextParam) {
      return { ok: false, status: 400, error: `unreferenced shape parameter params[${idx}]` };
    }
  }

  if (
    principal.role === "client" &&
    (tableName === "session_nodes" || tableName === "ui_slots") &&
    !hasSessionIdFilter
  ) {
    return { ok: false, status: 403, error: `client shape on ${tableName} requires session_id predicate` };
  }

  return {
    ok: true,
    where: canonicalClauses.join(" AND "),
    params: boundParams,
  };
}

export async function handleElectricShapeProxyRequest(
  request: Request,
  principal: PortablePrincipal,
  options: PortableElectricProxyOptions,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return jsonError(405, "method not allowed");
  }

  const targetSchema = options.schema?.trim() || "public";
  if (!SAFE_PG_SCHEMA_RE.test(targetSchema)) {
    return jsonError(500, "invalid configured Electric schema");
  }

  const incomingUrl = new URL(request.url, "http://harness.local");
  const rawTable = incomingUrl.searchParams.get("table")?.trim() ?? "";
  if (rawTable === "") {
    return jsonError(400, "missing table parameter");
  }

  let tableName: string;
  const dotIdx = rawTable.indexOf(".");
  if (dotIdx !== -1) {
    const reqSchema = rawTable.slice(0, dotIdx);
    tableName = rawTable.slice(dotIdx + 1);
    if (reqSchema !== targetSchema) {
      return jsonError(403, "forbidden shape schema");
    }
  } else {
    tableName = rawTable;
  }

  if (!isReplicatedTable(tableName)) {
    return jsonError(403, "forbidden shape table");
  }

  if (principal.role === "client" && !CLIENT_ALLOWED_TABLES.has(tableName)) {
    return jsonError(403, "forbidden shape table for client role");
  }

  const validated = validateAndBindShapeWhere(tableName, incomingUrl.searchParams, principal);
  if (!validated.ok) {
    return jsonError(validated.status, validated.error);
  }

  const base = options.url.replace(/\/+$/, "");
  const upstreamEndpoint = base.endsWith("/v1/shape") ? base : `${base}/v1/shape`;
  const upstreamUrl = new URL(upstreamEndpoint);
  upstreamUrl.searchParams.set("table", targetSchema === "public" ? tableName : `${targetSchema}.${tableName}`);
  upstreamUrl.searchParams.set("where", validated.where);
  for (let i = 0; i < validated.params.length; i += 1) {
    upstreamUrl.searchParams.set(`params[${i + 1}]`, validated.params[i]!);
  }
  for (const key of PASSTHROUGH_QUERY_KEYS) {
    const val = incomingUrl.searchParams.get(key);
    if (val !== null) {
      upstreamUrl.searchParams.set(key, val);
    }
  }
  const columns = incomingUrl.searchParams.get("columns");
  if (columns !== null) {
    if (!SAFE_COLUMNS_LIST_RE.test(columns)) {
      return jsonError(400, "invalid columns parameter");
    }
    upstreamUrl.searchParams.set("columns", columns);
  }
  if (options.secret !== undefined && options.secret !== "") {
    upstreamUrl.searchParams.set("secret", options.secret);
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  try {
    const upstreamRes = await runWithEgressPolicy(undefined, () =>
      fetchImpl(upstreamUrl.toString(), {
        method,
        headers: { accept: "application/json" },
        signal: request.signal,
      }),
    );
    const outHeaders = new Headers();
    for (const headerName of FORWARDED_UPSTREAM_HEADERS) {
      const value = upstreamRes.headers.get(headerName);
      if (value !== null) {
        outHeaders.set(headerName, value);
      }
    }
    return new Response(method === "HEAD" ? null : upstreamRes.body, {
      status: upstreamRes.status,
      headers: outHeaders,
    });
  } catch (error) {
    if (request.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    return jsonError(502, error instanceof Error ? error.message : "electric upstream unreachable");
  }
}
