import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { HARNESS_PG_MIGRATIONS_DIR } from "@inhuman.tools/harness-contract/migrations";
import { HARNESS_POSTGRES_DDL, HARNESS_TABLE_NAMES } from "@inhuman.tools/harness-contract/schema";
import { runHarnessKvComplianceSuite } from "../../testing.js";
import { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { pgPoolDriver } from "../driver.js";
import { PostgresKvStore } from "../postgres-kv-store.js";
import { PostgresSecretsBackend } from "../postgres-secrets-backend.js";

const POSTGRES_URL =
  process.env.HARNESS_TEST_POSTGRES_URL ??
  process.env.INHUMAN_TEST_POSTGRES_URL ??
  process.env.DATABASE_URL ??
  "postgres://kley:kley@127.0.0.1:5432/postgres";

const sharedPool = new Pool({ connectionString: POSTGRES_URL, max: 6 });

afterAll(async () => {
  await sharedPool.end();
});

runHarnessKvComplianceSuite("PostgresKvStore (PostgreSQL 18)", { describe, it }, async () => {
  const schema = `harness_test_${randomUUID().replaceAll("-", "_")}`;
  const driver = pgPoolDriver(sharedPool);
  const store = new PostgresKvStore(driver, { schema });
  await store.bootstrap();

  return {
    store,
    reopen: async () => new PostgresKvStore(pgPoolDriver(sharedPool), { schema }),
    cleanup: async () => {
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    },
  };
});

describe("PostgresSecretsBackend", () => {
  it("stores, lists, updates, and deletes encrypted secret envelopes in an isolated schema", async () => {
    const schema = `vault_test_${randomUUID().replaceAll("-", "_")}`;
    const driver = pgPoolDriver(sharedPool);
    const backend = new PostgresSecretsBackend(driver, { schema });
    try {
      await backend.bootstrap();

      await backend.putRecord({
        tenantId: "t1",
        kernelId: "k1",
        connectionId: "openai",
        kid: "kid-1",
        iv: new Uint8Array([1, 2, 3, 4]),
        authTag: new Uint8Array([5, 6, 7, 8]),
        ciphertext: new Uint8Array([9, 10, 11, 12]),
        updatedAtMs: 1_700_000_000_001,
      });
      await backend.putRecord({
        tenantId: "t1",
        kernelId: "k1",
        connectionId: "anthropic",
        kid: "kid-1",
        iv: new Uint8Array([2, 3]),
        authTag: new Uint8Array([4, 5]),
        ciphertext: new Uint8Array([6, 7]),
        updatedAtMs: 1_700_000_000_002,
      });
      await backend.putRecord({
        tenantId: "t2",
        kernelId: "k1",
        connectionId: "openai",
        kid: "kid-2",
        iv: new Uint8Array([9]),
        authTag: new Uint8Array([8]),
        ciphertext: new Uint8Array([7]),
        updatedAtMs: 1_700_000_000_003,
      });

      const loaded = await backend.getRecord("t1", "k1", "openai");
      expect(loaded).toBeDefined();
      expect(loaded?.kid).toBe("kid-1");
      expect(Array.from(loaded?.iv ?? [])).toEqual([1, 2, 3, 4]);
      expect(Array.from(loaded?.authTag ?? [])).toEqual([5, 6, 7, 8]);
      expect(Array.from(loaded?.ciphertext ?? [])).toEqual([9, 10, 11, 12]);
      expect(loaded?.updatedAtMs).toBe(1_700_000_000_001);

      expect(await backend.listConnectionIds("t1", "k1")).toEqual(["anthropic", "openai"]);
      expect((await backend.listRecords("t1", "k1")).map((r) => r.connectionId)).toEqual(["anthropic", "openai"]);

      // Upsert preserves latest ciphertext and timestamp.
      await backend.putRecord({
        tenantId: "t1",
        kernelId: "k1",
        connectionId: "openai",
        kid: "kid-2",
        iv: new Uint8Array([10]),
        authTag: new Uint8Array([11]),
        ciphertext: new Uint8Array([12]),
        updatedAtMs: 1_700_000_000_999,
      });
      expect((await backend.getRecord("t1", "k1", "openai"))?.kid).toBe("kid-2");

      // Reopen against existing schema reads persisted ciphertext without data loss.
      const reopened = new PostgresSecretsBackend(pgPoolDriver(sharedPool), { schema });
      expect((await reopened.getRecord("t2", "k1", "openai"))?.kid).toBe("kid-2");
      await reopened.close();

      await backend.deleteRecord("t1", "k1", "openai");
      expect(await backend.getRecord("t1", "k1", "openai")).toBeUndefined();
      expect(await backend.listConnectionIds("t1", "k1")).toEqual(["anthropic"]);
    } finally {
      await backend.close();
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });
});

const AUXILIARY_STORAGE_TABLE_NAMES = [
  "harness_blobs",
  "memory_commits",
  "memory_episodes",
  "memory_note_embeddings",
  "memory_note_links",
  "memory_notes",
  "plugin_kv_entries",
] as const;
const ALL_MIGRATED_TABLE_NAMES = [...HARNESS_TABLE_NAMES, ...AUXILIARY_STORAGE_TABLE_NAMES].sort();
const HARNESS_KV_TABLE_SET = new Set<string>(HARNESS_TABLE_NAMES);

describe("PostgresKvStore bootstrap & ElectricSQL REPLICA IDENTITY FULL", () => {
  it("runs versioned Drizzle migrations, creates __drizzle_migrations, and sets REPLICA IDENTITY FULL on all 14 tables", async () => {
    const schema = `replica_test_${randomUUID().replaceAll("-", "_")}`;
    const store = new PostgresKvStore(pgPoolDriver(sharedPool), { schema });
    try {
      await store.bootstrap();
      const res = await sharedPool.query<{ readonly relname: string; readonly relreplident: string }>(
        `SELECT c.relname, c.relreplident::text
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = n.oid AND n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind = 'r'
         ORDER BY c.relname`,
        [schema],
      );
      const tableNames = res.rows.map((r) => r.relname);
      const migratedTables = res.rows.filter((r) => r.relname !== "__drizzle_migrations");
      const kvTables = migratedTables.filter((r) => HARNESS_KV_TABLE_SET.has(r.relname));
      const auxTables = migratedTables.filter((r) => !HARNESS_KV_TABLE_SET.has(r.relname));
      const migRes = await sharedPool.query<{ readonly hash: string; readonly created_at: string }>(
        `SELECT hash, created_at FROM "${schema}"."__drizzle_migrations" ORDER BY id`,
      );

      // Re-running bootstrap() is strictly idempotent.
      await store.bootstrap();
      const migResAfter = await sharedPool.query<{ readonly hash: string }>(
        `SELECT hash FROM "${schema}"."__drizzle_migrations" ORDER BY id`,
      );
      expect({
        hasMigrationsTable: tableNames.includes("__drizzle_migrations"),
        migratedTables: migratedTables.map((r) => r.relname),
        nonFullReplicaKv: kvTables.filter((r) => r.relreplident !== "f").map((r) => r.relname),
        fullReplicaAux: auxTables.filter((r) => r.relreplident === "f").map((r) => r.relname),
        migrationsAtLeast2: migRes.rows.length >= 2,
        idempotentHashes: migResAfter.rows,
      }).toEqual({
        hasMigrationsTable: true,
        migratedTables: ALL_MIGRATED_TABLE_NAMES,
        nonFullReplicaKv: [],
        fullReplicaAux: [],
        migrationsAtLeast2: true,
        idempotentHashes: migRes.rows.map((r) => ({ hash: r.hash })),
      });
    } finally {
      await store.close();
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("adopts real legacy 11-table 0000_initial.sql schemas and migrates cleanly without data loss", async () => {
    const schema = `legacy_0000_test_${randomUUID().replaceAll("-", "_")}`;
    const store = new PostgresKvStore(pgPoolDriver(sharedPool), { schema });
    try {
      const legacySql = readFileSync(join(HARNESS_PG_MIGRATIONS_DIR, "0000_initial.sql"), "utf8");
      const statements = legacySql
        .split("--> statement-breakpoint")
        .map((stmt) => stmt.trim())
        .filter((stmt) => stmt.length > 0);

      const client = await sharedPool.connect();
      try {
        await client.query(`CREATE SCHEMA "${schema}"`);
        await client.query(`SET search_path TO "${schema}"`);
        for (const stmt of statements) {
          await client.query(stmt);
        }
        await client.query(
          `INSERT INTO "${schema}"."projects" (project_id, kernel_id, title, kind, workspace_path, updated_at_ms)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          ["proj-legacy-0000", "k-1", "Pre-v2 Project", "virtual", "/ws/legacy", 1_700_000_000_000],
        );
        await client.query(
          `INSERT INTO "${schema}"."sessions" (session_id, kernel_id, project_id, title, running, created_at_ms, last_active_at_ms)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          ["sess-legacy-0000", "k-1", "proj-legacy-0000", "Pre-v2 Session", true, 100, 200],
        );
        await client.query(
          `INSERT INTO "${schema}"."pending_asks" (job_id, kernel_id, session_id, turn_id, kind, object, summary, created_at_ms)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          ["ask-legacy", "k-1", "sess-legacy-0000", "turn-1", "ask", "shell", "old ask", 201],
        );
      } finally {
        client.release();
      }

      await store.bootstrap();

      const tableRes = await sharedPool.query<{ readonly relname: string; readonly relreplident: string }>(
        `SELECT c.relname, c.relreplident::text
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind = 'r'
         ORDER BY c.relname`,
        [schema],
      );
      const migratedTables = tableRes.rows.filter((r) => r.relname !== "__drizzle_migrations");
      const kvTables = migratedTables.filter((r) => HARNESS_KV_TABLE_SET.has(r.relname));
      const migRes = await sharedPool.query<{ readonly id: number }>(
        `SELECT id FROM "${schema}"."__drizzle_migrations" ORDER BY id`,
      );
      const survivingProject = await store.get("projects", "proj-legacy-0000");
      const activeView = await sharedPool.query<{ readonly session_id: string }>(
        `SELECT session_id FROM "${schema}"."active_sessions_view"`,
      );

      expect({
        tables: migratedTables.map((r) => r.relname),
        nonFullReplicaKv: kvTables.filter((r) => r.relreplident !== "f").map((r) => r.relname),
        migrationCount: migRes.rows.length,
        survivingProject: {
          projectId: survivingProject?.projectId,
          title: survivingProject?.title,
          repoAuthorizationJson: survivingProject?.repoAuthorizationJson,
          policyWarningsJson: survivingProject?.policyWarningsJson,
        },
        activeSessions: activeView.rows.map((r) => r.session_id),
      }).toEqual({
        tables: ALL_MIGRATED_TABLE_NAMES,
        nonFullReplicaKv: [],
        migrationCount: 9,
        survivingProject: {
          projectId: "proj-legacy-0000",
          title: "Pre-v2 Project",
          repoAuthorizationJson: "",
          policyWarningsJson: "[]",
        },
        activeSessions: ["sess-legacy-0000"],
      });
    } finally {
      await store.close();
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("adopts current HARNESS_POSTGRES_DDL schemas into __drizzle_migrations without failing", async () => {
    const schema = `legacy_test_${randomUUID().replaceAll("-", "_")}`;
    const store = new PostgresKvStore(pgPoolDriver(sharedPool), { schema });
    try {
      const client = await sharedPool.connect();
      try {
        await client.query(`CREATE SCHEMA "${schema}"`);
        await client.query(`SET search_path TO "${schema}"`);
        for (const stmt of HARNESS_POSTGRES_DDL) {
          await client.query(stmt);
        }
      } finally {
        client.release();
      }

      await store.bootstrap();
      const migRes = await sharedPool.query<{ readonly id: number }>(
        `SELECT id FROM "${schema}"."__drizzle_migrations" ORDER BY id`,
      );
      expect(migRes.rows.length).toBe(9);

      // Subsequent reads/writes work seamlessly against the adopted schema.
      await store.set("projects", {
        projectId: "proj-legacy",
        title: "Legacy Adopted",
        updatedAtMs: 1_700_000_000_000,
      });
      expect((await store.get("projects", "proj-legacy"))?.title).toBe("Legacy Adopted");
    } finally {
      await store.close();
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("migrates an existing 14-table pre-0005 schema lacking kernel_state.projection_json", async () => {
    const schema = `pre0005_test_${randomUUID().replaceAll("-", "_")}`;
    const store = new PostgresKvStore(pgPoolDriver(sharedPool), { schema });
    try {
      const client = await sharedPool.connect();
      try {
        await client.query(`CREATE SCHEMA "${schema}"`);
        await client.query(`SET search_path TO "${schema}"`);
        for (const stmt of HARNESS_POSTGRES_DDL) {
          await client.query(stmt);
        }
        await client.query(`ALTER TABLE "${schema}"."kernel_state" DROP COLUMN "projection_json"`);
        await client.query(
          `INSERT INTO "${schema}"."kernel_state" (id, kernel_id, default_model, updated_at_ms)
           VALUES ($1, $2, $3, $4)`,
          ["local", "local", "gpt-5", 1_700_000_000_000],
        );
      } finally {
        client.release();
      }

      await store.bootstrap();
      const migRes = await sharedPool.query<{ readonly id: number }>(
        `SELECT id FROM "${schema}"."__drizzle_migrations" ORDER BY id`,
      );
      const row = await store.get("kernel_state", "local");
      expect({
        migrationCount: migRes.rows.length,
        defaultModel: row?.defaultModel,
        projectionJson: row?.projectionJson,
      }).toEqual({
        migrationCount: 9,
        defaultModel: "gpt-5",
        projectionJson: "{}",
      });
    } finally {
      await store.close();
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("rolls back atomic batch() on mid-batch constraint violation and emits 0 commit events", async () => {
    const schema = `batch_rollback_test_${randomUUID().replaceAll("-", "_")}`;
    const store = new PostgresKvStore(pgPoolDriver(sharedPool), { schema });
    try {
      await store.bootstrap();
      await store.set("projects", {
        projectId: "p-existing",
        kernelId: "k-1",
        title: "Existing",
        kind: "virtual",
        workspacePath: "/ws/conflict",
        updatedAtMs: 1000,
      });

      const commits: number[] = [];
      const unsub = store.onCommit((batch) => {
        commits.push(batch.offset);
      });

      await expect(
        store.batch((tx) => {
          tx.set("projects", {
            projectId: "p-should-rollback",
            kernelId: "k-1",
            title: "Must Not Persist",
            kind: "virtual",
            workspacePath: "/ws/ok",
            updatedAtMs: 1001,
          });
          tx.set("projects", {
            projectId: "p-conflict",
            kernelId: "k-1",
            title: "Conflicts Unique Workspace",
            kind: "virtual",
            workspacePath: "/ws/conflict",
            updatedAtMs: 1002,
          });
        }),
      ).rejects.toThrow(/idx_projects_kernel_workspace|duplicate key|unique/i);
      unsub();

      expect({
        rolledBackRow: await store.get("projects", "p-should-rollback"),
        conflictRow: await store.get("projects", "p-conflict"),
        commitsEmitted: commits.length,
      }).toEqual({
        rolledBackRow: undefined,
        conflictRow: undefined,
        commitsEmitted: 0,
      });
    } finally {
      await store.close();
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("serializes concurrent bootstrap() calls on fresh KV and secrets schemas via advisory locks", async () => {
    const kvSchema = `concurrent_kv_${randomUUID().replaceAll("-", "_")}`;
    const vaultSchema = `concurrent_vault_${randomUUID().replaceAll("-", "_")}`;
    const stores = [
      new PostgresKvStore(pgPoolDriver(sharedPool), { schema: kvSchema }),
      new PostgresKvStore(pgPoolDriver(sharedPool), { schema: kvSchema }),
      new PostgresKvStore(pgPoolDriver(sharedPool), { schema: kvSchema }),
    ];
    const secrets = [
      new PostgresSecretsBackend(pgPoolDriver(sharedPool), { schema: vaultSchema }),
      new PostgresSecretsBackend(pgPoolDriver(sharedPool), { schema: vaultSchema }),
      new PostgresSecretsBackend(pgPoolDriver(sharedPool), { schema: vaultSchema }),
    ];
    try {
      await Promise.all([...stores.map((s) => s.bootstrap()), ...secrets.map((s) => s.bootstrap())]);
      const migRes = await sharedPool.query<{ readonly id: number }>(
        `SELECT id FROM "${kvSchema}"."__drizzle_migrations" ORDER BY id`,
      );
      await secrets[0]!.putRecord({
        tenantId: "t1",
        kernelId: "k1",
        connectionId: "c1",
        kid: "k1",
        iv: new Uint8Array([1, 2]),
        authTag: new Uint8Array([3, 4]),
        ciphertext: new Uint8Array([5, 6]),
        updatedAtMs: 123,
      });
      expect({
        migrationCount: migRes.rows.length,
        secretKid: (await secrets[1]!.getRecord("t1", "k1", "c1"))?.kid,
      }).toEqual({
        migrationCount: 9,
        secretKid: "k1",
      });
    } finally {
      await Promise.all([...stores.map((s) => s.close()), ...secrets.map((s) => s.close())]);
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${kvSchema}" CASCADE`);
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${vaultSchema}" CASCADE`);
    }
  });

  it("enforces UNIQUE(kernel_id, workspace_path) and populates active_sessions_view + project_summary_view", async () => {
    const schema = `views_test_${randomUUID().replaceAll("-", "_")}`;
    const store = new PostgresKvStore(pgPoolDriver(sharedPool), { schema });
    try {
      await store.bootstrap();

      await store.set("projects", {
        projectId: "p-1",
        kernelId: "k-1",
        title: "Alpha",
        kind: "virtual",
        workspacePath: "/ws/alpha",
        updatedAtMs: 1000,
      });
      await store.set("projects", {
        projectId: "p-null-1",
        kernelId: "k-1",
        title: "Null 1",
        kind: "virtual",
        workspacePath: null,
        updatedAtMs: 1001,
      });
      await store.set("projects", {
        projectId: "p-null-2",
        kernelId: "k-1",
        title: "Null 2",
        kind: "virtual",
        workspacePath: null,
        updatedAtMs: 1002,
      });
      await store.set("projects", {
        projectId: "p-k2",
        kernelId: "k-2",
        title: "K2 Alpha",
        kind: "virtual",
        workspacePath: "/ws/alpha",
        updatedAtMs: 1003,
      });
      await expect(
        store.set("projects", {
          projectId: "p-dup",
          kernelId: "k-1",
          title: "Dup",
          kind: "virtual",
          workspacePath: "/ws/alpha",
          updatedAtMs: 1004,
        }),
      ).rejects.toThrow(/idx_projects_kernel_workspace|duplicate key|unique/i);

      await store.set("sessions", {
        sessionId: "s-run",
        kernelId: "k-1",
        projectId: "p-1",
        title: "Running",
        workspacePath: "/ws/alpha",
        running: true,
        createdAtMs: 100,
        lastActiveAtMs: 500,
      });
      await store.set("sessions", {
        sessionId: "s-ask",
        kernelId: "k-1",
        projectId: "p-1",
        title: "Ask",
        workspacePath: "/ws/alpha",
        running: false,
        createdAtMs: 100,
        lastActiveAtMs: 600,
      });
      await store.set("sessions", {
        sessionId: "s-idle",
        kernelId: "k-1",
        projectId: "p-1",
        title: "Idle",
        workspacePath: "/ws/alpha",
        running: false,
        createdAtMs: 100,
        lastActiveAtMs: 700,
      });
      await store.set("pending_approvals", {
        approvalId: "job-1",
        kernelId: "k-1",
        sessionId: "s-ask",
        turnId: "turn-1",
        kind: "ask",
        object: "shell",
        summary: "Run ls",
        createdAtMs: 601,
      });

      const activeRes = await sharedPool.query<{
        readonly session_id: string;
        readonly pending_approval_count: number;
      }>(
        `SELECT session_id, pending_approval_count FROM "${schema}"."active_sessions_view" ORDER BY last_active_at_ms DESC`,
      );
      expect(activeRes.rows).toEqual([
        { session_id: "s-ask", pending_approval_count: 1 },
        { session_id: "s-run", pending_approval_count: 0 },
      ]);

      const summaryRes = await sharedPool.query<{
        readonly project_id: string;
        readonly session_count: number;
        readonly active_session_count: number;
        readonly last_active_at_ms: string | null;
      }>(
        `SELECT project_id, session_count, active_session_count, last_active_at_ms
         FROM "${schema}"."project_summary_view"
         WHERE kernel_id = 'k-1'
         ORDER BY project_id`,
      );
      expect(summaryRes.rows).toEqual([
        { project_id: "p-1", session_count: 3, active_session_count: 2, last_active_at_ms: "700" },
        { project_id: "p-null-1", session_count: 0, active_session_count: 0, last_active_at_ms: null },
        { project_id: "p-null-2", session_count: 0, active_session_count: 0, last_active_at_ms: null },
      ]);
    } finally {
      await store.close();
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("chunks large multi-thousand-row batch() upserts/updates and in-array scans cleanly past PG_INSERT_PARAM_BUDGET", async () => {
    const schema = `chunk_test_${randomUUID().replaceAll("-", "_")}`;
    const store = new PostgresKvStore(pgPoolDriver(sharedPool), { schema });
    try {
      await store.bootstrap();

      // sessions has 16 columns -> insertChunkSize = floor(32000 / 16) = 2000.
      // 2_050 rows forces multi-chunk INSERT and multi-chunk ON CONFLICT DO UPDATE.
      const total = 2_050;
      const ids = Array.from({ length: total }, (_, i) => `s-chunk-${String(i).padStart(4, "0")}`);
      const commits: Array<{ readonly upserts: number; readonly deletes: number }> = [];
      const unsub = store.onCommit((batch) => {
        const diff = batch.spaces.find((space) => space.table === "sessions");
        commits.push({ upserts: diff?.upserts.length ?? 0, deletes: diff?.deletes.length ?? 0 });
      });

      await store.batch((tx) => {
        for (let i = 0; i < total; i += 1) {
          tx.set("sessions", {
            sessionId: ids[i]!,
            kernelId: "k-chunk",
            projectId: "p-chunk",
            title: `Initial ${i}`,
            workspacePath: "/ws/chunk",
            running: false,
            createdAtMs: 1_000 + i,
            lastActiveAtMs: 2_000 + i,
          });
        }
      });

      // Second multi-chunk batch updates all rows in place and verifies ON CONFLICT DO UPDATE across chunk boundaries.
      await store.batch((tx) => {
        for (let i = 0; i < total; i += 1) {
          tx.set("sessions", {
            sessionId: ids[i]!,
            kernelId: "k-chunk",
            projectId: "p-chunk",
            title: `Updated ${i}`,
            workspacePath: "/ws/chunk",
            running: i === total - 1,
            createdAtMs: 1_000 + i,
            lastActiveAtMs: 5_000 + i,
          });
        }
      });
      unsub();

      const countAfter = await store.count("sessions", { kernelId: "k-chunk" });
      const firstRow = await store.get("sessions", ids[0]!);
      const boundaryRow = await store.get("sessions", ids[2_000]!);
      const lastRow = await store.get("sessions", ids[total - 1]!);
      const scannedSubset = await store.scan("sessions", {
        where: { sessionId: { in: [ids[0]!, ids[1_999]!, ids[2_000]!, ids[total - 1]!] } },
        orderBy: [{ column: "sessionId", direction: "asc" }],
      });

      // retainOnly with > PG_IN_CLAUSE_CHUNK (10_000) keepKeys takes the JS-side diff + chunked delete branch.
      const largeKeepKeys = [ids[0]!, ids[2_000]!, ...Array.from({ length: 10_050 }, (_, i) => `s-phantom-keep-${i}`)];
      await store.batch((tx) => {
        tx.retainOnly("sessions", { kernelId: "k-chunk" }, largeKeepKeys);
      });
      const remainingAfterRetain = await store.scan("sessions", {
        where: { kernelId: "k-chunk" },
        orderBy: [{ column: "sessionId", direction: "asc" }],
      });

      expect({
        countAfter,
        commits,
        boundaryTitles: [firstRow?.title, boundaryRow?.title, lastRow?.title, lastRow?.running],
        scannedIds: scannedSubset.map((r) => r.sessionId),
        remainingIdsAfterLargeRetain: remainingAfterRetain.map((r) => r.sessionId),
      }).toEqual({
        countAfter: total,
        commits: [
          { upserts: total, deletes: 0 },
          { upserts: total, deletes: 0 },
        ],
        boundaryTitles: ["Updated 0", "Updated 2000", `Updated ${total - 1}`, true],
        scannedIds: [ids[0]!, ids[1_999]!, ids[2_000]!, ids[total - 1]!],
        remainingIdsAfterLargeRetain: [ids[0]!, ids[2_000]!],
      });
    } finally {
      await store.close();
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("isolates multi-tenant composite PKs (team01:userA vs team01:userB) and cascades ui_slots on session delete", async () => {
    const schema = `mt_isolation_${randomUUID().replaceAll("-", "_")}`;
    const driver = pgPoolDriver(sharedPool);
    const sharedStore = new PostgresKvStore(driver, { schema });
    const storeA = new PostgresKvStore(driver, { schema, kernelId: "team01:userA" });
    const storeB = new PostgresKvStore(driver, { schema, kernelId: "team01:userB" });
    try {
      await sharedStore.bootstrap();

      // Both tenants create and update the exact same projectId ("b12345") simultaneously.
      await storeA.set("projects", {
        projectId: "b12345",
        kernelId: "team01:userA",
        title: "Tenant A Project",
        kind: "virtual",
        workspacePath: "/ws/b12345",
        revision: 1,
        updatedAtMs: 1_000,
      });
      await storeB.set("projects", {
        projectId: "b12345",
        kernelId: "team01:userB",
        title: "Tenant B Project",
        kind: "virtual",
        workspacePath: "/ws/b12345",
        revision: 1,
        updatedAtMs: 1_001,
      });

      // Updating Tenant B does not overwrite or hijack Tenant A's row.
      await sharedStore.set("projects", {
        projectId: "b12345",
        kernelId: "team01:userB",
        title: "Tenant B Project v2",
        kind: "virtual",
        workspacePath: "/ws/b12345",
        revision: 2,
        updatedAtMs: 1_002,
      });

      expect((await storeA.get("projects", "b12345"))?.title).toBe("Tenant A Project");
      expect((await storeB.get("projects", "b12345"))?.title).toBe("Tenant B Project v2");
      expect((await sharedStore.get("projects", "b12345", { kernelId: "team01:userA" }))?.title).toBe(
        "Tenant A Project",
      );
      expect((await sharedStore.get("projects", "b12345", { kernelId: "team01:userB" }))?.title).toBe(
        "Tenant B Project v2",
      );
      expect(await sharedStore.count("projects")).toBe(2);

      // Kernel-scoped store rejects cross-tenant writes and cross-tenant key reads.
      await expect(
        storeB.set("projects", {
          projectId: "b12345",
          kernelId: "team01:userA",
          title: "Hijack Attempt",
          updatedAtMs: 1_003,
        }),
      ).rejects.toThrow(/Cross-tenant write rejected/);
      await expect(storeB.get("projects", "b12345", { kernelId: "team01:userA" })).rejects.toThrow(
        /Cross-tenant access denied/,
      );

      // Kernel-scoped scan cannot see the other tenant's rows even if caller passes the other kernelId.
      expect(await storeA.scan("projects", { where: { kernelId: "team01:userB" } })).toEqual([]);
      expect((await storeA.scan("projects")).map((r) => r.kernelId)).toEqual(["team01:userA"]);

      // Both tenants create sessions and ui_slots with identical sessionId and slot id.
      await sharedStore.batch((tx) => {
        for (const kernelId of ["team01:userA", "team01:userB"]) {
          tx.set("sessions", {
            sessionId: "sess-shared",
            kernelId,
            projectId: "b12345",
            title: `Session for ${kernelId}`,
            running: false,
            createdAtMs: 2_000,
            lastActiveAtMs: 2_000,
          });
          tx.set("ui_slots", {
            id: "sess-shared:statusline_left:todo",
            kernelId,
            sessionId: "sess-shared",
            slotId: "statusline_left",
            ownerId: "todo",
            nodeJson: JSON.stringify({ type: "text", content: kernelId }),
            updatedAtMs: 2_001,
          });
        }
        tx.set("pending_approvals", {
          approvalId: "appr-shared",
          kernelId: "team01:userA",
          sessionId: "sess-shared",
          turnId: "turn-1",
          kind: "ask",
          object: "bash",
          summary: "Only A",
          createdAtMs: 2_002,
        });
      });

      // active_sessions_view isolates pending_approval_count per (kernel_id, session_id).
      const activeRows = await sharedPool.query<{
        readonly kernel_id: string;
        readonly pending_approval_count: number;
      }>(`SELECT kernel_id, pending_approval_count FROM "${schema}"."active_sessions_view" ORDER BY kernel_id`);
      expect(activeRows.rows).toEqual([{ kernel_id: "team01:userA", pending_approval_count: 1 }]);

      // Deleting Tenant A's session cascades Tenant A's ui_slots in CommitDiff and leaves Tenant B untouched.
      const deleteDiff = await sharedStore.delete("sessions", "sess-shared", { kernelId: "team01:userA" });
      const uiSlotsDiff = deleteDiff.spaces.find((s) => s.table === "ui_slots");
      expect(uiSlotsDiff?.deletes).toEqual(["sess-shared:statusline_left:todo"]);
      expect(await storeA.get("sessions", "sess-shared")).toBeUndefined();
      expect(await storeA.count("ui_slots")).toBe(0);
      expect((await storeB.get("sessions", "sess-shared"))?.title).toBe("Session for team01:userB");
      expect(await storeB.count("ui_slots")).toBe(1);

      // Direct SQL DELETE on Tenant B's session verifies the PostgreSQL ON DELETE CASCADE FK on ui_slots.
      await sharedPool.query(`DELETE FROM "${schema}"."sessions" WHERE kernel_id = $1 AND session_id = $2`, [
        "team01:userB",
        "sess-shared",
      ]);
      expect(await storeB.count("ui_slots")).toBe(0);

      // Deleting Tenant A's project leaves Tenant B's project with the same projectId intact.
      await storeA.delete("projects", "b12345");
      expect(await storeA.get("projects", "b12345")).toBeUndefined();
      expect((await storeB.get("projects", "b12345"))?.title).toBe("Tenant B Project v2");
    } finally {
      await Promise.all([storeA.close(), storeB.close(), sharedStore.close()]);
      await sharedPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });
});
