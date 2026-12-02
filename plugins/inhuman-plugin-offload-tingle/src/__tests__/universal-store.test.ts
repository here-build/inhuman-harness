/**
 * Universal Memory Storage Engine compliance suite:
 * - Code-aware subword tokenization & Reciprocal Rank Fusion unit tests
 * - Shared compliance tests across `InMemoryUniversalStore`, `SqliteUniversalStore`
 *   (including `node:sqlite` fallback), and `PostgresUniversalStore` (both `BYTEA`
 *   and `pgvector` modes via a relational SQL `PgExecutorPort` harness)
 * - Git common-dir `workspaceId` sharing across `git worktree add` (`claude-code#28037`)
 * - Zero-LLM code-anchor freshness verification (`verified` | `drifted` | `missing_anchor` | `unverified`)
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import type { SourceRef, SourceSlice } from "../schemas/memory.js";
import {
  CitationIntegrityError,
  CommitDigestConflictError,
  computeGitBlobSha,
  cosineSimilarity,
  createGitFreshnessProbe,
  InMemoryUniversalBacking,
  InMemoryUniversalStore,
  PostgresUniversalStore,
  probeGitHeadAndBlob,
  reciprocalRankFusion,
  splitCodeSubwords,
  SqliteUniversalStore,
  StaleNoteRevisionError,
  type PartialPartitionScope,
  type PgExecutorPort,
  type PgQueryExecutor,
  type PgQueryResultLike,
  type UniversalMemoryStore,
} from "../storage/index.js";
import { clearWorkspaceIdentityCache, memoryDbPath, workspaceId } from "../workspace.js";

function makeEpisodeSlice(id: string, text: string): { slice: SourceSlice; ref: SourceRef } {
  const ref: SourceRef = {
    sessionId: "sess-1",
    turnId: "turn-1",
    completionId: "comp-1",
    entityId: id,
    field: "tool-result",
    start: 0,
    end: text.length,
  };
  return {
    ref,
    slice: {
      ref,
      text,
      digest: `sha256:${id}`,
    },
  };
}

/**
 * Faithful relational SQL `PgExecutorPort` test harness backed by in-memory SQLite.
 * Validates `$1..$N` positional binds, schema quoting, savepoint transactions
 * (`COMMIT` / `ROLLBACK`), `'simple'` `tsvector @@ to_tsquery` matching & ranking,
 * `WITH RECURSIVE` graph/anchor CTEs, `RETURNING`, and `pgvector` `<=>` cosine distance.
 */
class RelationalPgTestHarness implements PgExecutorPort {
  readonly #db: Database.Database;
  readonly executedQueries: Array<{ sql: string; paramCount: number }> = [];
  #txDepth = 0;

  constructor() {
    this.#db = new Database(":memory:");
    this.#registerPgFunctions();
  }

