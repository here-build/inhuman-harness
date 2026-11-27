/**
 * Wave 5A (#51) plugin surface integration tests:
 * 1. Local & server plugin skills (0 disk reads on server), static + project envCapabilities in scheme_repl,
 *    and InhumanAction invocation + enable gating.
 * 2. `exclusiveSlots` collision captured into `InstalledPlugin.problem` without crashing `KernelDaemon`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { EnvCapability } from "@here.build/arrival";
import { prompt } from "@inhuman.tools/harness-commons";
import {
  ProgrammaticJob,
  reactChunks,
  responseCall,
  SessionSystemPrompt,
  SessionTurn,
} from "@inhuman.tools/harness-model";
import { InhumanAction, InhumanPlugin } from "@inhuman.tools/plugin-sdk";
import { SqliteKvStore } from "@inhuman.tools/scope-plane-sqlite";
import { runInAction, when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import { createKernelTestClients } from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../daemon/project/ProjectDaemon.js";
import { HostRuntimePluginCatalog } from "../portable-server.js";
import { MemorySecretsVault } from "../secrets.js";
import { attachScriptedModel, modelOf, scriptedConnectionId } from "../testkit/scripted-model.js";

const CUA_ROOT = fileURLToPath(new URL("../../../../../plugins/inhuman-plugin-cua", import.meta.url));
const TIMEOUT = 8_000;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Wave 5A plugin surface integration (#51)", () => {
  it("expands local /cua and warmed server plugin skills (0 disk reads), injects static+project envCapabilities into scheme_repl, and gates InhumanAction", async () => {
    // 1. Local contour: CUA plugin skill discovery & prompt expansion.
    const localKernelDir = tempDir("w5-cua-k-");
    const localWorkspace = tempDir("w5-cua-ws-");
    mkdirSync(join(localKernelDir, "node_modules", "@inhuman.tools"), { recursive: true });
    symlinkSync(CUA_ROOT, join(localKernelDir, "node_modules", "@inhuman.tools", "plugin-cua"));
    writeFileSync(
      join(localKernelDir, "package.json"),
      JSON.stringify({ name: "harness-kernel", private: true, dependencies: { "@inhuman.tools/plugin-cua": "0.0.0" } }),
    );
    writeFileSync(join(localKernelDir, "config.json"), JSON.stringify({ connections: {} }));

    const localKernel = new KernelDaemon(localKernelDir);
    const localClients = createKernelTestClients(localKernel);
    onTestFinished(() => {
      localClients.dispose();
      return localKernel[Symbol.asyncDispose]();
    });
    await localKernel.ready;

    const localProject = new ProjectDaemon(localKernel, localWorkspace);
    onTestFinished(() => localProject[Symbol.dispose]());
    await localProject.ready;

    const localSession = await localProject.session("s-cua");
    onTestFinished(() => localSession[Symbol.dispose]());
    const cuaModel = attachScriptedModel(localKernel, localSession);
    await localClients.runtime.sessions.patchSettings({
      sessionId: "s-cua",
      connectionId: scriptedConnectionId(),
      model: "grok-4.6",
    });

    cuaModel.reply({ text: "ok" });
    await localClients.runtime.turns.start({ sessionId: "s-cua", prompt: "/cua click save" });
    await when(() => localSession.root.head?.reducerExited === true, { timeout: TIMEOUT });

    const cuaRaw = readFileSync(join(CUA_ROOT, "skills", "cua", "SKILL.md"), "utf8");
    const cuaBody = cuaRaw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
    const cuaDerived = String(localSession.root.head?.derivedMessage ?? "");

    // 2. Server contour: warmed bundled skills (0 disk reads) + static/dynamic envCapabilities + InhumanAction gating.
    const serverDir = tempDir("w5-srv-");
    const bundledDir = join(serverDir, "w5-bundled");
    mkdirSync(join(bundledDir, "skills", "w5-skill"), { recursive: true });
    writeFileSync(join(bundledDir, "package.json"), JSON.stringify({ name: "@test/w5-bundled", version: "1.0.0" }));
    writeFileSync(
      join(bundledDir, "plugin.json"),
      JSON.stringify({
        name: "w5-bundled",
        description: "Bundled server skill test",
        extensions: { "tools.inhuman": { skills: ["./skills/w5-skill"] } },
      }),
    );
    writeFileSync(
      join(bundledDir, "skills", "w5-skill", "SKILL.md"),
      "---\nname: w5-skill\ndescription: Cached server skill\n---\nSERVER_SKILL_BODY_MARKER\n",
    );

    const staticCap = EnvCapability.define("wave5/static-cap", {
      symbols: (symbol, sz) => ({
        "wave5/static": symbol.rosetta`wave5/static: prefix text with STATIC:`(
          { input: [sz.string], output: [sz.string], provenance: "source" },
          (text: string) => `STATIC:${text}`,
        ),
      }),
    });
    const dynamicCap = EnvCapability.define("wave5/dynamic-cap", {
      symbols: (symbol, sz) => ({
        "wave5/dynamic": symbol.rosetta`wave5/dynamic: prefix text with DYNAMIC:`(
          { input: [sz.string], output: [sz.string], provenance: "source" },
          (text: string) => `DYNAMIC:${text}`,
        ),
      }),
    });
    const surfacePlugin = new InhumanPlugin({
      envCapabilities: [staticCap],
      actions: [
        new InhumanAction({
          name: "greet",
          description: "Greet caller",
          input: z.object({ who: z.string() }),
          run: (args, ctx) => ({ greeting: `hello ${args.who}`, sessionId: ctx.sessionId, scope: ctx.scope }),
        }),
      ],
      activateProject: async () => ({
        envCapabilities: [dynamicCap],
        [Symbol.dispose]() {},
      }),
    });

    const hostCatalog = await new HostRuntimePluginCatalog({
      bundledPlugins: [{ npmName: "@test/w5-bundled", rootPath: bundledDir }],
    }).warm();
    const db = new SqliteKvStore(join(serverDir, "harness.db"));
    onTestFinished(() => db.close());

    hostCatalog.cache.resetDiskReadCount();
    const catalogOpts = hostCatalog.kernelOptions();
    const serverKernel = new KernelDaemon({
      contour: "server",
      kernelId: "srv-w5-surface",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      ...catalogOpts,
      runtimePlugins: { ...catalogOpts.runtimePlugins, "surface-plugin": surfacePlugin },
    });
    const serverClients = createKernelTestClients(serverKernel);
    onTestFinished(() => {
      serverClients.dispose();
      return serverKernel[Symbol.asyncDispose]();
    });
    await serverKernel.ready;

    await serverClients.control.projects.create({
      projectId: "proj-srv-surface",
      workspacePath: "/virtual/srv-surface",
      kind: "virtual",
      enabledPlugins: ["w5-bundled", "surface-plugin"],
    });
    const serverProject = serverKernel.project("/virtual/srv-surface");
    await serverProject.ready;

    const serverSession = await serverProject.session("s-srv-surface");
    onTestFinished(() => serverSession[Symbol.dispose]());
    const srvModel = attachScriptedModel(serverKernel, serverSession);
    await serverClients.runtime.sessions.patchSettings({
      sessionId: "s-srv-surface",
      connectionId: scriptedConnectionId(),
      model: "grok-4.6",
    });

    // 2a. Warmed skill expansion (0 disk reads).
    srvModel.reply({ text: "done" });
    await serverClients.runtime.turns.start({ sessionId: "s-srv-surface", prompt: "/w5-skill verify cache" });
    await when(() => serverSession.root.head?.reducerExited === true, { timeout: TIMEOUT });
    const srvDerived = String(serverSession.root.head?.derivedMessage ?? "");
    const diskReadsAfterSkill = hostCatalog.cache.diskReadCount;

    // 2b. Static + activateProject envCapabilities inside scheme_repl.
    const capTurn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`run env capabilities`,
    });
    runInAction(() => {
      serverSession.root.head = capTurn;
    });
    await when(() => reactChunks(capTurn).length > 0, { timeout: TIMEOUT });
    modelOf(serverSession).reply({
      calls: [
        responseCall(
          "repl-1",
          "scheme_repl",
          JSON.stringify({ expr: '(string-append (wave5/static "ab") "|" (wave5/dynamic "cd"))' }),
        ),
      ],
    });
    const program = () =>
      reactChunks(capTurn).find((chunk): chunk is ProgrammaticJob => chunk instanceof ProgrammaticJob);
    await when(() => program()?.completed === true, { timeout: TIMEOUT });
    modelOf(serverSession).reply({ text: "finished" });
    await when(() => capTurn.reducerExited === true, { timeout: TIMEOUT });

    // 2c. InhumanAction invocation before & after disabling the plugin.
    const actionEnabledRes = await serverClients.runtime.plugins.invoke({
      sessionId: "s-srv-surface",
      plugin: "surface-plugin",
      action: "greet",
      input: { who: "world" },
    });
    await serverClients.control.projects.patch({ projectId: "proj-srv-surface", enabledPlugins: [] });
    const actionDisabledRes = await serverClients.runtime.plugins.invoke({
      sessionId: "s-srv-surface",
      plugin: "surface-plugin",
      action: "greet",
      input: { who: "world" },
    });

    expect({
      localCuaLocation: localSession.root.skills.find((s) => s.name === "cua")?.location ?? "",
      localCuaExpanded:
        cuaDerived.includes('<skill name="cua" location="plugin://cua/') &&
        cuaDerived.includes(cuaBody) &&
        cuaDerived.includes("click save"),
      serverSkillLocation: serverSession.root.skills.find((s) => s.name === "w5-skill")?.location ?? "",
      serverSkillExpanded:
        srvDerived.includes('<skill name="w5-skill" location="plugin://w5-bundled/') &&
        srvDerived.includes("SERVER_SKILL_BODY_MARKER") &&
        srvDerived.includes("verify cache"),
      diskReadsAfterSkill,
      envCapOutputMatches: (program()?.resultText() ?? "").includes("STATIC:ab|DYNAMIC:cd"),
      actionEnabledRes,
      actionDisabledRes,
    }).toEqual({
      localCuaLocation: expect.stringMatching(/^plugin:\/\/cua\//),
      localCuaExpanded: true,
      serverSkillLocation: expect.stringMatching(/^plugin:\/\/w5-bundled\//),
      serverSkillExpanded: true,
      diskReadsAfterSkill: 0,
      envCapOutputMatches: true,
      actionEnabledRes: { ok: true, value: { greeting: "hello world", sessionId: "s-srv-surface", scope: "session" } },
      actionDisabledRes: { ok: false, error: "plugin surface-plugin is not enabled" },
    });
  }, 20_000);

  it("captures exclusiveSlots conflicts into InstalledPlugin.problem without crashing KernelDaemon", async () => {
    const system = tempDir("w5-slots-");
    mkdirSync(join(system, "node_modules", "slot-alpha"), { recursive: true });
    mkdirSync(join(system, "node_modules", "slot-beta"), { recursive: true });

    const writeSlotPkg = (pkgName: string, pluginName: string) => {
      const root = join(system, "node_modules", pkgName);
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: pkgName, version: "1.0.0", type: "module" }));
      writeFileSync(
        join(root, "plugin.json"),
        JSON.stringify({
          name: pluginName,
          extensions: {
            "tools.inhuman": { exclusiveSlots: ["memory-slot"], plugins: [{ importPath: "./plugin.js" }] },
          },
        }),
      );
      writeFileSync(
        join(root, "plugin.js"),
        `export default { apiVersion: 1, exclusiveSlots: ["memory-slot"], tools: [] };\n`,
      );
    };
    writeSlotPkg("slot-alpha", "slot-alpha");
    writeSlotPkg("slot-beta", "slot-beta");

    writeFileSync(
      join(system, "package.json"),
      JSON.stringify({
        name: "harness-kernel",
        private: true,
        dependencies: { "slot-alpha": "0.0.0", "slot-beta": "0.0.0" },
      }),
    );
    writeFileSync(join(system, "config.json"), JSON.stringify({ connections: {} }));

    const kernel = new KernelDaemon(system);
    onTestFinished(() => kernel[Symbol.asyncDispose]());
    await kernel.ready;

    await when(
      () =>
        (kernel.doc.root.plugins["slot-alpha"]?.problem ?? "").includes("memory-slot") ||
        (kernel.doc.root.plugins["slot-beta"]?.problem ?? "").includes("memory-slot"),
      { timeout: TIMEOUT },
    );

    const problems = `${kernel.doc.root.plugins["slot-alpha"]?.problem ?? ""}\n${kernel.doc.root.plugins["slot-beta"]?.problem ?? ""}`;
    expect({ hasConflict: problems.includes("memory-slot"), destroyed: kernel.doc.isDestroyed }).toEqual({
      hasConflict: true,
      destroyed: false,
    });
  }, 15_000);
});
