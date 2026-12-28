import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { HARNESS_PG_MIGRATIONS_DIR } from "@inhuman.tools/harness-contract/migrations";
import { HARNESS_TABLE_NAMES } from "@inhuman.tools/harness-contract/schema";
import { runHarnessKvComplianceSuite } from "../../testing.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createIsolatedPgliteSchema,
  createSharedPgliteKvStore,
  createSharedPgliteSecretsBackend,
  getSharedPgliteDriver,
  openPgliteDriver,
  type PgliteDriver,
} from "../pglite-driver.js";
import { PostgresKvStore } from "../postgres-kv-store.js";
import { PostgresSecretsBackend } from "../postgres-secrets-backend.js";

const DIST_PGLITE_URL = pathToFileURL(join(import.meta.dirname, "../../../dist/postgres/pglite-driver.js")).href;
const DIST_INDEX_URL = pathToFileURL(join(import.meta.dirname, "../../../dist/postgres/index.js")).href;

const rssBeforeInMemory = process.memoryUsage().rss;
const inMemoryStart = performance.now();
const sharedMemoryDriver: PgliteDriver = openPgliteDriver(":memory:");
let inMemoryColdStartMs = 0;
let inMemoryRssDeltaMb = 0;

beforeAll(async () => {
  await sharedMemoryDriver.waitReady;
  inMemoryColdStartMs = performance.now() - inMemoryStart;
  inMemoryRssDeltaMb = (process.memoryUsage().rss - rssBeforeInMemory) / (1024 * 1024);
  console.info(
    `[pglite-bench] in-memory cold start: ${inMemoryColdStartMs.toFixed(1)} ms | RSS delta: ${inMemoryRssDeltaMb.toFixed(1)} MB`,
  );
});

afterAll(async () => {
  await sharedMemoryDriver.close();
});

runHarnessKvComplianceSuite("PostgresKvStore (PGlite in-memory, shared instance)", { describe, it }, async () => {
  const iso = await createIsolatedPgliteSchema(sharedMemoryDriver, "pglite_mem");
  const store = new PostgresKvStore(sharedMemoryDriver, { schema: iso.schema });
  await store.bootstrap();

  return {
    store,
    reopen: async () => new PostgresKvStore(sharedMemoryDriver, { schema: iso.schema }),
    cleanup: iso.cleanup,
  };
});