  #registerPgFunctions(): void {
    this.#db.function("GREATEST", { varargs: true }, (...args: unknown[]) => {
      let max = Number.NEGATIVE_INFINITY;
      for (const a of args) {
        const n = Number(a ?? 0);
        if (n > max) max = n;
      }
      return Number.isFinite(max) ? max : 0;
    });

    this.#db.function("pg_ts_match", (docRaw: unknown, tsQueryRaw: unknown) => {
      const doc = String(docRaw ?? "").toLowerCase();
      const queryTerms = String(tsQueryRaw ?? "")
        .split("|")
        .map((s) => s.trim().replaceAll(/^'|'$/g, "").toLowerCase())
        .filter((s) => s !== "");
      if (queryTerms.length === 0) return 0;
      const docTokens = new Set(doc.match(/[\p{L}\p{N}_][\p{L}\p{N}_.:/-]*[\p{L}\p{N}_]|[\p{L}\p{N}_]+/gu));
      for (const term of queryTerms) {
        if (docTokens.has(term)) return 1;
      }
      return 0;
    });

    this.#db.function("pg_ts_rank", (aDoc: unknown, bDoc: unknown, cDoc: unknown, tsQueryRaw: unknown) => {
      const queryTerms = String(tsQueryRaw ?? "")
        .split("|")
        .map((s) => s.trim().replaceAll(/^'|'$/g, "").toLowerCase())
        .filter((s) => s !== "");
      if (queryTerms.length === 0) return 0;
      const scoreField = (text: unknown, weight: number): number => {
        const tokens =
          String(text ?? "")
            .toLowerCase()
            .match(/[\p{L}\p{N}_][\p{L}\p{N}_.:/-]*[\p{L}\p{N}_]|[\p{L}\p{N}_]+/gu) ?? [];
        if (tokens.length === 0) return 0;
        let hits = 0;
        for (const tok of tokens) {
          if (queryTerms.includes(tok)) hits += 1;
        }
        return hits * weight;
      };
      return scoreField(aDoc, 1) + scoreField(bDoc, 0.4) + scoreField(cDoc, 0.2);
    });

    this.#db.function("pg_vec_cosine_dist", (vecARaw: unknown, vecBRaw: unknown) => {
      const parseVec = (v: unknown): number[] => {
        const s = String(v ?? "").trim();
        if (!s.startsWith("[") || !s.endsWith("]")) return [];
        return s
          .slice(1, -1)
          .split(",")
          .map((x) => Number(x.trim()))
          .filter((n) => Number.isFinite(n));
      };
      const a = parseVec(vecARaw);
      const b = parseVec(vecBRaw);
      const sim = cosineSimilarity(a, b);
      return 1 - sim;
    });
  }

  #translateSql(
    pgSql: string,
    params: readonly unknown[],
  ): { sqliteSql: string; boundParams: unknown[]; skip?: boolean } {
    const trimmed = pgSql.trim();
    if (/^CREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS/i.test(trimmed)) {
      return { sqliteSql: "", boundParams: [], skip: true };
    }
    if (/^CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+vector/i.test(trimmed)) {
      return { sqliteSql: "", boundParams: [], skip: true };
    }
    if (/USING\s+GIN/i.test(trimmed)) {
      return { sqliteSql: "", boundParams: [], skip: true };
    }

    let sql = trimmed;
    // Strip typecasts BEFORE replacing column type names (`\bJSONB\b` matches `:jsonb`!).
    sql = sql.replaceAll(/::jsonb/gi, "");
    sql = sql.replaceAll(/::vector/gi, "");
    // Flatten schema-qualified `"schema"."table"` into `"schema__table"` for SQLite isolation.
    sql = sql.replaceAll(/"([A-Z_]\w*)"\."([A-Z_]\w*)"/gi, '"$1__$2"');
    sql = sql.replaceAll(/\bJSONB\b/gi, "TEXT");
    sql = sql.replaceAll(/\bDOUBLE\s+PRECISION\b/gi, "REAL");
    sql = sql.replaceAll(/\bBIGINT\b/gi, "INTEGER");
    sql = sql.replaceAll(/\bBYTEA\b/gi, "BLOB");
    sql = sql.replaceAll(/\bvector\(\d+\)/gi, "TEXT");
    sql = sql.replaceAll(/\bembedding\s+vector\s+NOT\s+NULL/gi, "embedding TEXT NOT NULL");
    sql = sql.replaceAll(/\s+COLLATE\s+"C"/gi, " COLLATE BINARY");
    sql = sql.replaceAll(/\s+FOR\s+UPDATE\b/gi, "");

    // Rewrite exact tsvector match & rank expressions.
    const exactTsvRe =
      /\(\s*setweight\(to_tsvector\('simple',\s*coalesce\(slug,\s*''\)\),\s*'A'\)\s*\|\|\s*setweight\(to_tsvector\('simple',\s*coalesce\(identifiers_raw,\s*''\)\),\s*'A'\)\s*\|\|\s*setweight\(to_tsvector\('simple',\s*coalesce\(summary,\s*''\)\),\s*'B'\)\s*\|\|\s*setweight\(to_tsvector\('simple',\s*coalesce\(body,\s*''\)\),\s*'C'\)\s*\)/gi;
    sql = sql.replace(
      new RegExp(`${exactTsvRe.source}\\s*@@\\s*to_tsquery\\('simple',\\s*(\\$\\d+)\\)`, "gi"),
      "pg_ts_match(coalesce(slug, '') || ' ' || coalesce(identifiers_raw, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(body, ''), $1) = 1",
    );
    sql = sql.replace(
      new RegExp(`ts_rank_cd\\(${exactTsvRe.source},\\s*to_tsquery\\('simple',\\s*(\\$\\d+)\\)\\)`, "gi"),
      "pg_ts_rank(coalesce(slug, '') || ' ' || coalesce(identifiers_raw, ''), coalesce(summary, ''), coalesce(body, ''), $1)",
    );

    // Rewrite prose tsvector match & rank expressions.
    const proseTsvRe =
      /\(\s*setweight\(to_tsvector\('simple',\s*coalesce\(subwords_text,\s*''\)\),\s*'A'\)\s*\|\|\s*setweight\(to_tsvector\('simple',\s*coalesce\(summary,\s*''\)\),\s*'B'\)\s*\|\|\s*setweight\(to_tsvector\('simple',\s*coalesce\(body,\s*''\)\),\s*'C'\)\s*\)/gi;
    sql = sql.replace(
      new RegExp(`${proseTsvRe.source}\\s*@@\\s*to_tsquery\\('simple',\\s*(\\$\\d+)\\)`, "gi"),
      "pg_ts_match(coalesce(subwords_text, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(body, ''), $1) = 1",
    );
    sql = sql.replace(
      new RegExp(`ts_rank_cd\\(${proseTsvRe.source},\\s*to_tsquery\\('simple',\\s*(\\$\\d+)\\)\\)`, "gi"),
      "pg_ts_rank(coalesce(subwords_text, ''), coalesce(summary, ''), coalesce(body, ''), $1)",
    );

    // Rewrite pgvector `<=>` cosine distance operator.
    sql = sql.replaceAll(/e\.embedding\s*<=>\s*(\$\d+)/gi, "pg_vec_cosine_dist(e.embedding, $1)");

    // Rewrite LATERAL jsonb_array_elements for shared anchor CTE.
    sql = sql.replaceAll(
      /CROSS\s+JOIN\s+LATERAL\s+jsonb_array_elements\(([^)]+)\)\s+AS\s+(\w+)/gi,
      "JOIN json_each($1) AS $2",
    );
    sql = sql.replaceAll(/\((\w+)\s*->>\s*'path'\)/gi, "json_extract($1.value, '$.path')");

    const boundParams: unknown[] = [];
    const sqliteSql = sql.replaceAll(/\$(\d+)/g, (_match, digits: string) => {
      const idx = Number(digits) - 1;
      if (idx < 0 || idx >= params.length) {
        throw new Error(
          `Missing PostgreSQL bind parameter $${digits} (received ${params.length} params) in SQL: ${pgSql}`,
        );
      }
      const val = params[idx];
      boundParams.push(val === undefined ? null : val);
      return "?";
    });

    return { sqliteSql, boundParams };
  }

  async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResultLike<TRow>> {
    this.executedQueries.push({ sql, paramCount: params.length });
    const { sqliteSql, boundParams, skip } = this.#translateSql(sql, params);
    if (skip || sqliteSql === "") {
      return { rows: [] };
    }
    let stmt: Database.Statement;
    try {
      stmt = this.#db.prepare(sqliteSql);
    } catch (error) {
      throw new Error(`${(error as Error).message}\nTranslated SQL:\n${sqliteSql}`, { cause: error });
    }
    if (stmt.reader) {
      const rows = stmt.all(...boundParams) as TRow[];
      return { rows };
    }
    stmt.run(...boundParams);
    return { rows: [] };
  }

  async transaction<T>(fn: (tx: PgQueryExecutor) => Promise<T>): Promise<T> {
    const sp = `sp_${(this.#txDepth += 1)}`;
    this.#db.exec(`SAVEPOINT ${sp}`);
    const tx: PgQueryExecutor = {
      query: <TRow extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ) => this.query<TRow>(sql, params),
    };
    try {
      const result = await fn(tx);
      this.#db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      this.#db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      this.#db.exec(`RELEASE SAVEPOINT ${sp}`);
      throw error;
    } finally {
      this.#txDepth -= 1;
    }
  }

  async close(): Promise<void> {
    this.#db.close();
  }
}

