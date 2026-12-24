/**
 * Workspace memory store backed by `PostgresUniversalStore` over embedded PGlite
 * (`@inhuman.tools/scope-plane-postgres/pglite`) or any caller-supplied `PgExecutorPort`.
 */
import { openPgliteDriver } from "@inhuman.tools/scope-plane-postgres/pglite";
import { z } from "zod";

import {
  PACK_TOKEN_CEILING,
  citationsSupported,
  filterPromotableFacts,
  refKey,
  retainedRefKeys,
  validatePack,
} from "./extraction.js";
import {
  coreRowSchema,
  sourceRefSchema,
  type CitedPack,
  type CoreRow,
  type EpisodeRow,
  type MemoryCommitRow,
  type RetentionCandidate,
} from "./schemas/memory.js";
import { assertValidPgSchema, PostgresUniversalStore } from "./storage/postgres-store.js";
import type { CreateNoteInput, PgExecutorPort, PgQueryExecutor } from "./storage/types.js";
import { assertWorkspaceDirectory, memoryDataDir, resolveMemoryDataDir, workspaceId } from "./workspace.js";

const sourceRefsSchema = z.array(sourceRefSchema);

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

export interface MemoryStoreOptions {
  readonly workspacePath?: string;
  readonly dataDir?: string;
  readonly workspaceId?: string;
  readonly tenantId?: string;
  readonly kernelId?: string;
  readonly schema?: string;
  readonly executor?: PgExecutorPort;
  readonly closeExecutorOnClose?: boolean;
  readonly enablePgVector?: boolean;
  readonly pgVectorDimensions?: number;
}

export class MemoryStore {
  readonly workspaceId: string;
  readonly dataDir: string | null;
  readonly universal: PostgresUniversalStore;
  readonly #executor: PgExecutorPort;
  readonly #qSchema: string;
  #bootstrapped = false;

  constructor(workspacePathOrOptions: string | MemoryStoreOptions) {
    if (typeof workspacePathOrOptions === "string") {
      assertWorkspaceDirectory(workspacePathOrOptions);
      this.workspaceId = workspaceId(workspacePathOrOptions);
      this.dataDir = memoryDataDir(workspacePathOrOptions);
      this.#executor = openPgliteDriver(this.dataDir);
      this.#qSchema = quoteIdent("public");
      this.universal = new PostgresUniversalStore(this.#executor, {
        workspaceId: this.workspaceId,
        schema: "public",
        closeExecutorOnClose: true,
      });
      return;
    }

    const opts = workspacePathOrOptions;
    if (opts.workspacePath !== undefined) {
      assertWorkspaceDirectory(opts.workspacePath);
    }
    this.workspaceId =
      opts.workspaceId?.trim() ||
      (opts.workspacePath !== undefined ? workspaceId(opts.workspacePath) : "memory:default");
    const schema = assertValidPgSchema(opts.schema ?? "public");
    this.#qSchema = quoteIdent(schema);

