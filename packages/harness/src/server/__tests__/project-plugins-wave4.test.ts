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
  it("validates virtual project schemas, enforces WorkspaceEnvPort symlink policy & writeFileAdmitSnap, runs VFS tools, and rehydrates across evict", async () => {
    const dir = tempDir("w4-vfs-cfg-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    const virtualPath = "/virtual/wave4-repo";
    const files = new Map<string, string>([
      [`${virtualPath}/note.txt`, "prev\n"],
      [`${virtualPath}/.env`, "SECRET=top-secret\n"],
    ]);
    const symlinks = new Map<string, string>([[`${virtualPath}/link.txt`, `${virtualPath}/.env`]]);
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
        const resolveCanonical = (target: string): string => symlinks.get(target) ?? target;
        const env: WorkspaceEnvPort = {
          logicalRoot: ctx.workspacePath,
          resolveCanonicalPathSync: resolveCanonical,
          resolveCanonicalPath: async (target) => resolveCanonical(target),
          probeWriteTarget: (target) => {
            const canonical = resolveCanonical(target);
            const rel = canonical.startsWith(`${ctx.workspacePath}/`)
              ? canonical.slice(ctx.workspacePath.length + 1)
              : canonical;
            const text = files.get(canonical) ?? cfg.initialFiles[rel];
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
            const raw = `${ctx.workspacePath}/${args.path}`;
            const canonical = callCtx.workspaceEnv?.resolveCanonicalPathSync?.(raw) ?? raw;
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
            const probed = callCtx.workspaceEnv?.probeWriteTarget?.(`${ctx.workspacePath}/${args.path}`);
            return { content: probed?.exists ? (probed.textContent ?? null) : null };
          },
        });
        return {
          workspaceEnv: env,
          tools: [vfsRead, vfsWrite],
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

    const lease1 = await registry.acquire("tenant-w4");
    const k1 = lease1.kernel;
    const clients1 = createKernelTestClients(k1, { contour: "server" });
    onTestFinished(() => clients1.dispose());

    const schemaValidationErrors = {
      badType: await clients1.control.projects
        .create({
          workspacePath: virtualPath,
          kind: "virtual",
          enabledPlugins: ["vfs-plugin"],
          pluginConfigs: { "vfs-plugin": { rootLabel: 123 } },
        })
        .then(
          () => "ok",
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        ),
      missingConfig: await clients1.control.projects
        .create({ workspacePath: virtualPath, kind: "virtual", enabledPlugins: ["vfs-plugin"] })
        .then(
          () => "ok",
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        ),
      unknownPlugin: await clients1.control.projects
        .create({ workspacePath: virtualPath, kind: "virtual", enabledPlugins: ["no-such-plugin"] })
        .then(
          () => "ok",
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        ),
    };

    const configured = await clients1.control.projects.create({
      projectId: "proj-v1",
      workspacePath: virtualPath,
      kind: "virtual",
      title: "Virtual Repo 1",
      enabledPlugins: ["vfs-plugin"],
      pluginConfigs: { "vfs-plugin": { rootLabel: "alpha", initialFiles: { "README.md": "hello" } } },
    });

    const dbRow = await db.get("projects", "proj-v1");
    const p1 = k1.project(virtualPath);
    await p1.ready;
    const s1 = await p1.session("s-virt-1");
    const env = workspaceEnvOf(s1.root);
    const p1Initial = {
      pluginsConfigured: p1.doc.root.pluginsConfigured,
      kind: p1.doc.root.kind,
      title: p1.doc.root.title,
      hasVfsTools:
        p1.effectiveCatalog.catalogEntry("vfs_write") !== undefined &&
        p1.effectiveCatalog.catalogEntry("vfs_read") !== undefined,
      hostExists: existsSync(virtualPath),
      sessionProjectId: s1.root.projectId,
      logicalRoot: env?.logicalRoot,
    };

    // Policy floor uses WorkspaceEnvPort symlink resolution (link.txt -> .env blocked) + writeFileAdmitSnap.
    const scope = new LicenseScope(s1.root);
    onTestFinished(() => scope.close());
    const symlinkExplain = await explainCall(scope, { kind: "path", cluster: "write", path: "link.txt" });
    const blockedOverwrite = writeFileAdmitSnap(s1.root.path, JSON.stringify({ path: "note.txt" }), env);
    const allowedOverwrite = writeFileAdmitSnap(
      s1.root.path,
      JSON.stringify({ path: "note.txt", overwriteExisting: true }),
      env,
    );

    // Real toolCalls.admit + executeSystemTool with WorkspaceEnvPort bound from session.root.
    const vfsTurn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`write and read virtual file`,
      queue: [],
    });
    const writeJob = p1.toolCalls.admit(
      {
        id: "call_vfs_write",
        type: "function",
        function: { name: "vfs_write", arguments: JSON.stringify({ path: "created.txt", content: "virtual content" }) },
      },
      p1.effectiveCatalog,
      { session: s1.root },
    ) as SystemToolJob;
    const readJob = p1.toolCalls.admit(
      {
        id: "call_vfs_read",
        type: "function",
        function: { name: "vfs_read", arguments: JSON.stringify({ path: "created.txt" }) },
      },
      p1.effectiveCatalog,
      { session: s1.root },
    ) as SystemToolJob;
    runInAction(() => {
      s1.root.head = vfsTurn;
      vfsTurn.pushChild(writeJob);
      vfsTurn.pushChild(readJob);
    });
    await executeSystemTool(writeJob, new AbortController().signal);
    await executeSystemTool(readJob, new AbortController().signal);
    bindWorkspaceEnv(s1.root, undefined);

    // Patch config -> disposes #1, activates #2; evict -> disposes #2; re-acquire -> rehydrates #3 from SQLite.
    const patched = await clients1.control.projects.patch({
      projectId: "proj-v1",
      workspacePath: virtualPath,
      title: "Virtual Repo 1 (Beta)",
      enabledPlugins: ["vfs-plugin"],
      pluginConfigs: { "vfs-plugin": { rootLabel: "beta", initialFiles: { "README.md": "v2" } } },
    });
    const countsAfterPatch = { activateCount, disposeCount };

    await s1.park();
    lease1[Symbol.dispose]();
    const evicted = await registry.evict("tenant-w4");
    const disposeCountAfterEvict = disposeCount;

    const lease2 = await registry.acquire("tenant-w4");
    onTestFinished(() => lease2[Symbol.dispose]());
    const p2 = lease2.kernel.project(virtualPath);
    await p2.ready;
    const s2 = await p2.session("s-virt-1");

    expect({
      schemaRejected: {
        badType: schemaValidationErrors.badType !== "ok",
        missingConfig: /missing or invalid config for enabled plugin vfs-plugin/.test(
          schemaValidationErrors.missingConfig,
        ),
        unknownPlugin: /unknown or disallowed plugin|unknown plugin/.test(schemaValidationErrors.unknownPlugin),
      },
      configured,
      dbRow: {
        projectId: dbRow?.projectId,
        kernelId: dbRow?.kernelId,
        kind: dbRow?.kind,
        title: dbRow?.title,
        workspacePath: dbRow?.workspacePath,
        enabledPlugins: JSON.parse(dbRow?.enabledPluginsJson ?? "[]"),
        pluginConfigs: JSON.parse(dbRow?.pluginConfigsJson ?? "{}"),
      },
      p1: p1Initial,
      vfsPolicyAndTools: {
        symlinkTier: symlinkExplain.tier,
        symlinkOutcome: symlinkExplain.outcome,
        blockedOverwrite: {
          existed: blockedOverwrite.existed,
          priorContent: blockedOverwrite.priorContent,
          refusesExists: /exists/.test(blockedOverwrite.refuse ?? ""),
        },
        allowedOverwrite,
        writeOk: writeJob.outcomeSnap?.ok,
        readOutcome: readJob.outcomeSnap,
        stored: files.get(`${virtualPath}/created.txt`),
      },
      lifecycle: {
        patched,
        countsAfterPatch,
        evicted,
        disposeCountAfterEvict,
        p2Kind: p2.doc.root.kind,
        p2Title: p2.doc.root.title,
        p2Configured: p2.doc.root.pluginsConfigured,
        s2ProjectId: s2.root.projectId,
        events: lifecycleEvents,
      },
    }).toEqual({
      schemaRejected: { badType: true, missingConfig: true, unknownPlugin: true },
      configured: { projectId: "proj-v1" },
      dbRow: {
        projectId: "proj-v1",
        kernelId: "tenant-w4",
        kind: "virtual",
        title: "Virtual Repo 1",
        workspacePath: virtualPath,
        enabledPlugins: ["vfs-plugin"],
        pluginConfigs: { "vfs-plugin": { rootLabel: "alpha", initialFiles: { "README.md": "hello" } } },
      },
      p1: {
        pluginsConfigured: true,
        kind: "virtual",
        title: "Virtual Repo 1",
        hasVfsTools: true,
        hostExists: false,
        sessionProjectId: "proj-v1",
        logicalRoot: virtualPath,
      },
      vfsPolicyAndTools: {
        symlinkTier: "block",
        symlinkOutcome: "blocked",
        blockedOverwrite: { existed: true, priorContent: "prev\n", refusesExists: true },
        allowedOverwrite: { existed: true, priorContent: "prev\n", refuse: null },
        writeOk: true,
        readOutcome: { ok: true, value: { content: "virtual content" } },
        stored: "virtual content",
      },
      lifecycle: {
        patched: { ok: true },
        countsAfterPatch: { activateCount: 2, disposeCount: 1 },
        evicted: true,
        disposeCountAfterEvict: 2,
        p2Kind: "virtual",
        p2Title: "Virtual Repo 1 (Beta)",
        p2Configured: true,
        s2ProjectId: "proj-v1",
        events: [
          "activate#1:proj-v1:alpha",
          "dispose#1:proj-v1:alpha",
          "activate#2:proj-v1:beta",
          "dispose#2:proj-v1:beta",
          "activate#3:proj-v1:beta",
        ],
      },
    });
  });

  it("toggles FS/shell via machine-runtime across server and local contours and blocks host-bound plugins/drivers on server", async () => {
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

    // Collect any disallowed host-plugin / local-project / mcp-stdio bypasses.
    const disallowedMisses: string[] = [];
    for (const hostPlugin of SERVER_DISALLOWED_PLUGINS) {
      const checks: Array<[string, Promise<unknown>, RegExp]> = [
        [
          `patch:${hostPlugin}`,
          serverClients.control.plugins.patch({ plugin: hostPlugin, enabled: true }),
          /not allowed on server contour/,
        ],
        [
          `create-enabled:${hostPlugin}`,
          serverClients.control.projects.create({
            workspacePath: "/virtual/disallowed",
            kind: "virtual",
            enabledPlugins: [hostPlugin],
          }),
          /not allowed|disallowed/,
        ],
        [
          `create-config:${hostPlugin}`,
          serverClients.control.projects.create({
            workspacePath: "/virtual/disallowed",
            kind: "virtual",
            pluginConfigs: { [hostPlugin]: {} },
          }),
          /not allowed|disallowed/,
        ],
      ];
      for (const [label, promise, pattern] of checks) {
        const msg = await promise.then(
          () => "ALLOWED",
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
        if (!pattern.test(msg)) disallowedMisses.push(`${label} -> ${msg}`);
      }
    }
    const serverBlocks: Array<[string, Promise<unknown>, RegExp]> = [
      [
        "kind:local",
        serverClients.control.projects.create({ workspacePath: dir, kind: "local" }),
        /kind "local" is not allowed on server contour/,
      ],
      [
        "driver:mcp-stdio",
        serverClients.control.connections.create({
          source: { kind: "driver", driver: "mcp-stdio" },
          name: "bad-stdio",
          settings: { command: "echo" },
        }),
        /mcp-stdio.*not allowed on server contour/,
      ],
      [
        "mcp:command",
        serverClients.control.connections.create({
          source: { kind: "mcp" },
          name: "bad-stdio",
          settings: { command: "echo" },
        }),
        /mcp-stdio.*not allowed on server contour/,
      ],
      [
        "mcp:npx-input",
        serverClients.control.connections.create({
          source: { kind: "mcp", input: "npx -y @example/server" },
          name: "bad-stdio-input",
        }),
        /mcp-stdio.*not allowed on server contour/,
      ],
    ];
    for (const [label, promise, pattern] of serverBlocks) {
      const msg = await promise.then(
        () => "ALLOWED",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      if (!pattern.test(msg)) disallowedMisses.push(`${label} -> ${msg}`);
    }

    const existingPathProject = serverKernel.project(dir);
    await existingPathProject.ready;
    const existingSession = await existingPathProject.session("s-virtual-existing");

    await serverClients.control.projects.create({
      projectId: "proj-metadata-only",
      workspacePath: "/virtual/metadata-only",
      kind: "virtual",
      enabledPlugins: [METADATA_PLUGIN_NAME],
    });
    const metadataProject = serverKernel.project("/virtual/metadata-only");
    await metadataProject.ready;

    // Local contour with machine-runtime enabled by default, then toggled off.
    const localKernel = new KernelDaemon({ root: tempDir("w4-local-"), runtimePlugins: localRuntimePlugins() });
    const localClients = createKernelTestClients(localKernel, { contour: "local" });
    onTestFinished(() => {
      localClients.dispose();
      return localKernel[Symbol.asyncDispose]();
    });
    await localKernel.ready;

    const jsonToolsLine = (addendum: string) =>
      addendum.split("\n").find((line) => line.startsWith("JSON tools are ")) ?? "";
    const localBefore = {
      toolsLineHasFs: ["write_file", "edit_file", "shell", "scheme_repl"].every((tool) =>
        jsonToolsLine(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM).includes(tool),
      ),
      hasFsAddendum: localKernel.catalog.TOOLS_SYSTEM_ADDENDUM.includes(
        "File paths resolve from the project root, not /.",
      ),
      hasShellAndWrite:
        localKernel.catalog.catalogEntry("shell") !== undefined &&
        localKernel.catalog.catalogEntry("write_file") !== undefined,
    };

    await localClients.control.plugins.patch({ plugin: MACHINE_RUNTIME_PLUGIN_NAME, enabled: false });
    const localAfterDisable = {
      fsToolsPresent: ["shell", "write_file", "read_file"].filter(
        (name) => localKernel.catalog.catalogEntry(name) !== undefined,
      ),
      toolsLineHasShellOrWrite:
        jsonToolsLine(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM).includes("shell") ||
        jsonToolsLine(localKernel.catalog.TOOLS_SYSTEM_ADDENDUM).includes("write_file"),
      hasFsAddendum: localKernel.catalog.TOOLS_SYSTEM_ADDENDUM.includes(
        "File paths resolve from the project root, not /.",
      ),
    };

    const serverAddendum = serverKernel.catalog.TOOLS_SYSTEM_ADDENDUM;
    expect({
      serverFsTools: ["write_file", "edit_file", "shell", "read_file"].filter(
        (name) => serverKernel.catalog.catalogEntry(name) !== undefined,
      ),
      serverAddendumClean:
        !serverAddendum.includes("write_file") &&
        !serverAddendum.includes("edit_file") &&
        !serverAddendum.includes("shell") &&
        !serverAddendum.includes("File paths resolve from the project root, not /."),
      refusedShell: {
        ok: refusedShell.outcomeSnap?.ok,
        unknown: /unknown tool "shell"/.test(refusedShell.outcomeSnap?.text ?? ""),
      },
      refusedWrite: {
        ok: refusedWrite.outcomeSnap?.ok,
        unknown: /unknown tool "write_file"/.test(refusedWrite.outcomeSnap?.text ?? ""),
      },
      disallowedMisses,
      existingHostPathVirtual: {
        kind: existingPathProject.kind,
        writeFile: existingPathProject.effectiveCatalog.catalogEntry("write_file"),
        probeWriteTarget: workspaceEnvOf(existingSession.root)?.probeWriteTarget,
      },
      metadataAndDrivers: {
        metaHasFs:
          metadataProject.effectiveCatalog.catalogEntry("write_file") !== undefined ||
          metadataProject.effectiveCatalog.catalogEntry("shell") !== undefined,
        hasMcpStdio: serverKernel.doc.root.drivers["mcp-stdio"] !== undefined,
        hasMcpHttp: serverKernel.doc.root.drivers["mcp-http"] !== undefined,
      },
      localBefore,
      localAfterDisable,
    }).toEqual({
      serverFsTools: [],
      serverAddendumClean: true,
      refusedShell: { ok: false, unknown: true },
      refusedWrite: { ok: false, unknown: true },
      disallowedMisses: [],
      existingHostPathVirtual: { kind: "virtual", writeFile: undefined, probeWriteTarget: undefined },
      metadataAndDrivers: { metaHasFs: false, hasMcpStdio: false, hasMcpHttp: true },
      localBefore: { toolsLineHasFs: true, hasFsAddendum: true, hasShellAndWrite: true },
      localAfterDisable: { fsToolsPresent: [], toolsLineHasShellOrWrite: false, hasFsAddendum: false },
    });
  });
});
