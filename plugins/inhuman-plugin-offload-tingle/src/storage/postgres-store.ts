/**
 * Multi-tenant PostgreSQL implementation of `UniversalMemoryStore` with zero
 * runtime `pg` dependency (accepts structural `PgExecutorPort` compatible with
 * `@inhuman.tools/scope-plane-postgres` `PgDriverPort`).
 *
 * Uses `(tenant_id, kernel_id, workspace_id)` composite keys across all 5 tables,
 * `'simple'` GIN `tsvector` exact + subword lexical legs, `WITH RECURSIVE` 1-hop
 * link & shared-anchor expansion, optional `pgvector` (`<=>` cosine) with automatic
 * `BYTEA` Float32 fallback when `enablePgVector` is false, and Reciprocal Rank Fusion.
 */
import { randomUUID } from "node:crypto";

import type { z } from "zod";

import { citationsSupported, retainedRefKeys } from "../extraction.js";
import { bufferToFloat32, cosineSimilarity, float32ToBuffer, reciprocalRankFusion } from "./rrf.js";
import {
  buildNoteIdentifiersRaw,
  buildNoteSubwordsText,
  buildPostgresTsQuery,
  extractExactCodeTokens,
  extractSubwordTerms,
} from "./tokenize.js";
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
  type PartialPartitionScope,
  type PgExecutorPort,
  type PgQueryExecutor,
  type UniversalCommitInput,
  type UniversalFindInput,
  type UniversalMemoryStore,
  type UpsertEmbeddingEntry,
} from "./types.js";
import type { EpisodeRow, MemoryCommitRow } from "../schemas/memory.js";

const PG_IDENTIFIER_RE = /^[A-Z_]\w*$/i;

export function assertValidPgSchema(schema: string): string {
  if (!PG_IDENTIFIER_RE.test(schema)) {
    throw new Error(
      `Invalid PostgreSQL schema identifier ${JSON.stringify(schema)}: expected /^[A-Za-z_][A-Za-z0-9_]*$/.`,
    );
  }
  return schema;
}

function quoteIdent(ident: string): string {
  assertValidPgSchema(ident);
  return `"${ident}"`;
}

function parseJsonOrObject<T>(raw: unknown, schema: z.ZodType<T>): T | null {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function decodePgVectorPayload(raw: unknown): Float32Array {
  if (raw instanceof Uint8Array) {
    return bufferToFloat32(raw);
  }
  if (Array.isArray(raw)) {
    return Float32Array.from(raw.map(Number));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("\\x")) {
      return bufferToFloat32(Buffer.from(trimmed.slice(2), "hex"));
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const nums = trimmed
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "")
        .map(Number);
      return Float32Array.from(nums);
    }
  }
  return new Float32Array(0);
}

function formatPgVectorLiteral(vector: readonly number[]): string {
  const parts = vector.map((n) => {
    if (!Number.isFinite(n)) {
      throw new TypeError("Embedding vector contains non-finite value.");
    }
    return Number(n).toString();
  });
  return `[${parts.join(",")}]`;
}

interface RawPgNoteRow extends Record<string, unknown> {
  id: string;
  slug: string;
  episodeId: string | null;
  kind: string;
  priority: string;
  summary: string;
  body: string;
  anchorsJson: unknown;
  citationsJson: unknown;
  tagsJson: unknown;
  revision: number | string;
  confidence: number | string;
  validAt: number | string;
  invalidAt: number | string | null;
  supersedesId: string | null;
  recordedAt: number | string;
}

export interface PostgresUniversalStoreOptions extends PartialPartitionScope {
  readonly schema?: string;
  readonly enablePgVector?: boolean;
  readonly pgVectorDimensions?: number;
  readonly closeExecutorOnClose?: boolean;
}

export class PostgresUniversalStore implements UniversalMemoryStore {
  readonly scope: MemoryPartitionScope;
  readonly schema: string;
  readonly enablePgVector: boolean;
  readonly #pgVectorDimensions: number | null;
  readonly #executor: PgExecutorPort;
  readonly #closeExecutorOnClose: boolean;
  readonly #qSchema: string;
  #bootstrapped = false;

  constructor(executor: PgExecutorPort, options: PostgresUniversalStoreOptions) {
    this.#executor = executor;
    this.scope = resolvePartitionScope(options);
    this.schema = assertValidPgSchema(options.schema ?? "public");
    this.#qSchema = quoteIdent(this.schema);
    this.enablePgVector = options.enablePgVector ?? false;
    this.#pgVectorDimensions =
      options.pgVectorDimensions !== undefined && options.pgVectorDimensions > 0
        ? Math.floor(options.pgVectorDimensions)
        : null;
    this.#closeExecutorOnClose = options.closeExecutorOnClose ?? false;
  }

