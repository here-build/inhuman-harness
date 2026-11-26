import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EvalTrace, traceToRegions } from "@here.build/arrival-provenance";
import { evalProgramOf, findEvalTurnByRequestId, isWorkflowLeafMeta } from "@inhuman.tools/harness-model";
import { replayScheme } from "@inhuman.tools/harness-scheme/replay";
import {
  createMachineRuntimePlugin,
  MACHINE_RUNTIME_BOTS,
  MACHINE_RUNTIME_PLUGIN_NAME,
  MACHINE_RUNTIME_TOOL_NAMES,
} from "@inhuman.tools/plugin-machine-runtime";
import { SYSTEM_BOTS_PLUGIN_NAME } from "@inhuman.tools/plugin-system-bots";
import { when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { workspaceEnvOf } from "#harness/tool-runtime/index.js";

import { localRuntimePlugins } from "./helpers/local-plugins.js";
import { createKernelTestClients, isRpcContractError } from "./rpc-test-helper.js";
import { defaultBotsHome } from "../daemon/bots/paths.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { loadCompactProgram } from "../daemon/session/compact.js";
import { packageStrategyPath, resolveCompactStrategyPath } from "../defaults/index.js";
import { METADATA_PLUGIN_NAME } from "../system-plugins/index.js";

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("environment split regression", () => {
  it("blocks (require)/(load), local plugins, statusline, and external paths on server contour", async () => {
    expect(
      () =>
        new KernelDaemon({
          contour: "server",
          kernelId: "env-split-disallow",
          runtimePlugins: { [MACHINE_RUNTIME_PLUGIN_NAME]: createMachineRuntimePlugin() },
        }),
    ).toThrow(/not allowed on server contour/);

    const hostDir = tempDir("env-split-host-");
    const outsideDir = tempDir("env-split-out-");
    writeFileSync(join(hostDir, "secret.scm"), "(define secret-token 99)\n", "utf8");
    writeFileSync(
      join(outsideDir, "outside.scm"),
      '(define (compact c f) (list (cons "OUTSIDE_EXTERNAL_MARKER" #f)))\n',
      "utf8",
    );

    const serverKernel = new KernelDaemon({
      contour: "server",
      kernelId: "env-split-server",
    });
    const clients = createKernelTestClients(serverKernel);
    onTestFinished(() => {
      clients.dispose();
      return serverKernel[Symbol.asyncDispose]();
    });
    await serverKernel.ready;

    await expect(clients.control.kernel.patchConfig({ statusline: "echo leaked" })).rejects.toThrow(
      /not allowed on server contour/,
    );
    await expect(clients.control.kernel.patchConfig({ statuslineRefresh: "turn" })).rejects.toThrow(
      /not allowed on server contour/,
    );
    const badCompact = await clients.control.kernel
      .patchConfig({ compact: "../outside.scm" })
      .catch((error: unknown) => error);
    expect(isRpcContractError(badCompact)).toBe(true);
    expect(badCompact).toMatchObject({ code: "BAD_REQUEST" });

    const badClassifier = await clients.control.kernel
      .patchConfig({ autoModeClassifier: join(outsideDir, "classifier.txt") })
      .catch((error: unknown) => error);
    expect(isRpcContractError(badClassifier)).toBe(true);
    expect(badClassifier).toMatchObject({ code: "BAD_REQUEST" });

    expect(() => resolveCompactStrategyPath("../outside.scm", hostDir, { allowExternalPaths: false })).toThrow();
    const blockedCompact = loadCompactProgram("../outside.scm", hostDir, { allowExternalPaths: false });
    expect(blockedCompact.sourcePath).toBe(packageStrategyPath());
    expect(blockedCompact.source).not.toContain("OUTSIDE_EXTERNAL_MARKER");

    const project = serverKernel.project(hostDir);
    await project.ready;
    expect(project.kind).toBe("virtual");

    const session = await project.session("s-srv-require");
    expect(workspaceEnvOf(session.root)?.readModuleFile).toBeUndefined();

    await clients.control.sessions.eval({
      sessionId: "s-srv-require",
      requestId: "req-srv-req",
      expr: '(require "./secret.scm")',
      policy: "yolo",
    });
    const reqTurn = findEvalTurnByRequestId(session.root, "req-srv-req")!;
    const reqProgram = evalProgramOf(reqTurn)!;
    await when(() => reqProgram.completed && reqTurn.reducerExited, { timeout: 10_000 });
    expect(reqProgram.outcomeSnap?.ok).toBe(false);
    expect(reqProgram.modules).toEqual({});

    await clients.control.sessions.eval({
      sessionId: "s-srv-require",
      requestId: "req-srv-load",
      expr: '(load "./secret.scm")',
      policy: "yolo",
    });
    const loadTurn = findEvalTurnByRequestId(session.root, "req-srv-load")!;
    const loadProgram = evalProgramOf(loadTurn)!;
    await when(() => loadProgram.completed && loadTurn.reducerExited, { timeout: 10_000 });
    expect(loadProgram.outcomeSnap?.ok).toBe(false);
    expect(loadProgram.modules).toEqual({});
  });

  it("boots bare KernelDaemon with 0 local tools/bots, virtual workspaceEnv, neutral addendum, and clean eval", async () => {
    const kernelRoot = tempDir("env-split-bare-k-");
    const ws = tempDir("env-split-bare-ws-");
    writeFileSync(join(ws, "AGENTS.md"), "Do not read on bare virtual kernel.\n", "utf8");

    const bare = new KernelDaemon({ root: kernelRoot });
    const bareClients = createKernelTestClients(bare);
    onTestFinished(() => {
      bareClients.dispose();
      return bare[Symbol.asyncDispose]();
    });
    await bare.ready;

    await bareClients.control.kernel.patchConfig({ statusline: "echo SHOULD_NOT_RUN" });

    for (const toolName of MACHINE_RUNTIME_TOOL_NAMES) {
      expect(bare.catalog.catalogEntry(toolName)).toBeUndefined();
    }
    for (const bot of [...MACHINE_RUNTIME_BOTS.map((b) => b.name), "web-research"]) {
      expect(bare.catalog.recipe(bot)).toBeUndefined();
    }
    expect(bare.catalog.TOOLS_SYSTEM_ADDENDUM).toContain("After the tools you need have answered");
    expect(bare.catalog.TOOLS_SYSTEM_ADDENDUM).not.toContain("File paths resolve from the project root");
    expect(bare.catalog.TOOLS_SYSTEM_ADDENDUM).not.toContain("write_file");
    expect(bare.catalog.TOOLS_SYSTEM_ADDENDUM).not.toContain("shell");

    const project = bare.project(ws);
    await project.ready;
    expect(project.workspaceEnv?.readModuleFile).toBeUndefined();
    expect(project.workspaceEnv?.probeWriteTarget).toBeUndefined();
    expect(project.workspaceEnv?.runStatusline).toBeUndefined();

    const session = await project.session("s-bare");
    expect(workspaceEnvOf(session.root)?.readModuleFile).toBeUndefined();
    expect(session.root.statuslineLeft).toBe("");

    await bareClients.control.sessions.eval({
      sessionId: "s-bare",
      requestId: "req-bare-math",
      expr: "(+ 20 22)",
      policy: "yolo",
    });
    const turn = findEvalTurnByRequestId(session.root, "req-bare-math")!;
    const program = evalProgramOf(turn)!;
    await when(() => program.completed && turn.reducerExited, { timeout: 10_000 });
    expect(program.outcomeSnap).toEqual({ ok: true, value: ["42"] });
  });

  it("wires machine-runtime + system-bots locally, confines modules, cleans spills, and supports toggling", async () => {
    const kernelRoot = tempDir("env-split-local-k-");
    const ws = tempDir("env-split-local-ws-");
    const outside = tempDir("env-split-local-out-");
    writeFileSync(join(ws, "AGENTS.md"), "Follow repo discipline.\n", "utf8");
    writeFileSync(join(ws, "helper.scm"), "(define helper-val 7)\n", "utf8");
    writeFileSync(join(outside, "escape.scm"), "(define escaped 1)\n", "utf8");

    const local = new KernelDaemon({
      root: kernelRoot,
      runtimePlugins: localRuntimePlugins(),
    });
    const localClients = createKernelTestClients(local);
    onTestFinished(() => {
      localClients.dispose();
      return local[Symbol.asyncDispose]();
    });
    await local.ready;

    for (const toolName of MACHINE_RUNTIME_TOOL_NAMES) {
      expect(local.catalog.catalogEntry(toolName)).toBeDefined();
    }
    const internalBots = local.catalog.compiledRecipes.filter((r) => r.category === "internal").map((r) => r.spec.name);
    expect(internalBots.toSorted()).toEqual([...MACHINE_RUNTIME_BOTS.map((b) => b.name), "web-research"].toSorted());
    const botsHome = defaultBotsHome(kernelRoot);
    expect(existsSync(join(botsHome, "explore.md"))).toBe(true);
    expect(existsSync(join(botsHome, "web-research.md"))).toBe(true);

    const project = local.project(ws);
    await project.ready;
    expect(project.workspaceEnv?.readModuleFile).toBeDefined();
    await expect(project.workspaceEnv!.readModuleFile!(ws, "helper.scm")).resolves.toContain("helper-val");
    await expect(project.workspaceEnv!.readModuleFile!(ws, "../escape.scm")).rejects.toThrow(/escapes|no such file/);

    const instructions = project.workspaceEnv?.loadInstructions?.() ?? [];
    expect(instructions.some((row) => row.path.endsWith("AGENTS.md"))).toBe(true);
    expect(project.workspaceEnv?.captureEnv?.()?.cwd).toBe(ws);

    const sessionId = "s-local-spill-check";
    const session = await project.session(sessionId);
    const spillDir = join(tmpdir(), "harness-shell", sessionId);
    mkdirSync(spillDir, { recursive: true });
    writeFileSync(join(spillDir, "call_1.stdout"), "output", "utf8");
    expect(existsSync(spillDir)).toBe(true);
    await session[Symbol.asyncDispose]();
    expect(existsSync(spillDir)).toBe(false);

    // Toggle machine-runtime off globally, leaving system-bots enabled.
    await localClients.control.plugins.patch({ plugin: MACHINE_RUNTIME_PLUGIN_NAME, enabled: false });
    expect(local.catalog.catalogEntry("read_file")).toBeUndefined();
    expect(local.catalog.catalogEntry("shell")).toBeUndefined();
    expect(local.catalog.compiledRecipes.some((r) => r.spec.name === "explore")).toBe(false);
    expect(local.catalog.compiledRecipes.some((r) => r.spec.name === "web-research")).toBe(true);
    expect(local.catalog.TOOLS_SYSTEM_ADDENDUM).not.toContain("File paths resolve from the project root");

    // Re-enable globally, then disable machine-runtime per-project via control.projects.create.
    await localClients.control.plugins.patch({ plugin: MACHINE_RUNTIME_PLUGIN_NAME, enabled: true });
    expect(local.catalog.catalogEntry("read_file")).toBeDefined();

    await localClients.control.projects.create({
      workspacePath: ws,
      kind: "local",
      enabledPlugins: [METADATA_PLUGIN_NAME, SYSTEM_BOTS_PLUGIN_NAME],
    });
    expect(project.effectiveCatalog.catalogEntry("read_file")).toBeUndefined();
    expect(project.effectiveCatalog.compiledRecipes.some((r) => r.spec.name === "explore")).toBe(false);
    expect(project.effectiveCatalog.compiledRecipes.some((r) => r.spec.name === "web-research")).toBe(true);
    expect(local.catalog.catalogEntry("read_file")).toBeDefined();
  });

  it("replayScheme replays a recorded ProgrammaticJob without a live catalog or Node FS", async () => {
    const kernelRoot = tempDir("env-split-replay-k-");
    const ws = tempDir("env-split-replay-ws-");
    writeFileSync(join(ws, "note.txt"), "from-replay\n", "utf8");

    const local = new KernelDaemon({
      root: kernelRoot,
      runtimePlugins: localRuntimePlugins(),
    });
    const clients = createKernelTestClients(local);
    await local.ready;
    const project = local.project(ws);
    await project.ready;
    const session = await project.session("s-replay");
    await clients.control.sessions.eval({
      sessionId: "s-replay",
      requestId: "req-replay",
      expr: '(list (read_file "note.txt") (glob "*.txt"))',
      policy: "yolo",
    });
    const turn = findEvalTurnByRequestId(session.root, "req-replay")!;
    const program = evalProgramOf(turn)!;
    await when(() => program.completed && turn.reducerExited, { timeout: 10_000 });
    expect(program.outcomeSnap?.ok).toBe(true);

    // Tear down live daemon/project and delete files before replaying.
    clients.dispose();
    await local[Symbol.asyncDispose]();
    rmSync(ws, { recursive: true, force: true });

    const trace = new EvalTrace();
    trace.withAutoBindings();
    await replayScheme(program, trace, new AbortController().signal);
    type WalkNode = {
      readonly kind: string;
      readonly meta?: unknown;
      readonly iterations?: readonly (readonly WalkNode[])[];
      readonly children?: readonly WalkNode[];
    };
    const collectLeaves = (nodes: readonly WalkNode[]): WalkNode[] =>
      nodes.flatMap((node) => [
        ...(node.kind === "leaf" ? [node] : []),
        ...collectLeaves(node.children ?? []),
        ...collectLeaves((node.iterations ?? []).flat()),
      ]);
    const leaves = collectLeaves(traceToRegions(trace).roots as readonly WalkNode[]);
    expect(leaves.length).toBeGreaterThanOrEqual(2);
    expect(
      leaves
        .map((leaf) => leaf.meta)
        .filter(isWorkflowLeafMeta)
        .map((meta) => meta.name),
    ).toEqual(["read_file", "glob"]);
  });
});
