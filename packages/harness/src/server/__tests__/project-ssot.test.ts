import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHarnessClient, isRpcContractError } from "@inhuman.tools/harness-client";
import { projectScopeId } from "@inhuman.tools/harness-contract";
import { InhumanAction, InhumanPlugin } from "@inhuman.tools/plugin-sdk";
import { SqliteKvStore } from "@inhuman.tools/scope-plane-sqlite";
import { runInAction } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import { createKernelTestClients } from "./rpc-test-helper.js";
import { createPortableHarnessServer, KernelDaemon, MultiKernelRegistry } from "../portable-server.js";
import { MemorySecretsVault } from "../secrets.js";

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Project Single Source of Truth, canonical projectId & resources port (#24)", () => {
  it("persists all 14 project fields atomically into `projects` and rehydrates even without `scope_nodes`", async () => {
    const dir = tempDir("proj-ssot-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    const registry = new MultiKernelRegistry({
      db,
      idleEvictMs: 0,
      createSecretsVault: () => new MemorySecretsVault(),
    });
    onTestFinished(() => registry[Symbol.asyncDispose]());

    const virtualPath = "/virtual/ssot-repo";
    const lease1 = await registry.acquire("tenant-ssot");
    const k1 = lease1.kernel;
    const clients1 = createKernelTestClients(k1, { contour: "server" });
    onTestFinished(() => clients1.dispose());

    await clients1.control.projects.create({
      projectId: "proj-ssot",
      workspacePath: virtualPath,
      kind: "virtual",
      title: "SSOT Initial",
      enabledPlugins: [],
    });

    const p1 = k1.project(virtualPath);
    await p1.ready;
    expect(k1.hasProject("proj-ssot")).toBe(true);
    expect(k1.project("proj-ssot")).toBe(p1);

    const botSess = await p1.session("bot-sess-1");
    await botSess.park();

    p1.writeKvs([{ form: "kv-set", key: "mode", value: "agentic" }]);
    p1.rememberModelChoice("openai", "gpt-5");
    p1.writeDefaultPermissionMode("auto");
    p1.writeAuthorizationOverlay(JSON.stringify({ rules: [{ match: { tool: "read" }, tier: "allow" }] }));
    runInAction(() => {
      p1.root.trusted = true;
      p1.root.contentHash = "sha256:abc123";
      p1.root.botsRoster["planner"] = "bot-sess-1";
    });
    await k1.flushProjectDoc(p1.path, { force: true });

    const row = await db.get("projects", "proj-ssot");
    expect(row).toMatchObject({
      projectId: "proj-ssot",
      kernelId: "tenant-ssot",
      title: "SSOT Initial",
      kind: "virtual",
      workspacePath: virtualPath,
      defaultPermissionMode: "auto",
      trusted: true,
      contentHash: "sha256:abc123",
    });
    expect(row?.revision).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(row?.kvsJson ?? "{}")).toEqual({ mode: "agentic" });
    expect(JSON.parse(row?.lastUsedModelJson ?? "{}")).toEqual({ openai: "gpt-5" });
    expect(JSON.parse(row?.authorizationJson || "{}")).toEqual({
      rules: [{ match: { tool: "read" }, tier: "allow" }],
    });
    expect(JSON.parse(row?.botsRosterJson ?? "{}")).toEqual({ planner: "bot-sess-1" });

    // Evict kernel and wipe project's `scope_nodes` rows so rehydration MUST come from `projects`.
    lease1[Symbol.dispose]();
    await expect(registry.evict("tenant-ssot")).resolves.toBe(true);

    const scopeNodes = await db.scan("scope_nodes", {
      where: { kernelId: "tenant-ssot", scopeId: projectScopeId(virtualPath) },
    });
    expect(scopeNodes.length).toBeGreaterThan(0);
    await db.batch((tx) => {
      for (const node of scopeNodes) {
        tx.delete("scope_nodes", node.id);
      }
    });

    const lease2 = await registry.acquire("tenant-ssot");
    onTestFinished(() => lease2[Symbol.dispose]());
    expect(lease2.kernel).not.toBe(k1);
    const p2 = lease2.kernel.project("proj-ssot");
    await p2.ready;

    expect({
      projectId: p2.projectId,
      path: p2.path,
      title: p2.title,
      defaultPermissionMode: p2.root.defaultPermissionMode,
      trusted: p2.root.trusted,
      contentHash: p2.root.contentHash,
      kvs: p2.root.kvs,
      lastUsedConnectionModel: p2.root.lastUsedConnectionModel,
      authorization: JSON.parse(p2.root.authorizationJson || "{}"),
      botsRoster: p2.root.botsRoster,
    }).toEqual({
      projectId: "proj-ssot",
      path: virtualPath,
      title: "SSOT Initial",
      defaultPermissionMode: "auto",
      trusted: true,
      contentHash: "sha256:abc123",
      kvs: { mode: "agentic" },
      lastUsedConnectionModel: { openai: "gpt-5" },
      authorization: { rules: [{ match: { tool: "read" }, tier: "allow" }] },
      botsRoster: { planner: "bot-sess-1" },
    });
  });

  it("handles canonical projectId rename without UNIQUE violation, routes HTTP by projectId, and enforces plugin enable gating", async () => {
    const dir = tempDir("proj-rename-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    const echoPlugin = new InhumanPlugin({
      actions: [
        new InhumanAction({
          name: "ping",
          description: "Echo canonical project action context",
          input: z.object({}),
          run: (_args, ctx) => ({
            scope: ctx.scope,
            projectId: ctx.projectId,
            workspacePath: ctx.workspacePath,
          }),
        }),
      ],
    });

    const registry = new MultiKernelRegistry({
      db,
      idleEvictMs: 0,
      createSecretsVault: () => new MemorySecretsVault(),
      runtimePlugins: { "echo-plugin": echoPlugin },
    });
    onTestFinished(() => registry[Symbol.asyncDispose]());

    const virtualPath = "/virtual/rename-me";
    const lease = await registry.acquire("tenant-rename");
    const kernel = lease.kernel;
    const clients = createKernelTestClients(kernel, { contour: "server" });
    onTestFinished(() => clients.dispose());

    // Step 1: Implicit project boot mints default `project:<path>` in `projects`.
    const implicit = kernel.project(virtualPath);
    await implicit.ready;
    expect(implicit.projectId).toBe(projectScopeId(virtualPath));
    expect(await db.get("projects", projectScopeId(virtualPath))).toBeDefined();

    // Step 2: Explicit `projects.create` renames `projectId` atomically on the same `(kernel_id, workspace_path)`.
    await clients.control.projects.create({
      projectId: "proj-canonical-1",
      workspacePath: virtualPath,
      kind: "virtual",
      title: "Canonical Named",
      enabledPlugins: ["echo-plugin"],
    });

    expect(await db.get("projects", projectScopeId(virtualPath))).toBeUndefined();
    const renamedRow = await db.get("projects", "proj-canonical-1");
    expect(renamedRow).toMatchObject({
      projectId: "proj-canonical-1",
      workspacePath: virtualPath,
      title: "Canonical Named",
    });
    expect(kernel.hasProject("proj-canonical-1")).toBe(true);
    expect(kernel.project("proj-canonical-1")).toBe(implicit);

    const server = createPortableHarnessServer({
      registry,
      ownsRegistry: false,
      authenticate: (req) => {
        if (req.headers.authorization === "Bearer op") {
          return { tenantId: "tenant-rename", kernelId: "tenant-rename", role: "operator" };
        }
        return null;
      },
    });
    onTestFinished(() => server[Symbol.asyncDispose]());
    const addr = await server.listen(0, "127.0.0.1");

    const httpClient = createHarnessClient({ baseUrl: addr.url, token: "op" });

    await expect(
      httpClient.control.projects.patch({ projectId: "proj-canonical-1", defaultModel: "gpt-canon" }),
    ).resolves.toEqual({ ok: true });
    expect(implicit.root.kvs.model).toBe("gpt-canon");

    // Step 3: Real enabled plugin action receives canonical projectId; disabled/unknown plugin fails closed.
    const enabledRes = await httpClient.control.projects.plugins.invoke({
      projectId: "proj-canonical-1",
      plugin: "echo-plugin",
      action: "ping",
    });
    const missingRes = await httpClient.control.projects.plugins.invoke({
      projectId: "proj-canonical-1",
      plugin: "nonexistent",
      action: "ping",
    });
    expect({ enabledRes, missingRes }).toEqual({
      enabledRes: {
        ok: true,
        value: { scope: "project", projectId: "proj-canonical-1", workspacePath: virtualPath },
      },
      missingRes: { ok: false, error: "plugin nonexistent is not enabled" },
    });

    // Unknown `projectId` fails with 404 NOT_FOUND on HTTP `/rpc`
    const missingErr = await httpClient.control.projects
      .patch({ projectId: "proj-missing", title: "missing" })
      .catch((error: unknown) => error);
    expect(isRpcContractError(missingErr)).toBe(true);
    expect(missingErr).toMatchObject({ code: "NOT_FOUND", status: 404 });
    lease[Symbol.dispose]();
  });

  it("opens local projects without creating .inhuman/sessions and rehydrates server bot/behavior scm_resources after evict", async () => {
    // Local contour opens project without creating `<workspace>/.inhuman/sessions`.
    const localRoot = tempDir("proj-local-root-");
    const localWorkspace = tempDir("proj-local-ws-");
    const localKernel = new KernelDaemon(localRoot);
    onTestFinished(() => localKernel[Symbol.asyncDispose]());
    await localKernel.ready;
    const localProj = localKernel.project(localWorkspace);
    await localProj.ready;
    expect(existsSync(join(localWorkspace, ".inhuman", "sessions"))).toBe(false);

    // Server contour DbProjectResources reads bot & behavior resources from `scm_resources` by canonical projectId.
    const serverDir = tempDir("proj-server-scm-");
    const db = new SqliteKvStore(join(serverDir, "harness.db"));
    onTestFinished(() => db.close());
    const registry = new MultiKernelRegistry({
      db,
      idleEvictMs: 0,
      createSecretsVault: () => new MemorySecretsVault(),
    });
    onTestFinished(() => registry[Symbol.asyncDispose]());

    const lease1 = await registry.acquire("tenant-res");
    const k1 = lease1.kernel;
    const clientsRes = createKernelTestClients(k1, { contour: "server" });
    onTestFinished(() => clientsRes.dispose());
    const virtualWs = "/virtual/res-ws";
    await clientsRes.control.projects.create({
      projectId: "proj-res-1",
      workspacePath: virtualWs,
      kind: "virtual",
      title: "Resourceful",
    });

    await k1.writeServerScmRow(
      "project",
      "proj-res-1",
      "bot",
      "auditor",
      "---\ndescription: Code auditor\nrecipeScope: workspace\n---\nReview carefully.",
    );
    await k1.writeServerScmRow("project", "proj-res-1", "behavior", "guard.scm", "(define rule-check #t)");

    const p1 = k1.project("proj-res-1");
    await p1.ready;
    p1.syncBotsFromServer(false);
    expect(p1.root.bots.auditor?.description).toBe("Code auditor");
    expect(p1.listBehaviorSources()).toEqual([{ name: "guard.scm", source: "(define rule-check #t)" }]);

    lease1[Symbol.dispose]();
    await expect(registry.evict("tenant-res")).resolves.toBe(true);

    const lease2 = await registry.acquire("tenant-res");
    onTestFinished(() => lease2[Symbol.dispose]());
    expect(lease2.kernel).not.toBe(k1);
    const p2 = lease2.kernel.project("proj-res-1");
    await p2.ready;
    expect(p2.root.bots.auditor?.description).toBe("Code auditor");
    expect(p2.listBehaviorSources()).toEqual([{ name: "guard.scm", source: "(define rule-check #t)" }]);
  });
});
