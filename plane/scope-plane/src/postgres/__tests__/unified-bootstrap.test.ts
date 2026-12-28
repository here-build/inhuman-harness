import { createHash } from "node:crypto";

import { describe, expect, it, onTestFinished } from "vitest";

import {
  bootstrapHarnessPostgres,
  PostgresBlobBucket,
  PostgresHarnessPluginStorage,
  PostgresKvStore,
  PostgresSecretsBackend,
  type PgDriverPort,
  type PgExecutor,
} from "../index.js";
import { createIsolatedPgliteSchema, getSharedPgliteDriver } from "../pglite-driver.js";

const DDL_SQL_RE = /^\s*(?:CREATE|ALTER|DROP|TRUNCATE)\b/i;

function forbidDdlDriver(inner: PgDriverPort): PgDriverPort {
  const guardSql = (sqlText: string): void => {
    if (DDL_SQL_RE.test(sqlText)) {
      throw new Error(`Runtime DDL forbidden under HARNESS_AUTO_MIGRATE=0: ${sqlText.slice(0, 80)}`);
    }
  };
  return {
    query(text, values) {
      guardSql(text);
      return inner.query(text, values);
    },
    transaction(fn) {
      return inner.transaction(async (rawTx) => {
        const guardedTx: PgExecutor = {
          query(text, values) {
            guardSql(text);
            return rawTx.query(text, values);
          },
        };
        return fn(guardedTx);
      });
    },
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("unified Postgres bootstrap and zero-DDL runtime", () => {
  it("migrates KV, secrets, blobs, and plugin storage atomically in custom schemas and executes runtime I/O with DDL blocked", async () => {
    const shared = getSharedPgliteDriver();
    const harnessIso = await createIsolatedPgliteSchema(shared, "mig_harness");
    const vaultIso = await createIsolatedPgliteSchema(shared, "mig_vault");
    onTestFinished(async () => {
      await vaultIso.cleanup();
      await harnessIso.cleanup();
    });

    await bootstrapHarnessPostgres({
      driver: shared,
      schema: harnessIso.schema,
      secretsSchema: vaultIso.schema,
    });

    const listTables = async (schema: string): Promise<string[]> => {
      const res = await shared.query<{ readonly tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename ASC`,
        [schema],
      );
      return res.rows.map((r) => r.tablename);
    };
    const listViews = async (schema: string): Promise<string[]> => {
      const res = await shared.query<{ readonly viewname: string }>(
        `SELECT viewname FROM pg_views WHERE schemaname = $1 ORDER BY viewname ASC`,
        [schema],
      );
      return res.rows.map((r) => r.viewname);
    };
    const countRows = async (qualifiedTable: string): Promise<number> => {
      const res = await shared.query<{ readonly cnt: string | number }>(
        `SELECT COUNT(*) AS cnt FROM ${qualifiedTable}`,
      );
      return Number(res.rows[0]?.cnt ?? 0);
    };

    const tablesAfterFirst = await listTables(harnessIso.schema);
    const viewsAfterFirst = await listViews(harnessIso.schema);
    const vaultTablesAfterFirst = await listTables(vaultIso.schema);
    const publicLeaks = (await listTables("public")).filter(
      (name) => name.startsWith("harness_") || name.startsWith("memory_") || name.startsWith("plugin_"),
    );
    const drizzleCountFirst = await countRows(`"${harnessIso.schema}"."__drizzle_migrations"`);
    const secretsMigCountFirst = await countRows(`"${vaultIso.schema}"."__harness_secrets_migrations"`);

    // Phase 2: idempotent second run produces zero extra migration history rows.
    await bootstrapHarnessPostgres({
      driver: shared,
      schema: harnessIso.schema,
      secretsSchema: vaultIso.schema,
    });
    const drizzleCountSecond = await countRows(`"${harnessIso.schema}"."__drizzle_migrations"`);
    const secretsMigCountSecond = await countRows(`"${vaultIso.schema}"."__harness_secrets_migrations"`);

    // Phase 3: unprivileged runtime execution with all DDL hard-blocked.
    const runtimeDriver = forbidDdlDriver(shared);
    const kv = new PostgresKvStore(runtimeDriver, { schema: harnessIso.schema, kernelId: "tenant-a:u1" });
    const secrets = new PostgresSecretsBackend(runtimeDriver, { schema: vaultIso.schema });
    const blobs = new PostgresBlobBucket(runtimeDriver, { schema: harnessIso.schema, tenantId: "tenant-a" });
    const storage = new PostgresHarnessPluginStorage(runtimeDriver, {
      schema: harnessIso.schema,
      tenantId: "tenant-a",
      kernelId: "tenant-a:u1",
      workspaceId: "ws-alpha",
      sessionId: "sess-1",
      pluginId: "offload-tingle",
    });

    await kv.set("kernel_state", {
      id: "singleton",
      kernelId: "tenant-a:u1",
      updatedAtMs: 1_700_000_000_000,
    });
    const kvRow = await kv.get("kernel_state", "singleton");

    await secrets.putRecord({
      tenantId: "tenant-a",
      kernelId: "tenant-a:u1",
      connectionId: "conn-1",
      kid: "k1",
      iv: new Uint8Array([1, 2, 3]),
      authTag: new Uint8Array([4, 5, 6]),
      ciphertext: new Uint8Array([7, 8, 9]),
      updatedAtMs: 1_700_000_000_001,
    });
    const secretRow = await secrets.getRecord("tenant-a", "tenant-a:u1", "conn-1");

    const pdfBytes = new TextEncoder().encode("%PDF-1.7 hermetic payload");
    const blobRef = await blobs.put(pdfBytes, "application/pdf");
    const blobKey = `sha256/${blobRef.sha256}`;
    const blobHead = await blobs.head(blobKey);
    const blobLoaded = await blobs.get(blobKey);

    await storage.writeScoped("session", "draft", { step: 2 });
    await storage.writeScoped("project", "stack", ["postgres", "electric", "s3"]);
    await storage.writeScoped("global", "theme", "dark");

    const sliceRef = {
      sessionId: "sess-1",
      turnId: "t-1",
      completionId: "comp-1",
      entityId: "ent-1",
      field: "response" as const,
      start: 0,
      end: 63,
    };
    const commitRes = await storage.commitMemory({
      requestId: "req-1",
      inputDigest: "dig-1",
      contributionRevision: "rev-1",
      episode: {
        workspaceId: "ws-alpha",
        sourceDigest: "ep-dig-1",
        slices: [
          {
            ref: sliceRef,
            text: "We chose PostgresBlobBucket as the default server blob backend.",
            digest: "slice-dig-1",
          },
        ],
      },
      notes: [
        {
          slug: "default-blob-backend",
          kind: "decision",
          priority: "high",
          summary: "PostgresBlobBucket is the default server blob backend when S3 is unset.",
          body: "Stores content-addressed blobs in harness_blobs partitioned by tenant_id.",
          confidence: 0.95,
          anchors: [{ path: "plane/scope-plane-postgres/src/postgres-blob-bucket.ts" }],
          citations: [sliceRef],
          tags: ["storage", "blobs"],
        },
      ],
    });
    const recallRes = await storage.findMemory({ query: "PostgresBlobBucket default blob", limit: 5 });

    await kv.close();
    await secrets.close();

    expect({
      tablesAfterFirst,
      viewsAfterFirst,
      vaultTablesAfterFirst,
      publicLeaks,
      idempotentMigrations: {
        drizzleSame: drizzleCountFirst === drizzleCountSecond && drizzleCountFirst >= 8,
        secretsSame: secretsMigCountFirst === secretsMigCountSecond && secretsMigCountFirst === 1,
      },
      runtimeWithoutDdl: {
        kvKernelId: kvRow?.kernelId,
        secretKid: secretRow?.kid,
        blob: {
          shaMatches: blobRef.sha256 === sha256Hex(pdfBytes),
          head: blobHead,
          text: blobLoaded === null ? null : new TextDecoder().decode(blobLoaded),
        },
        scopedKv: {
          session: await storage.readScoped("session", "draft"),
          project: await storage.readScoped("project", "stack"),
          global: await storage.readScoped("global", "theme"),
        },
        memory: {
          commitKind: commitRes.kind,
          hitSlugs: recallRes.items.map((item) => item.slug),
        },
      },
    }).toEqual({
      tablesAfterFirst: [
        "__drizzle_migrations",
        "connections",
        "grants",
        "harness_blobs",
        "kernel_state",
        "memory_commits",
        "memory_episodes",
        "memory_note_embeddings",
        "memory_note_links",
        "memory_notes",
        "pending_approvals",
        "plugin_kv_entries",
        "plugin_state_logs",
        "projects",
        "scm_resources",
        "scope_nodes",
        "session_blobs",
        "session_effects",
        "session_nodes",
        "session_turns",
        "sessions",
        "ui_slots",
      ],
      viewsAfterFirst: ["active_sessions_view", "project_summary_view"],
      vaultTablesAfterFirst: ["__harness_secrets_migrations", "harness_connection_secrets"],
      publicLeaks: [],
      idempotentMigrations: {
        drizzleSame: true,
        secretsSame: true,
      },
      runtimeWithoutDdl: {
        kvKernelId: "tenant-a:u1",
        secretKid: "k1",
        blob: {
          shaMatches: true,
          head: { bytes: pdfBytes.byteLength, mime: "application/pdf" },
          text: "%PDF-1.7 hermetic payload",
        },
        scopedKv: {
          session: { step: 2 },
          project: ["postgres", "electric", "s3"],
          global: "dark",
        },
        memory: {
          commitKind: "retained",
          hitSlugs: ["default-blob-backend"],
        },
      },
    });
  });
});
