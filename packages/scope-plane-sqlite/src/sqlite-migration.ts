import {
  ALL_SQLITE_TABLES,
  buildSqliteTableDdl,
  rowPairId,
  scopeNodesTable,
  sessionBlobsTable,
  sessionEffectsTable,
  sessionNodesTable,
  sessionTurnsTable,
  sqliteTableDdlSpec,
} from "@inhuman.tools/harness-contract/schema";

import type { SqliteSyncDriver } from "./driver.js";

const LEGACY_EXPECTATIONS_TAG_PREFIX = "@inhuman.tools/plexus-expectations:";
const CANONICAL_EXPECTATIONS_TAG_PREFIX = "@inhuman.tools/expectations:";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTableColumns(driver: SqliteSyncDriver, table: string): Set<string> {
  const cols = new Set<string>();
  for (const row of driver.prepare(`PRAGMA table_info(${table})`).all()) {
    if (isRecord(row) && typeof row["name"] === "string") {
      cols.add(row["name"]);
    }
  }
  return cols;
}

function formatSqliteColumnAddDdl(col: {
  readonly name: string;
  readonly sqlType: string;
  readonly notNull: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue: unknown;
}): string | null {
  const parts = [col.name, col.sqlType.toUpperCase()];
  if (col.notNull) {
    if (!col.hasDefault || col.defaultValue === undefined) {
      return null;
    }
    parts.push("NOT NULL");
  }
  if (col.hasDefault && col.defaultValue !== undefined) {
    if (typeof col.defaultValue === "string") {
      parts.push(`DEFAULT '${col.defaultValue.replaceAll("'", "''")}'`);
    } else if (typeof col.defaultValue === "boolean") {
      parts.push(`DEFAULT ${col.defaultValue ? "1" : "0"}`);
    } else if (typeof col.defaultValue === "number") {
      parts.push(`DEFAULT ${String(col.defaultValue)}`);
    } else {
      return null;
    }
  }
  return parts.join(" ");
}

function unpackLegacyContent(rawJson: string, payloads: ReadonlyMap<string, string>): string {
  if (payloads.size === 0) return rawJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return rawJson;
  }
  if (!isRecord(parsed) || parsed["format"] !== "content-v1" || !Array.isArray(parsed["texts"])) {
    return rawJson;
  }
  let value: unknown = parsed["value"];
  for (const ref of parsed["texts"]) {
    if (!isRecord(ref) || !Array.isArray(ref["path"]) || typeof ref["hash"] !== "string") continue;
    const text = payloads.get(ref["hash"]);
    if (text === undefined) continue;
    const path = ref["path"];
    if (path.length === 0) {
      value = text;
      continue;
    }
    let cursor: unknown = value;
    let valid = true;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i];
      if ((typeof seg !== "string" && typeof seg !== "number") || cursor === null || typeof cursor !== "object") {
        valid = false;
        break;
      }
      cursor = Reflect.get(cursor, seg);
    }
    const leaf = path[path.length - 1];
    if (
      valid &&
      (typeof leaf === "string" || typeof leaf === "number") &&
      cursor !== null &&
      typeof cursor === "object"
    ) {
      Reflect.set(cursor, leaf, text);
    }
  }
  return JSON.stringify(value);
}

function extractModelTag(rowJson: string): string {
  try {
    const parsed: unknown = JSON.parse(rowJson);
    if (isRecord(parsed) && typeof parsed["tag"] === "string") {
      return parsed["tag"];
    }
  } catch {
    // Keep empty tag fallback on malformed legacy rows.
  }
  return "";
}

function rewriteLegacyExpectationsTag(tag: string): string {
  return tag.startsWith(LEGACY_EXPECTATIONS_TAG_PREFIX)
    ? `${CANONICAL_EXPECTATIONS_TAG_PREFIX}${tag.slice(LEGACY_EXPECTATIONS_TAG_PREFIX.length)}`
    : tag;
}

