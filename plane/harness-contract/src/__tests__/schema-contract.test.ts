import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  SlotId as CoreSlotId,
  UiActionTarget as CoreUiActionTarget,
  UiNode as CoreUiNode,
  UiStatus as CoreUiStatus,
  UiTone as CoreUiTone,
} from "@inhuman.tools/harness-core";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { getTableConfig as getPgTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  activeSessionsLaneParamsSchema,
  bootstrapHarnessPostgresSql,
  childSessionsLaneParamsSchema,
  connectionsLaneParamsSchema,
  grantsLaneParamsSchema,
  HARNESS_POSTGRES_DDL,
  kernelMetaLaneParamsSchema,
  kernelProjectionSchema,
  parseKernelProjection,
  pendingApprovalsLaneParamsSchema,
  planeWireFrameSchema,
  presenceFrameSchema,
  projectsLaneParamsSchema,
  recentSessionsLaneParamsSchema,
  rowPairId,
  schemaSql,
  scmResourcesLaneParamsSchema,
  scopeNodesLaneParamsSchema,
  semanticTapeItemSchema,
  sessionHeadViewRowId,
  sessionHeadViewRowSchema,
  sessionNodesLaneParamsSchema,
  sessionTurnViewRowId,
  sessionTurnViewRowSchema,
  sessionViewLaneParamsSchema,
  sessionViewRowSchema,
  sessionViewSubscribeFrameSchema,
  shapeDeltaFrameSchema,
  shapeSubscribeFrameSchema,
  shapeUnsubscribeFrameSchema,
  SLOT_IDS,
  slotIdSchema,
  splitRowPairId,
  tables,
  uiActionTargetSchema,
  uiNodeSchema,
  uiSlotRowSchema,
  uiSlotsLaneParamsSchema,
  uiStatusSchema,
  uiToneSchema,
  type SlotId,
  type UiActionTarget,
  type UiNode,
  type UiSlotRow,
  type UiStatus,
  type UiTone,
} from "../index.js";
import {
  ALL_PG_TABLES,
  createHarnessPgTables,
  HARNESS_POSTGRES_VIEW_DDL,
  HARNESS_ROW_DEFAULTS,
  HARNESS_TABLE_NAMES,
  HARNESS_VIEW_NAMES,
  harnessPgSchema,
  harnessPgViews,
} from "../schema/index.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("schema and wire contract", () => {
  it("keeps Postgres Drizzle metadata, DDL, REPLICA IDENTITY FULL, views, and rowPairId in parity", () => {
    const pgCfgs = ALL_PG_TABLES.map((t) => getPgTableConfig(t));
    const expectedTableNames = pgCfgs.map((c) => c.name).toSorted();
    const pgCreatedTables = [...bootstrapHarnessPostgresSql.matchAll(/CREATE TABLE IF NOT EXISTS ([a-z_]+)/g)]
      .map((m) => m[1]!)
      .toSorted();

    const misses: string[] = [];
    for (const pCfg of pgCfgs) {
      const compositePkCols = pCfg.primaryKeys[0]?.columns.map((c) => c.name) ?? [];
      const def = tables[pCfg.name as keyof typeof tables];
      if (
        def === undefined ||
        def.sql !== pCfg.name ||
        compositePkCols.length !== 2 ||
        compositePkCols[0] !== "kernel_id" ||
        compositePkCols[1] !== def.keySql ||
        JSON.stringify(def.columns.map((col) => col.sql)) !==
          JSON.stringify(pCfg.columns.filter((col) => col.name !== def.keySql).map((col) => col.name))
      ) {
        misses.push(`tables metadata ${pCfg.name}`);
      }
      if (!bootstrapHarnessPostgresSql.includes(`ALTER TABLE ${pCfg.name} REPLICA IDENTITY FULL;`)) {
        misses.push(`pg replica identity ${pCfg.name}`);
      }
    }

    const uiSlotsCfg = pgCfgs.find((c) => c.name === "ui_slots");
    const uiSlotsSessionFk = uiSlotsCfg?.foreignKeys.find(
      (fk) =>
        fk.onDelete === "cascade" &&
        JSON.stringify(fk.reference().columns.map((c) => c.name)) === JSON.stringify(["kernel_id", "session_id"]) &&
        JSON.stringify(fk.reference().foreignColumns.map((c) => c.name)) === JSON.stringify(["kernel_id", "session_id"]),
    );
    if (uiSlotsSessionFk === undefined) {
      misses.push("ui_slots cascade FK to sessions(kernel_id, session_id)");
    }

    for (const view of HARNESS_VIEW_NAMES) {
      if (!bootstrapHarnessPostgresSql.includes(`CREATE OR REPLACE VIEW ${view}`)) misses.push(`pg view ${view}`);
    }

    const pairId = rowPairId("sess-1", "node-abc");
    expect(() => rowPairId("bad\0id", "node")).toThrow(/NUL/);
    expect({
      ddlNonEmpty: HARNESS_POSTGRES_DDL.length > 0,
      pgTablesMatch: JSON.stringify(pgCreatedTables) === JSON.stringify(expectedTableNames),
      canonicalNamesMatch: JSON.stringify([...HARNESS_TABLE_NAMES].toSorted()) === JSON.stringify(expectedTableNames),
      schemaSqlMatches: schemaSql() === bootstrapHarnessPostgresSql,
      viewDdlCount: HARNESS_POSTGRES_VIEW_DDL.length,
      tenantPgSchema: getPgTableConfig(createHarnessPgTables("tenant_alpha").sessions).schema,
      defaults: [HARNESS_ROW_DEFAULTS.kernel_state.id, HARNESS_ROW_DEFAULTS.session_effects.phase],
      uniqueWorkspaceIdx: pgCfgs
        .find((c) => c.name === "projects")
        ?.indexes.find((idx) => idx.config.name === "idx_projects_kernel_workspace")?.config.unique,
      pair: { hasNul: pairId.includes("\0"), split: splitRowPairId(pairId) },
      misses,
    }).toEqual({
      ddlNonEmpty: true,
      pgTablesMatch: true,
      canonicalNamesMatch: true,
      schemaSqlMatches: true,
      viewDdlCount: HARNESS_VIEW_NAMES.length,
      tenantPgSchema: "tenant_alpha",
      defaults: ["local", "committed"],
      uniqueWorkspaceIdx: true,
      pair: { hasNul: false, split: ["sess-1", "node-abc"] },
      misses: [],
    });
  });

  it("keeps drizzle-kit Postgres migrations in sync with Drizzle tables/views", async () => {
    const pgSnapshot = JSON.parse(
      readFileSync(join(packageRoot, "drizzle/pg/meta/0008_snapshot.json"), "utf8"),
    ) as Parameters<typeof generateMigration>[0];
    const pendingPg = await generateMigration(
      pgSnapshot,
      generateDrizzleJson({ ...harnessPgSchema, ...harnessPgViews }),
    );
    const pgMig3 = readFileSync(join(packageRoot, "drizzle/pg/0003_cqrs_rpc_v2.sql"), "utf8");
    const pgMig4 = readFileSync(join(packageRoot, "drizzle/pg/0004_ui_slots.sql"), "utf8");
    const pgMig5 = readFileSync(join(packageRoot, "drizzle/pg/0005_kernel_state_projection.sql"), "utf8");
    const pgMig6 = readFileSync(join(packageRoot, "drizzle/pg/0006_tenant_isolation_and_ui_slots_fk.sql"), "utf8");
    const pgMig8 = readFileSync(join(packageRoot, "drizzle/pg/0008_sessions_electric_projection.sql"), "utf8");

    expect({
      pendingPg,
      pgMig3CoversReplicaAndViews:
        ["connections", "pending_approvals", "grants"].every((table) =>
          pgMig3.includes(`ALTER TABLE "${table}" REPLICA IDENTITY FULL;`),
        ) && HARNESS_VIEW_NAMES.every((view) => pgMig3.includes(view)),
      pgMig4CoversUiSlots:
        pgMig4.includes('CREATE TABLE IF NOT EXISTS "ui_slots"') &&
        pgMig4.includes('CREATE INDEX IF NOT EXISTS "idx_ui_slots_kernel_session"') &&
        pgMig4.includes('CREATE INDEX IF NOT EXISTS "idx_ui_slots_session_slot"') &&
        pgMig4.includes('ALTER TABLE "ui_slots" REPLICA IDENTITY FULL;'),
      pgMig5CoversProjectionJson: pgMig5.includes(
        'ALTER TABLE "kernel_state" ADD COLUMN IF NOT EXISTS "projection_json" text DEFAULT \'{}\' NOT NULL;',
      ),
      pgMig6CoversTenantIsolationAndUiSlotsFk:
        pgMig6.includes('PRIMARY KEY ("kernel_id", "project_id")') &&
        pgMig6.includes('PRIMARY KEY ("kernel_id", "session_id")') &&
        pgMig6.includes('ADD CONSTRAINT "ui_slots_kernel_id_session_id_sessions_fk"'),
      pgMig8CoversElectricSessionProjection:
        pgMig8.includes('ADD COLUMN IF NOT EXISTS "pending_approval_count" integer DEFAULT 0 NOT NULL;') &&
        pgMig8.includes('ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT false NOT NULL;') &&
        pgMig8.includes('CREATE TRIGGER "trg_sessions_sync_is_active"') &&
        pgMig8.includes('CREATE TRIGGER "trg_pending_approvals_sync_session_count"'),
    }).toEqual({
      pendingPg: [],
      pgMig3CoversReplicaAndViews: true,
      pgMig4CoversUiSlots: true,
      pgMig5CoversProjectionJson: true,
      pgMig6CoversTenantIsolationAndUiSlotsFk: true,
      pgMig8CoversElectricSessionProjection: true,
    });
  });

  it("parses kernel_state.projection_json safely with defaults on empty or malformed payloads", () => {
    const defaults = kernelProjectionSchema.parse({});
    expect(parseKernelProjection(undefined)).toEqual(defaults);
    expect(parseKernelProjection(null)).toEqual(defaults);
    expect(parseKernelProjection("")).toEqual(defaults);
    expect(parseKernelProjection("   ")).toEqual(defaults);
    expect(parseKernelProjection("{not json")).toEqual(defaults);
    expect(parseKernelProjection("[]")).toEqual(defaults);
    expect(parseKernelProjection(JSON.stringify({ approvalAskThrottleMs: -5 }))).toEqual(defaults);

    const parsed = parseKernelProjection(
      JSON.stringify({
        superKey: "cmd",
        hideFloorTools: true,
        compactTriggers: { soft: "60%", hard: "85%" },
        approvalAskThrottleMs: 250,
        drivers: { openai: { name: "openai", abilityClaim: ["chat"] } },
        connections: { main: { id: "main", driverName: "openai", name: "Main" } },
        plugins: { todo: { name: "todo", enabled: true, problem: null, sourceVersion: "1.0.0" } },
        pluginTools: { todo__add: { name: "todo__add", caption: "Add todo" } },
        commands: { commit: { verb: "commit", description: "Commit changes", body: "Run commit" } },
        bots: { reviewer: { name: "reviewer", tools: ["read"], keepAlive: true } },
        agentCalls: { c1: { callId: "c1", callerSessionId: "s1", workerSessionId: "s2" } },
        projectBots: { "proj-1": { helper: { name: "helper" } } },
        projectCommands: { "proj-1": { deploy: { verb: "deploy" } } },
      }),
    );
    expect(parsed).toEqual({
      ...defaults,
      superKey: "cmd",
      hideFloorTools: true,
      compactTriggers: { soft: "60%", hard: "85%" },
      approvalAskThrottleMs: 250,
      drivers: {
        openai: {
          name: "openai",
          description: "",
          importPath: "",
          abilityClaim: ["chat"],
          multiplicity: "add-as-secondary",
          readyState: null,
          error: "",
          offers: [],
          live: {},
        },
      },
      connections: {
        main: {
          id: "main",
          driverName: "openai",
          name: "Main",
          annotation: "",
          readyState: null,
          error: "",
          configuration: {},
          live: {},
        },
      },
      plugins: {
        todo: {
          pluginName: "todo",
          description: "",
          sourceNpm: "",
          sourceVersion: "1.0.0",
          rootPath: "",
          enabled: true,
          foreground: true,
          hasForegroundBot: false,
          modules: [],
          installedAt: 0,
          problem: null,
        },
      },
      pluginTools: {
        todo__add: {
          name: "todo__add",
          question: null,
          effect: null,
          caption: "Add todo",
        },
      },
      commands: {
        commit: {
          verb: "commit",
          description: "Commit changes",
          aliases: [],
          source: "",
          body: "Run commit",
        },
      },
      bots: {
        reviewer: {
          name: "reviewer",
          description: "",
          recipeScope: "session",
          keepAlive: true,
          instructions: "",
          tools: ["read"],
          invokes: [],
          reasoningEffort: null,
          skills: [],
          modelPreferences: [],
          behaviorJson: null,
          mcpJson: "",
          error: null,
        },
      },
      agentCalls: {
        c1: {
          callId: "c1",
          callerSessionId: "s1",
          workerSessionId: "s2",
          spec: "",
          oneShot: false,
          completed: false,
        },
      },
      projectBots: {
        "proj-1": {
          helper: {
            name: "helper",
            description: "",
            recipeScope: "session",
            keepAlive: false,
            instructions: "",
            tools: [],
            invokes: [],
            reasoningEffort: null,
            skills: [],
            modelPreferences: [],
            behaviorJson: null,
            mcpJson: "",
            error: null,
          },
        },
      },
      projectCommands: {
        "proj-1": {
          deploy: {
            verb: "deploy",
            description: "",
            aliases: [],
            source: "",
            body: "",
          },
        },
      },
    });
  });

  it("validates all 12 lane parameter schemas, rejects invalid inputs, and parses shape/presence/keepalive frames", () => {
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
        uiSlots: uiSlotsLaneParamsSchema.parse({
          kernelId: "tenant-a",
          sessionId: "sess-1",
          slotId: "statusline_left",
        }),
      },
      invalidParamsAccepted: [
        kernelMetaLaneParamsSchema.safeParse({ unexpected: 1 }).success,
        scopeNodesLaneParamsSchema.safeParse({}).success,
        sessionNodesLaneParamsSchema.safeParse({ sessionId: "  " }).success,
        recentSessionsLaneParamsSchema.safeParse({ limit: 0 }).success,
        recentSessionsLaneParamsSchema.safeParse({ limit: -5 }).success,
        childSessionsLaneParamsSchema.safeParse({}).success,
        uiSlotsLaneParamsSchema.safeParse({}).success,
        uiSlotsLaneParamsSchema.safeParse({ sessionId: "  " }).success,
        uiSlotsLaneParamsSchema.safeParse({ sessionId: "sess-1", slotId: "not_a_slot" }).success,
      ],
      frames: {
        subscribe: shapeSubscribeFrameSchema.parse({
          kind: "shape/subscribe",
          subscriptionId: "sub-1",
          lane: "pending_approvals",
          params: { sessionId: "sess-1" },
          offset: 12,
        }),
        uiSubscribe: shapeSubscribeFrameSchema.parse({
          kind: "shape/subscribe",
          subscriptionId: "sub-ui",
          lane: "ui_slots",
          params: { sessionId: "sess-1", slotId: "sidebar_panel" },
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
        uiSlots: { kernelId: "tenant-a", sessionId: "sess-1", slotId: "statusline_left" },
      },
      invalidParamsAccepted: [false, false, false, false, false, false, false, false, false],
      frames: {
        subscribe: {
          kind: "shape/subscribe",
          subscriptionId: "sub-1",
          lane: "pending_approvals",
          params: { sessionId: "sess-1" },
          offset: 12,
        },
        uiSubscribe: {
          kind: "shape/subscribe",
          subscriptionId: "sub-ui",
          lane: "ui_slots",
          params: { sessionId: "sess-1", slotId: "sidebar_panel" },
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

  it("keeps UI slot Zod schemas aligned 1:1 with @inhuman.tools/harness-core types", () => {
    expectTypeOf<SlotId>().toEqualTypeOf<CoreSlotId>();
    expectTypeOf<UiTone>().toEqualTypeOf<CoreUiTone>();
    expectTypeOf<UiStatus>().toEqualTypeOf<CoreUiStatus>();
    expectTypeOf<UiActionTarget>().toEqualTypeOf<CoreUiActionTarget>();
    expectTypeOf<UiNode>().toEqualTypeOf<CoreUiNode>();
    expectTypeOf<(typeof uiSlotRowSchema)["_output"]>().toEqualTypeOf<UiSlotRow>();

    expect(SLOT_IDS).toEqual([
      "statusline_left",
      "statusline_right",
      "session_header",
      "turn_progress",
      "composer_cover",
      "approval_card",
      "sidebar_panel",
      "transcript_inline",
    ]);
    for (const id of SLOT_IDS) {
      expect(slotIdSchema.parse(id)).toBe(id);
    }
    expect(uiToneSchema.parse("warning")).toBe("warning");
    expect(uiStatusSchema.parse("limbo")).toBe("limbo");
    expect(
      uiActionTargetSchema.parse({ type: "plugin_invoke", plugin: "todo", action: "toggle", args_json: '{"id":1}' }),
    ).toEqual({ type: "plugin_invoke", plugin: "todo", action: "toggle", args_json: '{"id":1}' });

    const tree: UiNode = {
      type: "stack",
      direction: "vertical",
      gap: "tight",
      children: [
        { type: "empty" },
        { type: "text", content: "hello", tone: "neutral" },
        { type: "badge", label: "beta", tone: "info" },
        { type: "status_item", label: "Build", status: "active", detail: "compiling" },
        { type: "key_value", key: "branch", value: "main", tone: "muted" },
        { type: "progress", label: "Tests", current: 3, total: 5, status: "pending" },
        { type: "list", ordered: true, items: [{ type: "text", content: "item 1" }] },
        { type: "diff", before: "a", after: "b", label: "patch" },
        {
          type: "action",
          label: "Approve",
          tone: "success",
          disabled: false,
          target: { type: "approval_decide", approval_id: "appr-1", decision: "allow_once" },
        },
      ],
    };
    expect(uiNodeSchema.parse(tree)).toEqual(tree);
    expect(uiNodeSchema.safeParse({ type: "unknown" }).success).toBe(false);

    const row: UiSlotRow = {
      id: "s1:statusline_left:todo",
      kernelId: "local",
      sessionId: "s1",
      slotId: "statusline_left",
      ownerId: "todo",
      revision: 2,
      nodeJson: JSON.stringify(tree),
      updatedAtMs: 1_700_000_000_000,
    };
    expect(uiSlotRowSchema.parse(row)).toEqual(row);
  });

  it("validates session_view lane params, head row, turn row, and all semanticTapeItemSchema variants", () => {
    expect(sessionViewLaneParamsSchema.parse({ sessionId: "sess-1" })).toEqual({ sessionId: "sess-1" });
    expect(
      sessionViewSubscribeFrameSchema.parse({
        kind: "shape/subscribe",
        subscriptionId: "sub-sv",
        lane: "session_view",
        params: { sessionId: "sess-1" },
      }),
    ).toEqual({
      kind: "shape/subscribe",
      subscriptionId: "sub-sv",
      lane: "session_view",
      params: { sessionId: "sess-1" },
    });

    const headRow = sessionHeadViewRowSchema.parse({
      id: sessionHeadViewRowId("sess-1"),
      sessionId: "sess-1",
      projectId: "proj-1",
      workspacePath: "/ws/demo",
      title: "Demo",
      mode: "agentic",
      permissionMode: "auto",
      resident: true,
      headTurnId: "t-2",
      tipTurnId: "t-2",
      isHeadAtTip: true,
      contextUsed: 12000,
      contextLimit: 200000,
      promptQueue: [{ itemId: "q1", prompt: "Next step" }],
      steerQueue: [],
      skills: [{ name: "review", description: "Review diff" }],
    });
    expect(sessionViewRowSchema.parse(headRow)).toEqual(headRow);

    const items = [
      { kind: "user_speech", id: "i1", text: "Fix the bug" },
      { kind: "steer_speech", id: "i2", text: "Focus on tests" },
      { kind: "completion", id: "i3", text: "Done", streaming: false, model: "gpt-5" },
      { kind: "work_cell", id: "i4", tool: "shell", status: "completed", summary: "vitest run" },
      { kind: "recall", id: "i5", summary: "Recalled prior fix", source: "memory" },
      { kind: "compact", id: "i6", summary: "Compacted 4 turns", focus: "rpc", compactedTurns: 4 },
    ] as const;
    for (const item of items) {
      expect(semanticTapeItemSchema.parse(item)).toEqual(item);
    }

    const turnRow = sessionTurnViewRowSchema.parse({
      id: sessionTurnViewRowId("t-2"),
      turnId: "t-2",
      ordinal: 2,
      onHeadChain: true,
      onTipChain: true,
      isRewindPin: false,
      running: false,
      prompt: "Fix the bug",
      startedAtMs: 1_700_000_000_000,
      items,
    });
    expect(sessionViewRowSchema.parse(turnRow)).toEqual(turnRow);
    expect(sessionHeadViewRowSchema.safeParse({ ...headRow, id: "turn:bad" }).success).toBe(false);
    expect(sessionTurnViewRowSchema.safeParse({ ...turnRow, id: "meta:bad" }).success).toBe(false);
  });
});
