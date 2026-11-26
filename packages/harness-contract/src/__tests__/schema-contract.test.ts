import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import {
  generateDrizzleJson,
  generateMigration,
  generateSQLiteDrizzleJson,
  generateSQLiteMigration,
} from "drizzle-kit/api";
import type { InferInsertModel, InferSelectModel } from "drizzle-orm";
import { getTableConfig as getPgTableConfig } from "drizzle-orm/pg-core";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";

import {
  activeSessionsLaneParamsSchema,
  bootstrapHarnessPostgresSql,
  childSessionsLaneParamsSchema,
  connectionsLaneParamsSchema,
  grantsLaneParamsSchema,
  HARNESS_POSTGRES_DDL,
  kernelMetaLaneParamsSchema,
  pendingApprovalsLaneParamsSchema,
  planeWireFrameSchema,
  presenceFrameSchema,
  projectsLaneParamsSchema,
  recentSessionsLaneParamsSchema,
  rowPairId,
  schemaSql,
  scmResourcesLaneParamsSchema,
  scopeNodesLaneParamsSchema,
  sessionNodesLaneParamsSchema,
  shapeDeltaFrameSchema,
  shapeSubscribeFrameSchema,
  shapeUnsubscribeFrameSchema,
  splitRowPairId,
  tables,
} from "../index.js";
import {
  ALL_PG_TABLES,
  ALL_SQLITE_TABLES,
  bootstrapHarnessSqliteSql,
  connectionsPgTable,
  connectionsTable,
  createHarnessPgTables,
  grantsPgTable,
  grantsTable,
  HARNESS_POSTGRES_VIEW_DDL,
  HARNESS_ROW_DEFAULTS,
  HARNESS_SQLITE_DDL,
  HARNESS_SQLITE_VIEW_DDL,
  HARNESS_TABLE_NAMES,
  HARNESS_VIEW_NAMES,
  harnessPgSchema,
  harnessPgViews,
  harnessSqliteSchema,
  harnessSqliteViews,
  kernelStatePgTable,
  kernelStateTable,
  pendingApprovalsPgTable,
  pendingApprovalsTable,
  pluginStateLogsPgTable,
  pluginStateLogsTable,
  projectsPgTable,
  projectsTable,
  scmResourcesPgTable,
  scmResourcesTable,
  scopeNodesPgTable,
  scopeNodesTable,
  sessionBlobsPgTable,
  sessionBlobsTable,
  sessionEffectsPgTable,
  sessionEffectsTable,
  sessionNodesPgTable,
  sessionNodesTable,
  sessionsPgTable,
  sessionsTable,
  sessionTurnsPgTable,
  sessionTurnsTable,
} from "../schema/index.js";

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