/**
 * Upgrades legacy SQLite tables in-place before `bootstrapHarnessSqliteSql` runs:
 * rebuilds pre-cutover `content-v1` / Yjs schemas from the canonical Drizzle SQLite
 * definitions, adds any missing nullable/defaulted columns (e.g. `kernel_id`,
 * `project_id`, `enabled_plugins_json`, `'singleton'` -> `'local'`), and rewrites
 * retired `@inhuman.tools/plexus-expectations:*` node tags to `@inhuman.tools/expectations:*`.
 * Returns `true` when a pre-normalized table rebuild was applied.
 */
export const CURRENT_SQLITE_SCHEMA_VERSION = 1;

export function readSqliteSchemaVersion(driver: SqliteSyncDriver): number {
  const row = driver.prepare("PRAGMA user_version").get();
  if (isRecord(row) && typeof row["user_version"] === "number") {
    return row["user_version"];
  }
  return 0;
}

export function writeSqliteSchemaVersion(driver: SqliteSyncDriver, version: number): void {
  driver.exec(`PRAGMA user_version = ${Math.trunc(version)};`);
}

export function migrateLegacySqliteSchema(driver: SqliteSyncDriver): boolean {
  if (readSqliteSchemaVersion(driver) >= CURRENT_SQLITE_SCHEMA_VERSION) {
    return false;
  }
  const existingTables = new Set<string>();
  for (const row of driver.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    if (isRecord(row) && typeof row["name"] === "string") {
      existingTables.add(row["name"]);
    }
  }
  if (existingTables.size === 0) return false;

  const scopeNodesCols = existingTables.has("scope_nodes")
    ? readTableColumns(driver, "scope_nodes")
    : new Set<string>();
  const sessionNodesCols = existingTables.has("session_nodes")
    ? readTableColumns(driver, "session_nodes")
    : new Set<string>();
  const sessionTurnsCols = existingTables.has("session_turns")
    ? readTableColumns(driver, "session_turns")
    : new Set<string>();
  const sessionEffectsCols = existingTables.has("session_effects")
    ? readTableColumns(driver, "session_effects")
    : new Set<string>();
  const sessionBlobsCols = existingTables.has("session_blobs")
    ? readTableColumns(driver, "session_blobs")
    : new Set<string>();

  const migrateScopeNodes =
    scopeNodesCols.size > 0 &&
    (!scopeNodesCols.has("id") || !scopeNodesCols.has("tag") || !scopeNodesCols.has("is_root"));
  const migrateSessionNodes =
    sessionNodesCols.size > 0 &&
    (!sessionNodesCols.has("id") || !sessionNodesCols.has("tag") || !sessionNodesCols.has("is_root"));
  const migrateSessionTurns = sessionTurnsCols.size > 0 && sessionTurnsCols.has("snapshot_json");
  const migrateSessionEffects =
    sessionEffectsCols.size > 0 && (!sessionEffectsCols.has("id") || !sessionEffectsCols.has("phase"));
  const migrateSessionBlobs = sessionBlobsCols.size > 0 && !sessionBlobsCols.has("id");
  const hasSessionUpdates = existingTables.has("session_updates");
  const hasSessionDocuments = existingTables.has("session_documents");
  const hasSharedPayloads = existingTables.has("shared_payloads");

  const needsLegacyRebuild =
    migrateScopeNodes ||
    migrateSessionNodes ||
    migrateSessionTurns ||
    migrateSessionEffects ||
    migrateSessionBlobs ||
    hasSessionUpdates ||
    hasSessionDocuments ||
    hasSharedPayloads;

  driver.pragma("foreign_keys = OFF");
  try {
    if (needsLegacyRebuild) {
      const migrate = driver.transaction(() => {
        const payloads = new Map<string, string>();
        if (hasSharedPayloads) {
          for (const row of driver.prepare("SELECT hash, body FROM shared_payloads").all()) {
            if (!isRecord(row) || typeof row["hash"] !== "string" || typeof row["body"] !== "string") continue;
            try {
              const parsed: unknown = JSON.parse(row["body"]);
              payloads.set(row["hash"], typeof parsed === "string" ? parsed : row["body"]);
            } catch {
              payloads.set(row["hash"], row["body"]);
            }
          }
        }

        const sessionRootIds = new Map<string, string>();
        if (hasSessionDocuments) {
          for (const row of driver.prepare("SELECT session_id, header_json FROM session_documents").all()) {
            if (!isRecord(row) || typeof row["session_id"] !== "string" || typeof row["header_json"] !== "string") {
              continue;
            }
            const unpacked = unpackLegacyContent(row["header_json"], payloads);
            try {
              const header: unknown = JSON.parse(unpacked);
              if (!isRecord(header)) continue;
              if (isRecord(header["root"]) && typeof header["root"]["uuid"] === "string") {
                sessionRootIds.set(row["session_id"], header["root"]["uuid"]);
              } else if (typeof header["rootId"] === "string") {
                sessionRootIds.set(row["session_id"], header["rootId"]);
              }
            } catch {
              // Fall back to tag inspection on session_nodes.
            }
          }
        }

        if (migrateScopeNodes) {
          const legacyRows = driver.prepare("SELECT scope_id, node_id, revision, row_json FROM scope_nodes").all();
          driver.exec(`DROP TABLE scope_nodes;\n${buildSqliteTableDdl(scopeNodesTable).join("\n")}`);
          const insertScopeNode = driver.prepare(
            "INSERT INTO scope_nodes (id, kernel_id, scope_id, node_id, tag, is_root, revision, row_json) VALUES (?, 'local', ?, ?, ?, ?, ?, ?)",
          );
          for (const row of legacyRows) {
            if (
              !isRecord(row) ||
              typeof row["scope_id"] !== "string" ||
              typeof row["node_id"] !== "string" ||
              typeof row["revision"] !== "number" ||
              typeof row["row_json"] !== "string"
            ) {
              continue;
            }
            const rowJson = unpackLegacyContent(row["row_json"], payloads);
            const tag = extractModelTag(rowJson);
            const isRoot = tag === "harness:kernel:root" || tag === "harness:project:root" ? 1 : 0;
            insertScopeNode.run(
              rowPairId(row["scope_id"], row["node_id"]),
              row["scope_id"],
              row["node_id"],
              tag,
              isRoot,
              row["revision"],
              rowJson,
            );
          }
        }

        if (migrateSessionNodes) {
          const legacyRows = driver.prepare("SELECT session_id, node_id, revision, row_json FROM session_nodes").all();
          driver.exec(`DROP TABLE session_nodes;\n${buildSqliteTableDdl(sessionNodesTable).join("\n")}`);
          const insertSessionNode = driver.prepare(
            "INSERT INTO session_nodes (id, kernel_id, session_id, node_id, tag, is_root, revision, row_json) VALUES (?, 'local', ?, ?, ?, ?, ?, ?)",
          );
          for (const row of legacyRows) {
            if (
              !isRecord(row) ||
              typeof row["session_id"] !== "string" ||
              typeof row["node_id"] !== "string" ||
              typeof row["revision"] !== "number" ||
              typeof row["row_json"] !== "string"
            ) {
              continue;
            }
            const rowJson = unpackLegacyContent(row["row_json"], payloads);
            const tag = extractModelTag(rowJson);
            const isRoot =
              sessionRootIds.get(row["session_id"]) === row["node_id"] || tag === "harness:session:root" ? 1 : 0;
            insertSessionNode.run(
              rowPairId(row["session_id"], row["node_id"]),
              row["session_id"],
              row["node_id"],
              tag,
              isRoot,
              row["revision"],
              rowJson,
            );
          }
        }

        if (migrateSessionTurns) {
          const legacyRows = driver
            .prepare(
              "SELECT turn_id, session_id, ordinal, prompt, status, cancel_requested, reducer_exited, started_at_ms, ended_at_ms FROM session_turns",
            )
            .all();
          driver.exec(`DROP TABLE session_turns;\n${buildSqliteTableDdl(sessionTurnsTable).join("\n")}`);
          const insertTurn = driver.prepare(
            "INSERT INTO session_turns (turn_id, kernel_id, session_id, ordinal, prompt, status, cancel_requested, reducer_exited, started_at_ms, ended_at_ms) VALUES (?, 'local', ?, ?, ?, ?, ?, ?, ?, ?)",
          );
          for (const row of legacyRows) {
            if (
              !isRecord(row) ||
              typeof row["turn_id"] !== "string" ||
              typeof row["session_id"] !== "string" ||
              typeof row["ordinal"] !== "number" ||
              typeof row["prompt"] !== "string" ||
              typeof row["status"] !== "string" ||
              typeof row["cancel_requested"] !== "number" ||
              typeof row["reducer_exited"] !== "number" ||
              typeof row["started_at_ms"] !== "number"
            ) {
              continue;
            }
            const endedAtMs = typeof row["ended_at_ms"] === "number" ? row["ended_at_ms"] : null;
            insertTurn.run(
              row["turn_id"],
              row["session_id"],
              row["ordinal"],
              row["prompt"],
              row["status"],
              row["cancel_requested"],
              row["reducer_exited"],
              row["started_at_ms"],
              endedAtMs,
            );
          }
        }

        if (migrateSessionEffects) {
          const legacyRows = driver
            .prepare(
              "SELECT session_id, effect_key, kind, input_hash, outcome_json, revision, created_at_ms FROM session_effects",
            )
            .all();
          driver.exec(`DROP TABLE session_effects;\n${buildSqliteTableDdl(sessionEffectsTable).join("\n")}`);
          const insertEffect = driver.prepare(
            "INSERT INTO session_effects (id, kernel_id, session_id, effect_key, kind, phase, input_hash, outcome_json, revision, created_at_ms) VALUES (?, 'local', ?, ?, ?, 'committed', ?, ?, ?, ?)",
          );
          for (const row of legacyRows) {
            if (
              !isRecord(row) ||
              typeof row["session_id"] !== "string" ||
              typeof row["effect_key"] !== "string" ||
              typeof row["kind"] !== "string" ||
              typeof row["input_hash"] !== "string" ||
              typeof row["outcome_json"] !== "string" ||
              typeof row["revision"] !== "number" ||
              typeof row["created_at_ms"] !== "number"
            ) {
              continue;
            }
            const outcomeJson = unpackLegacyContent(row["outcome_json"], payloads);
            insertEffect.run(
              rowPairId(row["session_id"], `${row["kind"]}:${row["effect_key"]}`),
              row["session_id"],
              row["effect_key"],
              row["kind"],
              row["input_hash"],
              outcomeJson,
              row["revision"],
              row["created_at_ms"],
            );
          }
        }

        if (migrateSessionBlobs) {
          const legacyRows = driver
            .prepare("SELECT session_id, blob_id, turn_id, created_at_ms FROM session_blobs")
            .all();
          driver.exec(`DROP TABLE session_blobs;\n${buildSqliteTableDdl(sessionBlobsTable).join("\n")}`);
          const insertBlob = driver.prepare(
            "INSERT INTO session_blobs (id, kernel_id, session_id, blob_id, turn_id, created_at_ms) VALUES (?, 'local', ?, ?, ?, ?)",
          );
          for (const row of legacyRows) {
            if (
              !isRecord(row) ||
              typeof row["session_id"] !== "string" ||
              typeof row["blob_id"] !== "string" ||
              typeof row["created_at_ms"] !== "number"
            ) {
              continue;
            }
            const turnId = typeof row["turn_id"] === "string" ? row["turn_id"] : null;
            insertBlob.run(
              rowPairId(row["session_id"], row["blob_id"]),
              row["session_id"],
              row["blob_id"],
              turnId,
              row["created_at_ms"],
            );
          }
        }

        driver.exec(`
          DROP TABLE IF EXISTS session_updates;
          DROP TABLE IF EXISTS session_documents;
          DROP TABLE IF EXISTS shared_payloads;
        `);
      });
      migrate();
    }

    if (existingTables.has("pending_asks")) {
      driver.exec(
        "DROP VIEW IF EXISTS active_sessions_view; DROP VIEW IF EXISTS project_summary_view; DROP TABLE IF EXISTS pending_asks;",
      );
      existingTables.delete("pending_asks");
    }

    const upgradeColumns = driver.transaction(() => {
      driver.exec("DROP VIEW IF EXISTS active_sessions_view; DROP VIEW IF EXISTS project_summary_view;");
      for (const table of ALL_SQLITE_TABLES) {
        const spec = sqliteTableDdlSpec(table);
        if (!existingTables.has(spec.name)) continue;
        const presentCols = readTableColumns(driver, spec.name);
        for (const col of spec.columns) {
          if (col.primary || presentCols.has(col.name)) continue;
          const addDdl = formatSqliteColumnAddDdl(col);
          if (addDdl !== null) {
            driver.exec(`ALTER TABLE ${spec.name} ADD COLUMN ${addDdl};`);
          }
        }
      }

      if (existingTables.has("kernel_state")) {
        const hasLocal = driver.prepare("SELECT 1 FROM kernel_state WHERE id = 'local' LIMIT 1").get();
        if (!hasLocal) {
          driver.prepare("UPDATE kernel_state SET id = 'local', kernel_id = 'local' WHERE id = 'singleton'").run();
        }
      }
    });
    upgradeColumns();

    const upgradeModelTags = driver.transaction(() => {
      const nodeTables: readonly ("scope_nodes" | "session_nodes")[] = ["scope_nodes", "session_nodes"];
      for (const table of nodeTables) {
        if (!existingTables.has(table)) continue;
        const cols = readTableColumns(driver, table);
        if (!cols.has("id") || !cols.has("tag") || !cols.has("row_json")) continue;
        const candidates = driver
          .prepare(`SELECT id, tag, row_json FROM ${table} WHERE tag LIKE ? OR row_json LIKE ?`)
          .all(`${LEGACY_EXPECTATIONS_TAG_PREFIX}%`, `%"${LEGACY_EXPECTATIONS_TAG_PREFIX}%`);
        if (candidates.length === 0) continue;
        const updateNode = driver.prepare(`UPDATE ${table} SET tag = ?, row_json = ? WHERE id = ?`);
        for (const row of candidates) {
          if (
            !isRecord(row) ||
            typeof row["id"] !== "string" ||
            typeof row["tag"] !== "string" ||
            typeof row["row_json"] !== "string"
          ) {
            continue;
          }
          const nextTag = rewriteLegacyExpectationsTag(row["tag"]);
          let nextRowJson = row["row_json"];
          try {
            const parsed: unknown = JSON.parse(row["row_json"]);
            if (isRecord(parsed) && typeof parsed["tag"] === "string") {
              const updatedParsedTag = rewriteLegacyExpectationsTag(parsed["tag"]);
              if (updatedParsedTag !== parsed["tag"]) {
                parsed["tag"] = updatedParsedTag;
                nextRowJson = JSON.stringify(parsed);
              }
            }
          } catch {
            // Keep malformed row_json intact while still normalizing the column tag if needed.
          }
          if (nextTag !== row["tag"] || nextRowJson !== row["row_json"]) {
            updateNode.run(nextTag, nextRowJson, row["id"]);
          }
        }
      }
    });
    upgradeModelTags();
  } finally {
    driver.pragma("foreign_keys = ON");
  }

  return needsLegacyRebuild;
}