    if (opts.executor !== undefined) {
      this.dataDir = null;
      this.#executor = opts.executor;
      this.universal = new PostgresUniversalStore(this.#executor, {
        tenantId: opts.tenantId,
        kernelId: opts.kernelId,
        workspaceId: this.workspaceId,
        schema,
        enablePgVector: opts.enablePgVector,
        pgVectorDimensions: opts.pgVectorDimensions,
        closeExecutorOnClose: opts.closeExecutorOnClose ?? false,
      });
    } else {
      const rawTarget =
        opts.dataDir ?? (opts.workspacePath !== undefined ? memoryDataDir(opts.workspacePath) : ":memory:");
      this.dataDir = resolveMemoryDataDir(rawTarget);
      this.#executor = openPgliteDriver(this.dataDir);
      this.universal = new PostgresUniversalStore(this.#executor, {
        tenantId: opts.tenantId,
        kernelId: opts.kernelId,
        workspaceId: this.workspaceId,
        schema,
        enablePgVector: opts.enablePgVector,
        pgVectorDimensions: opts.pgVectorDimensions,
        closeExecutorOnClose: opts.closeExecutorOnClose ?? true,
      });
    }
  }

  get databasePid(): number {
    return process.pid;
  }

  #tbl(name: string): string {
    return `${this.#qSchema}.${quoteIdent(name)}`;
  }

  async bootstrap(): Promise<void> {
    if (this.#bootstrapped) return;
    await this.universal.bootstrap();
    await this.#executor.query(`
      CREATE TABLE IF NOT EXISTS ${this.#tbl("core_rows")} (
        tenant_id TEXT NOT NULL,
        kernel_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        scope_session_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        body TEXT NOT NULL,
        source_request_id TEXT NOT NULL,
        citations_json JSONB NOT NULL,
        PRIMARY KEY (tenant_id, kernel_id, workspace_id, scope_session_id)
      )
    `);
    this.#bootstrapped = true;
  }

  async close(): Promise<void> {
    await this.universal.close();
  }

  async find(query: string, limit: number, tokenCeiling = PACK_TOKEN_CEILING): Promise<CitedPack> {
    await this.bootstrap();
    const searchPack = await this.universal.find({ query, limit, tokenCeiling });
    const items: CitedPack["items"] = [];
    let tokenCount = 0;
    for (const card of searchPack.items) {
      const snippet = card.snippet.slice(0, 400);
      const itemTokens = Math.ceil(snippet.length / 4);
      if (tokenCount + itemTokens > tokenCeiling) break;
      tokenCount += itemTokens;
      items.push({
        factId: card.noteId,
        episodeId: card.episodeId ?? "",
        snippet,
        validAt: card.validAt,
        invalidAt: card.invalidAt,
        citations: card.citations,
      });
      if (items.length >= limit) break;
    }
    const pack: CitedPack = { snapshotRevision: searchPack.snapshotRevision, items, tokenCount };
    return (
      validatePack(
        pack,
        new Set(items.flatMap((item) => item.citations.map((ref) => refKey(ref)))),
        tokenCeiling,
      ) ?? { snapshotRevision: searchPack.snapshotRevision, items: [], tokenCount: 0 }
    );
  }

  async readEpisode(episodeId: string): Promise<EpisodeRow | null> {
    await this.bootstrap();
    return this.universal.readEpisode(episodeId);
  }

  async readCommit(requestId: string): Promise<MemoryCommitRow | null> {
    await this.bootstrap();
    return this.universal.readCommit(requestId);
  }

  async getCore(scopeSessionId: string, q: PgQueryExecutor = this.#executor): Promise<CoreRow | null> {
    await this.bootstrap();
    const res = await q.query<{
      scopeSessionId: string;
      revision: number | string;
      body: string;
      sourceRequestId: string;
      citationsJson: unknown;
    }>(
      `SELECT scope_session_id AS "scopeSessionId",
              revision,
              body,
              source_request_id AS "sourceRequestId",
              citations_json AS "citationsJson"
       FROM ${this.#tbl("core_rows")}
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3 AND scope_session_id = $4`,
      [this.universal.scope.tenantId, this.universal.scope.kernelId, this.universal.scope.workspaceId, scopeSessionId],
    );
    const row = res.rows[0];
    if (row === undefined) return null;
    const citations = parseJsonOrObject(row.citationsJson, sourceRefsSchema);
    if (citations == null) return null;
    const parsed = coreRowSchema.safeParse({
      scopeSessionId: row.scopeSessionId,
      revision: Number(row.revision),
      body: row.body,
      sourceRequestId: row.sourceRequestId,
      citations,
    });
    return parsed.success ? parsed.data : null;
  }

  async #upsertCore(
    q: PgQueryExecutor,
    expectedRevision: number,
    next: NonNullable<RetentionCandidate["core"]>["next"],
    allowedRefs: ReadonlySet<string>,
  ): Promise<number> {
    if (next.citations.length > 0 && !citationsSupported(next.citations, allowedRefs)) {
      throw new Error("core citations must resolve against retained source refs");
    }
    const { tenantId, kernelId, workspaceId: wsId } = this.universal.scope;
    const current = await this.getCore(next.scopeSessionId, q);
    if (current != null && current.revision !== expectedRevision) {
      throw new Error(`stale core revision for ${next.scopeSessionId}`);
    }
    if (current == null && expectedRevision !== 0) {
      throw new Error(`stale core revision for ${next.scopeSessionId}`);
    }
    const nextRevision = (current?.revision ?? 0) + 1;
    const res = await q.query<{ revision: number | string }>(
      `INSERT INTO ${this.#tbl("core_rows")} (
         tenant_id, kernel_id, workspace_id, scope_session_id, revision, body, source_request_id, citations_json
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (tenant_id, kernel_id, workspace_id, scope_session_id) DO UPDATE SET
         revision = EXCLUDED.revision,
         body = EXCLUDED.body,
         source_request_id = EXCLUDED.source_request_id,
         citations_json = EXCLUDED.citations_json
       WHERE ${this.#tbl("core_rows")}.revision = $9
       RETURNING revision`,
      [
        tenantId,
        kernelId,
        wsId,
        next.scopeSessionId,
        nextRevision,
        next.body,
        next.sourceRequestId,
        JSON.stringify(next.citations),
        expectedRevision,
      ],
    );
    if (res.rows.length === 0) {
      throw new Error(`stale core revision for ${next.scopeSessionId}`);
    }
    return nextRevision;
  }

  async commit(
    requestId: string,
    inputDigest: string,
    contributionRevision: string,
    candidate: RetentionCandidate,
  ): Promise<MemoryCommitRow> {
    await this.bootstrap();
    const existing = await this.universal.readCommit(requestId);
    if (existing != null) {
      if (existing.inputDigest !== inputDigest) {
        throw new Error(`commit digest conflict for request ${requestId}`);
      }
      return existing;
    }
    if (candidate.emptyReason != null && (candidate.facts.length > 0 || candidate.core != null)) {
      throw new Error("empty candidate cannot contain facts or core update");
    }

    const allowed = candidate.episode == null ? new Set<string>() : retainedRefKeys(candidate.episode.slices);
    const promotableFacts = candidate.episode == null ? [] : filterPromotableFacts(candidate.facts, allowed);
    const effectiveCore =
      candidate.core != null && (candidate.episode == null || citationsSupported(candidate.core.next.citations, allowed))
        ? candidate.core
        : null;

    if (candidate.episode == null && candidate.emptyReason == null && effectiveCore == null) {
      throw new Error("commit requires episode, emptyReason, or core");
    }

    // Core-only commit: atomically update `core_rows` and record `memory_commits`.
    if (candidate.episode == null && effectiveCore != null) {
      const committedAt = Date.now();
      const { tenantId, kernelId, workspaceId: wsId } = this.universal.scope;
      return this.#executor.transaction(async (tx) => {
        const coreRevision = await this.#upsertCore(tx, effectiveCore.expectedRevision, effectiveCore.next, allowed);
        const row: MemoryCommitRow = {
          requestId,
          inputDigest,
          contributionRevision,
          kind: "retained",
          episodeIds: [],
          factIds: [],
          coreRevision,
          reason: candidate.emptyReason ?? null,
          committedAt,
        };
        await tx.query(
          `INSERT INTO ${this.#tbl("memory_commits")} (
             tenant_id, kernel_id, workspace_id, request_id, input_digest, contribution_revision,
             kind, episode_ids_json, fact_ids_json, core_revision, reason, committed_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12)`,
          [
            tenantId,
            kernelId,
            wsId,
            row.requestId,
            row.inputDigest,
            row.contributionRevision,
            row.kind,
            JSON.stringify(row.episodeIds),
            JSON.stringify(row.factIds),
            row.coreRevision,
            row.reason,
            row.committedAt,
          ],
        );
        return row;
      });
    }

    const notes: CreateNoteInput[] = promotableFacts.map((fact) => ({
      kind: "fact",
      priority: "medium",
      summary: fact.body.trim().split(/\r?\n/, 1)[0]?.slice(0, 140) || "Memory note",
      body: fact.body,
      citations: fact.citations,
      tags: fact.tags,
      confidence: fact.confidence,
      validAt: fact.validAt,
      invalidAt: fact.invalidAt,
      supersedesId: fact.supersedesId,
    }));

    const committed = await this.universal.commit({
      requestId,
      inputDigest,
      contributionRevision,
      episode:
        candidate.episode == null
          ? null
          : {
              id: candidate.episode.id,
              requestId: candidate.episode.requestId,
              workspaceId: candidate.episode.workspaceId,
              callerSessionId: candidate.episode.callerSessionId ?? null,
              originTurnId: candidate.episode.originTurnId ?? null,
              headCommit: candidate.episode.headCommit ?? null,
              sourceDigest: candidate.episode.sourceDigest,
              slices: candidate.episode.slices,
            },
      notes,
      emptyReason: candidate.emptyReason,
    });

    if (effectiveCore == null) {
      return committed;
    }

    const { tenantId, kernelId, workspaceId: wsId } = this.universal.scope;
    const coreRevision = await this.#executor.transaction(async (tx) => {
      const nextRev = await this.#upsertCore(tx, effectiveCore.expectedRevision, effectiveCore.next, allowed);
      await tx.query(
        `UPDATE ${this.#tbl("memory_commits")}
         SET core_revision = $1
         WHERE tenant_id = $2 AND kernel_id = $3 AND workspace_id = $4 AND request_id = $5`,
        [nextRev, tenantId, kernelId, wsId, requestId],
      );
      return nextRev;
    });

    return { ...committed, coreRevision };
  }

  async snapshotRevision(): Promise<number> {
    await this.bootstrap();
    const res = await this.#executor.query<{ n: string | number | null }>(
      `SELECT MAX(committed_at) AS n
       FROM ${this.#tbl("memory_commits")}
       WHERE tenant_id = $1 AND kernel_id = $2 AND workspace_id = $3`,
      [this.universal.scope.tenantId, this.universal.scope.kernelId, this.universal.scope.workspaceId],
    );
    return Number(res.rows[0]?.n ?? 0);
  }
}
