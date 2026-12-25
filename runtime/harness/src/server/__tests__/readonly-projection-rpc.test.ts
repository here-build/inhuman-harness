import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { UiSlotRow } from "@inhuman.tools/harness-contract/schema";
import { Client, type HarnessRpc } from "@inhuman.tools/harness-sdk";
import {
  createLocalShapeTransport,
  createReadonlyHarnessClient,
  KernelProjectionView,
  reconcileProjection,
  type ShapeTransport,
} from "@inhuman.tools/harness-sdk/readonly";
import { createSharedPgliteKvStore } from "@inhuman.tools/scope-plane-postgres/pglite";
import { autorun, computed, when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { HarnessDaemon } from "../daemon/server/HarnessDaemon.js";
import { HostRuntimePluginCatalog } from "../host-plugin-catalog.js";
import { MemorySecretsVault } from "../secrets.js";
import { createKernelTestClients } from "./rpc-test-helper.js";

const TIMEOUT = 8_000;
const PLUGINS_DIR = fileURLToPath(new URL("../../../../../plugins", import.meta.url));
const TASKS_ROOT = join(PLUGINS_DIR, "inhuman-plugin-tasks");
const GOAL_ROOT = join(PLUGINS_DIR, "inhuman-plugin-goal");

function makeHarnessRpc(kernel: KernelDaemon): { readonly rpc: HarnessRpc; dispose(): void } {
  const clients = createKernelTestClients(kernel, { contour: "server" });
  const rpc: HarnessRpc = {
    runtime: clients.runtime,
    control: clients.control,
    flow: clients.flow,
    createPlaneClient: () => {
      throw new Error("createPlaneClient is not used in readonly-projection-rpc.test.ts");
    },
    assetUrl: (sessionId, kind, id) =>
      `http://harness.local/assets/sessions/${encodeURIComponent(sessionId)}/${kind}/${encodeURIComponent(id)}`,
    fetchAsset: (sessionId, kind, id, init) =>
      clients.fetchAsset(`/assets/sessions/${encodeURIComponent(sessionId)}/${kind}/${encodeURIComponent(id)}`, init),
  };
  return { rpc, dispose: () => clients.dispose() };
}

describe("ReadonlyHarnessClient end-to-end against PGlite KernelDaemon", () => {
  it("projects Postgres -> readonly MobX -> computed/reconcileProjection -> oRPC -> Postgres without DocumentContainer or node lanes", async () => {
    const db = await createSharedPgliteKvStore("readonly_proj_rpc");
    const hostCatalog = await new HostRuntimePluginCatalog({
      includeSeedPackages: false,
      bundledPlugins: [
        { npmName: "@inhuman.tools/plugin-tasks", rootPath: TASKS_ROOT },
        { npmName: "@inhuman.tools/plugin-goal", rootPath: GOAL_ROOT },
      ],
    }).warm();
    const kernel = new KernelDaemon({
      contour: "server",
      kernelId: "k-readonly-e2e",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      ...hostCatalog.kernelOptions(),
    });
    await kernel.ready;

    const testRpc = makeHarnessRpc(kernel);
    onTestFinished(async () => {
      testRpc.dispose();
      await kernel[Symbol.asyncDispose]();
      await db.close();
    });

    const subscribedLanes: string[] = [];
    const baseTransport = createLocalShapeTransport(kernel.laneHub);
    const transport: ShapeTransport = {
      subscribe(frame, onDelta) {
        subscribedLanes.push(frame.lane);
        return baseTransport.subscribe(frame, onDelta);
      },
    };

    using client = createReadonlyHarnessClient({
      transport,
      rpc: testRpc.rpc,
      kernelId: kernel.kernelId,
      graceMs: 0,
    });

    // 1. Project creation via control RPC projects reactively into client.plane.projects.by("workspacePath", ...).
    let wsAComputes = 0;
    const wsAProjects = computed(() => {
      wsAComputes += 1;
      return client.plane.projects.by("workspacePath", "/virtual/ws-a").map((row) => ({
        projectId: row.projectId,
        title: row.title,
      }));
    });
    const stopWsA = autorun(() => {
      void wsAProjects.get();
    });
    onTestFinished(stopWsA);

    await client.control.projects.create({
      projectId: "proj-a",
      kind: "virtual",
      workspacePath: "/virtual/ws-a",
      title: "Alpha Project",
      enabledPlugins: ["tasks", "goal"],
    });
    await when(() => wsAProjects.get().some((row) => row.projectId === "proj-a"), { timeout: TIMEOUT });
    expect(wsAProjects.get()).toEqual([{ projectId: "proj-a", title: "Alpha Project" }]);
    const wsAComputesAfterCreate = wsAComputes;

    // Creating an unrelated project must not trigger spurious recomputation of /virtual/ws-a.
    await client.control.projects.create({
      projectId: "proj-b",
      kind: "virtual",
      workspacePath: "/virtual/ws-b",
      title: "Beta Project",
    });
    await when(() => client.plane.projects.by("workspacePath", "/virtual/ws-b").length === 1, { timeout: TIMEOUT });
    expect(wsAComputes).toBe(wsAComputesAfterCreate);

    // 2. Session creation + plugin_invoke actions via dispatchUiAction project into uiSlots reactively.
    const sessionId = "s-readonly-e2e";
    await client.runtime.sessions.create({
      sessionId,
      scope: { kind: "project", projectId: "proj-a" },
    });

    const events: string[] = [];
    const reconcile = reconcileProjection(
      () =>
        new Map<string, UiSlotRow>(
          client.plane
            .uiSlots(sessionId)
            .by("slotId", "turn_progress")
            .map((r) => [r.id, r]),
        ),
      {
        onAdd: (key, row) => events.push(`add:${key}:${row.revision}`),
        onUpdate: (key, row) => events.push(`upd:${key}:${row.revision}`),
        onRemove: (key) => events.push(`rem:${key}`),
      },
      { equals: (prev, next) => prev.revision === next.revision && prev.nodeJson === next.nodeJson },
    );
    onTestFinished(() => reconcile.dispose());

    let statuslineComputes = 0;
    const statuslineSlots = computed(() => {
      statuslineComputes += 1;
      return client.plane.uiSlots(sessionId).by("slotId", "statusline_left").length;
    });
    const stopStatusline = autorun(() => {
      void statuslineSlots.get();
    });
    onTestFinished(stopStatusline);
    const statuslineComputesInitial = statuslineComputes;

    const turnProgress = () => client.plane.uiSlots(sessionId).by("slotId", "turn_progress");

    await client.dispatchUiAction(sessionId, {
      type: "plugin_invoke",
      plugin: "goal",
      action: "set",
      args_json: JSON.stringify({ text: "Ship Wave 2A", loops: 3 }),
    });
    await when(() => turnProgress().some((row) => row.ownerId === "goal" && row.revision === 1), {
      timeout: TIMEOUT,
    });
    const goalRow1 = turnProgress().find((row) => row.ownerId === "goal")!;
    expect(JSON.parse(goalRow1.nodeJson)).toMatchObject({
      type: "status_item",
      label: "Goal",
      status: "active",
      detail: "3 loops left — Ship Wave 2A",
    });

    await client.dispatchUiAction(sessionId, {
      type: "plugin_invoke",
      plugin: "goal",
      action: "tick",
      args_json: "{}",
    });
    await when(() => turnProgress().some((row) => row.ownerId === "goal" && row.revision === 2), {
      timeout: TIMEOUT,
    });
    const goalRow2 = turnProgress().find((row) => row.ownerId === "goal")!;
    expect(JSON.parse(goalRow2.nodeJson)).toMatchObject({
      detail: "2 loops left — Ship Wave 2A",
    });

    await client.dispatchUiAction(sessionId, {
      type: "plugin_invoke",
      plugin: "tasks",
      action: "create",
      args_json: JSON.stringify({
        "task-id": "t-e2e",
        program: '(lambda (stamp) (stamp #t "ok"))',
        subject: "Verify readonly projection",
      }),
    });
    await when(() => turnProgress().some((row) => row.ownerId === "tasks" && row.revision === 1), {
      timeout: TIMEOUT,
    });

    await client.dispatchUiAction(sessionId, {
      type: "plugin_invoke",
      plugin: "goal",
      action: "clear",
    });
    await when(() => !turnProgress().some((row) => row.ownerId === "goal"), { timeout: TIMEOUT });

    // Unrelated slotId computed had zero spurious recomputations across all turn_progress churn.
    expect(statuslineComputes).toBe(statuslineComputesInitial);
    expect(events).toEqual([
      `add:${sessionId}:turn_progress:goal:1`,
      `upd:${sessionId}:turn_progress:goal:2`,
      `add:${sessionId}:turn_progress:tasks:1`,
      `rem:${sessionId}:turn_progress:goal`,
    ]);

    reconcile.dispose();
    stopStatusline();
    stopWsA();

    expect(subscribedLanes).not.toContain("scope_nodes");
    expect(subscribedLanes).not.toContain("session_nodes");
    expect(subscribedLanes).toContain("projects");
    expect(subscribedLanes).toContain("ui_slots");
  }, 30_000);

  it("streams live kernel_state.projectionJson through KernelProjectionView and reacts to oRPC v2 mutations without scope_nodes", async () => {
    const db = await createSharedPgliteKvStore("readonly_proj_kernel_meta");
    const hostCatalog = await new HostRuntimePluginCatalog({
      includeSeedPackages: false,
      bundledPlugins: [{ npmName: "@inhuman.tools/plugin-goal", rootPath: GOAL_ROOT }],
    }).warm();
    const kernel = new KernelDaemon({
      contour: "server",
      kernelId: "k-meta-e2e",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      ...hostCatalog.kernelOptions(),
    });
    await kernel.ready;

    const testRpc = makeHarnessRpc(kernel);
    onTestFinished(async () => {
      testRpc.dispose();
      await kernel[Symbol.asyncDispose]();
      await db.close();
    });

    const subscribedLanes: string[] = [];
    const baseTransport = createLocalShapeTransport(kernel.laneHub);
    const transport: ShapeTransport = {
      subscribe(frame, onDelta) {
        subscribedLanes.push(frame.lane);
        return baseTransport.subscribe(frame, onDelta);
      },
    };

    using client = createReadonlyHarnessClient({
      transport,
      rpc: testRpc.rpc,
      kernelId: kernel.kernelId,
      graceMs: 0,
    });
    const kernelView = new KernelProjectionView(client.plane);

    const stopKernelMeta = autorun(() => {
      void kernelView.compactTriggers;
      void kernelView.superKey;
      void kernelView.drivers;
      void kernelView.connections;
      void kernelView.plugins;
      void kernelView.commands;
      void kernelView.bots;
      void kernelView.botsRoster;
      void kernelView.authorizationJson;
      void kernelView.agentCalls;
    });
    onTestFinished(stopKernelMeta);

    await when(() => kernelView.synced, { timeout: TIMEOUT });
    expect(kernelView.compactTriggers).toEqual({ soft: "80%", hard: "90%" });
    expect(kernelView.superKey).toBe("ctrl");
    expect(typeof kernelView.drivers).toBe("object");
    expect(typeof kernelView.connections).toBe("object");
    expect(typeof kernelView.plugins).toBe("object");
    expect(typeof kernelView.commands).toBe("object");
    expect(typeof kernelView.bots).toBe("object");
    expect(kernelView.botsRoster).toEqual({});
    expect(kernelView.agentCalls).toEqual({});

    // Mutate kernel config via oRPC v2 and confirm reactive update in KernelProjectionView.
    await client.control.kernel.patchConfig({
      superKey: "cmd",
      compactTriggers: { soft: "65%", hard: "85%" },
      authorization: { auto: { preset: "full" } },
    });
    await when(
      () =>
        kernelView.superKey === "cmd" &&
        kernelView.compactTriggers.soft === "65%" &&
        kernelView.compactTriggers.hard === "85%" &&
        kernelView.authorizationJson.includes('"preset":"full"'),
      { timeout: TIMEOUT },
    );

    // Upsert a home bot via oRPC v2 and confirm KernelProjectionView.bots updates reactively.
    await client.control.bots.upsert({
      name: "helper",
      description: "Helper bot",
      instructions: "Be concise.",
    });
    await when(() => kernelView.bots.helper?.description === "Helper bot", { timeout: TIMEOUT });
    expect(kernelView.bots.helper?.instructions).toContain("Be concise.");

    // Create a virtual project, hydrate its daemon via session create, and upsert a project bot.
    await client.control.projects.create({
      projectId: "proj-meta",
      kind: "virtual",
      workspacePath: "/virtual/proj-meta",
      title: "Meta Project",
    });
    await client.runtime.sessions.create({
      sessionId: "s-proj-meta",
      scope: { kind: "project", projectId: "proj-meta" },
    });
    await when(() => kernelView.projectFor("proj-meta") !== null, { timeout: TIMEOUT });

    await client.control.projects.bots.upsert({
      projectId: "proj-meta",
      name: "reviewer",
      description: "Project reviewer",
      instructions: "Check types.",
    });
    await when(() => kernelView.projectFor("proj-meta")?.bots.reviewer?.description === "Project reviewer", {
      timeout: TIMEOUT,
    });
    expect(kernelView.projectFor("/virtual/proj-meta")?.bots.reviewer?.instructions).toContain("Check types.");

    stopKernelMeta();
    expect(subscribedLanes).toContain("kernel_meta");
    expect(subscribedLanes).not.toContain("scope_nodes");
    expect(subscribedLanes).not.toContain("session_nodes");
  }, 30_000);

  it("connects Client.start(..., { projectionOnlyScope: true }) to a live HarnessDaemon without a project room", async () => {
    const kernelDir = realpathSync(mkdtempSync(join(tmpdir(), "harness-proj-only-k-")));
    const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), "harness-proj-only-w-")));
    const daemon = new HarnessDaemon(kernelDir);
    await daemon.listen();
    onTestFinished(async () => {
      await daemon[Symbol.asyncDispose]();
      rmSync(kernelDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    await using client = await Client.start(kernelDir, workspaceDir, undefined, { projectionOnlyScope: true });
    expect(client.projectionOnlyScope).toBe(true);
    expect(client.projectProvider).toBeNull();
    expect(client.plane).not.toBeNull();
    expect(client.kernelView).not.toBeNull();

    await when(
      () =>
        client.kernelView?.synced === true && client.projectView !== null && client.projectView.path === workspaceDir,
      { timeout: TIMEOUT },
    );

    await client.control.kernel.patchConfig({
      superKey: "cmd",
      compactTriggers: { soft: "70%", hard: "92%" },
    });
    await when(
      () =>
        client.kernelView?.superKey === "cmd" &&
        client.kernelView.compactTriggers.soft === "70%" &&
        client.kernelView.compactTriggers.hard === "92%",
      { timeout: TIMEOUT },
    );
  }, 30_000);

  it("persists kernel and project mutations across restart in canonical relational tables with zero scope_nodes rows", async () => {
    const db = await createSharedPgliteKvStore("zero_scope_nodes_restart");
    const hostCatalog = await new HostRuntimePluginCatalog({
      includeSeedPackages: false,
      bundledPlugins: [{ npmName: "@inhuman.tools/plugin-goal", rootPath: GOAL_ROOT }],
    }).warm();
    onTestFinished(() => db.close());

    const kernel1 = new KernelDaemon({
      contour: "server",
      kernelId: "k-no-scope-nodes",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      ...hostCatalog.kernelOptions(),
    });
    await kernel1.ready;
    const rpc1 = makeHarnessRpc(kernel1);

    try {
      await rpc1.rpc.control.kernel.patchConfig({
        defaultPermissionMode: "auto",
        superKey: "cmd",
        compactTriggers: { soft: "60%", hard: "88%" },
        defaultModel: "gpt-relational",
      });
      kernel1.writeKvs([{ form: "kv-set", key: "customKey", value: "customValue" }]);
      kernel1.doc.root.botsRoster["global-helper"] = "sess-global-helper";
      kernel1.rememberModelChoice("openai", "gpt-relational");

      await rpc1.rpc.control.projects.create({
        projectId: "proj-rel",
        kind: "virtual",
        workspacePath: "/virtual/proj-rel",
        title: "Relational Initial",
        enabledPlugins: ["goal"],
      });
      await rpc1.rpc.control.projects.patch({
        projectId: "proj-rel",
        title: "Relational Updated",
        defaultPermissionMode: "yolo",
        defaultModel: "claude-rel",
      });
      const proj1 = kernel1.project("/virtual/proj-rel");
      await proj1.ready;
      await rpc1.rpc.control.projects.bots.upsert({
        projectId: "proj-rel",
        name: "reviewer",
        description: "Relational reviewer",
        instructions: "Verify zero scope_nodes.",
      });
      await when(() => proj1.root.bots.reviewer?.description === "Relational reviewer", { timeout: TIMEOUT });
      await kernel1.flushProjectDoc(proj1.path, { force: true });
      await kernel1.flushKernel({ force: true });
    } finally {
      rpc1.dispose();
      await kernel1[Symbol.asyncDispose]();
    }

    const scopeNodesBeforeRestart = await db.scan("scope_nodes", {
      where: { kernelId: "k-no-scope-nodes" },
    });
    expect(scopeNodesBeforeRestart).toEqual([]);

    const kernelStateRow = await db.get("kernel_state", "k-no-scope-nodes");
    expect(kernelStateRow).toBeDefined();
    expect(JSON.parse(kernelStateRow!.projectionJson).projectBots["proj-rel"]?.reviewer?.description).toBe(
      "Relational reviewer",
    );

    const kernel2 = new KernelDaemon({
      contour: "server",
      kernelId: "k-no-scope-nodes",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      ...hostCatalog.kernelOptions(),
    });
    await kernel2.ready;
    onTestFinished(() => kernel2[Symbol.asyncDispose]());

    const proj2 = kernel2.project("/virtual/proj-rel");
    await proj2.ready;

    const scopeNodesAfterRestart = await db.scan("scope_nodes", {
      where: { kernelId: "k-no-scope-nodes" },
    });
    expect(scopeNodesAfterRestart).toEqual([]);

    expect({
      permissionMode: kernel2.doc.root.defaultPermissionMode,
      superKey: kernel2.doc.root.superKey,
      compactTriggers: {
        soft: kernel2.doc.root.compactTriggers.soft,
        hard: kernel2.doc.root.compactTriggers.hard,
      },
      modelKv: kernel2.doc.root.kvs.model,
      customKv: kernel2.doc.root.kvs.customKey,
      lastUsed: kernel2.doc.root.lastUsedConnectionModel.openai,
      hasModelUsage: typeof kernel2.doc.root.modelsUsage["openai/gpt-relational"] === "number",
      hasProjectKey: Object.hasOwn(kernel2.doc.root.projects, "/virtual/proj-rel"),
      projectTitle: proj2.root.title,
      projectPermissionMode: proj2.root.defaultPermissionMode,
      projectModel: proj2.root.kvs.model,
      projectPlugins: [...proj2.root.enabledPlugins],
      projectBot: proj2.root.bots.reviewer?.description,
    }).toEqual({
      permissionMode: "auto",
      superKey: "cmd",
      compactTriggers: { soft: "60%", hard: "88%" },
      modelKv: "gpt-relational",
      customKv: "customValue",
      lastUsed: "gpt-relational",
      hasModelUsage: true,
      hasProjectKey: true,
      projectTitle: "Relational Updated",
      projectPermissionMode: "yolo",
      projectModel: "claude-rel",
      projectPlugins: ["goal"],
      projectBot: "Relational reviewer",
    });

    // Bot roster entry referencing a session not in `sessions` is pruned on boot; check persisted value directly.
    expect(JSON.parse(kernelStateRow!.projectionJson).botsRoster).toEqual({
      "global-helper": "sess-global-helper",
    });
  }, 30_000);
});