  #tbl(name: string): string {
    return `${this.#qSchema}.${quoteIdent(name)}`;
  }

  async bootstrap(): Promise<void> {
    if (this.#bootstrapped) return;
    const statements: string[] = [];
    if (this.schema !== "public") {
      statements.push(`CREATE SCHEMA IF NOT EXISTS ${this.#qSchema}`);
    }
    if (this.enablePgVector) {
      statements.push(`CREATE EXTENSION IF NOT EXISTS vector`);
    }

    statements.push(`
      CREATE TABLE IF NOT EXISTS ${this.#tbl("memory_episodes")} (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        caller_session_id TEXT,
        origin_turn_id TEXT,
        head_commit TEXT,
        source_digest TEXT NOT NULL,
        slices_json JSONB NOT NULL,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, id)
      )
    `);

    statements.push(`
      CREATE INDEX IF NOT EXISTS ${quoteIdent(`idx_${this.schema}_mem_episodes_req`)}
      ON ${this.#tbl("memory_episodes")} (tenant_id, kernel_id, workspace_id, request_id)
    `);

    statements.push(`
      CREATE TABLE IF NOT EXISTS ${this.#tbl("memory_notes")} (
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
        anchors_json JSONB NOT NULL,
        citations_json JSONB NOT NULL,
        tags_json JSONB NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        confidence DOUBLE PRECISION NOT NULL,
        valid_at BIGINT NOT NULL,
        invalid_at BIGINT,
        supersedes_id TEXT,
        recorded_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, id),
        CHECK (kind <> 'hypothesis' OR confidence < 0.8)
      )
    `);

    statements.push(`
      CREATE INDEX IF NOT EXISTS ${quoteIdent(`idx_${this.schema}_mem_notes_active_slug`)}
      ON ${this.#tbl("memory_notes")} (tenant_id, kernel_id, workspace_id, invalid_at, slug)
    `);

    statements.push(`
      CREATE INDEX IF NOT EXISTS ${quoteIdent(`idx_${this.schema}_mem_notes_exact_fts`)}
      ON ${this.#tbl("memory_notes")}
      USING GIN (
        (
          setweight(to_tsvector('simple', coalesce(slug, '')), 'A') ||
          setweight(to_tsvector('simple', coalesce(identifiers_raw, '')), 'A') ||
          setweight(to_tsvector('simple', coalesce(summary, '')), 'B') ||
          setweight(to_tsvector('simple', coalesce(body, '')), 'C')
        )
      )
    `);

    statements.push(`
      CREATE INDEX IF NOT EXISTS ${quoteIdent(`idx_${this.schema}_mem_notes_prose_fts`)}
      ON ${this.#tbl("memory_notes")}
      USING GIN (
        (
          setweight(to_tsvector('simple', coalesce(subwords_text, '')), 'A') ||
          setweight(to_tsvector('simple', coalesce(summary, '')), 'B') ||
          setweight(to_tsvector('simple', coalesce(body, '')), 'C')
        )
      )
    `);

    statements.push(`
      CREATE TABLE IF NOT EXISTS ${this.#tbl("memory_note_links")} (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        from_note_id TEXT NOT NULL,
        to_note_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, from_note_id, to_note_id, relation)
      )
    `);

    statements.push(`
      CREATE INDEX IF NOT EXISTS ${quoteIdent(`idx_${this.schema}_mem_links_to`)}
      ON ${this.#tbl("memory_note_links")} (tenant_id, kernel_id, workspace_id, to_note_id)
    `);

    const vectorColumnType = this.enablePgVector
      ? this.#pgVectorDimensions !== null
        ? `vector(${this.#pgVectorDimensions})`
        : "vector"
      : "BYTEA";

    statements.push(`
      CREATE TABLE IF NOT EXISTS ${this.#tbl("memory_note_embeddings")} (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        note_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        dims INTEGER NOT NULL,
        embedding ${vectorColumnType} NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, note_id)
      )
    `);

    statements.push(`
      CREATE INDEX IF NOT EXISTS ${quoteIdent(`idx_${this.schema}_mem_embeddings_model`)}
      ON ${this.#tbl("memory_note_embeddings")} (tenant_id, kernel_id, workspace_id, model_id)
    `);

    statements.push(`
      CREATE TABLE IF NOT EXISTS ${this.#tbl("memory_commits")} (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        contribution_revision TEXT NOT NULL,
        kind TEXT NOT NULL,
        episode_ids_json JSONB NOT NULL,
        fact_ids_json JSONB NOT NULL,
        core_revision INTEGER,
        reason TEXT,
        committed_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, request_id)
      )
    `);

    for (const stmt of statements) {
      await this.#executor.query(stmt);
    }
    this.#bootstrapped = true;
  }

  async close(): Promise<void> {
    if (this.#closeExecutorOnClose && this.#executor.close !== undefined) {
      await this.#executor.close();
    }
  }

  async #snapshotRevision(q: PgQueryExecutor = this.#executor): Promise<number> {
    const res = await q.query<{ rev: string | number | null }>(
      `SELECT GREATEST(
         COALESCE((
           SELECT MAX(committed_at) FROM ${this.#tbl("memory_commits")}
           WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
         ), 0),
         COALESCE((
           SELECT MAX(COALESCE(invalid_at, recorded_at)) FROM ${this.#tbl("memory_notes")}
           WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
         ), 0)
       ) AS "rev"`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId],
    );
    const val = res.rows[0]?.rev;
    return val == null ? 0 : Number(val);
  }

  async #loadLinksForNotes(
    noteIds: readonly string[],
    q: PgQueryExecutor = this.#executor,
  ): Promise<Map<string, NoteLink[]>> {
    const out = new Map<string, NoteLink[]>();
    if (noteIds.length === 0) return out;
    const placeholders = noteIds.map((_, idx) => `$${idx + 4}`).join(", ");
    const res = await q.query<{ fromNoteId: string; toNoteId: string; relation: string }>(
      `SELECT from_note_id AS "fromNoteId", to_note_id AS "toNoteId", relation
       FROM ${this.#tbl("memory_note_links")}
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
         AND from_note_id IN (${placeholders})
       ORDER BY to_note_id ASC, relation ASC`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, ...noteIds],
    );
    for (const row of res.rows) {
      let arr = out.get(row.fromNoteId);
      if (arr === undefined) {
        arr = [];
        out.set(row.fromNoteId, arr);
      }
      arr.push({ toNoteId: row.toNoteId, relation: row.relation });
    }
    return out;
  }

  #hydrateNoteRow(raw: RawPgNoteRow, links: NoteLink[]): MemoryNoteRow | null {
    const kindParsed = noteKindSchema.safeParse(raw.kind);
    const prioParsed = notePrioritySchema.safeParse(raw.priority);
    const anchors = parseJsonOrObject(raw.anchorsJson, codeAnchorListSchema);
    const citations = parseJsonOrObject(raw.citationsJson, sourceRefListSchema);
    const tags = parseJsonOrObject(raw.tagsJson, stringListSchema);
    if (!kindParsed.success || !prioParsed.success || anchors === null || citations === null || tags === null) {
      return null;
    }
    return {
      id: raw.id,
      slug: raw.slug,
      episodeId: raw.episodeId ?? null,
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
      supersedesId: raw.supersedesId ?? null,
      recordedAt: Number(raw.recordedAt),
    };
  }

  async #validateNotesCitations(
    notes: readonly MemoryNoteRow[],
    q: PgQueryExecutor = this.#executor,
  ): Promise<MemoryNoteRow[]> {
    const epIds = [...new Set(notes.map((n) => n.episodeId).filter((id): id is string => id != null))];
    const allowedByEpisode = new Map<string, Set<string>>();
    if (epIds.length > 0) {
      const placeholders = epIds.map((_, idx) => `$${idx + 4}`).join(", ");
      const epRes = await q.query<{ id: string; slicesJson: unknown }>(
        `SELECT id, slices_json AS "slicesJson"
         FROM ${this.#tbl("memory_episodes")}
         WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
           AND id IN (${placeholders})`,
        [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, ...epIds],
      );
      for (const row of epRes.rows) {
        const slices = parseJsonOrObject(row.slicesJson, sourceSliceListSchema);
        if (slices !== null) {
          allowedByEpisode.set(row.id, retainedRefKeys(slices));
        }
      }
    }
    return notes.filter((n) => {
      if (n.episodeId == null) return true;
      const allowed = allowedByEpisode.get(n.episodeId);
      if (allowed === undefined) return false;
      return citationsSupported(n.citations, allowed);
    });
  }

  async toc(opts?: { limit?: number }): Promise<MemoryTocResult> {
    await this.bootstrap();
    const limit = Math.max(1, opts?.limit ?? DEFAULT_TOC_LIMIT);
    const res = await this.#executor.query<RawPgNoteRow>(
      `SELECT id, slug, episode_id AS "episodeId", kind, priority, summary, body,
              anchors_json AS "anchorsJson", citations_json AS "citationsJson", tags_json AS "tagsJson",
              revision, confidence, valid_at AS "validAt", invalid_at AS "invalidAt",
              supersedes_id AS "supersedesId", recorded_at AS "recordedAt"
       FROM ${this.#tbl("memory_notes")}
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND invalid_at IS NULL
       ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END ASC,
                slug COLLATE "C" ASC,
                id COLLATE "C" ASC`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId],
    );

    const hydrated: MemoryNoteRow[] = [];
    for (const raw of res.rows) {
      const n = this.#hydrateNoteRow(raw, []);
      if (n !== null) hydrated.push(n);
    }
    const validNotes = await this.#validateNotesCitations(hydrated);
    const entries: MemoryTocEntry[] = validNotes.map((n) => ({
      id: n.id,
      slug: n.slug,
      kind: n.kind,
      priority: n.priority,
      summary: n.summary,
      revision: n.revision,
      validAt: n.validAt,
      anchorPaths: n.anchors.map((a) => a.path),
    }));
    entries.sort(compareTocOrder);

    return {
      snapshotRevision: await this.#snapshotRevision(),
      totalActive: entries.length,
      entries: entries.slice(0, limit),
    };
  }

  async find(input: UniversalFindInput): Promise<MemorySearchPack> {
    await this.bootstrap();
    const limit = Math.max(1, input.limit ?? DEFAULT_FIND_LIMIT);
    const tokenCeiling = input.tokenCeiling ?? DEFAULT_SEARCH_TOKEN_CEILING;
    const kindFilter = input.kinds && input.kinds.length > 0 ? new Set(input.kinds) : null;
    const pathFilter = input.paths ?? [];
    const snapshotRevision = await this.#snapshotRevision();

    const rawQuery = input.query.trim();
    const hasVector =
      input.queryVector != null && input.queryVector.length > 0 && input.modelId != null && input.modelId.trim() !== "";

    if (rawQuery === "" && !hasVector) {
      if (kindFilter === null && pathFilter.length === 0) {
        return { snapshotRevision, items: [], tokenCount: 0 };
      }
      const rawAll = await this.#executor.query<RawPgNoteRow>(
        `SELECT id, slug, episode_id AS "episodeId", kind, priority, summary, body,
                anchors_json AS "anchorsJson", citations_json AS "citationsJson", tags_json AS "tagsJson",
                revision, confidence, valid_at AS "validAt", invalid_at AS "invalidAt",
                supersedes_id AS "supersedesId", recorded_at AS "recordedAt"
         FROM ${this.#tbl("memory_notes")}
         WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND invalid_at IS NULL`,
        [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId],
      );
      const linksMap = await this.#loadLinksForNotes(rawAll.rows.map((r) => r.id));
      const hydrated: MemoryNoteRow[] = [];
      for (const r of rawAll.rows) {
        const n = this.#hydrateNoteRow(r, linksMap.get(r.id) ?? []);
        if (n === null) continue;
        if (kindFilter !== null && !kindFilter.has(n.kind)) continue;
        if (pathFilter.length > 0 && !anchorMatchesPaths(n.anchors, pathFilter)) continue;
        hydrated.push(n);
      }
      const valid = await this.#validateNotesCitations(hydrated);
      valid.sort(compareTocOrder);
      return this.#packCards(
        valid.slice(0, limit).map((n, idx) => ({ note: n, score: 1 / (60 + idx + 1) })),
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
    const exactTsQuery = buildPostgresTsQuery(exactTokens);
    if (exactTsQuery !== null) {
      const exactDocExpr = `(
        setweight(to_tsvector('simple', coalesce(slug, '')), 'A') ||
        setweight(to_tsvector('simple', coalesce(identifiers_raw, '')), 'A') ||
        setweight(to_tsvector('simple', coalesce(summary, '')), 'B') ||
        setweight(to_tsvector('simple', coalesce(body, '')), 'C')
      )`;
      const exactRes = await this.#executor.query<{ noteId: string }>(
        `SELECT id AS "noteId"
         FROM ${this.#tbl("memory_notes")}
         WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
           AND invalid_at IS NULL
           AND ${exactDocExpr} @@ to_tsquery('simple', $4)
         ORDER BY ts_rank_cd(${exactDocExpr}, to_tsquery('simple', $4)) DESC, id ASC
         LIMIT $5`,
        [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, exactTsQuery, candidateCap],
      );
      for (const r of exactRes.rows) exactRank.push(r.noteId);
    }

    const proseRank: string[] = [];
    const proseTsQuery = buildPostgresTsQuery(subwordTokens);
    if (proseTsQuery !== null) {
      const proseDocExpr = `(
        setweight(to_tsvector('simple', coalesce(subwords_text, '')), 'A') ||
        setweight(to_tsvector('simple', coalesce(summary, '')), 'B') ||
        setweight(to_tsvector('simple', coalesce(body, '')), 'C')
      )`;
      const proseRes = await this.#executor.query<{ noteId: string }>(
        `SELECT id AS "noteId"
         FROM ${this.#tbl("memory_notes")}
         WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
           AND invalid_at IS NULL
           AND ${proseDocExpr} @@ to_tsquery('simple', $4)
         ORDER BY ts_rank_cd(${proseDocExpr}, to_tsquery('simple', $4)) DESC, id ASC
         LIMIT $5`,
        [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, proseTsQuery, candidateCap],
      );
      for (const r of proseRes.rows) proseRank.push(r.noteId);
    }

    const vectorRank: string[] = [];
    if (hasVector && input.queryVector != null && input.modelId != null) {
      const targetModel = input.modelId.trim();
      if (this.enablePgVector) {
        const vecLiteral = formatPgVectorLiteral(input.queryVector);
        const vecRes = await this.#executor.query<{ noteId: string; similarity: number | string }>(
          `SELECT e.note_id AS "noteId", (1 - (e.embedding <=> $4::vector)) AS "similarity"
           FROM ${this.#tbl("memory_note_embeddings")} e
           JOIN ${this.#tbl("memory_notes")} n
             ON n.tenant_id = e.tenant_id
            AND n.kernel_id = e.kernel_id
            AND n.workspace_id = e.workspace_id
            AND n.id = e.note_id
           WHERE e.tenant_id = $1 AND e.kernel_id = $2 AND e.workspace_id = $3
             AND e.model_id = $5 AND e.dims = $6 AND n.invalid_at IS NULL
           ORDER BY e.embedding <=> $4::vector ASC, e.note_id ASC
           LIMIT $7`,
          [
            this.scope.tenantId,
            this.scope.kernelId,
            this.scope.workspaceId,
            vecLiteral,
            targetModel,
            input.queryVector.length,
            candidateCap,
          ],
        );
        for (const r of vecRes.rows) {
          if (Number(r.similarity) > 0) {
            vectorRank.push(r.noteId);
          }
        }
      } else {
        const vecRes = await this.#executor.query<{ noteId: string; embedding: unknown }>(
          `SELECT e.note_id AS "noteId", e.embedding AS "embedding"
           FROM ${this.#tbl("memory_note_embeddings")} e
           JOIN ${this.#tbl("memory_notes")} n
             ON n.tenant_id = e.tenant_id
            AND n.kernel_id = e.kernel_id
            AND n.workspace_id = e.workspace_id
            AND n.id = e.note_id
           WHERE e.tenant_id = $1 AND e.kernel_id = $2 AND e.workspace_id = $3
             AND e.model_id = $4 AND e.dims = $5 AND n.invalid_at IS NULL`,
          [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, targetModel, input.queryVector.length],
        );
        const scoredVec: Array<{ id: string; score: number }> = [];
        for (const r of vecRes.rows) {
          const decoded = decodePgVectorPayload(r.embedding);
          if (decoded.length !== input.queryVector.length) continue;
          const sim = cosineSimilarity(input.queryVector, decoded);
          if (sim > 0) {
            scoredVec.push({ id: r.noteId, score: sim });
          }
        }
        scoredVec.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
        for (const item of scoredVec.slice(0, candidateCap)) {
          vectorRank.push(item.id);
        }
      }
    }

    const seeds = [
      ...new Set([...exactRank.slice(0, limit), ...proseRank.slice(0, limit), ...vectorRank.slice(0, limit)]),
    ];

    const graphRank: string[] = [];
    if (seeds.length > 0) {
      const seedPlaceholders = seeds.map((_, idx) => `$${idx + 4}`).join(", ");
      const capParamIdx = seeds.length + 4;
      const expandedRes = await this.#executor.query<{ noteId: string; totalWeight: number | string }>(
        `WITH RECURSIVE seed_ids(id) AS (
           SELECT id FROM ${this.#tbl("memory_notes")}
           WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
             AND id IN (${seedPlaceholders})
         ),
         hop_walk(note_id, depth, weight) AS (
           SELECT id, 0, 0 FROM seed_ids
           UNION ALL
           SELECT l.to_note_id, h.depth + 1, 2
           FROM hop_walk h
           JOIN ${this.#tbl("memory_note_links")} l
             ON l.tenant_id = $1 AND l.kernel_id = $2 AND l.workspace_id = $3
            AND l.from_note_id = h.note_id
           WHERE h.depth < 1
           UNION ALL
           SELECT l.from_note_id, h.depth + 1, 2
           FROM hop_walk h
           JOIN ${this.#tbl("memory_note_links")} l
             ON l.tenant_id = $1 AND l.kernel_id = $2 AND l.workspace_id = $3
            AND l.to_note_id = h.note_id
           WHERE h.depth < 1
         ),
         shared_anchor_neighbors(note_id, weight) AS (
           SELECT n2.id AS note_id, 1 AS weight
           FROM seed_ids s
           JOIN ${this.#tbl("memory_notes")} n1
             ON n1.tenant_id = $1 AND n1.kernel_id = $2 AND n1.workspace_id = $3 AND n1.id = s.id
           CROSS JOIN LATERAL jsonb_array_elements(n1.anchors_json) AS a1
           JOIN ${this.#tbl("memory_notes")} n2
             ON n2.tenant_id = $1 AND n2.kernel_id = $2 AND n2.workspace_id = $3
            AND n2.invalid_at IS NULL
            AND n2.id NOT IN (${seedPlaceholders})
           CROSS JOIN LATERAL jsonb_array_elements(n2.anchors_json) AS a2
           WHERE (a2 ->> 'path') = (a1 ->> 'path')
         ),
         combined(note_id, weight) AS (
           SELECT note_id, weight FROM hop_walk WHERE depth > 0 AND note_id NOT IN (${seedPlaceholders})
           UNION ALL
           SELECT note_id, weight FROM shared_anchor_neighbors
         )
         SELECT c.note_id AS "noteId", SUM(c.weight) AS "totalWeight"
         FROM combined c
         JOIN ${this.#tbl("memory_notes")} n
           ON n.tenant_id = $1 AND n.kernel_id = $2 AND n.workspace_id = $3
          AND n.id = c.note_id AND n.invalid_at IS NULL
         GROUP BY c.note_id
         ORDER BY SUM(c.weight) DESC, c.note_id ASC
         LIMIT $${capParamIdx}`,
        [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, ...seeds, candidateCap],
      );
      for (const r of expandedRes.rows) {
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
    const idPlaceholders = fusedIds.map((_, idx) => `$${idx + 4}`).join(", ");
    const rawCandidateRes = await this.#executor.query<RawPgNoteRow>(
      `SELECT id, slug, episode_id AS "episodeId", kind, priority, summary, body,
              anchors_json AS "anchorsJson", citations_json AS "citationsJson", tags_json AS "tagsJson",
              revision, confidence, valid_at AS "validAt", invalid_at AS "invalidAt",
              supersedes_id AS "supersedesId", recorded_at AS "recordedAt"
       FROM ${this.#tbl("memory_notes")}
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
         AND invalid_at IS NULL
         AND id IN (${idPlaceholders})`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, ...fusedIds],
    );

    const linksMap = await this.#loadLinksForNotes(rawCandidateRes.rows.map((r) => r.id));
    const hydratedCandidates: MemoryNoteRow[] = [];
    for (const raw of rawCandidateRes.rows) {
      const hydrated = this.#hydrateNoteRow(raw, linksMap.get(raw.id) ?? []);
      if (hydrated === null) continue;
      if (kindFilter !== null && !kindFilter.has(hydrated.kind)) continue;
      if (pathFilter.length > 0 && !anchorMatchesPaths(hydrated.anchors, pathFilter)) continue;
      hydratedCandidates.push(hydrated);
    }

    const validCandidates = await this.#validateNotesCitations(hydratedCandidates);
    const byId = new Map(validCandidates.map((n) => [n.id, n]));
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
    await this.bootstrap();
    const key = noteIdOrSlug.trim();
    if (key === "") return null;

    let res = await this.#executor.query<RawPgNoteRow>(
      `SELECT id, slug, episode_id AS "episodeId", kind, priority, summary, body,
              anchors_json AS "anchorsJson", citations_json AS "citationsJson", tags_json AS "tagsJson",
              revision, confidence, valid_at AS "validAt", invalid_at AS "invalidAt",
              supersedes_id AS "supersedesId", recorded_at AS "recordedAt"
       FROM ${this.#tbl("memory_notes")}
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND id = $4`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, key],
    );

    if (res.rows.length === 0) {
      res = await this.#executor.query<RawPgNoteRow>(
        `SELECT id, slug, episode_id AS "episodeId", kind, priority, summary, body,
                anchors_json AS "anchorsJson", citations_json AS "citationsJson", tags_json AS "tagsJson",
                revision, confidence, valid_at AS "validAt", invalid_at AS "invalidAt",
                supersedes_id AS "supersedesId", recorded_at AS "recordedAt"
         FROM ${this.#tbl("memory_notes")}
         WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND slug = $4
         ORDER BY CASE WHEN invalid_at IS NULL THEN 0 ELSE 1 END ASC,
                  recorded_at DESC,
                  id ASC
         LIMIT 1`,
        [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, key],
      );
    }

    const raw = res.rows[0];
    if (raw === undefined) return null;

    const linksMap = await this.#loadLinksForNotes([raw.id]);
    const hydrated = this.#hydrateNoteRow(raw, linksMap.get(raw.id) ?? []);
    if (hydrated === null) return null;

    let freshness: FreshnessStatus = "unverified";
    let driftedPaths: string[] = [];
    if (opts?.freshnessProbe !== undefined && hydrated.anchors.length > 0) {
      const evalRes = await opts.freshnessProbe(hydrated.anchors);
      freshness = evalRes.freshness;
      driftedPaths = [...evalRes.driftedPaths];
    }

    return {
      ...hydrated,
      freshness,
      driftedPaths,
    };
  }

  async readEpisode(episodeId: string): Promise<EpisodeRow | null> {
    await this.bootstrap();
    const res = await this.#executor.query<{
      id: string;
      requestId: string;
      workspaceId: string;
      callerSessionId: string | null;
      originTurnId: string | null;
      headCommit: string | null;
      sourceDigest: string;
      slicesJson: unknown;
      createdAt: number | string;
    }>(
      `SELECT id, request_id AS "requestId", workspace_id AS "workspaceId",
              caller_session_id AS "callerSessionId", origin_turn_id AS "originTurnId",
              head_commit AS "headCommit", source_digest AS "sourceDigest",
              slices_json AS "slicesJson", created_at AS "createdAt"
       FROM ${this.#tbl("memory_episodes")}
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND id = $4`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, episodeId],
    );
    const row = res.rows[0];
    if (row === undefined) return null;
    const slices = parseJsonOrObject(row.slicesJson, sourceSliceListSchema);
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

  async #readCommitFrom(q: PgQueryExecutor, requestId: string): Promise<MemoryCommitRow | null> {
    const res = await q.query<{
      requestId: string;
      inputDigest: string;
      contributionRevision: string;
      kind: "retained" | "empty";
      episodeIdsJson: unknown;
      factIdsJson: unknown;
      coreRevision: number | string | null;
      reason: string | null;
      committedAt: number | string;
    }>(
      `SELECT request_id AS "requestId", input_digest AS "inputDigest",
              contribution_revision AS "contributionRevision", kind,
              episode_ids_json AS "episodeIdsJson", fact_ids_json AS "factIdsJson",
              core_revision AS "coreRevision", reason, committed_at AS "committedAt"
       FROM ${this.#tbl("memory_commits")}
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND request_id = $4`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, requestId],
    );
    const row = res.rows[0];
    if (row === undefined) return null;
    const episodeIds = parseJsonOrObject(row.episodeIdsJson, stringListSchema);
    const factIds = parseJsonOrObject(row.factIdsJson, stringListSchema);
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
    await this.bootstrap();
    return this.#readCommitFrom(this.#executor, requestId);
  }

  async commit(input: UniversalCommitInput): Promise<MemoryCommitRow> {
    await this.bootstrap();
    const preExisting = await this.#readCommitFrom(this.#executor, input.requestId);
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

    return this.#executor.transaction(async (tx) => {
      const inTxExisting = await this.#readCommitFrom(tx, input.requestId);
      if (inTxExisting !== null) {
        if (inTxExisting.inputDigest !== input.inputDigest) {
          throw new CommitDigestConflictError(input.requestId);
        }
        return inTxExisting;
      }

      const prevRev = await this.#snapshotRevision(tx);
      const now = Math.max(Date.now(), prevRev + 1);
      const episodeIds: string[] = [];
      const committedNoteIds: string[] = [];

      let createdEpisodeId: string | null = null;
      if (input.episode != null) {
        createdEpisodeId = input.episode.id?.trim() || randomUUID();
        await tx.query(
          `INSERT INTO ${this.#tbl("memory_episodes")} (
             tenant_id, kernel_id, workspace_id, id, request_id,
             caller_session_id, origin_turn_id, head_commit,
             source_digest, slices_json, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
          [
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
          ],
        );
        episodeIds.push(createdEpisodeId);
      }

      for (const upd of updates) {
        const curRes = await tx.query<RawPgNoteRow>(
          `SELECT id, slug, episode_id AS "episodeId", kind, priority, summary, body,
                  anchors_json AS "anchorsJson", citations_json AS "citationsJson", tags_json AS "tagsJson",
                  revision, confidence, valid_at AS "validAt", invalid_at AS "invalidAt",
                  supersedes_id AS "supersedesId", recorded_at AS "recordedAt"
           FROM ${this.#tbl("memory_notes")}
           WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND id = $4
           FOR UPDATE`,
          [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, upd.noteId],
        );
        const currentRaw = curRes.rows[0];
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

        const existingLinks = (await this.#loadLinksForNotes([upd.noteId], tx)).get(upd.noteId) ?? [];
        const current = this.#hydrateNoteRow(currentRaw, existingLinks)!;

        if (upd.citations !== undefined && upd.citations.length > 0) {
          const unionAllowed = new Set<string>(newAllowedRefs);
          if (current.episodeId != null) {
            const epRes = await tx.query<{ slicesJson: unknown }>(
              `SELECT slices_json AS "slicesJson"
               FROM ${this.#tbl("memory_episodes")}
               WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND id = $4`,
              [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, current.episodeId],
            );
            const epRow = epRes.rows[0];
            if (epRow !== undefined) {
              const slices = parseJsonOrObject(epRow.slicesJson, sourceSliceListSchema);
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

        const updRes = await tx.query<{ id: string }>(
          `UPDATE ${this.#tbl("memory_notes")}
           SET slug = $5, kind = $6, priority = $7, summary = $8, body = $9,
               identifiers_raw = $10, subwords_text = $11,
               anchors_json = $12::jsonb, citations_json = $13::jsonb, tags_json = $14::jsonb,
               revision = $15, confidence = $16, valid_at = $17, invalid_at = $18, recorded_at = $19
           WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
             AND id = $4 AND revision = $20 AND invalid_at IS NULL
           RETURNING id`,
          [
            this.scope.tenantId,
            this.scope.kernelId,
            this.scope.workspaceId,
            current.id,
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
            upd.expectedRevision,
          ],
        );
        if (updRes.rows.length === 0) {
          throw new StaleNoteRevisionError(upd.noteId, upd.expectedRevision, null);
        }

        await tx.query(
          `DELETE FROM ${this.#tbl("memory_note_links")}
           WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND from_note_id = $4`,
          [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, current.id],
        );
        for (const link of nextLinks) {
          await tx.query(
            `INSERT INTO ${this.#tbl("memory_note_links")} (
               tenant_id, kernel_id, workspace_id, from_note_id, to_note_id, relation
             ) VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (tenant_id, kernel_id, workspace_id, from_note_id, to_note_id, relation) DO NOTHING`,
            [
              this.scope.tenantId,
              this.scope.kernelId,
              this.scope.workspaceId,
              current.id,
              link.toNoteId,
              link.relation,
            ],
          );
        }
        committedNoteIds.push(current.id);
      }

      for (const noteInput of notes) {
        const noteId = noteInput.id?.trim() || randomUUID();
        const validAt = noteInput.validAt ?? now;
        if (noteInput.supersedesId != null && noteInput.supersedesId !== "") {
          await tx.query(
            `UPDATE ${this.#tbl("memory_notes")}
             SET invalid_at = $5
             WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
               AND id = $4 AND invalid_at IS NULL`,
            [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, noteInput.supersedesId, validAt],
          );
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

        await tx.query(
          `INSERT INTO ${this.#tbl("memory_notes")} (
             tenant_id, kernel_id, workspace_id, id, slug, episode_id,
             kind, priority, summary, body, identifiers_raw, subwords_text,
             anchors_json, citations_json, tags_json,
             revision, confidence, valid_at, invalid_at, supersedes_id, recorded_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10, $11, $12,
             $13::jsonb, $14::jsonb, $15::jsonb,
             $16, $17, $18, $19, $20, $21
           )`,
          [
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
          ],
        );

        for (const link of links) {
          await tx.query(
            `INSERT INTO ${this.#tbl("memory_note_links")} (
               tenant_id, kernel_id, workspace_id, from_note_id, to_note_id, relation
             ) VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (tenant_id, kernel_id, workspace_id, from_note_id, to_note_id, relation) DO NOTHING`,
            [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, noteId, link.toNoteId, link.relation],
          );
        }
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

      await tx.query(
        `INSERT INTO ${this.#tbl("memory_commits")} (
           tenant_id, kernel_id, workspace_id, request_id, input_digest,
           contribution_revision, kind, episode_ids_json, fact_ids_json,
           core_revision, reason, committed_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12)`,
        [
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
        ],
      );

      return commitRow;
    });
  }

  async upsertEmbeddings(entries: readonly UpsertEmbeddingEntry[]): Promise<void> {
    await this.bootstrap();
    if (entries.length === 0) return;
    const now = Date.now();
    await this.#executor.transaction(async (tx) => {
      for (const entry of entries) {
        const modelId = entry.modelId.trim();
        if (modelId === "" || entry.vector.length === 0) continue;
        const existsRes = await tx.query<{ ok: number }>(
          `SELECT 1 AS "ok" FROM ${this.#tbl("memory_notes")}
           WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND id = $4`,
          [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, entry.noteId],
        );
        if (existsRes.rows.length === 0) continue;

        if (this.enablePgVector) {
          const vecLit = formatPgVectorLiteral(entry.vector);
          await tx.query(
            `INSERT INTO ${this.#tbl("memory_note_embeddings")} (
               tenant_id, kernel_id, workspace_id, note_id, model_id, dims, embedding, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8)
             ON CONFLICT (tenant_id, kernel_id, workspace_id, note_id) DO UPDATE SET
               model_id = EXCLUDED.model_id,
               dims = EXCLUDED.dims,
               embedding = EXCLUDED.embedding,
               updated_at = EXCLUDED.updated_at`,
            [
              this.scope.tenantId,
              this.scope.kernelId,
              this.scope.workspaceId,
              entry.noteId,
              modelId,
              entry.vector.length,
              vecLit,
              now,
            ],
          );
        } else {
          const blob = float32ToBuffer(entry.vector);
          await tx.query(
            `INSERT INTO ${this.#tbl("memory_note_embeddings")} (
               tenant_id, kernel_id, workspace_id, note_id, model_id, dims, embedding, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (tenant_id, kernel_id, workspace_id, note_id) DO UPDATE SET
               model_id = EXCLUDED.model_id,
               dims = EXCLUDED.dims,
               embedding = EXCLUDED.embedding,
               updated_at = EXCLUDED.updated_at`,
            [
              this.scope.tenantId,
              this.scope.kernelId,
              this.scope.workspaceId,
              entry.noteId,
              modelId,
              entry.vector.length,
              blob,
              now,
            ],
          );
        }
      }
    });
  }

  async listNotesMissingEmbeddings(modelId: string, limit = 100): Promise<readonly MemoryNoteRow[]> {
    await this.bootstrap();
    const targetModel = modelId.trim();
    const maxItems = Math.max(1, limit);
    const res = await this.#executor.query<RawPgNoteRow>(
      `SELECT n.id, n.slug, n.episode_id AS "episodeId", n.kind, n.priority, n.summary, n.body,
              n.anchors_json AS "anchorsJson", n.citations_json AS "citationsJson", n.tags_json AS "tagsJson",
              n.revision, n.confidence, n.valid_at AS "validAt", n.invalid_at AS "invalidAt",
              n.supersedes_id AS "supersedesId", n.recorded_at AS "recordedAt"
       FROM ${this.#tbl("memory_notes")} n
       LEFT JOIN ${this.#tbl("memory_note_embeddings")} e
         ON e.tenant_id = n.tenant_id
        AND e.kernel_id = n.kernel_id
        AND e.workspace_id = n.workspace_id
        AND e.note_id = n.id
       WHERE n.tenant_id = $1 AND n.kernel_id = $2 AND n.workspace_id = $3
         AND n.invalid_at IS NULL
         AND (e.note_id IS NULL OR e.model_id <> $4)
       ORDER BY CASE n.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END ASC,
                n.recorded_at DESC,
                n.id ASC
       LIMIT $5`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, targetModel, maxItems],
    );

    const linksMap = await this.#loadLinksForNotes(res.rows.map((r) => r.id));
    const out: MemoryNoteRow[] = [];
    for (const raw of res.rows) {
      const hydrated = this.#hydrateNoteRow(raw, linksMap.get(raw.id) ?? []);
      if (hydrated !== null) out.push(hydrated);
    }
    return out;
  }

  async forgetNote(noteId: string, _reason?: string): Promise<boolean> {
    await this.bootstrap();
    const invalidAt = Math.max(Date.now(), (await this.#snapshotRevision()) + 1);
    const res = await this.#executor.query<{ id: string }>(
      `UPDATE ${this.#tbl("memory_notes")}
       SET invalid_at = $5
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3
         AND id = $4 AND invalid_at IS NULL
       RETURNING id`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, noteId, invalidAt],
    );
    return res.rows.length > 0;
  }

  async status(currentModelId?: string | null): Promise<MemoryStoreStatus> {
    await this.bootstrap();
    const noteRes = await this.#executor.query<{
      activeNotes: number | string | null;
      supersededNotes: number | string | null;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN invalid_at IS NULL THEN 1 ELSE 0 END), 0) AS "activeNotes",
         COALESCE(SUM(CASE WHEN invalid_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS "supersededNotes"
       FROM ${this.#tbl("memory_notes")}
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId],
    );

    const epRes = await this.#executor.query<{ episodes: number | string }>(
      `SELECT COUNT(*) AS "episodes"
       FROM ${this.#tbl("memory_episodes")}
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3`,
      [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId],
    );

    const activeNotes = Number(noteRes.rows[0]?.activeNotes ?? 0);
    const supersededNotes = Number(noteRes.rows[0]?.supersededNotes ?? 0);
    const episodes = Number(epRes.rows[0]?.episodes ?? 0);
    const modelFilter = currentModelId != null && currentModelId.trim() !== "" ? currentModelId.trim() : null;

    let embeddedNotes = 0;
    if (modelFilter !== null) {
      const embRes = await this.#executor.query<{ cnt: number | string }>(
        `SELECT COUNT(*) AS "cnt"
         FROM ${this.#tbl("memory_note_embeddings")} e
         JOIN ${this.#tbl("memory_notes")} n
           ON n.tenant_id = e.tenant_id
          AND n.kernel_id = e.kernel_id
          AND n.workspace_id = e.workspace_id
          AND n.id = e.note_id
         WHERE e.tenant_id = $1 AND e.kernel_id = $2 AND e.workspace_id = $3
           AND n.invalid_at IS NULL AND e.model_id = $4`,
        [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId, modelFilter],
      );
      embeddedNotes = Number(embRes.rows[0]?.cnt ?? 0);
    } else {
      const embRes = await this.#executor.query<{ cnt: number | string }>(
        `SELECT COUNT(*) AS "cnt"
         FROM ${this.#tbl("memory_note_embeddings")} e
         JOIN ${this.#tbl("memory_notes")} n
           ON n.tenant_id = e.tenant_id
          AND n.kernel_id = e.kernel_id
          AND n.workspace_id = e.workspace_id
          AND n.id = e.note_id
         WHERE e.tenant_id = $1 AND e.kernel_id = $2 AND e.workspace_id = $3
           AND n.invalid_at IS NULL`,
        [this.scope.tenantId, this.scope.kernelId, this.scope.workspaceId],
      );
      embeddedNotes = Number(embRes.rows[0]?.cnt ?? 0);
    }

    const pendingEmbeddings = modelFilter !== null ? Math.max(0, activeNotes - embeddedNotes) : 0;
    return {
      activeNotes,
      supersededNotes,
      episodes,
      embeddedNotes,
      pendingEmbeddings,
      snapshotRevision: await this.#snapshotRevision(),
    };
  }
}