runHarnessKvComplianceSuite("PostgresKvStore (PGlite NodeFS persistent)", { describe, it }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pglite-kv-nodefs-"));
  let currentDriver = openPgliteDriver(dataDir);
  const store = new PostgresKvStore(currentDriver, { schema: "public", ownsDriver: true });
  await store.bootstrap();

  return {
    store,
    reopen: async () => {
      currentDriver = openPgliteDriver(dataDir);
      return new PostgresKvStore(currentDriver, { schema: "public", ownsDriver: true });
    },
    cleanup: async () => {
      await currentDriver.close().catch(() => undefined);
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
});

describe("PGlite driver, migrations, views, secrets, concurrency & SIGKILL durability", () => {
  it("supports PostgresSecretsBackend CRUD and persistence across NodeFS close/reopen", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pglite-secrets-nodefs-"));
    const openStart = performance.now();
    const driver = openPgliteDriver(dataDir);
    await driver.waitReady;
    const coldNodeFsMs = performance.now() - openStart;
    console.info(`[pglite-bench] NodeFS fresh cold start: ${coldNodeFsMs.toFixed(1)} ms`);

    const backend = new PostgresSecretsBackend(driver, { schema: "vault_pg", ownsDriver: true });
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
        kid: "kid-2",
        iv: new Uint8Array([2, 3]),
        authTag: new Uint8Array([4, 5]),
        ciphertext: new Uint8Array([6, 7]),
        updatedAtMs: 1_700_000_000_002,
      });
      await backend.close();

      const reopenStart = performance.now();
      const reopenedDriver = openPgliteDriver(dataDir);
      await reopenedDriver.waitReady;
      const gracefulReopenMs = performance.now() - reopenStart;
      console.info(`[pglite-bench] NodeFS graceful reopen: ${gracefulReopenMs.toFixed(1)} ms`);

      const reopened = new PostgresSecretsBackend(reopenedDriver, { schema: "vault_pg", ownsDriver: true });
      try {
        const loaded = await reopened.getRecord("t1", "k1", "openai");
        expect(loaded).toBeDefined();
        expect(loaded?.kid).toBe("kid-1");
        expect(Array.from(loaded?.iv ?? [])).toEqual([1, 2, 3, 4]);
        expect(Array.from(loaded?.authTag ?? [])).toEqual([5, 6, 7, 8]);
        expect(Array.from(loaded?.ciphertext ?? [])).toEqual([9, 10, 11, 12]);
        expect(loaded?.updatedAtMs).toBe(1_700_000_000_001);
        expect(await reopened.listConnectionIds("t1", "k1")).toEqual(["anthropic", "openai"]);

        await reopened.deleteRecord("t1", "k1", "openai");
        expect(await reopened.getRecord("t1", "k1", "openai")).toBeUndefined();
      } finally {
        await reopened.close();
      }
    } finally {
      await backend.close().catch(() => undefined);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("runs drizzle-orm migrations idempotently, skips REPLICA IDENTITY FULL on PGlite, adopts legacy 0000_initial.sql, and populates views", async () => {
    const iso = await createIsolatedPgliteSchema(sharedMemoryDriver, "pglite_mig");
    const legacyIso = await createIsolatedPgliteSchema(sharedMemoryDriver, "pglite_legacy");
    const store = new PostgresKvStore(sharedMemoryDriver, { schema: iso.schema });
    const legacyStore = new PostgresKvStore(sharedMemoryDriver, { schema: legacyIso.schema });
    try {
      await store.bootstrap();
      await store.bootstrap();

      const res = await sharedMemoryDriver.query<{ readonly relname: string; readonly relreplident: string }>(
        `SELECT c.relname, c.relreplident::text
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind = 'r'
         ORDER BY c.relname`,
        [iso.schema],
      );
      const harnessTables = res.rows.filter((r) => r.relname !== "__drizzle_migrations");
      expect(res.rows.some((r) => r.relname === "__drizzle_migrations")).toBe(true);
      expect(harnessTables.map((r) => r.relname)).toEqual(
        [
          ...HARNESS_TABLE_NAMES,
          "harness_blobs",
          "memory_commits",
          "memory_episodes",
          "memory_note_embeddings",
          "memory_note_links",
          "memory_notes",
          "plugin_kv_entries",
        ].sort(),
      );
      // PGlite has no ElectricSQL replication server, so REPLICA IDENTITY FULL is skipped (remains default 'd').
      expect(harnessTables.filter((r) => r.relreplident !== "d").map((r) => r.relname)).toEqual([]);

      await store.set("projects", {
        projectId: "p-1",
        kernelId: "k-1",
        title: "Alpha",
        kind: "virtual",
        workspacePath: "/ws/alpha",
        updatedAtMs: 1000,
      });
      await expect(
        store.set("projects", {
          projectId: "p-dup",
          kernelId: "k-1",
          title: "Dup",
          kind: "virtual",
          workspacePath: "/ws/alpha",
          updatedAtMs: 1001,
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
      const activeRes = await sharedMemoryDriver.query<{ readonly session_id: string }>(
        `SELECT session_id FROM "${iso.schema}"."active_sessions_view"`,
      );
      expect(activeRes.rows.map((r) => r.session_id)).toEqual(["s-run"]);

      const summaryRes = await sharedMemoryDriver.query<{
        readonly project_id: string;
        readonly session_count: number | string;
        readonly active_session_count: number | string;
      }>(`SELECT project_id, session_count, active_session_count FROM "${iso.schema}"."project_summary_view"`);
      expect(summaryRes.rows).toEqual([{ project_id: "p-1", session_count: 1, active_session_count: 1 }]);

      // Legacy 11-table 0000_initial.sql adoption check.
      const legacySql = readFileSync(join(HARNESS_PG_MIGRATIONS_DIR, "0000_initial.sql"), "utf8");
      const statements = legacySql
        .split("--> statement-breakpoint")
        .map((stmt) => stmt.trim())
        .filter((stmt) => stmt.length > 0);
      await sharedMemoryDriver.transaction(async (tx) => {
        await tx.query(`SET LOCAL search_path TO "${legacyIso.schema}"`);
        for (const stmt of statements) {
          await tx.query(stmt);
        }
        await tx.query(
          `INSERT INTO "${legacyIso.schema}"."projects" (project_id, kernel_id, title, kind, workspace_path, updated_at_ms)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          ["proj-legacy", "k-1", "Pre-v2 Project", "virtual", "/ws/legacy", 1_700_000_000_000],
        );
      });
      await legacyStore.bootstrap();
      expect((await legacyStore.get("projects", "proj-legacy"))?.title).toBe("Pre-v2 Project");
      const migCount = await sharedMemoryDriver.query<{ readonly id: number }>(
        `SELECT id FROM "${legacyIso.schema}"."__drizzle_migrations" ORDER BY id`,
      );
      expect(migCount.rows).toHaveLength(9);
    } finally {
      await store.close();
      await legacyStore.close();
      await iso.cleanup();
      await legacyIso.cleanup();
    }
  });

  it("serializes concurrent transactions safely and rolls back aborted transactions without leaking state", async () => {
    const iso = await createIsolatedPgliteSchema(sharedMemoryDriver, "pglite_tx");
    const store = new PostgresKvStore(sharedMemoryDriver, { schema: iso.schema });
    try {
      await store.bootstrap();

      await sharedMemoryDriver.query(`CREATE TABLE "${iso.schema}"."counter" (id INT PRIMARY KEY, val INT NOT NULL)`);
      await sharedMemoryDriver.query(`INSERT INTO "${iso.schema}"."counter" (id, val) VALUES (1, 0)`);

      // Concurrent read-modify-write transactions must serialize without losing increments.
      await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          sharedMemoryDriver.transaction(async (tx) => {
            const cur = await tx.query<{ readonly val: number }>(
              `SELECT val FROM "${iso.schema}"."counter" WHERE id = 1`,
            );
            await new Promise((resolve) => setTimeout(resolve, idx % 3));
            const next = Number(cur.rows[0]?.val ?? 0) + 1;
            await tx.query(`UPDATE "${iso.schema}"."counter" SET val = $1 WHERE id = 1`, [next]);
          }),
        ),
      );
      const after = await sharedMemoryDriver.query<{ readonly val: number }>(
        `SELECT val FROM "${iso.schema}"."counter" WHERE id = 1`,
      );
      expect(Number(after.rows[0]?.val)).toBe(12);

      // Mid-batch unique constraint violation rolls back cleanly and emits zero commit events.
      await store.set("projects", {
        projectId: "p-existing",
        kernelId: "k-1",
        title: "Existing",
        kind: "virtual",
        workspacePath: "/ws/conflict",
        updatedAtMs: 1000,
      });
      let commits = 0;
      const unsub = store.onCommit(() => {
        commits += 1;
      });
      await expect(
        store.batch((tx) => {
          tx.set("projects", {
            projectId: "p-rollback",
            kernelId: "k-1",
            title: "Should Rollback",
            kind: "virtual",
            workspacePath: "/ws/ok",
            updatedAtMs: 1001,
          });
          tx.set("projects", {
            projectId: "p-conflict",
            kernelId: "k-1",
            title: "Conflicts",
            kind: "virtual",
            workspacePath: "/ws/conflict",
            updatedAtMs: 1002,
          });
        }),
      ).rejects.toThrow(/idx_projects_kernel_workspace|duplicate key|unique/i);
      unsub();
      expect(await store.get("projects", "p-rollback")).toBeUndefined();
      expect(commits).toBe(0);
    } finally {
      await store.close();
      await iso.cleanup();
    }
  });

  it("survives real child-process SIGKILL crash without graceful close and recovers committed rows cleanly", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pglite-sigkill-"));
    try {
      const writerScript = `
        import { openPgliteDriver } from ${JSON.stringify(DIST_PGLITE_URL)};
        import { PostgresKvStore, PostgresSecretsBackend } from ${JSON.stringify(DIST_INDEX_URL)};

        const dataDir = process.argv[1];
        const driver = openPgliteDriver(dataDir);
        const store = new PostgresKvStore(driver, { schema: "public" });
        const secrets = new PostgresSecretsBackend(driver, { schema: "public" });
        await store.bootstrap();
        await secrets.bootstrap();

        await store.set("kernel_state", {
          id: "k-crash",
          kernelId: "k-crash",
          defaultModel: "claude-sonnet",
          updatedAtMs: 1700000000123,
        });
        await store.batch((tx) => {
          tx.set("projects", {
            projectId: "p-crash",
            kernelId: "k-crash",
            title: "Crash Test Project",
            kind: "local",
            workspacePath: "/tmp/crash-ws",
            updatedAtMs: 1700000000200,
          });
          for (let i = 0; i < 40; i += 1) {
            tx.set("sessions", {
              sessionId: "s-crash-" + i,
              kernelId: "k-crash",
              projectId: "p-crash",
              title: "Session " + i,
              running: i % 2 === 0,
              createdAtMs: 1700000000000 + i,
              lastActiveAtMs: 1700000001000 + i,
            });
          }
        });
        await secrets.putRecord({
          tenantId: "t-crash",
          kernelId: "k-crash",
          connectionId: "openai",
          kid: "kid-crash",
          iv: new Uint8Array([10, 20, 30, 40]),
          authTag: new Uint8Array([50, 60, 70, 80]),
          ciphertext: new Uint8Array([90, 100, 110, 120]),
          updatedAtMs: 1700000000999,
        });

        process.stdout.write("COMMITTED\\n");
        setInterval(() => {}, 10_000);
      `;

      const child = spawn(process.execPath, ["--input-type=module", "-e", writerScript, dataDir], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      await new Promise<void>((resolve, reject) => {
        let stdout = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          if (stdout.includes("COMMITTED\n")) {
            resolve();
          }
        });
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          if (!stdout.includes("COMMITTED\n")) {
            reject(new Error(`Writer exited before COMMITTED (code=${code}, signal=${signal}): ${stderr}`));
          }
        });
      });

      const pidExistsBeforeKill = existsSync(join(dataDir, "postmaster.pid"));
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      child.kill("SIGKILL");
      const exitInfo = await exitPromise;
      expect(exitInfo.signal).toBe("SIGKILL");

      const entriesAfterKill = readdirSync(dataDir);
      const pidExistsAfterKill = existsSync(join(dataDir, "postmaster.pid"));
      console.info(
        `[pglite-sigkill] postmaster.pid beforeKill=${pidExistsBeforeKill} afterKill=${pidExistsAfterKill} topEntries=${entriesAfterKill.join(",")}`,
      );

      // Reopen in a fresh in-process driver right after SIGKILL (no manual cleanup of lock files).
      const recoverStart = performance.now();
      const recoveredDriver = openPgliteDriver(dataDir);
      await recoveredDriver.waitReady;
      const sigkillReopenMs = performance.now() - recoverStart;
      console.info(`[pglite-bench] NodeFS post-SIGKILL reopen: ${sigkillReopenMs.toFixed(1)} ms`);

      const recoveredStore = new PostgresKvStore(recoveredDriver, { schema: "public", ownsDriver: true });
      const recoveredSecrets = new PostgresSecretsBackend(recoveredDriver, { schema: "public" });
      try {
        const kState = await recoveredStore.get("kernel_state", "k-crash");
        expect(kState?.defaultModel).toBe("claude-sonnet");
        expect(kState?.updatedAtMs).toBe(1700000000123);

        const project = await recoveredStore.get("projects", "p-crash");
        expect(project?.title).toBe("Crash Test Project");

        const sessionCount = await recoveredStore.count("sessions", { kernelId: "k-crash" });
        expect(sessionCount).toBe(40);
        expect((await recoveredStore.get("sessions", "s-crash-39"))?.title).toBe("Session 39");
        expect((await recoveredStore.get("sessions", "s-crash-38"))?.running).toBe(true);

        const secret = await recoveredSecrets.getRecord("t-crash", "k-crash", "openai");
        expect(secret?.kid).toBe("kid-crash");
        expect(Array.from(secret?.ciphertext ?? [])).toEqual([90, 100, 110, 120]);

        // Verify post-recovery writes still succeed cleanly.
        await recoveredStore.set("sessions", {
          sessionId: "s-post-recovery",
          kernelId: "k-crash",
          projectId: "p-crash",
          title: "After Recovery",
          running: false,
          createdAtMs: 1700000002000,
          lastActiveAtMs: 1700000002000,
        });
        expect(await recoveredStore.count("sessions", { kernelId: "k-crash" })).toBe(41);
      } finally {
        await recoveredSecrets.close();
        await recoveredStore.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("defaults shared_buffers to 16MB unless explicit startParams are provided", async () => {
    const defaultDriver = openPgliteDriver(":memory:");
    const customDriver = openPgliteDriver(":memory:", {
      startParams: [...PGlite.defaultStartParams, "-c", "shared_buffers=32MB"],
    });
    try {
      const defaultRes = await defaultDriver.query<{ readonly shared_buffers: string }>("SHOW shared_buffers");
      const customRes = await customDriver.query<{ readonly shared_buffers: string }>("SHOW shared_buffers");
      expect(defaultRes.rows[0]?.shared_buffers).toBe("16MB");
      expect(customRes.rows[0]?.shared_buffers).toBe("32MB");
    } finally {
      await Promise.all([defaultDriver.close(), customDriver.close()]);
    }
  });

  it("shares one in-memory PGlite runtime across isolated KV and secrets helpers without closing it on store.close()", async () => {
    const sharedDriver = getSharedPgliteDriver();
    const [storeA, storeB, secrets] = await Promise.all([
      createSharedPgliteKvStore("shared_a"),
      createSharedPgliteKvStore("shared_b"),
      createSharedPgliteSecretsBackend("shared_sec"),
    ]);

    expect(storeA.schema).not.toBe(storeB.schema);
    expect(storeA.schema).not.toBe(secrets.schema);

    await storeA.set("projects", {
      projectId: "p-a",
      kernelId: "k-1",
      title: "Project A",
      kind: "virtual",
      workspacePath: "/ws/a",
      updatedAtMs: 1000,
    });
    await secrets.putRecord({
      tenantId: "t1",
      kernelId: "k1",
      connectionId: "openai",
      kid: "kid-1",
      iv: new Uint8Array([1, 2]),
      authTag: new Uint8Array([3, 4]),
      ciphertext: new Uint8Array([5, 6]),
      updatedAtMs: 2000,
    });

    expect(await storeB.get("projects", "p-a")).toBeUndefined();

    const closedSchemaA = storeA.schema;
    await storeA.close();

    // Shared runtime and sibling schemas remain intact after closing storeA.
    expect(sharedDriver.client.closed).toBe(false);
    const schemaCheck = await sharedDriver.query<{ readonly nspname: string }>(
      "SELECT nspname FROM pg_namespace WHERE nspname = ANY($1)",
      [[closedSchemaA, storeB.schema, secrets.schema]],
    );
    expect(schemaCheck.rows.map((r) => r.nspname).sort()).toEqual([storeB.schema, secrets.schema].sort());

    await storeB.set("projects", {
      projectId: "p-b",
      kernelId: "k-1",
      title: "Project B",
      kind: "virtual",
      workspacePath: "/ws/b",
      updatedAtMs: 1001,
    });
    expect((await storeB.get("projects", "p-b"))?.title).toBe("Project B");
    expect((await secrets.getRecord("t1", "k1", "openai"))?.kid).toBe("kid-1");

    const closedSchemaB = storeB.schema;
    const closedSchemaSecrets = secrets.schema;
    await Promise.all([storeB.close(), secrets.close()]);

    const finalCheck = await sharedDriver.query<{ readonly nspname: string }>(
      "SELECT nspname FROM pg_namespace WHERE nspname = ANY($1)",
      [[closedSchemaB, closedSchemaSecrets]],
    );
    expect(finalCheck.rows).toEqual([]);
    expect(sharedDriver.client.closed).toBe(false);
  });

  it("skips REPLICA IDENTITY FULL as a no-op and runs vacuum() safely when idle after dirty writes", async () => {
    const driver = openPgliteDriver(":memory:");
    try {
      // Clean driver: vacuum() is a no-op unless forced.
      expect(await driver.vacuum()).toBe(false);
      expect(await driver.vacuum({ force: true })).toBe(true);

      await driver.query("CREATE TABLE hygiene_test (id text PRIMARY KEY, body text NOT NULL)");
      await driver.query('ALTER TABLE "hygiene_test" REPLICA IDENTITY FULL;');
      const replRes = await driver.query<{ readonly relreplident: string }>(
        `SELECT relreplident::text FROM pg_class WHERE relname = 'hygiene_test'`,
      );
      expect(replRes.rows[0]?.relreplident).toBe("d");

      await driver.query("INSERT INTO hygiene_test (id, body) VALUES ($1, $2)", ["k1", "v1"]);
      // Cannot vacuum while a transaction is active.
      const vacDuringTx = await driver.transaction(async (tx) => {
        await tx.query("UPDATE hygiene_test SET body = $1 WHERE id = $2", ["v2", "k1"]);
        return driver.vacuum();
      });
      expect(vacDuringTx).toBe(false);

      // Once idle with dirty writes, vacuum() executes and clears dirty state.
      expect(await driver.vacuum()).toBe(true);
      expect(await driver.vacuum()).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it("isolates multi-tenant composite PKs (team01:userA vs team01:userB) and cascades ui_slots on session delete in PGlite", async () => {
    const iso = await createIsolatedPgliteSchema(sharedMemoryDriver, "pglite_mt");
    const sharedStore = new PostgresKvStore(sharedMemoryDriver, { schema: iso.schema });
    const storeA = new PostgresKvStore(sharedMemoryDriver, { schema: iso.schema, kernelId: "team01:userA" });
    const storeB = new PostgresKvStore(sharedMemoryDriver, { schema: iso.schema, kernelId: "team01:userB" });
    try {
      await sharedStore.bootstrap();
      await storeA.set("projects", {
        projectId: "b12345",
        kernelId: "team01:userA",
        title: "PGlite A",
        kind: "virtual",
        workspacePath: "/ws/b12345",
        updatedAtMs: 1_000,
      });
      await storeB.set("projects", {
        projectId: "b12345",
        kernelId: "team01:userB",
        title: "PGlite B",
        kind: "virtual",
        workspacePath: "/ws/b12345",
        updatedAtMs: 1_001,
      });
      expect((await storeA.get("projects", "b12345"))?.title).toBe("PGlite A");
      expect((await storeB.get("projects", "b12345"))?.title).toBe("PGlite B");

      await sharedStore.batch((tx) => {
        for (const kernelId of ["team01:userA", "team01:userB"]) {
          tx.set("sessions", {
            sessionId: "sess-mt",
            kernelId,
            projectId: "b12345",
            createdAtMs: 100,
            lastActiveAtMs: 100,
          });
          tx.set("ui_slots", {
            id: "sess-mt:statusline_left:todo",
            kernelId,
            sessionId: "sess-mt",
            slotId: "statusline_left",
            ownerId: "todo",
            nodeJson: '{"type":"text","content":"ok"}',
            updatedAtMs: 101,
          });
        }
      });

      await storeA.delete("sessions", "sess-mt");
      expect(await storeA.count("ui_slots")).toBe(0);
      expect(await storeB.count("ui_slots")).toBe(1);

      // Direct SQL delete on sessions verifies PostgreSQL ON DELETE CASCADE FK on ui_slots.
      await sharedMemoryDriver.query(
        `DELETE FROM "${iso.schema}"."sessions" WHERE kernel_id = $1 AND session_id = $2`,
        ["team01:userB", "sess-mt"],
      );
      expect(await storeB.count("ui_slots")).toBe(0);
    } finally {
      await Promise.all([storeA.close(), storeB.close(), sharedStore.close()]);
      await iso.cleanup();
    }
  });

  it("maintains sessions.pending_approval_count and sessions.is_active via 0008 triggers across upserts and deletes", async () => {
    const iso = await createIsolatedPgliteSchema(sharedMemoryDriver, "pglite_0008_trg");
    const store = new PostgresKvStore(sharedMemoryDriver, { schema: iso.schema });
    try {
      await store.bootstrap();

      await store.set("sessions", {
        sessionId: "s-1",
        projectId: "p-1",
        running: false,
        createdAtMs: 100,
        lastActiveAtMs: 100,
      });
      expect(await store.get("sessions", "s-1")).toMatchObject({
        pendingApprovalCount: 0,
        isActive: false,
      });

      // Adding a pending approval increments pendingApprovalCount and flips isActive to true.
      await store.set("pending_approvals", {
        approvalId: "pa-1",
        sessionId: "s-1",
        turnId: "t-1",
        kind: "ask",
        object: "bash",
        summary: "run test",
        createdAtMs: 110,
      });
      expect(await store.get("sessions", "s-1")).toMatchObject({
        pendingApprovalCount: 1,
        isActive: true,
      });

      // Updating the session via PostgresKvStore does NOT clobber pendingApprovalCount or isActive.
      await store.set("sessions", {
        sessionId: "s-1",
        projectId: "p-1",
        title: "Renamed while waiting for approval",
        running: false,
        createdAtMs: 100,
        lastActiveAtMs: 120,
      });
      expect(await store.get("sessions", "s-1")).toMatchObject({
        title: "Renamed while waiting for approval",
        pendingApprovalCount: 1,
        isActive: true,
      });

      // Archiving flips isActive to false even while pendingApprovalCount > 0.
      await store.set("sessions", {
        sessionId: "s-1",
        projectId: "p-1",
        running: false,
        createdAtMs: 100,
        lastActiveAtMs: 130,
        archivedAtMs: 130,
      });
      expect(await store.get("sessions", "s-1")).toMatchObject({
        pendingApprovalCount: 1,
        isActive: false,
      });

      // Unarchiving + deleting the approval restores pendingApprovalCount=0 and isActive=false.
      await store.set("sessions", {
        sessionId: "s-1",
        projectId: "p-1",
        running: false,
        createdAtMs: 100,
        lastActiveAtMs: 140,
        archivedAtMs: null,
      });
      expect(await store.get("sessions", "s-1")).toMatchObject({
        pendingApprovalCount: 1,
        isActive: true,
      });

      await store.delete("pending_approvals", "pa-1");
      expect(await store.get("sessions", "s-1")).toMatchObject({
        pendingApprovalCount: 0,
        isActive: false,
      });
    } finally {
      await store.close();
      await iso.cleanup();
    }
  });
});