interface BackendTestHarness {
  createStore(scope: PartialPartitionScope): Promise<UniversalMemoryStore>;
  cleanup(): Promise<void>;
}

function runUniversalStoreComplianceSuite(label: string, createHarness: () => Promise<BackendTestHarness>): void {
  describe(`UniversalMemoryStore compliance [${label}]`, () => {
    it("enforces hypothesis confidence < 0.8, deterministic toc(), idempotent commits, and reopen persistence", async () => {
      const harness = await createHarness();
      try {
        const store = await harness.createStore({ workspaceId: "ws-alpha" });
        await store.bootstrap();
        await store.bootstrap(); // idempotent DDL

        const s1 = makeEpisodeSlice("e1", "Borealis Kestrel-WAL runs on TCP port 9417.");
        const commit1 = await store.commit({
          requestId: "req-1",
          inputDigest: "dig-1",
          episode: {
            headCommit: "deadbeef1234",
            sourceDigest: "src-dig-1",
            slices: [s1.slice],
          },
          notes: [
            {
              id: "note-low",
              slug: "z-low-item",
              kind: "fact",
              priority: "low",
              summary: "Low priority item",
              body: "Auxiliary detail on service.",
              citations: [s1.ref],
            },
            {
              id: "note-hyp",
              slug: "a-suspect-race",
              kind: "hypothesis",
              priority: "high",
              confidence: 0.99, // must clamp below 0.8
              summary: "Suspected lock contention in WAL flush",
              body: "Hypothesis: fsync batching may stall under 64 writers.",
              anchors: [{ path: "./src/wal/flush.ts", symbol: "flushWalBatch" }],
              citations: [s1.ref],
            },
            {
              id: "note-high-b",
              slug: "b-kestrel-port",
              kind: "decision",
              priority: "high",
              summary: "Kestrel-WAL listens on port 9417",
              body: "Project Borealis runs Kestrel-WAL on TCP port 9417.",
              anchors: [{ path: "src/net/server.ts" }],
              citations: [s1.ref],
            },
          ],
        });

        expect(commit1.kind).toBe("retained");
        expect(commit1.episodeIds).toHaveLength(1);
        expect(commit1.factIds).toEqual(["note-low", "note-hyp", "note-high-b"]);

        // Idempotent replay with matching digest returns existing commit; conflicting digest throws.
        const replay = await store.commit({
          requestId: "req-1",
          inputDigest: "dig-1",
          emptyReason: "ignored_on_replay",
        });
        expect(replay).toEqual(commit1);
        await expect(
          store.commit({
            requestId: "req-1",
            inputDigest: "different-digest",
            emptyReason: "conflict",
          }),
        ).rejects.toBeInstanceOf(CommitDigestConflictError);

        const hypNote = await store.readNote("note-hyp");
        expect(hypNote).not.toBeNull();
        expect(hypNote!.confidence).toBeLessThan(0.8);
        expect(hypNote!.anchors[0]?.path).toBe("src/wal/flush.ts");

        const ep = await store.readEpisode(commit1.episodeIds[0]!);
        expect(ep).toMatchObject({
          id: commit1.episodeIds[0],
          requestId: "req-1",
          workspaceId: "ws-alpha",
          headCommit: "deadbeef1234",
        });

        // Reopen a second store instance over the same backing/DB and verify deterministic TOC ordering.
        const reopened = await harness.createStore({ workspaceId: "ws-alpha" });
        const toc = await reopened.toc();
        expect(toc.totalActive).toBe(3);
        expect(toc.entries.map((e) => e.id)).toEqual(["note-hyp", "note-high-b", "note-low"]);

        const boundedToc = await reopened.toc({ limit: 2 });
        expect(boundedToc.entries).toHaveLength(2);
        expect(boundedToc.totalActive).toBe(3);

        await reopened.close();
        await store.close();
      } finally {
        await harness.cleanup();
      }
    });

    it("validates citation integrity, enforces CAS expectedRevision with atomic rollback, and supersedes/forgets non-destructively", async () => {
      const harness = await createHarness();
      try {
        const store = await harness.createStore({ workspaceId: "ws-cas" });
        const valid = makeEpisodeSlice("valid-entity", "Auth token timeout is 15m.");
        const bogusRef: SourceRef = {
          sessionId: "other-session",
          turnId: "t",
          completionId: "c",
          entityId: "missing",
          field: "response",
          start: 0,
          end: 5,
        };

        await expect(
          store.commit({
            requestId: "bad-cit",
            inputDigest: "d-bad",
            episode: { sourceDigest: "sd", slices: [valid.slice] },
            notes: [
              {
                kind: "fact",
                summary: "Uncited claim",
                body: "Bad ref",
                citations: [bogusRef],
              },
            ],
          }),
        ).rejects.toBeInstanceOf(CitationIntegrityError);

        const c1 = await store.commit({
          requestId: "ok-1",
          inputDigest: "d-1",
          episode: { sourceDigest: "sd-1", slices: [valid.slice] },
          notes: [
            {
              id: "note-v1",
              slug: "auth-timeout",
              kind: "fact",
              priority: "high",
              summary: "Auth token timeout is 15m",
              body: "Tokens expire after 15 minutes.",
              citations: [valid.ref],
            },
          ],
        });
        expect(c1.factIds).toEqual(["note-v1"]);

        // CAS update 1 -> 2 succeeds.
        await store.commit({
          requestId: "upd-1",
          inputDigest: "d-2",
          updates: [
            {
              noteId: "note-v1",
              expectedRevision: 1,
              body: "Tokens expire after 15 minutes (sliding window disabled).",
            },
          ],
        });
        const afterUpd = await store.readNote("note-v1");
        expect(afterUpd?.revision).toBe(2);
        expect(afterUpd?.body).toContain("sliding window disabled");

        // Stale CAS expectedRevision: 1 must fail and roll back any sibling episode/note in the same commit!
        await expect(
          store.commit({
            requestId: "upd-stale",
            inputDigest: "d-stale",
            episode: { sourceDigest: "sd-rollback", slices: [valid.slice] },
            notes: [
              {
                id: "should-rollback",
                kind: "fact",
                summary: "Should not persist",
                body: "Rolled back",
                citations: [valid.ref],
              },
            ],
            updates: [
              {
                noteId: "note-v1",
                expectedRevision: 1,
                body: "Overwrite with stale revision",
              },
            ],
          }),
        ).rejects.toBeInstanceOf(StaleNoteRevisionError);

        expect(await store.readNote("should-rollback")).toBeNull();
        expect(await store.readCommit("upd-stale")).toBeNull();

        // Supersede `note-v1` with `note-v2` sharing the same slug `auth-timeout`.
        const s2 = makeEpisodeSlice("v2-entity", "Auth token timeout changed to 5m after security audit.");
        await store.commit({
          requestId: "sup-1",
          inputDigest: "d-sup",
          episode: { sourceDigest: "sd-sup", slices: [s2.slice] },
          notes: [
            {
              id: "note-v2",
              slug: "auth-timeout",
              kind: "correction",
              priority: "high",
              summary: "Auth token timeout is 5m (not 15m)",
              body: "Changed to 5 minutes after audit.",
              supersedesId: "note-v1",
              citations: [s2.ref],
            },
          ],
        });

        // `note-v1` remains readable by ID with `invalidAt != null`, while slug lookup & find() return `note-v2`.
        const historicalV1 = await store.readNote("note-v1");
        expect(historicalV1?.invalidAt).not.toBeNull();
        const activeBySlug = await store.readNote("auth-timeout");
        expect(activeBySlug?.id).toBe("note-v2");
        expect(activeBySlug?.invalidAt).toBeNull();

        const searchAfterSupersede = await store.find({ query: "Auth token timeout" });
        expect(searchAfterSupersede.items.map((i) => i.noteId)).toEqual(["note-v2"]);

        // `forgetNote` soft-invalidates `note-v2`.
        const statusBeforeForget = await store.status();
        expect(statusBeforeForget).toMatchObject({ activeNotes: 1, supersededNotes: 1, episodes: 2 });

        expect(await store.forgetNote("note-v2", "operator cleanup")).toBe(true);
        expect(await store.forgetNote("note-v2", "already forgotten")).toBe(false);

        const statusAfterForget = await store.status();
        expect(statusAfterForget).toMatchObject({ activeNotes: 0, supersededNotes: 2, episodes: 2 });
        expect(statusAfterForget.snapshotRevision).toBeGreaterThan(statusBeforeForget.snapshotRevision);

        await store.close();
      } finally {
        await harness.cleanup();
      }
    });

    it("supports camelCase/kebab/path/port lexical search, 1-hop graph + anchor expansion, vector RRF fusion, and model-switch backfill", async () => {
      const harness = await createHarness();
      try {
        const store = await harness.createStore({ workspaceId: "ws-hybrid" });
        const s = makeEpisodeSlice(
          "ep-hybrid",
          "parseConfigFile in src/auth/jwt.ts pairs with SessionDaemon and Kestrel-WAL on port 9417.",
        );

        await store.commit({
          requestId: "seed-hybrid",
          inputDigest: "dig-h",
          episode: { sourceDigest: "sd-h", slices: [s.slice] },
          notes: [
            {
              id: "n-camel",
              kind: "fact",
              priority: "high",
              summary: "parseConfigFile validates JWT clock skew",
              body: "Implemented inside parseConfigFile for SessionDaemon.",
              anchors: [{ path: "src/auth/jwt.ts", symbol: "parseConfigFile" }],
              links: [{ toNoteId: "n-linked", relation: "constrains" }],
              citations: [s.ref],
            },
            {
              id: "n-linked",
              kind: "dead_end",
              priority: "medium",
              summary: "Avoid synchronous PEM reload in hot path",
              body: "Tried synchronous fs.readFileSync per request; caused p99 latency spikes.",
              citations: [s.ref],
            },
            {
              id: "n-kebab-port",
              kind: "decision",
              priority: "high",
              summary: "Kestrel-WAL replication port 9417",
              body: "Kestrel-WAL binds 127.0.0.1:9417 for local durability.",
              anchors: [{ path: "src/auth/jwt.ts" }], // shares anchor path with n-camel
              citations: [s.ref],
            },
            {
              id: "n-semantic-only",
              kind: "correction",
              priority: "high",
              summary: " TLS mutual handshake certificate pinning quirk",
              body: "Leaf cert rotation requires reloading trust bundle before socket drain.",
              citations: [s.ref],
            },
          ],
        });

        // 1. Subword split query matches `parseConfigFile` via `"ConfigFile"` and `"SessionDaemon"` via `"Daemon"`.
        const camelHit = await store.find({ query: "ConfigFile" });
        expect(camelHit.items[0]?.noteId).toBe("n-camel");
        // 1-hop `WITH RECURSIVE` link (`n-linked`) and shared-anchor (`n-kebab-port`) also surface!
        expect(camelHit.items.map((i) => i.noteId)).toEqual(
          expect.arrayContaining(["n-camel", "n-linked", "n-kebab-port"]),
        );

        // 2. Kebab-case & special FTS syntax characters (`Kestrel-WAL`, `port:9417`, `src/auth/jwt.ts`) never error.
        const portHit = await store.find({ query: "Kestrel-WAL port:9417" });
        expect(portHit.items[0]?.noteId).toBe("n-kebab-port");

        const pathHit = await store.find({ query: "jwt.ts", kinds: ["fact"], paths: ["src/auth"] });
        expect(pathHit.items.map((i) => i.noteId)).toEqual(["n-camel"]);

        // 3. Embedding backfill & model switch decoupling.
        const missingV1 = await store.listNotesMissingEmbeddings("embed-model-v1");
        expect(missingV1).toHaveLength(4);
        expect((await store.status("embed-model-v1")).pendingEmbeddings).toBe(4);

        await store.upsertEmbeddings([
          { noteId: "n-camel", modelId: "embed-model-v1", vector: [1, 0, 0, 0] },
          { noteId: "n-linked", modelId: "embed-model-v1", vector: [0, 1, 0, 0] },
          { noteId: "n-kebab-port", modelId: "embed-model-v1", vector: [0, 0, 1, 0] },
          { noteId: "n-semantic-only", modelId: "embed-model-v1", vector: [0, 0, 0.1, 0.99] },
        ]);

        expect(await store.listNotesMissingEmbeddings("embed-model-v1")).toHaveLength(0);
        expect(await store.status("embed-model-v1")).toMatchObject({
          activeNotes: 4,
          embeddedNotes: 4,
          pendingEmbeddings: 0,
        });

        // Pure semantic vector match surfaces `n-semantic-only` even when lexical tokens have zero overlap!
        const semanticHit = await store.find({
          query: "zero_lexical_overlap_phrase",
          queryVector: [0, 0, 0.05, 0.995],
          modelId: "embed-model-v1",
        });
        expect(semanticHit.items[0]?.noteId).toBe("n-semantic-only");

        // Switching to `embed-model-v2` marks all 4 active notes as needing backfill without mutating notes!
        const missingV2 = await store.listNotesMissingEmbeddings("embed-model-v2");
        expect(missingV2).toHaveLength(4);
        expect(await store.status("embed-model-v2")).toMatchObject({
          activeNotes: 4,
          embeddedNotes: 0,
          pendingEmbeddings: 4,
        });

        await store.close();
      } finally {
        await harness.cleanup();
      }
    });

    it("strictly isolates multi-tenant (tenantId, kernelId, workspaceId) partitions", async () => {
      const harness = await createHarness();
      try {
        const tenantA = await harness.createStore({
          tenantId: "tenant-a",
          kernelId: "kernel-1",
          workspaceId: "shared-ws",
        });
        const tenantB = await harness.createStore({
          tenantId: "tenant-b",
          kernelId: "kernel-1",
          workspaceId: "shared-ws",
        });
        const kernel2 = await harness.createStore({
          tenantId: "tenant-a",
          kernelId: "kernel-2",
          workspaceId: "shared-ws",
        });

        const sA = makeEpisodeSlice("sec-a", "Tenant A secret launch code ZETA-8811.");
        const cA = await tenantA.commit({
          requestId: "same-req-id",
          inputDigest: "dig-a",
          episode: { id: "shared-ep-id", sourceDigest: "sd-a", slices: [sA.slice] },
          notes: [
            {
              id: "shared-note-id",
              slug: "launch-code",
              kind: "fact",
              summary: "Tenant A launch code ZETA-8811",
              body: "Confidential code ZETA-8811.",
              citations: [sA.ref],
            },
          ],
        });
        expect(cA.kind).toBe("retained");

        // Tenant B and Kernel 2 see zero notes, episodes, or commits from Tenant A, and can reuse identical IDs.
        expect((await tenantB.toc()).entries).toHaveLength(0);
        expect((await tenantB.find({ query: "ZETA-8811" })).items).toHaveLength(0);
        expect(await tenantB.readNote("shared-note-id")).toBeNull();
        expect(await tenantB.readEpisode("shared-ep-id")).toBeNull();
        expect(await tenantB.readCommit("same-req-id")).toBeNull();
        expect(await tenantB.forgetNote("shared-note-id")).toBe(false);
        expect((await kernel2.find({ query: "ZETA-8811" })).items).toHaveLength(0);

        const sB = makeEpisodeSlice("sec-b", "Tenant B independent note OMICRON-2200.");
        await tenantB.commit({
          requestId: "same-req-id",
          inputDigest: "dig-b",
          episode: { id: "shared-ep-id", sourceDigest: "sd-b", slices: [sB.slice] },
          notes: [
            {
              id: "shared-note-id",
              slug: "launch-code",
              kind: "fact",
              summary: "Tenant B note OMICRON-2200",
              body: "Tenant B body OMICRON-2200.",
              citations: [sB.ref],
            },
          ],
        });

        expect((await tenantA.readNote("shared-note-id"))?.body).toContain("ZETA-8811");
        expect((await tenantB.readNote("shared-note-id"))?.body).toContain("OMICRON-2200");

        await tenantA.close();
        await tenantB.close();
        await kernel2.close();
      } finally {
        await harness.cleanup();
      }
    });
  });
}

