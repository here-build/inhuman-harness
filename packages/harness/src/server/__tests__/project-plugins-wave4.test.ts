import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prompt } from "@inhuman.tools/harness-commons";
import { SessionSystemPrompt, SessionTurn, SystemToolJob } from "@inhuman.tools/harness-model";
import { defineTool, InhumanPlugin, type WorkspaceEnvPort } from "@inhuman.tools/plugin-sdk";
import { SqliteKvStore } from "@inhuman.tools/scope-plane-sqlite";
import { explainCall } from "@inhuman.tools/turn/explain";
import { runInAction } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import { LicenseScope } from "#harness/policy-processor/scope.js";
import {
  bindWorkspaceEnv,
  executeSystemTool,
  workspaceEnvOf,
  writeFileAdmitSnap,
} from "#harness/tool-runtime/index.js";

import { localRuntimePlugins } from "./helpers/local-plugins.js";
import { createKernelTestClients } from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { MultiKernelRegistry } from "../multi-kernel-registry.js";
import { MemorySecretsVault } from "../secrets.js";
import {
  MACHINE_RUNTIME_PLUGIN_NAME,
  METADATA_PLUGIN_NAME,
  SERVER_DISALLOWED_PLUGINS,
} from "../system-plugins/index.js";

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Wave 4: project pluginConfigs overlay, toggleable FS/shell, and WorkspaceEnvPort", () => {
  it("validates projects.create/patch schemas, persists virtual projects, stamps projectId, and disposes/rehydrates on evict", async () => {
    const dir = tempDir("w4-cfg-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    const lifecycleEvents: string[] = [];
    let activateCount = 0;
    let disposeCount = 0;

    const vfsConfigSchema = z.object({
      rootLabel: z.string().min(1),
      initialFiles: z.record(z.string(), z.string()).default({}),
    });

    const vfsPlugin = new InhumanPlugin({
      projectConfigSchema: vfsConfigSchema,
      activateProject(ctx, rawConfig) {
        const cfg = vfsConfigSchema.parse(rawConfig);
        activateCount += 1;
        const idx = activateCount;
        lifecycleEvents.push(`activate#${idx}:${ctx.projectId}:${cfg.rootLabel}`);
        const env: WorkspaceEnvPort = {
          logicalRoot: ctx.workspacePath,
          resolveCanonicalPathSync: (target) => target,
          probeWriteTarget: (target) => {
            const rel = target.startsWith(`${ctx.workspacePath}/`)
              ? target.slice(ctx.workspacePath.length + 1)
              : target;
            const hit = cfg.initialFiles[rel];
            return hit !== undefined
              ? { exists: true, isDirectory: false, canonicalPath: target, textContent: hit }
              : { exists: false };
          },
        };
        const infoTool = defineTool({
          name: "vfs_info",
          description: "Inspect virtual workspace config.",
          class: "read",
          representation: "tool",
          input: z.object({}),
          output: z.object({ label: z.string(), projectId: z.string(), root: z.string() }),
          run: (_args, callCtx) => ({
            label: cfg.rootLabel,
            projectId: ctx.projectId,
            root: callCtx.workspaceEnv?.logicalRoot ?? "",
          }),
        });
        return {
          workspaceEnv: env,
          tools: [infoTool],
          [Symbol.dispose]() {
            disposeCount += 1;
          },
          async [Symbol.asyncDispose]() {
            disposeCount += 1;
            lifecycleEvents.push(`dispose#${idx}:${ctx.projectId}:${cfg.rootLabel}`);
          },
        };
      },
    });

    const registry = new MultiKernelRegistry({
      db,
      idleEvictMs: 0,
      createSecretsVault: () => new MemorySecretsVault(),
      runtimePlugins: { "vfs-plugin": vfsPlugin },
    });
    onTestFinished(() => registry[Symbol.asyncDispose]());

    const virtualPath = "/virtual/wave4-repo";
    const lease1 = await registry.acquire("tenant-w4");
    const k1 = lease1.kernel;
    const clients1 = createKernelTestClients(k1, { contour: "server" });
    onTestFinished(() => clients1.dispose());

    await expect(
      clients1.control.projects.create({
        workspacePath: virtualPath,
        kind: "virtual",
        enabledPlugins: ["vfs-plugin"],
        pluginConfigs: { "vfs-plugin": { rootLabel: 123 } },
      }),
    ).rejects.toThrow();

    await expect(
      clients1.control.projects.create({
        workspacePath: virtualPath,
        kind: "virtual",
        enabledPlugins: ["vfs-plugin"],
      }),
    ).rejects.toThrow(/missing or invalid config for enabled plugin vfs-plugin/);

    await expect(
      clients1.control.projects.create({
        workspacePath: virtualPath,
        kind: "virtual",
        enabledPlugins: ["no-such-plugin"],
      }),
    ).rejects.toThrow(/unknown or disallowed plugin|unknown plugin/);

    const configured = await clients1.control.projects.create({
      projectId: "proj-v1",
      workspacePath: virtualPath,
      kind: "virtual",
      title: "Virtual Repo 1",
      enabledPlugins: ["vfs-plugin"],
      pluginConfigs: {
        "vfs-plugin": {
          rootLabel: "alpha",
          initialFiles: { "README.md": "hello" },
        },
      },
    });

    expect(configured).toEqual({ projectId: "proj-v1" });

    const dbRow = await db.get("projects", "proj-v1");
    expect(dbRow).toMatchObject({
      projectId: "proj-v1",
      kernelId: "tenant-w4",
      kind: "virtual",
      title: "Virtual Repo 1",
      workspacePath: virtualPath,
    });
    expect(JSON.parse(dbRow?.enabledPluginsJson ?? "[]")).toEqual(["vfs-plugin"]);
    expect(JSON.parse(dbRow?.pluginConfigsJson ?? "{}")).toEqual({
      "vfs-plugin": { rootLabel: "alpha", initialFiles: { "README.md": "hello" } },
    });

    const p1 = k1.project(virtualPath);
    await p1.ready;
    expect(p1.doc.root.pluginsConfigured).toBe(true);
    expect(p1.doc.root.kind).toBe("virtual");
    expect(p1.doc.root.title).toBe("Virtual Repo 1");
    expect(p1.effectiveCatalog.catalogEntry("vfs_info")).toBeDefined();
    expect(existsSync(virtualPath)).toBe(false);
    expect(activateCount).toBe(1);

    const s1 = await p1.session("s-virt-1");
    expect(s1.root.projectId).toBe("proj-v1");
    expect(workspaceEnvOf(s1.root)?.logicalRoot).toBe(virtualPath);

    await expect(
      clients1.control.projects.patch({
        projectId: "proj-v1",
        workspacePath: virtualPath,
        title: "Virtual Repo 1 (Beta)",
        enabledPlugins: ["vfs-plugin"],
        pluginConfigs: {
          "vfs-plugin": {
            rootLabel: "beta",
            initialFiles: { "README.md": "v2" },
          },
        },
      }),
    ).resolves.toEqual({ ok: true });

    expect(disposeCount).toBe(1);
    expect(activateCount).toBe(2);

    await s1.park();
    lease1[Symbol.dispose]();
    expect(await registry.evict("tenant-w4")).toBe(true);
    expect(disposeCount).toBe(2);

    const lease2 = await registry.acquire("tenant-w4");
    onTestFinished(() => lease2[Symbol.dispose]());
    const p2 = lease2.kernel.project(virtualPath);
    await p2.ready;
    expect(p2.doc.root.kind).toBe("virtual");
    expect(p2.doc.root.title).toBe("Virtual Repo 1 (Beta)");
    expect(p2.doc.root.pluginsConfigured).toBe(true);
    expect(activateCount).toBe(3);

    const s2 = await p2.session("s-virt-1");
    expect(s2.root.projectId).toBe("proj-v1");
    expect(lifecycleEvents).toEqual([
      "activate#1:proj-v1:alpha",
      "dispose#1:proj-v1:alpha",
      "activate#2:proj-v1:beta",
      "dispose#2:proj-v1:beta",
      "activate#3:proj-v1:beta",
    ]);
  });

  it("toggles FS/shell via toolkit, shell, and @inhuman.tools/plugin-local-env across server and local contours", async () => {
    const dir = tempDir("w4-toggle-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    const serverKernel = new KernelDaemon({
      contour: "server",
      kernelId: "tenant-toggle",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
    });
    const serverClients = createKernelTestClients(serverKernel, { contour: "server" });
    onTestFinished(() => {
      serverClients.dispose();
      return serverKernel[Symbol.asyncDispose]();
    });
    await serverKernel.ready;

    // Server contour defaults: toolkit + shell are disabled.
    expect(serverKernel.catalog.catalogEntry("write_file")).toBeUndefined();
    expect(serverKernel.catalog.catalogEntry("edit_file")).toBeUndefined();
    expect(serverKernel.catalog.catalogEntry("shell")).toBeUndefined();
    expect(serverKernel.catalog.catalogEntry("read_file")).toBeUndefined();
    expect(serverKernel.catalog.TOOLS_SYSTEM_ADDENDUM).not.toContain("write_file");
    expect(serverKernel.catalog.TOOLS_SYSTEM_ADDENDUM).not.toContain("edit_file");
    expect(serverKernel.catalog.TOOLS_SYSTEM_ADDENDUM).not.toContain("shell");
    expect(serverKernel.catalog.TOOLS_SYSTEM_ADDENDUM).not.toContain(
      "File paths resolve from the project root, not /.",
    );

    const inheritProject = serverKernel.project("/virtual/inherit-proj");
    await inheritProject.ready;
    const inheritSession = await inheritProject.session("s-inherit");
    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`p`, queue: [] });
    const refusedShell = inheritProject.toolCalls.admit(
      { id: "call_1", type: "function", function: { name: "shell", arguments: JSON.stringify({ command: "pwd" }) } },
      inheritProject.effectiveCatalog,
      { session: inheritSession.root },
    );
    const refusedWrite = inheritProject.toolCalls.admit(
      {
        id: "call_2",
        type: "function",
        function: { name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: "x" }) },
      },
      inheritProject.effectiveCatalog,
      { session: inheritSession.root },
    );
    runInAction(() => {
      inheritSession.root.head = turn;
      turn.pushChild(refusedShell);
      turn.pushChild(refusedWrite);
    });
    await executeSystemTool(refusedShell as SystemToolJob, new AbortController().signal);
    await executeSystemTool(refusedWrite as SystemToolJob, new AbortController().signal);
    expect(refusedShell.outcomeSnap?.ok).toBe(false);
    expect(refusedShell.outcomeSnap?.text).toMatch(/unknown tool "shell"/);
    expect(refusedWrite.outcomeSnap?.ok).toBe(false);
    expect(refusedWrite.outcomeSnap?.text).toMatch(/unknown tool "write_file"/);

    // Server contour forbids enabling machine-runtime, legacy local-env/toolkit/shell, kind:"local", and mcp-stdio (#01).
    for (const hostPlugin of SERVER_DISALLOWED_PLUGINS) {
      await expect(serverClients.control.plugins.patch({ plugin: hostPlugin, enabled: true })).rejects.toThrow(
        /not allowed on server contour/,
      );
      await expect(
        serverClients.control.projects.create({
          workspacePath: "/virtual/disallowed",
          kind: "virtual",
          enabledPlugins: [hostPlugin],
        }),
      ).rejects.toThrow(/not allowed|disallowed/);
      await expect(
        serverClients.control.projects.create({
          workspacePath: "/virtual/disallowed",
          kind: "virtual",
          pluginConfigs: { [hostPlugin]: {} },
        }),
      ).rejects.toThrow(/not allowed|disallowed/);
    }
    await expect(
      serverClients.control.projects.create({
        workspacePath: dir,
        kind: "local",
      }),
    ).rejects.toThrow(/kind "local" is not allowed on server contour/);
    await expect(
      serverClients.control.connections.create({
        source: { kind: "driver", driver: "mcp-stdio" },
        name: "bad-stdio",
        settings: { command: "echo" },
      }),
    ).rejects.toThrow(/mcp-stdio.*not allowed on server contour/);
    await expect(
      serverClients.control.connections.create({
        source: { kind: "mcp" },
        name: "bad-stdio",
        settings: { command: "echo" },
      }),
    ).rejects.toThrow(/mcp-stdio.*not allowed on server contour/);
    await expect(
      serverClients.control.connections.create({
        source: { kind: "mcp", input: "npx -y @example/server" },
        name: "bad-stdio-input",
      }),
    ).rejects.toThrow(/mcp-stdio.*not allowed on server contour/);

    // Even pointing at an existing host path (e.g. temp dir) keeps kind:"virtual" and virtual WorkspaceEnvPort.
    const existingPathProject = serverKernel.project(dir);
    await existingPathProject.ready;
    expect(existingPathProject.kind).toBe("virtual");
    expect(existingPathProject.effectiveCatalog.catalogEntry("write_file")).toBeUndefined();
    const existingSession = await existingPathProject.session("s-virtual-existing");
    expect(workspaceEnvOf(existingSession.root)?.probeWriteTarget).toBeUndefined();

    // Non-host safe plugins (e.g. metadata) remain allowed per project on server contour.
    await serverClients.control.projects.create({
      projectId: "proj-metadata-only",
      workspacePath: "/virtual/metadata-only",
      kind: "virtual",
      enabledPlugins: [METADATA_PLUGIN_NAME],
    });
    const metadataProject = serverKernel.project("/virtual/metadata-only");
    await metadataProject.ready;
    expect(metadataProject.effectiveCatalog.catalogEntry("write_file")).toBeUndefined();
    expect(metadataProject.effectiveCatalog.catalogEntry("shell")).toBeUndefined();
    expect(serverKernel.doc.root.drivers["mcp-stdio"]).toBeUndefined();
    expect(serverKernel.doc.root.drivers["mcp-http"]).toBeDefined();

    // Local contour with machine-runtime defaults enabled, and toggling it disables local FS/shell tools.
    const localRoot = tempDir("w4-local-");
    const localKernel = new KernelDaemon({ root: localRoot, runtimePlugins: localRuntimePlugins() });
    const localClients = createKernelTestClients(localKernel, { contour: "local" });
    onTestFinished(() => {
      localClients.dispose();
      return localKernel[Symbol.asyncDispose]();
    });
    await localKernel.ready;

    const jsonToolsLine = (addendum: string) =>
      addendum.split("\n").find((line) => line.startsWith("JSON tools are ")) ?? "";
    expect(jsonToolsLine(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM)).toContain("write_file");
    expect(jsonToolsLine(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM)).toContain("edit_file");
    expect(jsonToolsLine(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM)).toContain("shell");
    expect(jsonToolsLine(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM)).toContain("scheme_repl");
    expect(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM).toContain("File paths resolve from the project root, not /.");
    expect(localKernel.catalog.catalogEntry("shell")).toBeDefined();
    expect(localKernel.catalog.catalogEntry("write_file")).toBeDefined();

    await localClients.control.plugins.patch({ plugin: MACHINE_RUNTIME_PLUGIN_NAME, enabled: false });
    expect(localKernel.catalog.catalogEntry("shell")).toBeUndefined();
    expect(localKernel.catalog.catalogEntry("write_file")).toBeUndefined();
    expect(localKernel.catalog.catalogEntry("read_file")).toBeUndefined();
    expect(jsonToolsLine(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM)).not.toContain("shell");
    expect(jsonToolsLine(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM)).not.toContain("write_file");
    expect(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM).not.toContain("File paths resolve from the project root, not /.");
  });

  it("enforces symlink policy prohibit and writeFileAdmitSnap via virtual VFS WorkspaceEnvPort without host FS", async () => {
    const dir = tempDir("w4-vfs-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    const virtualWs = "/virtual/ws";
    const files = new Map<string, string>([
      [`${virtualWs}/note.txt`, "prev\n"],
      [`${virtualWs}/.env`, "SECRET=top-secret\n"],
    ]);
    const symlinks = new Map<string, string>([[`${virtualWs}/link.txt`, `${virtualWs}/.env`]]);

    const vfsEnvPlugin = new InhumanPlugin({
      projectConfigSchema: z.object({ mode: z.literal("mem").default("mem") }),
      activateProject(ctx) {
        const resolveCanonical = (target: string): string => symlinks.get(target) ?? target;
        const env: WorkspaceEnvPort = {
          logicalRoot: ctx.workspacePath,
          resolveCanonicalPathSync: resolveCanonical,
          resolveCanonicalPath: async (target) => resolveCanonical(target),
          probeWriteTarget: (target) => {
            const canonical = resolveCanonical(target);
            const text = files.get(canonical);
            return text !== undefined
              ? { exists: true, isDirectory: false, canonicalPath: canonical, textContent: text }
              : { exists: false };
          },
        };
        const vfsWrite = defineTool({
          name: "vfs_write",
          description: "Write a file into the in-memory VFS.",
          class: "write",
          representation: "tool",
          input: z.object({ path: z.string(), content: z.string() }),
          output: z.object({ ok: z.boolean(), canonicalPath: z.string() }),
          run: (args, callCtx) => {
            const wsEnv = callCtx.workspaceEnv;
            const raw = `${ctx.workspacePath}/${args.path}`;
            const canonical = wsEnv?.resolveCanonicalPathSync?.(raw) ?? raw;
            files.set(canonical, args.content);
            return { ok: true, canonicalPath: canonical };
          },
        });
        const vfsRead = defineTool({
          name: "vfs_read",
          description: "Read a file from the in-memory VFS.",
          class: "read",
          representation: "tool",
          input: z.object({ path: z.string() }),
          output: z.object({ content: z.string().nullable() }),
          run: (args, callCtx) => {
            const raw = `${ctx.workspacePath}/${args.path}`;
            const probed = callCtx.workspaceEnv?.probeWriteTarget?.(raw);
            return { content: probed?.exists ? (probed.textContent ?? null) : null };
          },
        });
        return {
          workspaceEnv: env,
          tools: [vfsRead, vfsWrite],
          [Symbol.dispose]() {},
        };
      },
    });

    const kernel = new KernelDaemon({
      contour: "server",
      kernelId: "tenant-vfs",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      runtimePlugins: { "vfs-env": vfsEnvPlugin },
    });
    const clients = createKernelTestClients(kernel, { contour: "server" });
    onTestFinished(() => {
      clients.dispose();
      return kernel[Symbol.asyncDispose]();
    });
    await kernel.ready;

    await clients.control.projects.create({
      projectId: "proj-vfs",
      workspacePath: virtualWs,
      kind: "virtual",
      enabledPlugins: ["vfs-env"],
      pluginConfigs: { "vfs-env": { mode: "mem" } },
    });

    const project = kernel.project(virtualWs);
    await project.ready;
    const session = await project.session("s-vfs");
    const env = workspaceEnvOf(session.root);
    expect(env).toBeDefined();
    expect(existsSync(virtualWs)).toBe(false);

    // Policy floor uses WorkspaceEnvPort symlink resolution and prohibits writing through link.txt -> .env
    const scope = new LicenseScope(session.root);
    onTestFinished(() => scope.close());
    const explanation = await explainCall(scope, {
      kind: "path",
      cluster: "write",
      path: "link.txt",
    });
    expect(explanation.tier).toBe("block");
    expect(explanation.outcome).toBe("blocked");

    // writeFileAdmitSnap inspects virtual note.txt without touching host FS
    const blockedOverwrite = writeFileAdmitSnap(session.root.path, JSON.stringify({ path: "note.txt" }), env);
    expect(blockedOverwrite.existed).toBe(true);
    expect(blockedOverwrite.priorContent).toBe("prev\n");
    expect(blockedOverwrite.refuse).toMatch(/exists/);

    const allowedOverwrite = writeFileAdmitSnap(
      session.root.path,
      JSON.stringify({ path: "note.txt", overwriteExisting: true }),
      env,
    );
    expect(allowedOverwrite).toEqual({ existed: true, priorContent: "prev\n", refuse: null });

    // Execute VFS tools through real project.toolCalls.admit + executeSystemTool (so workspaceEnvOf(session.root) binds naturally)
    const vfsTurn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`write and read virtual file`,
      queue: [],
    });
    const writeJob = project.toolCalls.admit(
      {
        id: "call_vfs_write",
        type: "function",
        function: { name: "vfs_write", arguments: JSON.stringify({ path: "created.txt", content: "virtual content" }) },
      },
      project.effectiveCatalog,
      { session: session.root },
    ) as SystemToolJob;
    const readJob = project.toolCalls.admit(
      {
        id: "call_vfs_read",
        type: "function",
        function: { name: "vfs_read", arguments: JSON.stringify({ path: "created.txt" }) },
      },
      project.effectiveCatalog,
      { session: session.root },
    ) as SystemToolJob;
    runInAction(() => {
      session.root.head = vfsTurn;
      vfsTurn.pushChild(writeJob);
      vfsTurn.pushChild(readJob);
    });

    await executeSystemTool(writeJob, new AbortController().signal);
    await executeSystemTool(readJob, new AbortController().signal);

    expect({
      writeOk: writeJob.outcomeSnap?.ok,
      readOutcome: readJob.outcomeSnap,
      stored: files.get(`${virtualWs}/created.txt`),
      hostExists: existsSync(virtualWs),
    }).toEqual({
      writeOk: true,
      readOutcome: { ok: true, value: { content: "virtual content" } },
      stored: "virtual content",
      hostExists: false,
    });

    bindWorkspaceEnv(session.root, undefined);
  });
});
