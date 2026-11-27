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
  it("keeps SQLite & Postgres Drizzle metadata, DDL, REPLICA IDENTITY FULL, views, and rowPairId in parity", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(bootstrapHarnessSqliteSql);
    const actualTableNames = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((r) => r.name);

    const sqliteCfgs = ALL_SQLITE_TABLES.map((t) => getTableConfig(t));
    const pgCfgs = ALL_PG_TABLES.map((t) => getPgTableConfig(t));
    const expectedTableNames = sqliteCfgs.map((c) => c.name).toSorted();
    const pgCreatedTables = [...bootstrapHarnessPostgresSql.matchAll(/CREATE TABLE IF NOT EXISTS ([a-z_]+)/g)]
      .map((m) => m[1]!)
      .toSorted();

    const misses: string[] = [];
    for (let i = 0; i < sqliteCfgs.length; i += 1) {
      const sCfg = sqliteCfgs[i]!;
      const pCfg = pgCfgs[i]!;
      const columnsInfo = db.prepare(`PRAGMA table_info(${sCfg.name})`).all() as { name: string; pk: number }[];
      const actualColNames = columnsInfo.map((c) => c.name);
      const expectedColNames = sCfg.columns.map((c) => c.name);
      if (JSON.stringify(actualColNames) !== JSON.stringify(expectedColNames)) {
        misses.push(`sqlite cols ${sCfg.name}`);
      }
      const actualPkCols = columnsInfo
        .filter((c) => c.pk > 0)
        .toSorted((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      const singlePkCols = sCfg.columns.filter((c) => c.primary).map((c) => c.name);
      if (singlePkCols.length !== 1 || JSON.stringify(actualPkCols) !== JSON.stringify(singlePkCols)) {
        misses.push(`sqlite pk ${sCfg.name}`);
      }
      const userIndexes = (
        db.prepare(`PRAGMA index_list(${sCfg.name})`).all() as { name: string; origin: string }[]
      ).filter((idx) => idx.origin === "c");
      const actualIndexes = userIndexes
        .map((idx) => ({
          name: idx.name,
          columns: (db.prepare(`PRAGMA index_info(${idx.name})`).all() as { name: string; seqno: number }[])
            .toSorted((a, b) => a.seqno - b.seqno)
            .map((c) => c.name),
        }))
        .toSorted((a, b) => a.name.localeCompare(b.name));
      const expectedIndexes = sCfg.indexes
        .map((idx) => ({
          name: idx.config.name,
          columns: idx.config.columns.map((c) => ("name" in c ? c.name : String(c))),
        }))
        .toSorted((a, b) => a.name.localeCompare(b.name));
      if (JSON.stringify(actualIndexes) !== JSON.stringify(expectedIndexes)) {
        misses.push(`sqlite indexes ${sCfg.name}`);
      }

      const def = tables[sCfg.name as keyof typeof tables];
      if (
        def === undefined ||
        def.sql !== sCfg.name ||
        def.keySql !== singlePkCols[0] ||
        JSON.stringify(def.columns.map((col) => col.sql)) !==
          JSON.stringify(sCfg.columns.filter((col) => !col.primary).map((col) => col.name))
      ) {
        misses.push(`tables metadata ${sCfg.name}`);
      }
      if (!bootstrapHarnessPostgresSql.includes(`ALTER TABLE ${sCfg.name} REPLICA IDENTITY FULL;`)) {
        misses.push(`pg replica identity ${sCfg.name}`);
      }
      if (
        pCfg.name !== sCfg.name ||
        JSON.stringify(pCfg.columns.map((c) => c.name)) !== JSON.stringify(expectedColNames) ||
        JSON.stringify(pCfg.columns.map((c) => c.notNull)) !== JSON.stringify(sCfg.columns.map((c) => c.notNull)) ||
        JSON.stringify(pCfg.columns.filter((c) => c.primary).map((c) => c.name)) !== JSON.stringify(singlePkCols) ||
        JSON.stringify(pCfg.indexes.map((idx) => idx.config.name)) !==
          JSON.stringify(sCfg.indexes.map((idx) => idx.config.name))
      ) {
        misses.push(`pg/sqlite drift ${sCfg.name}`);
      }
    }

    for (const view of HARNESS_VIEW_NAMES) {
      if (!bootstrapHarnessSqliteSql.includes(`CREATE VIEW IF NOT EXISTS ${view}`)) misses.push(`sqlite view ${view}`);
      if (!bootstrapHarnessPostgresSql.includes(`CREATE OR REPLACE VIEW ${view}`)) misses.push(`pg view ${view}`);
    }

    const pairId = rowPairId("sess-1", "node-abc");
    expect(() => rowPairId("bad\0id", "node")).toThrow(/NUL/);
    expect({
      ddlNonEmpty: HARNESS_SQLITE_DDL.length > 0 && HARNESS_POSTGRES_DDL.length > 0,
      sqliteTablesMatch: JSON.stringify(actualTableNames) === JSON.stringify(expectedTableNames),
      pgTablesMatch: JSON.stringify(pgCreatedTables) === JSON.stringify(expectedTableNames),
      canonicalNamesMatch: JSON.stringify([...HARNESS_TABLE_NAMES].toSorted()) === JSON.stringify(expectedTableNames),
      schemaSqlMatches: schemaSql() === bootstrapHarnessPostgresSql,
      viewDdlCounts: [HARNESS_SQLITE_VIEW_DDL.length, HARNESS_POSTGRES_VIEW_DDL.length],
      tenantPgSchema: getPgTableConfig(createHarnessPgTables("tenant_alpha").sessions).schema,
      defaults: [HARNESS_ROW_DEFAULTS.kernel_state.id, HARNESS_ROW_DEFAULTS.session_effects.phase],
      uniqueWorkspaceIdx: [
        sqliteCfgs
          .find((c) => c.name === "projects")
          ?.indexes.find((idx) => idx.config.name === "idx_projects_kernel_workspace")?.config.unique,
        pgCfgs
          .find((c) => c.name === "projects")
          ?.indexes.find((idx) => idx.config.name === "idx_projects_kernel_workspace")?.config.unique,
      ],
      pair: { hasNul: pairId.includes("\0"), split: splitRowPairId(pairId) },
      misses,
    }).toEqual({
      ddlNonEmpty: true,
      sqliteTablesMatch: true,
      pgTablesMatch: true,
      canonicalNamesMatch: true,
      schemaSqlMatches: true,
      viewDdlCounts: [HARNESS_VIEW_NAMES.length, HARNESS_VIEW_NAMES.length],
      tenantPgSchema: "tenant_alpha",
      defaults: ["local", "committed"],
      uniqueWorkspaceIdx: [true, true],
      pair: { hasNul: false, split: ["sess-1", "node-abc"] },
      misses: [],
    });
  });

  it("keeps drizzle-kit SQLite & Postgres migrations in sync with Drizzle tables/views and applies sequential SQLite upgrades", async () => {
    const sqliteSnapshot = JSON.parse(
      readFileSync(join(packageRoot, "drizzle/sqlite/meta/0002_snapshot.json"), "utf8"),
    ) as Parameters<typeof generateSQLiteMigration>[0];
    const pendingSqlite = await generateSQLiteMigration(
      sqliteSnapshot,
      await generateSQLiteDrizzleJson({ ...harnessSqliteSchema, ...harnessSqliteViews }),
    );
    const sqliteMig2 = readFileSync(join(packageRoot, "drizzle/sqlite/0002_cqrs_rpc_v2.sql"), "utf8");

    const pgSnapshot = JSON.parse(
      readFileSync(join(packageRoot, "drizzle/pg/meta/0003_snapshot.json"), "utf8"),
    ) as Parameters<typeof generateMigration>[0];
    const pendingPg = await generateMigration(
      pgSnapshot,
      generateDrizzleJson({ ...harnessPgSchema, ...harnessPgViews }),
    );
    const pgMig3 = readFileSync(join(packageRoot, "drizzle/pg/0003_cqrs_rpc_v2.sql"), "utf8");

    const db = new DatabaseSync(":memory:");
    for (const file of ["0000_initial.sql", "0001_projects_unique_and_views.sql", "0002_cqrs_rpc_v2.sql"]) {
      const raw = readFileSync(join(packageRoot, "drizzle/sqlite", file), "utf8");
      for (const stmt of raw.split("--> statement-breakpoint")) {
        const trimmed = stmt.trim();
        if (trimmed !== "") db.exec(trimmed);
      }
    }
    const migratedSqliteTables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((r) => r.name);

    expect({
      pendingSqlite,
      pendingPg,
      sqliteMig2CoversTablesAndViews: ["connections", "pending_approvals", "grants", ...HARNESS_VIEW_NAMES].every(
        (token) => sqliteMig2.includes(token),
      ),
      pgMig3CoversReplicaAndViews:
        ["connections", "pending_approvals", "grants"].every((table) =>
          pgMig3.includes(`ALTER TABLE "${table}" REPLICA IDENTITY FULL;`),
        ) && HARNESS_VIEW_NAMES.every((view) => pgMig3.includes(view)),
      migratedSqliteTables,
    }).toEqual({
      pendingSqlite: [],
      pendingPg: [],
      sqliteMig2CoversTablesAndViews: true,
      pgMig3CoversReplicaAndViews: true,
      migratedSqliteTables: [...HARNESS_TABLE_NAMES].toSorted(),
    });
  });

  it("validates all 11 lane parameter schemas, rejects invalid inputs, and parses shape/presence/keepalive frames", () => {
    expect({
      validParams: {
        kernelMeta: kernelMetaLaneParamsSchema.parse({}),
        projects: projectsLaneParamsSchema.parse({ kernelId: "tenant-a" }),
        connections: connectionsLaneParamsSchema.parse({}),
        scopeNodes: scopeNodesLaneParamsSchema.parse({ kernelId: "tenant-a", scopeId: "kernel" }),
        sessionNodes: sessionNodesLaneParamsSchema.parse({ kernelId: "tenant-a", sessionId: "sess-1" }),
        activeSessions: activeSessionsLaneParamsSchema.parse({
          kernelId: "tenant-a",
          projectId: "proj-1",
          workspacePath: "/test/ws",
        }),
        recentSessions: recentSessionsLaneParamsSchema.parse({
          kernelId: "tenant-a",
          projectId: "proj-1",
          limit: 25,
          workspacePath: "/ws",
          beforeMs: 5000,
        }),
        childSessions: childSessionsLaneParamsSchema.parse({ kernelId: "tenant-a", parentSessionId: "parent-123" }),
        pendingApprovals: pendingApprovalsLaneParamsSchema.parse({ kernelId: "tenant-a", sessionId: "sess-456" }),
        grants: grantsLaneParamsSchema.parse({ kind: "ack", scope: "project", scopeKey: "/p" }),
        scmResources: scmResourcesLaneParamsSchema.parse({ scope: "project", scopeId: "proj-1", kind: "skill" }),
      },
      invalidParamsAccepted: [
        kernelMetaLaneParamsSchema.safeParse({ unexpected: 1 }).success,
        scopeNodesLaneParamsSchema.safeParse({}).success,
        sessionNodesLaneParamsSchema.safeParse({ sessionId: "  " }).success,
        recentSessionsLaneParamsSchema.safeParse({ limit: 0 }).success,
        recentSessionsLaneParamsSchema.safeParse({}).success,
        childSessionsLaneParamsSchema.safeParse({}).success,
      ],
      frames: {
        subscribe: shapeSubscribeFrameSchema.parse({
          kind: "shape/subscribe",
          subscriptionId: "sub-1",
          lane: "pending_approvals",
          params: { sessionId: "sess-1" },
          offset: 12,
        }),
        unsubscribe: shapeUnsubscribeFrameSchema.parse({ kind: "shape/unsubscribe", subscriptionId: "sub-1" }),
        delta: shapeDeltaFrameSchema.parse({
          kind: "shape/delta",
          subscriptionId: "sub-1",
          offset: 13,
          upserts: [{ id: '["s1","n1"]', nodeId: "n1" }],
          deletes: ['["s1","n0"]'],
          reset: false,
        }),
        presence: presenceFrameSchema.parse({
          kind: "presence/update",
          room: "session:s1",
          entries: [[1, { occupied: true }, 2]],
        }),
        ping: planeWireFrameSchema.parse({ kind: "ping", ts: 123 }),
        pong: planeWireFrameSchema.parse({ kind: "pong", ts: 123 }),
      },
    }).toEqual({
      validParams: {
        kernelMeta: {},
        projects: { kernelId: "tenant-a" },
        connections: {},
        scopeNodes: { kernelId: "tenant-a", scopeId: "kernel" },
        sessionNodes: { kernelId: "tenant-a", sessionId: "sess-1" },
        activeSessions: { kernelId: "tenant-a", projectId: "proj-1", workspacePath: "/test/ws" },
        recentSessions: { kernelId: "tenant-a", projectId: "proj-1", limit: 25, workspacePath: "/ws", beforeMs: 5000 },
        childSessions: { kernelId: "tenant-a", parentSessionId: "parent-123" },
        pendingApprovals: { kernelId: "tenant-a", sessionId: "sess-456" },
        grants: { kind: "ack", scope: "project", scopeKey: "/p" },
        scmResources: { scope: "project", scopeId: "proj-1", kind: "skill" },
      },
      invalidParamsAccepted: [false, false, false, false, false, false],
      frames: {
        subscribe: {
          kind: "shape/subscribe",
          subscriptionId: "sub-1",
          lane: "pending_approvals",
          params: { sessionId: "sess-1" },
          offset: 12,
        },
        unsubscribe: { kind: "shape/unsubscribe", subscriptionId: "sub-1" },
        delta: {
          kind: "shape/delta",
          subscriptionId: "sub-1",
          offset: 13,
          upserts: [{ id: '["s1","n1"]', nodeId: "n1" }],
          deletes: ['["s1","n0"]'],
          reset: false,
        },
        presence: { kind: "presence/update", room: "session:s1", entries: [[1, { occupied: true }, 2]] },
        ping: { kind: "ping", ts: 123 },
        pong: { kind: "pong", ts: 123 },
      },
    });
  });
});
