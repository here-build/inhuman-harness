/**
 * Verifies `PostgresUniversalStore` against real embedded PostgreSQL (PGlite)
 * via `@inhuman.tools/scope-plane-postgres/pglite` — covering:
 * - `'simple'` GIN `tsvector` exact & subword lexical search + `ts_rank_cd`
 * - `WITH RECURSIVE` 1-hop link & `CROSS JOIN LATERAL jsonb_array_elements` anchor expansion
 * - `FOR UPDATE` CAS `expectedRevision` + atomic rollback + `COLLATE "C"`
 * - `BYTEA` Float32 embedding fallback
 * - Real `pgvector` extension (`@electric-sql/pglite-pgvector`, `<=>` cosine distance)
 */
import { vector } from "@electric-sql/pglite-pgvector";
import { createIsolatedPgliteSchema, openPgliteDriver, type PgliteDriver } from "@inhuman.tools/scope-plane-postgres/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { SourceRef, SourceSlice } from "../schemas/memory.js";
import {
  CitationIntegrityError,
  CommitDigestConflictError,
  PostgresUniversalStore,
  StaleNoteRevisionError,
} from "../storage/index.js";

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

function runPgliteUniversalSuite(
  label: string,
  getDriver: () => PgliteDriver,
  enablePgVector: boolean,
): void {
  describe(`PostgresUniversalStore on real PGlite [${label}]`, () => {
    it("passes TOC ordering, citation checks, CAS rollback, supersede/forget, GIN tsvector, WITH RECURSIVE, vector RRF, and tenant isolation", async () => {
      const driver = getDriver();
      const iso = await createIsolatedPgliteSchema(driver, enablePgVector ? "mem_pgvec" : "mem_bytea");
      const store = new PostgresUniversalStore(driver, {
        tenantId: "tenant-a",
        kernelId: "kernel-1",
        workspaceId: "ws-hybrid",
        schema: iso.schema,
        enablePgVector,
        ...(enablePgVector ? { pgVectorDimensions: 4 } : {}),
      });
      const tenantB = new PostgresUniversalStore(driver, {
        tenantId: "tenant-b",
        kernelId: "kernel-1",
        workspaceId: "ws-hybrid",
        schema: iso.schema,
        enablePgVector,
        ...(enablePgVector ? { pgVectorDimensions: 4 } : {}),
      });

      try {
        await store.bootstrap();
        await store.bootstrap(); // idempotent DDL

        const s = makeEpisodeSlice(
          "ep-hybrid",
          "parseConfigFile in src/auth/jwt.ts pairs with SessionDaemon and Kestrel-WAL on port 9417.",
        );
        const bogusRef: SourceRef = {
          sessionId: "other",
          turnId: "t",
          completionId: "c",
          entityId: "missing",
          field: "response",
          start: 0,
          end: 4,
        };

        await expect(
          store.commit({
            requestId: "bad-cit",
            inputDigest: "d-bad",
            episode: { sourceDigest: "sd", slices: [s.slice] },
            notes: [
              {
                kind: "fact",
                summary: "Uncited",
                body: "Bad ref",
                citations: [bogusRef],
              },
            ],
          }),
        ).rejects.toBeInstanceOf(CitationIntegrityError);

        const c1 = await store.commit({
          requestId: "seed-hybrid",
          inputDigest: "dig-h",
          episode: { sourceDigest: "sd-h", slices: [s.slice] },
          notes: [
            {
              id: "n-camel",
              slug: "b-parse-config",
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
              slug: "c-sync-pem",
              kind: "dead_end",
              priority: "medium",
              summary: "Avoid synchronous PEM reload in hot path",
              body: "Tried synchronous fs.readFileSync per request; caused p99 latency spikes.",
              citations: [s.ref],
            },
            {
              id: "n-kebab-port",
              slug: "a-kestrel-wal",
              kind: "decision",
              priority: "high",
              summary: "Kestrel-WAL replication port 9417",
              body: "Kestrel-WAL binds 127.0.0.1:9417 for local durability.",
              anchors: [{ path: "src/auth/jwt.ts" }],
              citations: [s.ref],
            },
            {
              id: "n-semantic-only",
              slug: "d-tls-pin",
              kind: "hypothesis",
              priority: "low",
              confidence: 0.99, // clamped below 0.8
              summary: "TLS mutual handshake certificate pinning quirk",
              body: "Leaf cert rotation requires reloading trust bundle before socket drain.",
              citations: [s.ref],
            },
          ],
        });
        expect(c1.kind).toBe("retained");
        expect(await store.commit({ requestId: "seed-hybrid", inputDigest: "dig-h", emptyReason: "replay" })).toEqual(
          c1,
        );
        await expect(
          store.commit({ requestId: "seed-hybrid", inputDigest: "conflict", emptyReason: "bad" }),
        ).rejects.toBeInstanceOf(CommitDigestConflictError);

        const hyp = await store.readNote("n-semantic-only");
        expect(hyp?.confidence).toBeLessThan(0.8);

        const toc = await store.toc();
        expect(toc.entries.map((e) => e.id)).toEqual(["n-kebab-port", "n-camel", "n-linked", "n-semantic-only"]);

        // Subword GIN tsvector + WITH RECURSIVE 1-hop link & shared-anchor expansion.
        const camelHit = await store.find({ query: "ConfigFile" });
        expect(camelHit.items[0]?.noteId).toBe("n-camel");
        expect(camelHit.items.map((i) => i.noteId)).toEqual(
          expect.arrayContaining(["n-camel", "n-linked", "n-kebab-port"]),
        );

        const portHit = await store.find({ query: "Kestrel-WAL port:9417" });
        expect(portHit.items[0]?.noteId).toBe("n-kebab-port");

        const pathHit = await store.find({ query: "jwt.ts", kinds: ["fact"], paths: ["src/auth"] });
        expect(pathHit.items.map((i) => i.noteId)).toEqual(["n-camel"]);

        // Embeddings (BYTEA Float32 fallback OR real pgvector <=> cosine distance).
        expect(await store.listNotesMissingEmbeddings("embed-v1")).toHaveLength(4);
        await store.upsertEmbeddings([
          { noteId: "n-camel", modelId: "embed-v1", vector: [1, 0, 0, 0] },
          { noteId: "n-linked", modelId: "embed-v1", vector: [0, 1, 0, 0] },
          { noteId: "n-kebab-port", modelId: "embed-v1", vector: [0, 0, 1, 0] },
          { noteId: "n-semantic-only", modelId: "embed-v1", vector: [0, 0, 0.1, 0.99] },
        ]);
        expect(await store.listNotesMissingEmbeddings("embed-v1")).toHaveLength(0);

        const semanticHit = await store.find({
          query: "zero_lexical_overlap_phrase",
          queryVector: [0, 0, 0.05, 0.995],
          modelId: "embed-v1",
        });
        expect(semanticHit.items[0]?.noteId).toBe("n-semantic-only");

        // CAS update + stale revision rollback.
        await store.commit({
          requestId: "upd-1",
          inputDigest: "dig-u1",
          updates: [{ noteId: "n-camel", expectedRevision: 1, body: "Updated body for CAS test." }],
        });
        expect((await store.readNote("n-camel"))?.revision).toBe(2);

        await expect(
          store.commit({
            requestId: "upd-stale",
            inputDigest: "dig-stale",
            notes: [{ id: "should-rollback", kind: "fact", summary: "No", body: "No", citations: [] }],
            updates: [{ noteId: "n-camel", expectedRevision: 1, body: "Stale" }],
          }),
        ).rejects.toBeInstanceOf(StaleNoteRevisionError);
        expect(await store.readNote("should-rollback")).toBeNull();
        expect(await store.readCommit("upd-stale")).toBeNull();

        // Tenant isolation.
        expect((await tenantB.toc()).entries).toHaveLength(0);
        expect((await tenantB.find({ query: "Kestrel-WAL" })).items).toHaveLength(0);
        expect(await tenantB.readNote("n-camel")).toBeNull();

        // Soft invalidation / forget.
        expect(await store.forgetNote("n-linked", "cleanup")).toBe(true);
        expect(await store.forgetNote("n-linked", "already gone")).toBe(false);
        expect(await store.status("embed-v1")).toMatchObject({
          activeNotes: 3,
          supersededNotes: 1,
          episodes: 1,
          embeddedNotes: 3,
          pendingEmbeddings: 0,
        });
      } finally {
        await store.close();
        await tenantB.close();
        await iso.cleanup();
      }
    });
  });
}

let byteaDriver: PgliteDriver;
let pgvecDriver: PgliteDriver;

beforeAll(async () => {
  byteaDriver = openPgliteDriver(":memory:");
  pgvecDriver = openPgliteDriver(":memory:", { extensions: { vector } });
  await Promise.all([byteaDriver.waitReady, pgvecDriver.waitReady]);
});

afterAll(async () => {
  await Promise.all([byteaDriver.close(), pgvecDriver.close()]);
});

runPgliteUniversalSuite("BYTEA Float32 fallback", () => byteaDriver, false);
runPgliteUniversalSuite("pgvector extension enabled", () => pgvecDriver, true);