const _pgSqliteParity: [
  AssertExact<InferSelectModel<typeof kernelStatePgTable>, InferSelectModel<typeof kernelStateTable>>,
  AssertExact<InferInsertModel<typeof kernelStatePgTable>, InferInsertModel<typeof kernelStateTable>>,
  AssertExact<InferSelectModel<typeof projectsPgTable>, InferSelectModel<typeof projectsTable>>,
  AssertExact<InferInsertModel<typeof projectsPgTable>, InferInsertModel<typeof projectsTable>>,
  AssertExact<InferSelectModel<typeof connectionsPgTable>, InferSelectModel<typeof connectionsTable>>,
  AssertExact<InferInsertModel<typeof connectionsPgTable>, InferInsertModel<typeof connectionsTable>>,
  AssertExact<InferSelectModel<typeof scopeNodesPgTable>, InferSelectModel<typeof scopeNodesTable>>,
  AssertExact<InferInsertModel<typeof scopeNodesPgTable>, InferInsertModel<typeof scopeNodesTable>>,
  AssertExact<InferSelectModel<typeof sessionsPgTable>, InferSelectModel<typeof sessionsTable>>,
  AssertExact<InferInsertModel<typeof sessionsPgTable>, InferInsertModel<typeof sessionsTable>>,
  AssertExact<InferSelectModel<typeof pendingApprovalsPgTable>, InferSelectModel<typeof pendingApprovalsTable>>,
  AssertExact<InferInsertModel<typeof pendingApprovalsPgTable>, InferInsertModel<typeof pendingApprovalsTable>>,
  AssertExact<InferSelectModel<typeof grantsPgTable>, InferSelectModel<typeof grantsTable>>,
  AssertExact<InferInsertModel<typeof grantsPgTable>, InferInsertModel<typeof grantsTable>>,
  AssertExact<InferSelectModel<typeof sessionTurnsPgTable>, InferSelectModel<typeof sessionTurnsTable>>,
  AssertExact<InferInsertModel<typeof sessionTurnsPgTable>, InferInsertModel<typeof sessionTurnsTable>>,
  AssertExact<InferSelectModel<typeof sessionNodesPgTable>, InferSelectModel<typeof sessionNodesTable>>,
  AssertExact<InferInsertModel<typeof sessionNodesPgTable>, InferInsertModel<typeof sessionNodesTable>>,
  AssertExact<InferSelectModel<typeof sessionEffectsPgTable>, InferSelectModel<typeof sessionEffectsTable>>,
  AssertExact<InferInsertModel<typeof sessionEffectsPgTable>, InferInsertModel<typeof sessionEffectsTable>>,
  AssertExact<InferSelectModel<typeof sessionBlobsPgTable>, InferSelectModel<typeof sessionBlobsTable>>,
  AssertExact<InferInsertModel<typeof sessionBlobsPgTable>, InferInsertModel<typeof sessionBlobsTable>>,
  AssertExact<InferSelectModel<typeof scmResourcesPgTable>, InferSelectModel<typeof scmResourcesTable>>,
  AssertExact<InferInsertModel<typeof scmResourcesPgTable>, InferInsertModel<typeof scmResourcesTable>>,
  AssertExact<InferSelectModel<typeof pluginStateLogsPgTable>, InferSelectModel<typeof pluginStateLogsTable>>,
  AssertExact<InferInsertModel<typeof pluginStateLogsPgTable>, InferInsertModel<typeof pluginStateLogsTable>>,
] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
];
void _pgSqliteParity;

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("schema and wire contract", () => {
  describe("Drizzle table metadata vs SQLite & Postgres DDL", () => {
    const allTables = [
      kernelStateTable,
      projectsTable,
      connectionsTable,
      scopeNodesTable,
      sessionsTable,
      pendingApprovalsTable,
      grantsTable,
      sessionTurnsTable,
      sessionNodesTable,
      sessionEffectsTable,
      sessionBlobsTable,
      scmResourcesTable,
      pluginStateLogsTable,
    ];

    it("initializes SQLite cleanly with bootstrapHarnessSqliteSql and matches Drizzle table metadata", () => {
      const db = new DatabaseSync(":memory:");
      db.exec(bootstrapHarnessSqliteSql);

      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[];
      const actualTableNames = tableRows.map((r) => r.name);

      const drizzleConfigs = allTables.map((t) => getTableConfig(t));
      const expectedTableNames = drizzleConfigs.map((c) => c.name).sort();

      expect(actualTableNames).toEqual(expectedTableNames);

      for (const config of drizzleConfigs) {
        const columnsInfo = db.prepare(`PRAGMA table_info(${config.name})`).all() as {
          name: string;
          pk: number;
        }[];

        const actualColNames = columnsInfo.map((c) => c.name);
        const expectedColNames = config.columns.map((c) => c.name);
        expect(actualColNames, `Columns for ${config.name}`).toEqual(expectedColNames);

        const actualPkCols = columnsInfo
          .filter((c) => c.pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map((c) => c.name);

        const singlePkCols = config.columns.filter((c) => c.primary).map((c) => c.name);
        expect(singlePkCols, `Single-column PK for ${config.name}`).toHaveLength(1);
        expect(actualPkCols, `Primary key for ${config.name}`).toEqual(singlePkCols);

        const userIndexes = (
          db.prepare(`PRAGMA index_list(${config.name})`).all() as { name: string; origin: string }[]
        ).filter((idx) => idx.origin === "c");

        const actualIndexes = userIndexes
          .map((idx) => {
            const cols = db.prepare(`PRAGMA index_info(${idx.name})`).all() as { name: string; seqno: number }[];
            return {
              name: idx.name,
              columns: cols.sort((a, b) => a.seqno - b.seqno).map((c) => c.name),
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));

        const expectedIndexes = config.indexes
          .map((idx) => ({
            name: idx.config.name,
            columns: idx.config.columns.map((c) => ("name" in c ? c.name : String(c))),
          }))
          .sort((a, b) => a.name.localeCompare(b.name));

        expect(actualIndexes, `Indexes for ${config.name}`).toEqual(expectedIndexes);
      }
    });

    it("HARNESS_SQLITE_DDL and HARNESS_POSTGRES_DDL cover the exact same canonical table set", () => {
      expect(HARNESS_SQLITE_DDL.length).toBeGreaterThan(0);
      expect(HARNESS_POSTGRES_DDL.length).toBeGreaterThan(0);

      const expectedNames = allTables.map((t) => getTableConfig(t).name).sort();
      const pgCreatedTables = [...bootstrapHarnessPostgresSql.matchAll(/CREATE TABLE IF NOT EXISTS ([a-z_]+)/g)]
        .map((m) => m[1]!)
        .sort();
      expect(pgCreatedTables).toEqual(expectedNames);
      expect(schemaSql()).toBe(bootstrapHarnessPostgresSql);
      expect([...HARNESS_TABLE_NAMES].sort()).toEqual(expectedNames);
      for (const table of allTables) {
        const cfg = getTableConfig(table);
        const def = tables[cfg.name as keyof typeof tables];
        expect(def).toBeDefined();
        expect(def.sql).toBe(cfg.name);
        const pk = cfg.columns.find((col) => col.primary);
        expect(pk).toBeDefined();
        expect(def.keySql).toBe(pk!.name);
        expect(def.columns.map((col) => col.sql)).toEqual(
          cfg.columns.filter((col) => !col.primary).map((col) => col.name),
        );
      }
      for (const table of HARNESS_TABLE_NAMES) {
        expect(bootstrapHarnessPostgresSql).toContain(`ALTER TABLE ${table} REPLICA IDENTITY FULL;`);
      }

      const sqliteCfgs = ALL_SQLITE_TABLES.map((t) => getTableConfig(t));
      const pgCfgs = ALL_PG_TABLES.map((t) => getPgTableConfig(t));
      expect(pgCfgs.map((c) => c.name)).toEqual(sqliteCfgs.map((c) => c.name));
      for (let i = 0; i < sqliteCfgs.length; i++) {
        const sCfg = sqliteCfgs[i]!;
        const pCfg = pgCfgs[i]!;
        expect(pCfg.columns.map((c) => c.name)).toEqual(sCfg.columns.map((c) => c.name));
        expect(pCfg.columns.map((c) => c.notNull)).toEqual(sCfg.columns.map((c) => c.notNull));
        expect(pCfg.columns.filter((c) => c.primary).map((c) => c.name)).toEqual(
          sCfg.columns.filter((c) => c.primary).map((c) => c.name),
        );
        expect(pCfg.indexes.map((idx) => idx.config.name)).toEqual(sCfg.indexes.map((idx) => idx.config.name));
      }

      const tenantPg = createHarnessPgTables("tenant_alpha");
      expect(getPgTableConfig(tenantPg.sessions).schema).toBe("tenant_alpha");
      expect(HARNESS_ROW_DEFAULTS.kernel_state.id).toBe("local");
      expect(HARNESS_ROW_DEFAULTS.session_effects.phase).toBe("committed");

      const projectsSqliteIdx = sqliteCfgs
        .find((c) => c.name === "projects")!
        .indexes.find((idx) => idx.config.name === "idx_projects_kernel_workspace");
      const projectsPgIdx = pgCfgs
        .find((c) => c.name === "projects")!
        .indexes.find((idx) => idx.config.name === "idx_projects_kernel_workspace");
      expect(projectsSqliteIdx?.config.unique).toBe(true);
      expect(projectsPgIdx?.config.unique).toBe(true);

      expect(HARNESS_SQLITE_VIEW_DDL).toHaveLength(HARNESS_VIEW_NAMES.length);
      expect(HARNESS_POSTGRES_VIEW_DDL).toHaveLength(HARNESS_VIEW_NAMES.length);
      for (const view of HARNESS_VIEW_NAMES) {
        expect(bootstrapHarnessSqliteSql).toContain(`CREATE VIEW IF NOT EXISTS ${view}`);
        expect(bootstrapHarnessPostgresSql).toContain(`CREATE OR REPLACE VIEW ${view}`);
      }
    });

    it("keeps drizzle-kit SQLite & Postgres migrations in sync with canonical Drizzle tables and views", async () => {
      const sqliteSnapshot = JSON.parse(
        readFileSync(join(packageRoot, "drizzle/sqlite/meta/0002_snapshot.json"), "utf8"),
      ) as Parameters<typeof generateSQLiteMigration>[0];
      const currentSqlite = await generateSQLiteDrizzleJson({ ...harnessSqliteSchema, ...harnessSqliteViews });
      const pendingSqlite = await generateSQLiteMigration(sqliteSnapshot, currentSqlite);
      expect(pendingSqlite).toEqual([]);

      const sqliteMig2 = readFileSync(join(packageRoot, "drizzle/sqlite/0002_cqrs_rpc_v2.sql"), "utf8");
      expect(sqliteMig2).toContain("connections");
      expect(sqliteMig2).toContain("pending_approvals");
      expect(sqliteMig2).toContain("grants");
      for (const view of HARNESS_VIEW_NAMES) {
        expect(sqliteMig2).toContain(view);
      }

      const pgSnapshot = JSON.parse(
        readFileSync(join(packageRoot, "drizzle/pg/meta/0003_snapshot.json"), "utf8"),
      ) as Parameters<typeof generateMigration>[0];
      const currentPg = generateDrizzleJson({ ...harnessPgSchema, ...harnessPgViews });
      const pendingPg = await generateMigration(pgSnapshot, currentPg);
      expect(pendingPg).toEqual([]);

      const pgMig3 = readFileSync(join(packageRoot, "drizzle/pg/0003_cqrs_rpc_v2.sql"), "utf8");
      for (const table of ["connections", "pending_approvals", "grants"]) {
        expect(pgMig3).toContain(`ALTER TABLE "${table}" REPLICA IDENTITY FULL;`);
      }
      for (const view of HARNESS_VIEW_NAMES) {
        expect(pgMig3).toContain(view);
      }
    });

    it("applies sequential SQLite migrations 0000 -> 0001 -> 0002 without errors", () => {
      const db = new DatabaseSync(":memory:");
      const runSql = (file: string) => {
        const raw = readFileSync(join(packageRoot, "drizzle/sqlite", file), "utf8");
        for (const stmt of raw.split("--> statement-breakpoint")) {
          const trimmed = stmt.trim();
          if (trimmed !== "") db.exec(trimmed);
        }
      };
      runSql("0000_initial.sql");
      runSql("0001_projects_unique_and_views.sql");
      runSql("0002_cqrs_rpc_v2.sql");
      const names = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as { name: string }[]
      ).map((r) => r.name);
      expect(names).toEqual([...HARNESS_TABLE_NAMES].sort());
    });

    it("encodes and decodes NUL-free composite keys via rowPairId / splitRowPairId", () => {
      const id = rowPairId("sess-1", "node-abc");
      expect(id.includes("\0")).toBe(false);
      expect(splitRowPairId(id)).toEqual(["sess-1", "node-abc"]);
      expect(() => rowPairId("bad\0id", "node")).toThrow(/NUL/);
    });
  });

  describe("Update Lane live shapes and unified wire frames", () => {
    it("parses valid lane parameters for all 11 update lanes", () => {
      expect(kernelMetaLaneParamsSchema.parse({})).toEqual({});
      expect(projectsLaneParamsSchema.parse({ kernelId: "tenant-a" })).toEqual({ kernelId: "tenant-a" });
      expect(connectionsLaneParamsSchema.parse({})).toEqual({});
      expect(scopeNodesLaneParamsSchema.parse({ kernelId: "tenant-a", scopeId: "kernel" })).toEqual({
        kernelId: "tenant-a",
        scopeId: "kernel",
      });
      expect(sessionNodesLaneParamsSchema.parse({ kernelId: "tenant-a", sessionId: "sess-1" })).toEqual({
        kernelId: "tenant-a",
        sessionId: "sess-1",
      });
      expect(
        activeSessionsLaneParamsSchema.parse({ kernelId: "tenant-a", projectId: "proj-1", workspacePath: "/test/ws" }),
      ).toEqual({
        kernelId: "tenant-a",
        projectId: "proj-1",
        workspacePath: "/test/ws",
      });
      expect(
        recentSessionsLaneParamsSchema.parse({
          kernelId: "tenant-a",
          projectId: "proj-1",
          limit: 25,
          workspacePath: "/ws",
          beforeMs: 5000,
        }),
      ).toEqual({
        kernelId: "tenant-a",
        projectId: "proj-1",
        limit: 25,
        workspacePath: "/ws",
        beforeMs: 5000,
      });
      expect(childSessionsLaneParamsSchema.parse({ kernelId: "tenant-a", parentSessionId: "parent-123" })).toEqual({
        kernelId: "tenant-a",
        parentSessionId: "parent-123",
      });
      expect(pendingApprovalsLaneParamsSchema.parse({ kernelId: "tenant-a", sessionId: "sess-456" })).toEqual({
        kernelId: "tenant-a",
        sessionId: "sess-456",
      });
      expect(grantsLaneParamsSchema.parse({ kind: "ack", scope: "project", scopeKey: "/p" })).toEqual({
        kind: "ack",
        scope: "project",
        scopeKey: "/p",
      });
      expect(scmResourcesLaneParamsSchema.parse({ scope: "project", scopeId: "proj-1", kind: "skill" })).toEqual({
        scope: "project",
        scopeId: "proj-1",
        kind: "skill",
      });
    });

    it("rejects invalid lane parameters", () => {
      expect(kernelMetaLaneParamsSchema.safeParse({ unexpected: 1 }).success).toBe(false);
      expect(scopeNodesLaneParamsSchema.safeParse({}).success).toBe(false);
      expect(sessionNodesLaneParamsSchema.safeParse({ sessionId: "  " }).success).toBe(false);
      expect(recentSessionsLaneParamsSchema.safeParse({ limit: 0 }).success).toBe(false);
      expect(recentSessionsLaneParamsSchema.safeParse({}).success).toBe(false);
      expect(childSessionsLaneParamsSchema.safeParse({}).success).toBe(false);
    });

    it("parses shape, presence, and keepalive frames", () => {
      const subscribeFrame = shapeSubscribeFrameSchema.parse({
        kind: "shape/subscribe",
        subscriptionId: "sub-1",
        lane: "pending_approvals",
        params: { sessionId: "sess-1" },
        offset: 12,
      });
      expect(subscribeFrame).toMatchObject({
        kind: "shape/subscribe",
        lane: "pending_approvals",
      });

      expect(
        shapeUnsubscribeFrameSchema.parse({
          kind: "shape/unsubscribe",
          subscriptionId: "sub-1",
        }),
      ).toEqual({
        kind: "shape/unsubscribe",
        subscriptionId: "sub-1",
      });

      expect(
        shapeDeltaFrameSchema.parse({
          kind: "shape/delta",
          subscriptionId: "sub-1",
          offset: 13,
          upserts: [{ id: '["s1","n1"]', nodeId: "n1" }],
          deletes: ['["s1","n0"]'],
          reset: false,
        }),
      ).toMatchObject({ kind: "shape/delta", subscriptionId: "sub-1" });

      expect(
        presenceFrameSchema.parse({
          kind: "presence/update",
          room: "session:s1",
          entries: [[1, { occupied: true }, 2]],
        }),
      ).toEqual({
        kind: "presence/update",
        room: "session:s1",
        entries: [[1, { occupied: true }, 2]],
      });

      expect(planeWireFrameSchema.parse({ kind: "ping", ts: 123 })).toEqual({ kind: "ping", ts: 123 });
      expect(planeWireFrameSchema.parse({ kind: "pong", ts: 123 })).toEqual({ kind: "pong", ts: 123 });
    });
  });
});