describe("code-aware subword tokenizer & RRF helpers", () => {
  it("splits camelCase, PascalCase, kebab-case, snake_case, and paths while preserving ports", () => {
    expect(splitCodeSubwords("parseConfigFile")).toBe("parse config file");
    expect(splitCodeSubwords("SessionDaemon")).toBe("session daemon");
    expect(splitCodeSubwords("Kestrel-WAL")).toBe("kestrel wal");
    expect(splitCodeSubwords("memory_note_links")).toBe("memory note links");
    expect(splitCodeSubwords("src/auth/jwt.ts")).toBe("src auth jwt ts");
    expect(splitCodeSubwords("port 9417 token AURORA-7749-OMEGA")).toBe("port 9417 token aurora 7749 omega");
  });

  it("computes deterministic Reciprocal Rank Fusion and L2-safe cosine similarity", () => {
    const fused = reciprocalRankFusion(
      [
        { items: ["doc-a", "doc-b"], weight: 1 },
        { items: ["doc-b", "doc-c"], weight: 1 },
      ],
      60,
    );
    expect(fused[0]?.id).toBe("doc-b");
    expect(fused[0]?.score).toBeCloseTo(1 / 61 + 1 / 62, 8);

    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 2], [1])).toBe(0);
    expect(cosineSimilarity([Number.NaN, 1], [1, 1])).toBe(0);
  });
});

