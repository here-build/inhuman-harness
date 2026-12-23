/**
 * SQLite implementation of `UniversalMemoryStore` using `better-sqlite3`
 * (with automatic fallback to `node:sqlite` `DatabaseSync`), WAL mode,
 * dual FTS5 virtual tables (`unicode61 tokenchars '_.:/-'` + `porter unicode61`),
 * `WITH RECURSIVE` 1-hop link & shared-anchor expansion, Float32 BLOB cosine KNN,
 * and Reciprocal Rank Fusion.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";

import Database from "better-sqlite3";
import type { z } from "zod";

import { citationsSupported, retainedRefKeys } from "../extraction.js";
import { bufferToFloat32, cosineSimilarity, float32ToBuffer, reciprocalRankFusion } from "./rrf.js";
import {
  buildFts5MatchQuery,
  buildNoteIdentifiersRaw,
  buildNoteSubwordsText,
  extractExactCodeTokens,
  extractSubwordTerms,
} from "./tokenize.js";
import type { EpisodeRow, MemoryCommitRow } from "../schemas/memory.js";
import { assertWorkspaceDirectory, memoryDbPath, workspaceId as computeWorkspaceId } from "../workspace.js";
import {
  anchorMatchesPaths,
  buildCardSnippet,
  CitationIntegrityError,
  codeAnchorListSchema,
  CommitDigestConflictError,
  compareTocOrder,
  DEFAULT_FIND_LIMIT,
  DEFAULT_SEARCH_TOKEN_CEILING,
  DEFAULT_TOC_LIMIT,
  estimateCardTokens,
  normalizeCodeAnchor,
  normalizeNoteConfidence,
  normalizeSlug,
  noteKindSchema,
  notePrioritySchema,
  resolvePartitionScope,
  sourceRefListSchema,
  sourceSliceListSchema,
  StaleNoteRevisionError,
  stringListSchema,
  type AnchorFreshnessProbe,
  type FreshnessStatus,
  type MemoryNoteRow,
  type MemoryPartitionScope,
  type MemorySearchCard,
  type MemorySearchPack,
  type MemoryStoreStatus,
  type MemoryTocEntry,
  type MemoryTocResult,
  type NoteKind,
  type NoteLink,
  type NotePriority,
  type UniversalCommitInput,
  type UniversalFindInput,
  type UniversalMemoryStore,
  type UpsertEmbeddingEntry,
} from "./types.js";

type SqlBindValue = string | number | Buffer | Uint8Array | null;

interface SqliteStatementAdapter {
  run(...params: SqlBindValue[]): { changes: number };
  get<TRow = Record<string, unknown>>(...params: SqlBindValue[]): TRow | undefined;
  all<TRow = Record<string, unknown>>(...params: SqlBindValue[]): TRow[];
}

interface SqliteConnectionAdapter {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementAdapter;
  close(): void;
}

function openBetterSqlite3(dbPath: string): SqliteConnectionAdapter {
  const db = new Database(dbPath);
  return {
    exec(sql: string): void {
      db.exec(sql);
    },
    prepare(sql: string): SqliteStatementAdapter {
      const stmt = db.prepare(sql);
      return {
        run(...params: SqlBindValue[]): { changes: number } {
          const res = stmt.run(...params);
          return { changes: Number(res.changes) };
        },
        get<TRow = Record<string, unknown>>(...params: SqlBindValue[]): TRow | undefined {
          return stmt.get(...params) as TRow | undefined;
        },
        all<TRow = Record<string, unknown>>(...params: SqlBindValue[]): TRow[] {
          return stmt.all(...params) as TRow[];
        },
      };
    },
    close(): void {
      db.close();
    },
  };
}

interface NodeSqliteStatementLike {
  run(...params: SqlBindValue[]): { changes: number | bigint };
  get(...params: SqlBindValue[]): unknown;
  all(...params: SqlBindValue[]): unknown[];
}

interface NodeSqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatementLike;
  close(): void;
}

function openNodeSqliteFallback(dbPath: string): SqliteConnectionAdapter {
  const req = createRequire(import.meta.url);
  const mod = req("node:sqlite") as { DatabaseSync: new (path: string) => NodeSqliteDatabaseLike };
  const db = new mod.DatabaseSync(dbPath);
  return {
    exec(sql: string): void {
      db.exec(sql);
    },
    prepare(sql: string): SqliteStatementAdapter {
      const stmt = db.prepare(sql);
      return {
        run(...params: SqlBindValue[]): { changes: number } {
          const res = stmt.run(...params);
          return { changes: Number(res.changes) };
        },
        get<TRow = Record<string, unknown>>(...params: SqlBindValue[]): TRow | undefined {
          return stmt.get(...params) as TRow | undefined;
        },
        all<TRow = Record<string, unknown>>(...params: SqlBindValue[]): TRow[] {
          return stmt.all(...params) as TRow[];
        },
      };
    },
    close(): void {
      db.close();
    },
  };
}

const DEFAULT_STATEMENT_CACHE_SIZE = 256;

function withStatementCache(
  conn: SqliteConnectionAdapter,
  maxEntries = DEFAULT_STATEMENT_CACHE_SIZE,
): SqliteConnectionAdapter {
  const cache = new Map<string, SqliteStatementAdapter>();
  return {
    exec(sql: string): void {
      conn.exec(sql);
    },
    prepare(sql: string): SqliteStatementAdapter {
      const cached = cache.get(sql);
      if (cached !== undefined) {
        cache.delete(sql);
        cache.set(sql, cached);
        return cached;
      }
      const stmt = conn.prepare(sql);
      if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(sql, stmt);
      return stmt;
    },
    close(): void {
      cache.clear();
      conn.close();
    },
  };
}

function openSqliteConnection(dbPath: string, engine?: "better-sqlite3" | "node:sqlite"): SqliteConnectionAdapter {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  if (engine === "node:sqlite") {
    return withStatementCache(openNodeSqliteFallback(dbPath));
  }
  try {
    return withStatementCache(openBetterSqlite3(dbPath));
  } catch (error) {
    if (engine === "better-sqlite3") throw error;
    return withStatementCache(openNodeSqliteFallback(dbPath));
  }
}

function parseJsonSafe<T>(raw: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

interface RawNoteDbRow {
  id: string;
  slug: string;
  episodeId: string | null;
  kind: string;
  priority: string;
  summary: string;
  body: string;
  anchorsJson: string;
  citationsJson: string;
  tagsJson: string;
  revision: number;
  confidence: number;
  validAt: number;
  invalidAt: number | null;
  supersedesId: string | null;
  recordedAt: number;
}

export type SqliteUniversalStoreOptions =
  | {
      readonly workspacePath: string;
      readonly dbPath?: string;
      readonly tenantId?: string;
      readonly kernelId?: string;
      readonly workspaceId?: string;
      readonly engine?: "better-sqlite3" | "node:sqlite";
    }
  | {
      readonly dbPath: string;
      readonly workspaceId: string;
      readonly tenantId?: string;
      readonly kernelId?: string;
      readonly workspacePath?: string;
      readonly engine?: "better-sqlite3" | "node:sqlite";
    };

export class SqliteUniversalStore implements UniversalMemoryStore {
  readonly scope: MemoryPartitionScope;
  readonly dbPath: string;
  readonly #db: SqliteConnectionAdapter;
  readonly #partitionKey: string;
  #bootstrapped = false;
  #closed = false;

  constructor(optionsOrWorkspacePath: SqliteUniversalStoreOptions | string) {
    if (typeof optionsOrWorkspacePath === "string") {
      assertWorkspaceDirectory(optionsOrWorkspacePath);
      const wsId = computeWorkspaceId(optionsOrWorkspacePath);
      this.scope = resolvePartitionScope({ workspaceId: wsId });
      this.dbPath = memoryDbPath(optionsOrWorkspacePath);
      this.#db = openSqliteConnection(this.dbPath);
    } else if (
      "workspacePath" in optionsOrWorkspacePath &&
      optionsOrWorkspacePath.workspacePath !== undefined &&
      optionsOrWorkspacePath.dbPath === undefined
    ) {
      assertWorkspaceDirectory(optionsOrWorkspacePath.workspacePath);
      const wsId = optionsOrWorkspacePath.workspaceId ?? computeWorkspaceId(optionsOrWorkspacePath.workspacePath);
      this.scope = resolvePartitionScope({
        tenantId: optionsOrWorkspacePath.tenantId,
        kernelId: optionsOrWorkspacePath.kernelId,
        workspaceId: wsId,
      });
      this.dbPath = memoryDbPath(optionsOrWorkspacePath.workspacePath);
      this.#db = openSqliteConnection(this.dbPath, optionsOrWorkspacePath.engine);
    } else {
      const wsId =
        optionsOrWorkspacePath.workspaceId ??
        (optionsOrWorkspacePath.workspacePath !== undefined
          ? computeWorkspaceId(optionsOrWorkspacePath.workspacePath)
          : "");
      this.scope = resolvePartitionScope({
        tenantId: optionsOrWorkspacePath.tenantId,
        kernelId: optionsOrWorkspacePath.kernelId,
        workspaceId: wsId,
      });
      this.dbPath = optionsOrWorkspacePath.dbPath!;
      this.#db = openSqliteConnection(this.dbPath, optionsOrWorkspacePath.engine);
    }
    this.#partitionKey = `${this.scope.tenantId}\0${this.scope.kernelId}\0${this.scope.workspaceId}`;
  }

  #ensureBootstrapped(): void {
    if (this.#bootstrapped) return;
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
    `);
    const existingCommitCols = this.#db.prepare("PRAGMA table_info(memory_commits)").all() as Array<{ name?: string }>;
    const migrateLegacyCommits =
      existingCommitCols.length > 0 && !existingCommitCols.some((col) => col.name === "tenant_id");
    if (migrateLegacyCommits) {
      this.#db.exec("ALTER TABLE memory_commits RENAME TO memory_commits_v1_legacy;");
    }
    const anchorsTableExists =
      this.#db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memory_note_anchors'")
        .get<{ ok: number }>() !== undefined;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS memory_episodes (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        caller_session_id TEXT,
        origin_turn_id TEXT,
        head_commit TEXT,
        source_digest TEXT NOT NULL,
        slices_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, id)
      );

      CREATE INDEX IF NOT EXISTS idx_memory_episodes_request
        ON memory_episodes (tenant_id, kernel_id, workspace_id, request_id);

      CREATE TABLE IF NOT EXISTS memory_notes (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        slug TEXT NOT NULL,
        episode_id TEXT,
        kind TEXT NOT NULL,
        priority TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        identifiers_raw TEXT NOT NULL,
        subwords_text TEXT NOT NULL,
        anchors_json TEXT NOT NULL,
        citations_json TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        confidence REAL NOT NULL,
        valid_at INTEGER NOT NULL,
        invalid_at INTEGER,
        supersedes_id TEXT,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, id),
        CHECK (kind != 'hypothesis' OR confidence < 0.8)
      );

      CREATE INDEX IF NOT EXISTS idx_memory_notes_active_slug
        ON memory_notes (tenant_id, kernel_id, workspace_id, invalid_at, slug);

      CREATE TABLE IF NOT EXISTS memory_note_links (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        from_note_id TEXT NOT NULL,
        to_note_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, from_note_id, to_note_id, relation)
      );

      CREATE INDEX IF NOT EXISTS idx_memory_note_links_to
        ON memory_note_links (tenant_id, kernel_id, workspace_id, to_note_id);

      CREATE TABLE IF NOT EXISTS memory_note_anchors (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        note_id TEXT NOT NULL,
        anchor_path TEXT NOT NULL,
        anchor_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, note_id, anchor_path)
      );

      CREATE INDEX IF NOT EXISTS idx_memory_note_anchors_path
        ON memory_note_anchors (tenant_id, kernel_id, workspace_id, anchor_path, note_id);

      CREATE TABLE IF NOT EXISTS memory_note_embeddings (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        note_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        dims INTEGER NOT NULL,
        embedding BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, note_id)
      );

      CREATE INDEX IF NOT EXISTS idx_memory_note_embeddings_model
        ON memory_note_embeddings (tenant_id, kernel_id, workspace_id, model_id);

      CREATE TABLE IF NOT EXISTS memory_commits (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        contribution_revision TEXT NOT NULL,
        kind TEXT NOT NULL,
        episode_ids_json TEXT NOT NULL,
        fact_ids_json TEXT NOT NULL,
        core_revision INTEGER,
        reason TEXT,
        committed_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, request_id)
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_notes_fts_exact USING fts5(
        partition_key UNINDEXED,
        note_id UNINDEXED,
        slug,
        identifiers_raw,
        summary,
        body,
        tokenize = "unicode61 tokenchars '_.:/-'"
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_notes_fts_prose USING fts5(
        partition_key UNINDEXED,
        note_id UNINDEXED,
        subwords,
        summary,
        body,
        tokenize = "porter unicode61"
      );
    `);
    if (migrateLegacyCommits) {
      this.#db
        .prepare(
          `INSERT OR IGNORE INTO memory_commits (
             tenant_id, kernel_id, workspace_id, request_id, input_digest,
             contribution_revision, kind, episode_ids_json, fact_ids_json,
             core_revision, reason, committed_at
           )
           SELECT
             ?, ?, ?, request_id, input_digest,
             contribution_revision, kind, episode_ids_json, fact_ids_json,
             core_revision, reason, committed_at
           FROM memory_commits_v1_legacy`,
        )
        .run(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId);
      this.#db.exec("DROP TABLE memory_commits_v1_legacy;");
    }
    if (!anchorsTableExists) {
      this.#db.exec(`
        INSERT OR REPLACE INTO memory_note_anchors (
          tenant_id, kernel_id, workspace_id, note_id, anchor_path, anchor_count
        )
        SELECT
          n.tenant_id,
          n.kernel_id,
          n.workspace_id,
          n.id,
          json_extract(a.value, '$.path') AS anchor_path,
          COUNT(*) AS anchor_count
        FROM memory_notes n
        JOIN json_each(n.anchors_json) a
        WHERE n.invalid_at IS NULL
          AND json_valid(n.anchors_json)
          AND typeof(json_extract(a.value, '$.path')) = 'text'
          AND json_extract(a.value, '$.path') != ''
        GROUP BY n.tenant_id, n.kernel_id, n.workspace_id, n.id, anchor_path;
      `);
    }
    this.#bootstrapped = true;
  }

  async bootstrap(): Promise<void> {
    this.#ensureBootstrapped();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #snapshotRevisionSync(): number {
    const row = this.#db
      .prepare(
        `SELECT MAX(v) AS rev FROM (
           SELECT MAX(committed_at) AS v FROM memory_commits
             WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ?
           UNION ALL
           SELECT MAX(COALESCE(invalid_at, recorded_at)) AS v FROM memory_notes
             WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ?
         )`,
      )
      .get<{ rev: number | null }>(
        this.scope.tenantId,
        this.scope.kernelId,
        this.scope.workspaceId,
        this.scope.tenantId,
        this.scope.kernelId,
        this.scope.workspaceId,
      );
    return row?.rev ?? 0;
  }

  #loadLinksForNotes(noteIds: readonly string[]): Map<string, NoteLink[]> {
    const out = new Map<string, NoteLink[]>();
    if (noteIds.length === 0) return out;
    const placeholders = noteIds.map(() => "?").join(", ");
    const rows = this.#db
      .prepare(
        `SELECT from_note_id AS fromNoteId, to_note_id AS toNoteId, relation
         FROM memory_note_links
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ?
           AND from_note_id IN (${placeholders})
         ORDER BY to_note_id ASC, relation ASC`,
      )
      .all<{ fromNoteId: string; toNoteId: string; relation: string }>(
        this.scope.tenantId,
        this.scope.kernelId,
        this.scope.workspaceId,
        ...noteIds,
      );
    for (const row of rows) {
      let arr = out.get(row.fromNoteId);
      if (arr === undefined) {
        arr = [];
        out.set(row.fromNoteId, arr);
      }
      arr.push({ toNoteId: row.toNoteId, relation: row.relation });
    }
    return out;
  }

  #hydrateNoteRow(raw: RawNoteDbRow, links: NoteLink[]): MemoryNoteRow | null {
    const kindParsed = noteKindSchema.safeParse(raw.kind);
    const prioParsed = notePrioritySchema.safeParse(raw.priority);
    const anchors = parseJsonSafe(raw.anchorsJson, codeAnchorListSchema);
    const citations = parseJsonSafe(raw.citationsJson, sourceRefListSchema);
    const tags = parseJsonSafe(raw.tagsJson, stringListSchema);
    if (!kindParsed.success || !prioParsed.success || anchors === null || citations === null || tags === null) {
      return null;
    }
    return {
      id: raw.id,
      slug: raw.slug,
      episodeId: raw.episodeId,
      kind: kindParsed.data as NoteKind,
      priority: prioParsed.data as NotePriority,
      summary: raw.summary,
      body: raw.body,
      anchors,
      citations,
      links,
      tags,
      revision: Number(raw.revision),
      confidence: Number(raw.confidence),
      validAt: Number(raw.validAt),
      invalidAt: raw.invalidAt == null ? null : Number(raw.invalidAt),
      supersedesId: raw.supersedesId,
      recordedAt: Number(raw.recordedAt),
    };
  }

  #isCitationValidSync(note: MemoryNoteRow, episodeSliceCache: Map<string, Set<string> | null>): boolean {
    if (note.episodeId == null) return true;
    let allowed = episodeSliceCache.get(note.episodeId);
    if (allowed === undefined) {
      const epRow = this.#db
        .prepare(
          `SELECT slices_json AS slicesJson FROM memory_episodes
           WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND id = ?`,
        )
        .get<{ slicesJson: string }>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, note.episodeId);
      if (epRow === undefined) {
        allowed = null;
      } else {
        const slices = parseJsonSafe(epRow.slicesJson, sourceSliceListSchema);
        allowed = slices === null ? null : retainedRefKeys(slices);
      }
      episodeSliceCache.set(note.episodeId, allowed);
    }
    if (allowed === null) return false;
    return citationsSupported(note.citations, allowed);
  }

  #syncNoteFts(note: {
    id: string;
    slug: string;
    identifiersRaw: string;
    subwordsText: string;
    summary: string;
    body: string;
    active: boolean;
  }): void {
    this.#db
      .prepare(`DELETE FROM memory_notes_fts_exact WHERE partition_key = ? AND note_id = ?`)
      .run(this.#partitionKey, note.id);
    this.#db
      .prepare(`DELETE FROM memory_notes_fts_prose WHERE partition_key = ? AND note_id = ?`)
      .run(this.#partitionKey, note.id);
    if (note.active) {
      this.#db
        .prepare(
          `INSERT INTO memory_notes_fts_exact (partition_key, note_id, slug, identifiers_raw, summary, body)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(this.#partitionKey, note.id, note.slug, note.identifiersRaw, note.summary, note.body);
      this.#db
        .prepare(
          `INSERT INTO memory_notes_fts_prose (partition_key, note_id, subwords, summary, body)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(this.#partitionKey, note.id, note.subwordsText, note.summary, note.body);
    }
  }

  #syncNoteAnchors(noteId: string, anchors: readonly { path: string }[], active: boolean): void {
    this.#db
      .prepare(
        `DELETE FROM memory_note_anchors
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND note_id = ?`,
      )
      .run(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, noteId);
    if (!active || anchors.length === 0) return;
    const counts = new Map<string, number>();
    for (const anchor of anchors) {
      if (anchor.path === "") continue;
      counts.set(anchor.path, (counts.get(anchor.path) ?? 0) + 1);
    }
    const insertStmt = this.#db.prepare(
      `INSERT INTO memory_note_anchors (tenant_id, kernel_id, workspace_id, note_id, anchor_path, anchor_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const [anchorPath, count] of counts) {
      insertStmt.run(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, noteId, anchorPath, count);
    }
  }

  async toc(opts?: { limit?: number }): Promise<MemoryTocResult> {
    this.#ensureBootstrapped();
    const limit = Math.max(1, opts?.limit ?? DEFAULT_TOC_LIMIT);
    const rows = this.#db
      .prepare(
        `SELECT id, slug, episode_id AS episodeId, kind, priority, summary, body,
                anchors_json AS anchorsJson, citations_json AS citationsJson, tags_json AS tagsJson,
                revision, confidence, valid_at AS validAt, invalid_at AS invalidAt,
                supersedes_id AS supersedesId, recorded_at AS recordedAt
         FROM memory_notes
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND invalid_at IS NULL
         ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END ASC,
                  slug ASC,
                  id ASC`,
      )
      .all<RawNoteDbRow>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId);

    const sliceCache = new Map<string, Set<string> | null>();
    const entries: MemoryTocEntry[] = [];
    for (const raw of rows) {
      const note = this.#hydrateNoteRow(raw, []);
      if (note === null || !this.#isCitationValidSync(note, sliceCache)) continue;
      entries.push({
        id: note.id,
        slug: note.slug,
        kind: note.kind,
        priority: note.priority,
        summary: note.summary,
        revision: note.revision,
        validAt: note.validAt,
        anchorPaths: note.anchors.map((a) => a.path),
      });
    }
    entries.sort(compareTocOrder);
    return {
      snapshotRevision: this.#snapshotRevisionSync(),
      totalActive: entries.length,
      entries: entries.slice(0, limit),
    };
  }

  async find(input: UniversalFindInput): Promise<MemorySearchPack> {
    this.#ensureBootstrapped();
    const limit = Math.max(1, input.limit ?? DEFAULT_FIND_LIMIT);
    const tokenCeiling = input.tokenCeiling ?? DEFAULT_SEARCH_TOKEN_CEILING;
    const kindFilter = input.kinds && input.kinds.length > 0 ? new Set(input.kinds) : null;
    const pathFilter = input.paths ?? [];
    const snapshotRevision = this.#snapshotRevisionSync();

    const rawQuery = input.query.trim();
    const hasVector =
      input.queryVector != null && input.queryVector.length > 0 && input.modelId != null && input.modelId.trim() !== "";

    if (rawQuery === "" && !hasVector) {
      if (kindFilter === null && pathFilter.length === 0) {
        return { snapshotRevision, items: [], tokenCount: 0 };
      }
      const rawAll = this.#db
        .prepare(
          `SELECT id, slug, episode_id AS episodeId, kind, priority, summary, body,
                  anchors_json AS anchorsJson, citations_json AS citationsJson, tags_json AS tagsJson,
                  revision, confidence, valid_at AS validAt, invalid_at AS invalidAt,
                  supersedes_id AS supersedesId, recorded_at AS recordedAt
           FROM memory_notes
           WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND invalid_at IS NULL`,
        )
        .all<RawNoteDbRow>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId);
      const linksMap = this.#loadLinksForNotes(rawAll.map((r) => r.id));
      const sliceCache = new Map<string, Set<string> | null>();
      const filtered: MemoryNoteRow[] = [];
      for (const r of rawAll) {
        const hydrated = this.#hydrateNoteRow(r, linksMap.get(r.id) ?? []);
        if (hydrated === null || !this.#isCitationValidSync(hydrated, sliceCache)) continue;
        if (kindFilter !== null && !kindFilter.has(hydrated.kind)) continue;
        if (pathFilter.length > 0 && !anchorMatchesPaths(hydrated.anchors, pathFilter)) continue;
        filtered.push(hydrated);
      }
      filtered.sort(compareTocOrder);
      return this.#packCards(
        filtered.slice(0, limit).map((n, idx) => ({ note: n, score: 1 / (60 + idx + 1) })),
        [],
        limit,
        tokenCeiling,
        snapshotRevision,
        input.freshnessProbe,
      );
    }

    const candidateCap = Math.max(limit * 4, 30);
    const exactTokens = extractExactCodeTokens(rawQuery);
    const subwordTokens = extractSubwordTerms(rawQuery);

    const exactRank: string[] = [];
    const exactFtsQuery = buildFts5MatchQuery(exactTokens);
    if (exactFtsQuery !== null) {
      const exactRows = this.#db
        .prepare(
          `SELECT fts.note_id AS noteId
           FROM memory_notes_fts_exact fts
           JOIN memory_notes n
             ON n.tenant_id = ? AND n.kernel_id = ? AND n.workspace_id = ? AND n.id = fts.note_id
           WHERE memory_notes_fts_exact MATCH ?
             AND fts.partition_key = ?
             AND n.invalid_at IS NULL
           ORDER BY bm25(memory_notes_fts_exact, 0.0, 0.0, 10.0, 8.0, 4.0, 1.0) ASC, n.id ASC
           LIMIT ?`,
        )
        .all<{ noteId: string }>(
          this.scope.tenantId,
          this.scope.kernelId,
          this.scope.workspaceId,
          exactFtsQuery,
          this.#partitionKey,
          candidateCap,
        );
      for (const r of exactRows) exactRank.push(r.noteId);
    }

    const proseRank: string[] = [];
    const proseFtsQuery = buildFts5MatchQuery(subwordTokens);
    if (proseFtsQuery !== null) {
      const proseRows = this.#db
        .prepare(
          `SELECT fts.note_id AS noteId
           FROM memory_notes_fts_prose fts
           JOIN memory_notes n
             ON n.tenant_id = ? AND n.kernel_id = ? AND n.workspace_id = ? AND n.id = fts.note_id
           WHERE memory_notes_fts_prose MATCH ?
             AND fts.partition_key = ?
             AND n.invalid_at IS NULL
           ORDER BY bm25(memory_notes_fts_prose, 0.0, 0.0, 6.0, 4.0, 1.0) ASC, n.id ASC
           LIMIT ?`,
        )
        .all<{ noteId: string }>(
          this.scope.tenantId,
          this.scope.kernelId,
          this.scope.workspaceId,
          proseFtsQuery,
          this.#partitionKey,
          candidateCap,
        );
      for (const r of proseRows) proseRank.push(r.noteId);
    }

    const vectorRank: string[] = [];
    if (hasVector && input.queryVector != null && input.modelId != null) {
      const embRows = this.#db
        .prepare(
          `SELECT e.note_id AS noteId, e.dims, e.embedding
           FROM memory_note_embeddings e
           JOIN memory_notes n
             ON n.tenant_id = e.tenant_id
            AND n.kernel_id = e.kernel_id
            AND n.workspace_id = e.workspace_id
            AND n.id = e.note_id
           WHERE e.tenant_id = ? AND e.kernel_id = ? AND e.workspace_id = ?
             AND e.model_id = ? AND e.dims = ? AND n.invalid_at IS NULL`,
        )
        .all<{ noteId: string; dims: number; embedding: Buffer | Uint8Array }>(
          this.scope.tenantId,
          this.scope.kernelId,
          this.scope.workspaceId,
          input.modelId.trim(),
          input.queryVector.length,
        );
      const scoredVec: Array<{ id: string; score: number }> = [];
      for (const r of embRows) {
        const vec = bufferToFloat32(r.embedding);
        if (vec.length !== input.queryVector.length) continue;
        const sim = cosineSimilarity(input.queryVector, vec);
        if (sim > 0) {
          scoredVec.push({ id: r.noteId, score: sim });
        }
      }
      scoredVec.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
      for (const item of scoredVec.slice(0, candidateCap)) {
        vectorRank.push(item.id);
      }
    }

    const seeds = [
      ...new Set([...exactRank.slice(0, limit), ...proseRank.slice(0, limit), ...vectorRank.slice(0, limit)]),
    ];

    const graphRank: string[] = [];
    if (seeds.length > 0) {
      const expandedRows = this.#db
        .prepare(
          `WITH RECURSIVE seed_ids(id) AS (
             SELECT value FROM json_each(?)
           ),
           hop_walk(note_id, depth, weight) AS (
             SELECT id, 0, 0 FROM seed_ids
             UNION ALL
             SELECT l.to_note_id, h.depth + 1, 2
             FROM hop_walk h
             JOIN memory_note_links l
               ON l.tenant_id = ? AND l.kernel_id = ? AND l.workspace_id = ?
              AND l.from_note_id = h.note_id
             WHERE h.depth < 1
             UNION ALL
             SELECT l.from_note_id, h.depth + 1, 2
             FROM hop_walk h
             JOIN memory_note_links l
               ON l.tenant_id = ? AND l.kernel_id = ? AND l.workspace_id = ?
              AND l.to_note_id = h.note_id
             WHERE h.depth < 1
           ),
           shared_anchor_neighbors(note_id, weight) AS (
             SELECT a2.note_id AS note_id, a1.anchor_count * a2.anchor_count AS weight
             FROM seed_ids s
             JOIN memory_note_anchors a1
               ON a1.tenant_id = ? AND a1.kernel_id = ? AND a1.workspace_id = ? AND a1.note_id = s.id
             JOIN memory_note_anchors a2
               ON a2.tenant_id = a1.tenant_id
              AND a2.kernel_id = a1.kernel_id
              AND a2.workspace_id = a1.workspace_id
              AND a2.anchor_path = a1.anchor_path
              AND a2.note_id NOT IN (SELECT id FROM seed_ids)
           ),
           combined(note_id, weight) AS (
             SELECT note_id, weight FROM hop_walk WHERE depth > 0 AND note_id NOT IN (SELECT id FROM seed_ids)
             UNION ALL
             SELECT note_id, weight FROM shared_anchor_neighbors
           )
           SELECT c.note_id AS noteId, SUM(c.weight) AS totalWeight
           FROM combined c
           JOIN memory_notes n
             ON n.tenant_id = ? AND n.kernel_id = ? AND n.workspace_id = ?
            AND n.id = c.note_id AND n.invalid_at IS NULL
           GROUP BY c.note_id
           ORDER BY totalWeight DESC, c.note_id ASC
           LIMIT ?`,
        )
        .all<{ noteId: string; totalWeight: number }>(
          JSON.stringify(seeds),
          this.scope.tenantId,
          this.scope.kernelId,
          this.scope.workspaceId,
          this.scope.tenantId,
          this.scope.kernelId,
          this.scope.workspaceId,
          this.scope.tenantId,
          this.scope.kernelId,
          this.scope.workspaceId,
          this.scope.tenantId,
          this.scope.kernelId,
          this.scope.workspaceId,
          candidateCap,
        );
      for (const r of expandedRows) {
        graphRank.push(r.noteId);
      }
    }

    const fused = reciprocalRankFusion([
      { items: exactRank, weight: 1.2 },
      { items: proseRank, weight: 1 },
      { items: vectorRank, weight: 1.1 },
      { items: graphRank, weight: 0.45 },
    ]);

    if (fused.length === 0) {
      return { snapshotRevision, items: [], tokenCount: 0 };
    }

    const fusedIds = fused.map((f) => f.id);
    const idPlaceholders = fusedIds.map(() => "?").join(", ");
    const rawCandidateRows = this.#db
      .prepare(
        `SELECT id, slug, episode_id AS episodeId, kind, priority, summary, body,
                anchors_json AS anchorsJson, citations_json AS citationsJson, tags_json AS tagsJson,
                revision, confidence, valid_at AS validAt, invalid_at AS invalidAt,
                supersedes_id AS supersedesId, recorded_at AS recordedAt
         FROM memory_notes
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ?
           AND invalid_at IS NULL
           AND id IN (${idPlaceholders})`,
      )
      .all<RawNoteDbRow>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, ...fusedIds);

    const linksMap = this.#loadLinksForNotes(rawCandidateRows.map((r) => r.id));
    const sliceCache = new Map<string, Set<string> | null>();
    const byId = new Map<string, MemoryNoteRow>();
    for (const raw of rawCandidateRows) {
      const hydrated = this.#hydrateNoteRow(raw, linksMap.get(raw.id) ?? []);
      if (hydrated === null || !this.#isCitationValidSync(hydrated, sliceCache)) continue;
      if (kindFilter !== null && !kindFilter.has(hydrated.kind)) continue;
      if (pathFilter.length > 0 && !anchorMatchesPaths(hydrated.anchors, pathFilter)) continue;
      byId.set(hydrated.id, hydrated);
    }

    const ordered: Array<{ note: MemoryNoteRow; score: number }> = [];
    for (const entry of fused) {
      const note = byId.get(entry.id);
      if (note !== undefined) {
        ordered.push({ note, score: entry.score });
      }
    }

    return this.#packCards(ordered, subwordTokens, limit, tokenCeiling, snapshotRevision, input.freshnessProbe);
  }

  async #packCards(
    candidates: readonly { note: MemoryNoteRow; score: number }[],
    queryTerms: readonly string[],
    limit: number,
    tokenCeiling: number,
    snapshotRevision: number,
    freshnessProbe?: AnchorFreshnessProbe,
  ): Promise<MemorySearchPack> {
    const items: MemorySearchCard[] = [];
    let tokenCount = 0;
    for (const { note, score } of candidates) {
      if (items.length >= limit) break;
      const snippet = buildCardSnippet(note.body, queryTerms);
      const cardTokens = estimateCardTokens(note.summary, snippet, note.slug);
      if (tokenCount + cardTokens > tokenCeiling) break;

      let freshness: FreshnessStatus = "unverified";
      let driftedPaths: string[] = [];
      if (freshnessProbe !== undefined && note.anchors.length > 0) {
        const evalRes = await freshnessProbe(note.anchors);
        freshness = evalRes.freshness;
        driftedPaths = [...evalRes.driftedPaths];
      }

      tokenCount += cardTokens;
      items.push({
        noteId: note.id,
        slug: note.slug,
        episodeId: note.episodeId,
        kind: note.kind,
        priority: note.priority,
        summary: note.summary,
        snippet,
        score,
        revision: note.revision,
        validAt: note.validAt,
        invalidAt: note.invalidAt,
        anchors: note.anchors,
        citations: note.citations,
        freshness,
        driftedPaths,
      });
    }

    return {
      snapshotRevision,
      items,
      tokenCount,
    };
  }

  async readNote(
    noteIdOrSlug: string,
    opts?: { freshnessProbe?: AnchorFreshnessProbe },
  ): Promise<(MemoryNoteRow & { freshness: FreshnessStatus; driftedPaths: string[] }) | null> {
    this.#ensureBootstrapped();
    const key = noteIdOrSlug.trim();
    if (key === "") return null;

    let raw = this.#db
      .prepare(
        `SELECT id, slug, episode_id AS episodeId, kind, priority, summary, body,
                anchors_json AS anchorsJson, citations_json AS citationsJson, tags_json AS tagsJson,
                revision, confidence, valid_at AS validAt, invalid_at AS invalidAt,
                supersedes_id AS supersedesId, recorded_at AS recordedAt
         FROM memory_notes
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND id = ?`,
      )
      .get<RawNoteDbRow>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, key);

    if (raw === undefined) {
      raw = this.#db
        .prepare(
          `SELECT id, slug, episode_id AS episodeId, kind, priority, summary, body,
                  anchors_json AS anchorsJson, citations_json AS citationsJson, tags_json AS tagsJson,
                  revision, confidence, valid_at AS validAt, invalid_at AS invalidAt,
                  supersedes_id AS supersedesId, recorded_at AS recordedAt
           FROM memory_notes
           WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND slug = ?
           ORDER BY CASE WHEN invalid_at IS NULL THEN 0 ELSE 1 END ASC,
                    recorded_at DESC,
                    id ASC
           LIMIT 1`,
        )
        .get<RawNoteDbRow>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, key);
    }

    if (raw === undefined) return null;
    const linksMap = this.#loadLinksForNotes([raw.id]);
    const hydrated = this.#hydrateNoteRow(raw, linksMap.get(raw.id) ?? []);
    if (hydrated === null) return null;

    let freshness: FreshnessStatus = "unverified";
    let driftedPaths: string[] = [];
    if (opts?.freshnessProbe !== undefined && hydrated.anchors.length > 0) {
      const res = await opts.freshnessProbe(hydrated.anchors);
      freshness = res.freshness;
      driftedPaths = [...res.driftedPaths];
    }

    return {
      ...hydrated,
      freshness,
      driftedPaths,
    };
  }

  async readEpisode(episodeId: string): Promise<EpisodeRow | null> {
    this.#ensureBootstrapped();
    const row = this.#db
      .prepare(
        `SELECT id, request_id AS requestId, workspace_id AS workspaceId,
                caller_session_id AS callerSessionId, origin_turn_id AS originTurnId,
                head_commit AS headCommit, source_digest AS sourceDigest,
                slices_json AS slicesJson, created_at AS createdAt
         FROM memory_episodes
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND id = ?`,
      )
      .get<{
        id: string;
        requestId: string;
        workspaceId: string;
        callerSessionId: string | null;
        originTurnId: string | null;
        headCommit: string | null;
        sourceDigest: string;
        slicesJson: string;
        createdAt: number;
      }>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, episodeId);
    if (row === undefined) return null;
    const slices = parseJsonSafe(row.slicesJson, sourceSliceListSchema);
    if (slices === null) return null;
    return {
      id: row.id,
      requestId: row.requestId,
      workspaceId: row.workspaceId,
      sourceDigest: row.sourceDigest,
      slices,
      createdAt: Number(row.createdAt),
      ...(row.callerSessionId !== null ? { callerSessionId: row.callerSessionId } : {}),
      ...(row.originTurnId !== null ? { originTurnId: row.originTurnId } : {}),
      ...(row.headCommit !== null ? { headCommit: row.headCommit } : {}),
    } as EpisodeRow;
  }

  #readCommitSync(requestId: string): MemoryCommitRow | null {
    const row = this.#db
      .prepare(
        `SELECT request_id AS requestId, input_digest AS inputDigest,
                contribution_revision AS contributionRevision, kind,
                episode_ids_json AS episodeIdsJson, fact_ids_json AS factIdsJson,
                core_revision AS coreRevision, reason, committed_at AS committedAt
         FROM memory_commits
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND request_id = ?`,
      )
      .get<{
        requestId: string;
        inputDigest: string;
        contributionRevision: string;
        kind: "retained" | "empty";
        episodeIdsJson: string;
        factIdsJson: string;
        coreRevision: number | null;
        reason: string | null;
        committedAt: number;
      }>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, requestId);
    if (row === undefined) return null;
    const episodeIds = parseJsonSafe(row.episodeIdsJson, stringListSchema);
    const factIds = parseJsonSafe(row.factIdsJson, stringListSchema);
    if (episodeIds === null || factIds === null) return null;
    return {
      requestId: row.requestId,
      inputDigest: row.inputDigest,
      contributionRevision: row.contributionRevision,
      kind: row.kind,
      episodeIds,
      factIds,
      coreRevision: row.coreRevision == null ? null : Number(row.coreRevision),
      reason: row.reason,
      committedAt: Number(row.committedAt),
    };
  }

  async readCommit(requestId: string): Promise<MemoryCommitRow | null> {
    this.#ensureBootstrapped();
    return this.#readCommitSync(requestId);
  }

  async commit(input: UniversalCommitInput): Promise<MemoryCommitRow> {
    this.#ensureBootstrapped();
    const preExisting = this.#readCommitSync(input.requestId);
    if (preExisting !== null) {
      if (preExisting.inputDigest !== input.inputDigest) {
        throw new CommitDigestConflictError(input.requestId);
      }
      return preExisting;
    }

    const notes = input.notes ?? [];
    const updates = input.updates ?? [];

    if (input.emptyReason != null && (notes.length > 0 || updates.length > 0)) {
      throw new Error("Empty commit candidate cannot contain note creations or updates.");
    }
    if (input.emptyReason == null && input.episode == null && notes.length === 0 && updates.length === 0) {
      throw new Error("Commit requires at least one of episode, notes, updates, or emptyReason.");
    }

    const newAllowedRefs = input.episode != null ? retainedRefKeys(input.episode.slices) : null;
    for (const note of notes) {
      const citations = note.citations ?? [];
      if (newAllowedRefs !== null) {
        if (!citationsSupported(citations, newAllowedRefs)) {
          throw new CitationIntegrityError(
            `Created episode-backed note "${note.summary.slice(0, 60)}" must include citations resolving against retained episode slices.`,
          );
        }
      } else if (citations.length > 0) {
        throw new CitationIntegrityError(
          `Note "${note.summary.slice(0, 60)}" includes SourceRef citations without an accompanying episode in commit.`,
        );
      }
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const inTxExisting = this.#readCommitSync(input.requestId);
      if (inTxExisting !== null) {
        if (inTxExisting.inputDigest !== input.inputDigest) {
          throw new CommitDigestConflictError(input.requestId);
        }
        this.#db.exec("COMMIT");
        return inTxExisting;
      }

      const prevRev = this.#snapshotRevisionSync();
      const now = Math.max(Date.now(), prevRev + 1);
      const episodeIds: string[] = [];
      const committedNoteIds: string[] = [];

      let createdEpisodeId: string | null = null;
      if (input.episode != null) {
        createdEpisodeId = input.episode.id?.trim() || randomUUID();
        this.#db
          .prepare(
            `INSERT INTO memory_episodes (
               tenant_id, kernel_id, workspace_id, id, request_id,
               caller_session_id, origin_turn_id, head_commit,
               source_digest, slices_json, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            this.scope.tenantId,
            this.scope.kernelId,
            this.scope.workspaceId,
            createdEpisodeId,
            input.episode.requestId ?? input.requestId,
            input.episode.callerSessionId ?? null,
            input.episode.originTurnId ?? null,
            input.episode.headCommit ?? null,
            input.episode.sourceDigest,
            JSON.stringify(input.episode.slices),
            now,
          );
        episodeIds.push(createdEpisodeId);
      }

      for (const upd of updates) {
        const currentRaw = this.#db
          .prepare(
            `SELECT id, slug, episode_id AS episodeId, kind, priority, summary, body,
                    anchors_json AS anchorsJson, citations_json AS citationsJson, tags_json AS tagsJson,
                    revision, confidence, valid_at AS validAt, invalid_at AS invalidAt,
                    supersedes_id AS supersedesId, recorded_at AS recordedAt
             FROM memory_notes
             WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND id = ?`,
          )
          .get<RawNoteDbRow>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, upd.noteId);

        if (
          currentRaw === undefined ||
          currentRaw.invalidAt != null ||
          Number(currentRaw.revision) !== upd.expectedRevision
        ) {
          throw new StaleNoteRevisionError(
            upd.noteId,
            upd.expectedRevision,
            currentRaw?.invalidAt != null ? null : currentRaw === undefined ? null : Number(currentRaw.revision),
          );
        }

        const existingLinks = this.#loadLinksForNotes([upd.noteId]).get(upd.noteId) ?? [];
        const current = this.#hydrateNoteRow(currentRaw, existingLinks)!;

        if (upd.citations !== undefined && upd.citations.length > 0) {
          const unionAllowed = new Set<string>(newAllowedRefs);
          if (current.episodeId != null) {
            const epRow = this.#db
              .prepare(
                `SELECT slices_json AS slicesJson FROM memory_episodes
                 WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND id = ?`,
              )
              .get<{ slicesJson: string }>(
                this.scope.tenantId,
                this.scope.kernelId,
                this.scope.workspaceId,
                current.episodeId,
              );
            if (epRow !== undefined) {
              const slices = parseJsonSafe(epRow.slicesJson, sourceSliceListSchema);
              if (slices !== null) {
                for (const key of retainedRefKeys(slices)) unionAllowed.add(key);
              }
            }
          }
          if (!citationsSupported(upd.citations, unionAllowed)) {
            throw new CitationIntegrityError(
              `Updated citations for note "${upd.noteId}" do not resolve against retained episode slices.`,
            );
          }
        }

        const nextKind = upd.kind ?? current.kind;
        const nextSummary = upd.summary ?? current.summary;
        const nextSlug = upd.slug !== undefined ? normalizeSlug(upd.slug, nextSummary) : current.slug;
        const nextPriority = upd.priority ?? current.priority;
        const nextBody = upd.body ?? current.body;
        const nextAnchors = upd.anchors !== undefined ? upd.anchors.map(normalizeCodeAnchor) : current.anchors;
        const nextCitations = upd.citations !== undefined ? [...upd.citations] : current.citations;
        const nextLinks = upd.links !== undefined ? [...upd.links] : current.links;
        const nextTags = upd.tags !== undefined ? [...upd.tags] : current.tags;
        const nextRevision = current.revision + 1;
        const nextConfidence = normalizeNoteConfidence(nextKind, upd.confidence ?? current.confidence);
        const nextValidAt = upd.validAt ?? current.validAt;
        const nextInvalidAt = upd.invalidAt !== undefined ? upd.invalidAt : current.invalidAt;

        const identifiersRaw = buildNoteIdentifiersRaw({
          slug: nextSlug,
          anchors: nextAnchors,
          tags: nextTags,
        });
        const subwordsText = buildNoteSubwordsText({
          slug: nextSlug,
          summary: nextSummary,
          body: nextBody,
          anchors: nextAnchors,
          tags: nextTags,
        });

        const updRes = this.#db
          .prepare(
            `UPDATE memory_notes
             SET slug = ?, kind = ?, priority = ?, summary = ?, body = ?,
                 identifiers_raw = ?, subwords_text = ?,
                 anchors_json = ?, citations_json = ?, tags_json = ?,
                 revision = ?, confidence = ?, valid_at = ?, invalid_at = ?, recorded_at = ?
             WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ?
               AND id = ? AND revision = ? AND invalid_at IS NULL`,
          )
          .run(
            nextSlug,
            nextKind,
            nextPriority,
            nextSummary,
            nextBody,
            identifiersRaw,
            subwordsText,
            JSON.stringify(nextAnchors),
            JSON.stringify(nextCitations),
            JSON.stringify(nextTags),
            nextRevision,
            nextConfidence,
            nextValidAt,
            nextInvalidAt,
            now,
            this.scope.tenantId,
            this.scope.kernelId,
            this.scope.workspaceId,
            current.id,
            upd.expectedRevision,
          );
        if (updRes.changes === 0) {
          throw new StaleNoteRevisionError(upd.noteId, upd.expectedRevision, null);
        }

        this.#db
          .prepare(
            `DELETE FROM memory_note_links
             WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND from_note_id = ?`,
          )
          .run(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, current.id);
        for (const link of nextLinks) {
          this.#db
            .prepare(
              `INSERT OR IGNORE INTO memory_note_links (
                 tenant_id, kernel_id, workspace_id, from_note_id, to_note_id, relation
               ) VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              this.scope.tenantId,
              this.scope.kernelId,
              this.scope.workspaceId,
              current.id,
              link.toNoteId,
              link.relation,
            );
        }

        this.#syncNoteFts({
          id: current.id,
          slug: nextSlug,
          identifiersRaw,
          subwordsText,
          summary: nextSummary,
          body: nextBody,
          active: nextInvalidAt == null,
        });
        this.#syncNoteAnchors(current.id, nextAnchors, nextInvalidAt == null);
        committedNoteIds.push(current.id);
      }

      for (const noteInput of notes) {
        const noteId = noteInput.id?.trim() || randomUUID();
        const validAt = noteInput.validAt ?? now;
        if (noteInput.supersedesId != null && noteInput.supersedesId !== "") {
          const supRes = this.#db
            .prepare(
              `UPDATE memory_notes
               SET invalid_at = ?
               WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ?
                 AND id = ? AND invalid_at IS NULL`,
            )
            .run(validAt, this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, noteInput.supersedesId);
          if (supRes.changes > 0) {
            this.#syncNoteFts({
              id: noteInput.supersedesId,
              slug: "",
              identifiersRaw: "",
              subwordsText: "",
              summary: "",
              body: "",
              active: false,
            });
            this.#syncNoteAnchors(noteInput.supersedesId, [], false);
          }
        }

        const slug = normalizeSlug(noteInput.slug, noteInput.summary);
        const priority = noteInput.priority ?? "medium";
        const anchors = (noteInput.anchors ?? []).map(normalizeCodeAnchor);
        const citations = [...(noteInput.citations ?? [])];
        const links = [...(noteInput.links ?? [])];
        const tags = [...(noteInput.tags ?? [])];
        const confidence = normalizeNoteConfidence(noteInput.kind, noteInput.confidence);
        const invalidAt = noteInput.invalidAt ?? null;
        const identifiersRaw = buildNoteIdentifiersRaw({ slug, anchors, tags });
        const subwordsText = buildNoteSubwordsText({
          slug,
          summary: noteInput.summary,
          body: noteInput.body,
          anchors,
          tags,
        });

        this.#db
          .prepare(
            `INSERT INTO memory_notes (
               tenant_id, kernel_id, workspace_id, id, slug, episode_id,
               kind, priority, summary, body, identifiers_raw, subwords_text,
               anchors_json, citations_json, tags_json,
               revision, confidence, valid_at, invalid_at, supersedes_id, recorded_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            this.scope.tenantId,
            this.scope.kernelId,
            this.scope.workspaceId,
            noteId,
            slug,
            createdEpisodeId,
            noteInput.kind,
            priority,
            noteInput.summary,
            noteInput.body,
            identifiersRaw,
            subwordsText,
            JSON.stringify(anchors),
            JSON.stringify(citations),
            JSON.stringify(tags),
            1,
            confidence,
            validAt,
            invalidAt,
            noteInput.supersedesId ?? null,
            now,
          );

        for (const link of links) {
          this.#db
            .prepare(
              `INSERT OR IGNORE INTO memory_note_links (
                 tenant_id, kernel_id, workspace_id, from_note_id, to_note_id, relation
               ) VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              this.scope.tenantId,
              this.scope.kernelId,
              this.scope.workspaceId,
              noteId,
              link.toNoteId,
              link.relation,
            );
        }

        this.#syncNoteFts({
          id: noteId,
          slug,
          identifiersRaw,
          subwordsText,
          summary: noteInput.summary,
          body: noteInput.body,
          active: invalidAt == null,
        });
        this.#syncNoteAnchors(noteId, anchors, invalidAt == null);
        committedNoteIds.push(noteId);
      }

      const kind: "retained" | "empty" =
        input.emptyReason != null
          ? "empty"
          : committedNoteIds.length > 0 || episodeIds.length > 0
            ? "retained"
            : "empty";
      const reason = input.emptyReason ?? (kind === "empty" ? "empty" : null);

      const commitRow: MemoryCommitRow = {
        requestId: input.requestId,
        inputDigest: input.inputDigest,
        contributionRevision: input.contributionRevision ?? "universal-v1",
        kind,
        episodeIds,
        factIds: committedNoteIds,
        coreRevision: null,
        reason,
        committedAt: now,
      };

      this.#db
        .prepare(
          `INSERT INTO memory_commits (
             tenant_id, kernel_id, workspace_id, request_id, input_digest,
             contribution_revision, kind, episode_ids_json, fact_ids_json,
             core_revision, reason, committed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.scope.tenantId,
          this.scope.kernelId,
          this.scope.workspaceId,
          commitRow.requestId,
          commitRow.inputDigest,
          commitRow.contributionRevision,
          commitRow.kind,
          JSON.stringify(commitRow.episodeIds),
          JSON.stringify(commitRow.factIds),
          commitRow.coreRevision,
          commitRow.reason,
          commitRow.committedAt,
        );

      this.#db.exec("COMMIT");
      return commitRow;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction already rolled back.
      }
      throw error;
    }
  }

  async upsertEmbeddings(entries: readonly UpsertEmbeddingEntry[]): Promise<void> {
    this.#ensureBootstrapped();
    if (entries.length === 0) return;
    const now = Date.now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const checkNoteStmt = this.#db.prepare(
        `SELECT 1 AS ok FROM memory_notes
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ? AND id = ?`,
      );
      const upsertStmt = this.#db.prepare(
        `INSERT INTO memory_note_embeddings (
           tenant_id, kernel_id, workspace_id, note_id, model_id, dims, embedding, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, kernel_id, workspace_id, note_id) DO UPDATE SET
           model_id = excluded.model_id,
           dims = excluded.dims,
           embedding = excluded.embedding,
           updated_at = excluded.updated_at`,
      );
      for (const entry of entries) {
        const modelId = entry.modelId.trim();
        if (modelId === "" || entry.vector.length === 0) continue;
        const exists = checkNoteStmt.get<{ ok: number }>(
          this.scope.tenantId,
          this.scope.kernelId,
          this.scope.workspaceId,
          entry.noteId,
        );
        if (exists === undefined) continue;
        const blob = float32ToBuffer(entry.vector);
        upsertStmt.run(
          this.scope.tenantId,
          this.scope.kernelId,
          this.scope.workspaceId,
          entry.noteId,
          modelId,
          entry.vector.length,
          blob,
          now,
        );
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  async listNotesMissingEmbeddings(modelId: string, limit = 100): Promise<readonly MemoryNoteRow[]> {
    this.#ensureBootstrapped();
    const targetModel = modelId.trim();
    const maxItems = Math.max(1, limit);
    const rows = this.#db
      .prepare(
        `SELECT n.id, n.slug, n.episode_id AS episodeId, n.kind, n.priority, n.summary, n.body,
                n.anchors_json AS anchorsJson, n.citations_json AS citationsJson, n.tags_json AS tagsJson,
                n.revision, n.confidence, n.valid_at AS validAt, n.invalid_at AS invalidAt,
                n.supersedes_id AS supersedesId, n.recorded_at AS recordedAt
         FROM memory_notes n
         LEFT JOIN memory_note_embeddings e
           ON e.tenant_id = n.tenant_id
          AND e.kernel_id = n.kernel_id
          AND e.workspace_id = n.workspace_id
          AND e.note_id = n.id
         WHERE n.tenant_id = ? AND n.kernel_id = ? AND n.workspace_id = ?
           AND n.invalid_at IS NULL
           AND (e.note_id IS NULL OR e.model_id != ?)
         ORDER BY CASE n.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END ASC,
                  n.recorded_at DESC,
                  n.id ASC
         LIMIT ?`,
      )
      .all<RawNoteDbRow>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, targetModel, maxItems);

    const linksMap = this.#loadLinksForNotes(rows.map((r) => r.id));
    const out: MemoryNoteRow[] = [];
    for (const raw of rows) {
      const hydrated = this.#hydrateNoteRow(raw, linksMap.get(raw.id) ?? []);
      if (hydrated !== null) out.push(hydrated);
    }
    return out;
  }

  async forgetNote(noteId: string, _reason?: string): Promise<boolean> {
    this.#ensureBootstrapped();
    const invalidAt = Math.max(Date.now(), this.#snapshotRevisionSync() + 1);
    const res = this.#db
      .prepare(
        `UPDATE memory_notes
         SET invalid_at = ?
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ?
           AND id = ? AND invalid_at IS NULL`,
      )
      .run(invalidAt, this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, noteId);
    if (res.changes > 0) {
      this.#syncNoteFts({
        id: noteId,
        slug: "",
        identifiersRaw: "",
        subwordsText: "",
        summary: "",
        body: "",
        active: false,
      });
      this.#syncNoteAnchors(noteId, [], false);
      return true;
    }
    return false;
  }

  async status(currentModelId?: string | null): Promise<MemoryStoreStatus> {
    this.#ensureBootstrapped();
    const noteCounts = this.#db
      .prepare(
        `SELECT
           SUM(CASE WHEN invalid_at IS NULL THEN 1 ELSE 0 END) AS activeNotes,
           SUM(CASE WHEN invalid_at IS NOT NULL THEN 1 ELSE 0 END) AS supersededNotes
         FROM memory_notes
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ?`,
      )
      .get<{ activeNotes: number | null; supersededNotes: number | null }>(
        this.scope.tenantId,
        this.scope.kernelId,
        this.scope.workspaceId,
      );

    const epCounts = this.#db
      .prepare(
        `SELECT COUNT(*) AS episodes
         FROM memory_episodes
         WHERE tenant_id = ? AND kernel_id = ? AND workspace_id = ?`,
      )
      .get<{ episodes: number }>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId);

    const activeNotes = Number(noteCounts?.activeNotes ?? 0);
    const supersededNotes = Number(noteCounts?.supersededNotes ?? 0);
    const episodes = Number(epCounts?.episodes ?? 0);
    const modelFilter = currentModelId != null && currentModelId.trim() !== "" ? currentModelId.trim() : null;

    let embeddedNotes = 0;
    if (modelFilter !== null) {
      const embRes = this.#db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM memory_note_embeddings e
           JOIN memory_notes n
             ON n.tenant_id = e.tenant_id
            AND n.kernel_id = e.kernel_id
            AND n.workspace_id = e.workspace_id
            AND n.id = e.note_id
           WHERE e.tenant_id = ? AND e.kernel_id = ? AND e.workspace_id = ?
             AND n.invalid_at IS NULL AND e.model_id = ?`,
        )
        .get<{ cnt: number }>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, modelFilter);
      embeddedNotes = Number(embRes?.cnt ?? 0);
    } else {
      const embRes = this.#db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM memory_note_embeddings e
           JOIN memory_notes n
             ON n.tenant_id = e.tenant_id
            AND n.kernel_id = e.kernel_id
            AND n.workspace_id = e.workspace_id
            AND n.id = e.note_id
           WHERE e.tenant_id = ? AND e.kernel_id = ? AND e.workspace_id = ?
             AND n.invalid_at IS NULL`,
        )
        .get<{ cnt: number }>(this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId);
      embeddedNotes = Number(embRes?.cnt ?? 0);
    }

    const pendingEmbeddings = modelFilter !== null ? Math.max(0, activeNotes - embeddedNotes) : 0;
    return {
      activeNotes,
      supersededNotes,
      episodes,
      embeddedNotes,
      pendingEmbeddings,
      snapshotRevision: this.#snapshotRevisionSync(),
    };
  }
}
