import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHarnessClient, isRpcContractError } from "@inhuman.tools/harness-client";
import { projectScopeId } from "@inhuman.tools/harness-contract";
import { InhumanAction, InhumanPlugin } from "@inhuman.tools/plugin-sdk";
import { createSharedPgliteKvStore } from "@inhuman.tools/scope-plane-postgres/pglite";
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
  it("persists all 14 project fields without scope_nodes, renames projectId atomically, routes HTTP/plugins, rehydrates scm_resources, and skips local .inhuman/sessions", async () => {
    const dir = tempDir("proj-ssot-");
    void dir;
    const db = await createSharedPgliteKvStore("proj_ssot");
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

    // Phase 1: Implicit project -> atomic canonical rename -> HTTP routing + plugin action gating.
    const renamePath = "/virtual/rename-me";
    const leaseRename = await registry.acquire("tenant-rename");
    const kRename = leaseRename.kernel;
    const renameClients = createKernelTestClients(kRename, { contour: "server" });
    onTestFinished(() => renameClients.dispose());

    const implicit = kRename.project(renamePath);
    await implicit.ready;
    const implicitId = implicit.projectId;
    const implicitRowExists = (await db.get("projects", projectScopeId(renamePath))) !== undefined;

    await renameClients.control.projects.create({
      projectId: "proj-canonical-1",
      workspacePath: renamePath,
      kind: "virtual",
      title: "Canonical Named",
      enabledPlugins: ["echo-plugin"],
    });
    const oldRowAfterRename = await db.get("projects", projectScopeId(renamePath));
    const renamedRow = await db.get("projects", "proj-canonical-1");

    const server = createPortableHarnessServer({
      registry,
      ownsRegistry: false,
      authenticate: (req) =>
        req.headers.authorization === "Bearer op"
          ? { tenantId: "tenant-rename", kernelId: "tenant-rename", role: "operator" }
          : null,
    });
    onTestFinished(() => server[Symbol.asyncDispose]());
    const addr = await server.listen(0, "127.0.0.1");
    const httpClient = createHarnessClient({ baseUrl: addr.url, token: "op" });

    const patchRes = await httpClient.control.projects.patch({
      projectId: "proj-canonical-1",
      defaultModel: "gpt-canon",
    });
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
    const missingErr = await httpClient.control.projects
      .patch({ projectId: "proj-missing", title: "missing" })
      .catch((error: unknown) => error);
    leaseRename[Symbol.dispose]();

    // Phase 2: All 14 project SSOT fields + bot/behavior scm_resources survive evict even after wiping scope_nodes.
    const ssotPath = "/virtual/ssot-repo";
    const lease1 = await registry.acquire("tenant-ssot");
    const k1 = lease1.kernel;
    const clients1 = createKernelTestClients(k1, { contour: "server" });
    onTestFinished(() => clients1.dispose());

    await clients1.control.projects.create({
      projectId: "proj-ssot",
      workspacePath: ssotPath,
      kind: "virtual",
      title: "SSOT Initial",
      enabledPlugins: [],
    });
    const p1 = k1.project(ssotPath);
    await p1.ready;
    const hasByIdBefore = k1.hasProject("proj-ssot") && k1.project("proj-ssot") === p1;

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
    await k1.writeServerScmRow(
      "project",
      "proj-ssot",
      "bot",
      "auditor",
      "---\ndescription: Code auditor\nrecipeScope: workspace\n---\nReview carefully.",
    );
    await k1.writeServerScmRow("project", "proj-ssot", "behavior", "guard.scm", "(define rule-check #t)");
    p1.syncBotsFromServer(false);
    const dbRowBeforeEvict = await db.get("projects", "proj-ssot");

    lease1[Symbol.dispose]();
    const evicted = await registry.evict("tenant-ssot");
    const scopeNodes = await db.scan("scope_nodes", {
      where: { kernelId: "tenant-ssot", scopeId: projectScopeId(ssotPath) },
    });
    await db.batch((tx) => {
      for (const node of scopeNodes) tx.delete("scope_nodes", node.id);
    });

    const lease2 = await registry.acquire("tenant-ssot");
    onTestFinished(() => lease2[Symbol.dispose]());
    const p2 = lease2.kernel.project("proj-ssot");
    await p2.ready;

    // Phase 3: Local contour opens project without creating `<workspace>/.inhuman/sessions`.
    const localWorkspace = tempDir("proj-local-ws-");
    const localKernel = new KernelDaemon(tempDir("proj-local-root-"));
    onTestFinished(() => localKernel[Symbol.asyncDispose]());
    await localKernel.ready;
    const localProj = localKernel.project(localWorkspace);
    await localProj.ready;

    expect({
      renamed: {
        implicitId,
        implicitRowExists,
        oldRowAfterRename,
        renamedRow: {
          projectId: renamedRow?.projectId,
          workspacePath: renamedRow?.workspacePath,
          title: renamedRow?.title,
        },
        resolvedSameInstance:
          kRename.hasProject("proj-canonical-1") && kRename.project("proj-canonical-1") === implicit,
        patchRes,
        patchedModel: implicit.root.kvs.model,
        enabledRes,
        missingRes,
        missingPatchErr: isRpcContractError(missingErr)
          ? { code: (missingErr as { code?: string }).code, status: (missingErr as { status?: number }).status }
          : null,
      },
      ssotRehydrated: {
        hasByIdBefore,
        evicted,
        wipedScopeNodesCount: scopeNodes.length > 0,
        freshKernel: lease2.kernel !== k1,
        dbRevisionAtLeast2: (dbRowBeforeEvict?.revision ?? 0) >= 2,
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
      },
      resources: {
        auditorDescription: p2.root.bots.auditor?.description,
        behaviors: p2.listBehaviorSources(),
        localSessionsDirCreated: existsSync(join(localWorkspace, ".inhuman", "sessions")),
      },
    }).toEqual({
      renamed: {
        implicitId: projectScopeId(renamePath),
        implicitRowExists: true,
        oldRowAfterRename: undefined,
        renamedRow: { projectId: "proj-canonical-1", workspacePath: renamePath, title: "Canonical Named" },
        resolvedSameInstance: true,
        patchRes: { ok: true },
        patchedModel: "gpt-canon",
        enabledRes: {
          ok: true,
          value: { scope: "project", projectId: "proj-canonical-1", workspacePath: renamePath },
        },
        missingRes: { ok: false, error: "plugin nonexistent is not enabled" },
        missingPatchErr: { code: "NOT_FOUND", status: 404 },
      },
      ssotRehydrated: {
        hasByIdBefore: true,
        evicted: true,
        wipedScopeNodesCount: true,
        freshKernel: true,
        dbRevisionAtLeast2: true,
        projectId: "proj-ssot",
        path: ssotPath,
        title: "SSOT Initial",
        defaultPermissionMode: "auto",
        trusted: true,
        contentHash: "sha256:abc123",
        kvs: { mode: "agentic" },
        lastUsedConnectionModel: { openai: "gpt-5" },
        authorization: { rules: [{ match: { tool: "read" }, tier: "allow" }] },
        botsRoster: { planner: "bot-sess-1" },
      },
      resources: {
        auditorDescription: "Code auditor",
        behaviors: [{ name: "guard.scm", source: "(define rule-check #t)" }],
        localSessionsDirCreated: false,
      },
    });
  });
});