runUniversalStoreComplianceSuite("InMemoryUniversalStore", async () => {
  const backing = new InMemoryUniversalBacking();
  return {
    async createStore(scope) {
      const store = new InMemoryUniversalStore({ ...scope, backing });
      await store.bootstrap();
      return store;
    },
    async cleanup() {},
  };
});

runUniversalStoreComplianceSuite("SqliteUniversalStore (better-sqlite3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "univ-sqlite-"));
  const dbPath = join(dir, "memory.db");
  const openStores: SqliteUniversalStore[] = [];
  return {
    async createStore(scope) {
      const store = new SqliteUniversalStore({
        dbPath,
        workspaceId: scope.workspaceId,
        tenantId: scope.tenantId,
        kernelId: scope.kernelId,
      });
      await store.bootstrap();
      openStores.push(store);
      return store;
    },
    async cleanup() {
      for (const s of openStores) {
        await s.close();
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
});

runUniversalStoreComplianceSuite("SqliteUniversalStore (node:sqlite fallback)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "univ-node-sqlite-"));
  const dbPath = join(dir, "memory.db");
  const openStores: SqliteUniversalStore[] = [];
  return {
    async createStore(scope) {
      const store = new SqliteUniversalStore({
        dbPath,
        workspaceId: scope.workspaceId,
        tenantId: scope.tenantId,
        kernelId: scope.kernelId,
        engine: "node:sqlite",
      });
      await store.bootstrap();
      openStores.push(store);
      return store;
    },
    async cleanup() {
      for (const s of openStores) {
        await s.close();
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
});

runUniversalStoreComplianceSuite("PostgresUniversalStore (BYTEA fallback, custom schema)", async () => {
  const pgHarness = new RelationalPgTestHarness();
  return {
    async createStore(scope) {
      const store = new PostgresUniversalStore(pgHarness, {
        ...scope,
        schema: "harness_mem",
        enablePgVector: false,
      });
      await store.bootstrap();
      return store;
    },
    async cleanup() {
      await pgHarness.close();
    },
  };
});

runUniversalStoreComplianceSuite("PostgresUniversalStore (pgvector enabled)", async () => {
  const pgHarness = new RelationalPgTestHarness();
  return {
    async createStore(scope) {
      const store = new PostgresUniversalStore(pgHarness, {
        ...scope,
        schema: "pgvec_mem",
        enablePgVector: true,
        pgVectorDimensions: 4,
      });
      await store.bootstrap();
      return store;
    },
    async cleanup() {
      await pgHarness.close();
    },
  };
});

describe("PostgresUniversalStore SQL & schema guardrails", () => {
  it("rejects unsafe schema identifiers before executing any SQL", () => {
    const pgHarness = new RelationalPgTestHarness();
    expect(
      () =>
        new PostgresUniversalStore(pgHarness, {
          workspaceId: "ws-1",
          schema: 'bad"; DROP TABLE memory_notes; --',
        }),
    ).toThrow(/Invalid PostgreSQL schema identifier/);
    expect(pgHarness.executedQueries).toHaveLength(0);
  });
});

describe("Git worktree workspace identity & zero-LLM code-anchor freshness", () => {
  it("shares identical workspaceId and SQLite memoryDbPath across main repo and linked git worktree, and detects anchor drift", async () => {
    const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), "git-wt-mem-")));
    const mainRepo = join(rootTmp, "main-repo");
    const linkedWorktree = join(rootTmp, "linked-wt");
    const plainDir = join(rootTmp, "outside-git");
    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(plainDir, { recursive: true });

    let sharedWsId: string | null = null;

    try {
      clearWorkspaceIdentityCache();
      execFileSync("git", ["init", "-q"], { cwd: mainRepo });
      execFileSync("git", ["config", "user.email", "test@inhuman.local"], { cwd: mainRepo });
      execFileSync("git", ["config", "user.name", "Inhuman Test"], { cwd: mainRepo });

      const anchoredFile = join(mainRepo, "src", "config.ts");
      mkdirSync(dirname(anchoredFile), { recursive: true });
      const initialSource = "export function loadRuntimeConfig() { return { port: 9417 }; }\n";
      writeFileSync(anchoredFile, initialSource, "utf8");

      execFileSync("git", ["add", "."], { cwd: mainRepo });
      execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: mainRepo });
      execFileSync("git", ["worktree", "add", "-q", linkedWorktree, "-b", "feat/worktree-share"], { cwd: mainRepo });

      sharedWsId = workspaceId(mainRepo);
      const wtId = workspaceId(linkedWorktree);
      const subDirId = workspaceId(join(linkedWorktree, "src"));
      const outsideId = workspaceId(plainDir);
      const virtualId = workspaceId(join(rootTmp, "non-existent-virtual-ws"));

      expect(wtId).toBe(sharedWsId);
      expect(subDirId).toBe(sharedWsId);
      expect(outsideId).not.toBe(sharedWsId);
      expect(virtualId).not.toBe(sharedWsId);
      expect(memoryDbPath(mainRepo)).toBe(memoryDbPath(linkedWorktree));

      // Probe initial Git HEAD and blob SHA-1.
      const initialProbe = probeGitHeadAndBlob(mainRepo, ["src/config.ts", "src/missing.ts"]);
      expect(initialProbe.isGitRepo).toBe(true);
      expect(initialProbe.headCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(initialProbe.blobs["src/config.ts"]).toBe(computeGitBlobSha(initialSource));
      expect(initialProbe.blobs["src/missing.ts"]).toBeNull();

      // Commit a note from `mainRepo` and read it back from `linkedWorktree`!
      const mainStore = new SqliteUniversalStore(mainRepo);
      await mainStore.bootstrap();
      await mainStore.commit({
        requestId: "wt-req-1",
        inputDigest: "wt-dig-1",
        notes: [
          {
            id: "wt-note-1",
            slug: "runtime-config-port",
            kind: "fact",
            priority: "high",
            summary: "loadRuntimeConfig defaults to port 9417",
            body: "Port 9417 is configured in src/config.ts.",
            anchors: [
              {
                path: "src/config.ts",
                symbol: "loadRuntimeConfig",
                commit: initialProbe.headCommit,
                blobSha: initialProbe.blobs["src/config.ts"],
              },
            ],
          },
          {
            id: "wt-note-unanchored",
            slug: "general-convention",
            kind: "decision",
            summary: "Unanchored convention",
            body: "No file anchor attached.",
          },
        ],
      });
      await mainStore.close();

      const wtStore = new SqliteUniversalStore(linkedWorktree);
      await wtStore.bootstrap();

      // 1. Freshness is `verified` in unmodified worktree, and `unverified` for unanchored note.
      const verifiedRead = await wtStore.readNote("wt-note-1", {
        freshnessProbe: createGitFreshnessProbe(linkedWorktree),
      });
      expect(verifiedRead?.freshness).toBe("verified");
      expect(verifiedRead?.driftedPaths).toEqual([]);

      const unanchoredRead = await wtStore.readNote("wt-note-unanchored", {
        freshnessProbe: createGitFreshnessProbe(linkedWorktree),
      });
      expect(unanchoredRead?.freshness).toBe("unverified");

      // 2. Modifying the file in the worktree flips freshness to `drifted`.
      writeFileSync(join(linkedWorktree, "src", "config.ts"), "export const CHANGED = 1;\n", "utf8");
      const driftedSearch = await wtStore.find({
        query: "loadRuntimeConfig port 9417",
        freshnessProbe: createGitFreshnessProbe(linkedWorktree),
      });
      expect(driftedSearch.items[0]?.noteId).toBe("wt-note-1");
      expect(driftedSearch.items[0]?.freshness).toBe("drifted");
      expect(driftedSearch.items[0]?.driftedPaths).toEqual(["src/config.ts"]);

      // 3. Deleting the file flips freshness to `missing_anchor`.
      unlinkSync(join(linkedWorktree, "src", "config.ts"));
      const missingRead = await wtStore.readNote("wt-note-1", {
        freshnessProbe: createGitFreshnessProbe(linkedWorktree),
      });
      expect(missingRead?.freshness).toBe("missing_anchor");
      expect(missingRead?.driftedPaths).toEqual(["src/config.ts"]);

      await wtStore.close();
    } finally {
      if (sharedWsId !== null) {
        rmSync(join(homedir(), ".harness", "memory", sharedWsId.slice(0, 2), sharedWsId), {
          recursive: true,
          force: true,
        });
      }
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });
});
