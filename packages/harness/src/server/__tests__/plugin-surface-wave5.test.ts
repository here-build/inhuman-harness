/**
 * Wave 5A (#51) plugin surface integration tests:
 * 1. Plugin skills (`surface.skills`) discovery & expansion on `local` (CUA) and `server` (warmed bundle, 0 disk reads).
 * 2. Plugin `envCapabilities` (static + `activateProject`) callable in `scheme_repl`.
 * 3. Plugin `InhumanAction` invocation via `runtime.plugins.invoke` and enable gating.
 * 4. `exclusiveSlots` collision captured into `InstalledPlugin.problem` without crashing `KernelDaemon`.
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
  it("discovers and expands /cua on local contour and warmed bundled plugin skills on server contour with 0 disk reads", async () => {
    const localKernelDir = tempDir("w5-cua-k-");
    const localWorkspace = tempDir("w5-cua-ws-");
    mkdirSync(join(localKernelDir, "node_modules", "@inhuman.tools"), { recursive: true });
    symlinkSync(CUA_ROOT, join(localKernelDir, "node_modules", "@inhuman.tools", "plugin-cua"));
    writeFileSync(
      join(localKernelDir, "package.json"),
      JSON.stringify({
        name: "harness-kernel",
        private: true,
        dependencies: { "@inhuman.tools/plugin-cua": "0.0.0" },
      }),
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

    const cuaSkill = localSession.root.skills.find((skill) => skill.name === "cua");
    expect(cuaSkill?.location).toMatch(/^plugin:\/\/cua\//);

    cuaModel.reply({ text: "ok" });
    await localClients.runtime.turns.start({ sessionId: "s-cua", prompt: "/cua click save" });
    await when(() => localSession.root.head?.reducerExited === true, { timeout: TIMEOUT });

    const cuaRaw = readFileSync(join(CUA_ROOT, "skills", "cua", "SKILL.md"), "utf8");
    const cuaBody = cuaRaw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
    const cuaDerived = String(localSession.root.head?.derivedMessage ?? "");
    expect(cuaDerived).toContain('<skill name="cua" location="plugin://cua/');
    expect(cuaDerived).toContain(cuaBody);
    expect(cuaDerived).toContain("click save");

    // Server contour: warmed bundled plugin skills expand with 0 disk reads.
    const serverDir = tempDir("w5-srv-");
    const bundledDir = join(serverDir, "w5-bundled");
    mkdirSync(join(bundledDir, "skills", "w5-skill"), { recursive: true });
    writeFileSync(join(bundledDir, "package.json"), JSON.stringify({ name: "@test/w5-bundled", version: "1.0.0" }));
    writeFileSync(
      join(bundledDir, "plugin.json"),
      JSON.stringify({
        name: "w5-bundled",
        description: "Bundled server skill test",
        extensions: {
          "tools.inhuman": {
            skills: ["./skills/w5-skill"],
          },
        },
      }),
    );
    writeFileSync(
      join(bundledDir, "skills", "w5-skill", "SKILL.md"),
      "---\nname: w5-skill\ndescription: Cached server skill\n---\nSERVER_SKILL_BODY_MARKER\n",
    );

    const hostCatalog = await new HostRuntimePluginCatalog({
      bundledPlugins: [{ npmName: "@test/w5-bundled", rootPath: bundledDir }],
    }).warm();
    const db = new SqliteKvStore(join(serverDir, "harness.db"));
    onTestFinished(() => db.close());

    hostCatalog.cache.resetDiskReadCount();
    const serverKernel = new KernelDaemon({
      contour: "server",
      kernelId: "srv-w5-skills",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      ...hostCatalog.kernelOptions(),
    });
    const serverClients = createKernelTestClients(serverKernel);
    onTestFinished(() => {
      serverClients.dispose();
      return serverKernel[Symbol.asyncDispose]();
    });
    await serverKernel.ready;

    await serverClients.control.projects.create({
      projectId: "proj-srv-skill",
      workspacePath: "/virtual/srv-skill",
      kind: "virtual",
      enabledPlugins: ["w5-bundled"],
    });
    const serverProject = serverKernel.project("/virtual/srv-skill");
    await serverProject.ready;

    const serverSession = await serverProject.session("s-srv-skill");
    onTestFinished(() => serverSession[Symbol.dispose]());
    const srvModel = attachScriptedModel(serverKernel, serverSession);
    await serverClients.runtime.sessions.patchSettings({
      sessionId: "s-srv-skill",
      connectionId: scriptedConnectionId(),
      model: "grok-4.6",
    });

    expect(serverSession.root.skills.find((skill) => skill.name === "w5-skill")?.location).toMatch(
      /^plugin:\/\/w5-bundled\//,
    );

    srvModel.reply({ text: "done" });
    await serverClients.runtime.turns.start({ sessionId: "s-srv-skill", prompt: "/w5-skill verify cache" });
    await when(() => serverSession.root.head?.reducerExited === true, { timeout: TIMEOUT });

    const srvDerived = String(serverSession.root.head?.derivedMessage ?? "");
    expect(srvDerived).toContain('<skill name="w5-skill" location="plugin://w5-bundled/');
    expect(srvDerived).toContain("SERVER_SKILL_BODY_MARKER");
    expect(srvDerived).toContain("verify cache");
    expect(hostCatalog.cache.diskReadCount).toBe(0);
  }, 20_000);

  it("injects static and activateProject envCapabilities into scheme_repl inside a session", async () => {
    const dir = tempDir("w5-envcap-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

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

    const envPlugin = new InhumanPlugin({
      envCapabilities: [staticCap],
      activateProject: async () => ({
        envCapabilities: [dynamicCap],
        [Symbol.dispose]() {},
      }),
    });

    const kernel = new KernelDaemon({
      contour: "server",
      kernelId: "srv-envcap",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      runtimePlugins: { "envcap-plugin": envPlugin },
    });
    const clients = createKernelTestClients(kernel);
    onTestFinished(() => {
      clients.dispose();
      return kernel[Symbol.asyncDispose]();
    });
    await kernel.ready;

    await clients.control.projects.create({
      projectId: "proj-envcap",
      workspacePath: "/virtual/envcap",
      kind: "virtual",
      enabledPlugins: ["envcap-plugin"],
    });
    const project = kernel.project("/virtual/envcap");
    await project.ready;

    const session = await project.session("s-envcap");
    onTestFinished(() => session[Symbol.dispose]());
    attachScriptedModel(kernel, session);
    await clients.runtime.sessions.patchSettings({
      sessionId: "s-envcap",
      connectionId: scriptedConnectionId(),
      model: "grok-4.6",
    });

    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`run env capabilities`,
    });
    runInAction(() => {
      session.root.head = turn;
    });

    await when(() => reactChunks(turn).length > 0, { timeout: TIMEOUT });
    modelOf(session).reply({
      calls: [
        responseCall(
          "repl-1",
          "scheme_repl",
          JSON.stringify({
            expr: '(string-append (wave5/static "ab") "|" (wave5/dynamic "cd"))',
          }),
        ),
      ],
    });
    const program = () => reactChunks(turn).find((chunk): chunk is ProgrammaticJob => chunk instanceof ProgrammaticJob);
    await when(() => program()?.completed === true, { timeout: TIMEOUT });
    modelOf(session).reply({ text: "finished" });
    await when(() => turn.reducerExited === true, { timeout: TIMEOUT });

    expect(program()?.resultText()).toContain("STATIC:ab|DYNAMIC:cd");
  }, 15_000);

  it("invokes InhumanAction via runtime.plugins.invoke and respects plugin enable gating", async () => {
    const dir = tempDir("w5-action-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    const actionPlugin = new InhumanPlugin({
      actions: [
        new InhumanAction({
          name: "greet",
          description: "Greet caller",
          input: z.object({ who: z.string() }),
          run: (args, ctx) => ({
            greeting: `hello ${args.who}`,
            sessionId: ctx.sessionId,
            scope: ctx.scope,
          }),
        }),
      ],
    });

    const kernel = new KernelDaemon({
      contour: "server",
      kernelId: "srv-action",
      db,
      ownsDb: false,
      secrets: new MemorySecretsVault(),
      runtimePlugins: { "action-plugin": actionPlugin },
    });
    const clients = createKernelTestClients(kernel);
    onTestFinished(() => {
      clients.dispose();
      return kernel[Symbol.asyncDispose]();
    });
    await kernel.ready;

    await clients.control.projects.create({
      projectId: "proj-action",
      workspacePath: "/virtual/action",
      kind: "virtual",
      enabledPlugins: ["action-plugin"],
    });
    const project = kernel.project("/virtual/action");
    await project.ready;
    const session = await project.session("s-act");
    onTestFinished(() => session[Symbol.dispose]());

    const okRes = await clients.runtime.plugins.invoke({
      sessionId: "s-act",
      plugin: "action-plugin",
      action: "greet",
      input: { who: "world" },
    });
    expect(okRes).toEqual({
      ok: true,
      value: {
        greeting: "hello world",
        sessionId: "s-act",
        scope: "session",
      },
    });

    await clients.control.projects.patch({
      projectId: "proj-action",
      enabledPlugins: [],
    });
    const disabledRes = await clients.runtime.plugins.invoke({
      sessionId: "s-act",
      plugin: "action-plugin",
      action: "greet",
      input: { who: "world" },
    });
    expect(disabledRes).toEqual({
      ok: false,
      error: "plugin action-plugin is not enabled",
    });
  }, 15_000);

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
            "tools.inhuman": {
              exclusiveSlots: ["memory-slot"],
              plugins: [{ importPath: "./plugin.js" }],
            },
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
        dependencies: {
          "slot-alpha": "0.0.0",
          "slot-beta": "0.0.0",
        },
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

    const alphaProblem = kernel.doc.root.plugins["slot-alpha"]?.problem ?? "";
    const betaProblem = kernel.doc.root.plugins["slot-beta"]?.problem ?? "";
    expect(`${alphaProblem}\n${betaProblem}`).toContain("memory-slot");
    expect(kernel.doc.isDestroyed).toBe(false);
  }, 15_000);
});
