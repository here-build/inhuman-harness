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

    const serverKernel = new KernelDaemon({ contour: "server", kernelId: "env-split-server" });
    const clients = createKernelTestClients(serverKernel);
    onTestFinished(() => {
      clients.dispose();
      return serverKernel[Symbol.asyncDispose]();
    });
    await serverKernel.ready;

    const statuslineErr = await clients.control.kernel
      .patchConfig({ statusline: "echo leaked" })
      .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    const refreshErr = await clients.control.kernel
      .patchConfig({ statuslineRefresh: "turn" })
      .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    const badCompact = await clients.control.kernel
      .patchConfig({ compact: "../outside.scm" })
      .catch((error: unknown) => error);
    const badClassifier = await clients.control.kernel
      .patchConfig({ autoModeClassifier: join(outsideDir, "classifier.txt") })
      .catch((error: unknown) => error);
    const blockedCompact = loadCompactProgram("../outside.scm", hostDir, { allowExternalPaths: false });

    const project = serverKernel.project(hostDir);
    await project.ready;
    const session = await project.session("s-srv-require");

    await clients.control.sessions.eval({
      sessionId: "s-srv-require",
      requestId: "req-srv-req",
      expr: '(require "./secret.scm")',
      policy: "yolo",
    });
    const reqTurn = findEvalTurnByRequestId(session.root, "req-srv-req")!;
    const reqProgram = evalProgramOf(reqTurn)!;
    await when(() => reqProgram.completed && reqTurn.reducerExited, { timeout: 10_000 });

    await clients.control.sessions.eval({
      sessionId: "s-srv-require",
      requestId: "req-srv-load",
      expr: '(load "./secret.scm")',
      policy: "yolo",
    });
    const loadTurn = findEvalTurnByRequestId(session.root, "req-srv-load")!;
    const loadProgram = evalProgramOf(loadTurn)!;
    await when(() => loadProgram.completed && loadTurn.reducerExited, { timeout: 10_000 });

    expect(() => resolveCompactStrategyPath("../outside.scm", hostDir, { allowExternalPaths: false })).toThrow();
    expect({
      statuslineBlocked: /not allowed on server contour/.test(String(statuslineErr)),
      refreshBlocked: /not allowed on server contour/.test(String(refreshErr)),
      badCompact: isRpcContractError(badCompact) ? badCompact.code : null,
      badClassifier: isRpcContractError(badClassifier) ? badClassifier.code : null,
      compactFallback: blockedCompact.sourcePath === packageStrategyPath(),
      compactLeakedExternal: blockedCompact.source.includes("OUTSIDE_EXTERNAL_MARKER"),
      projectKind: project.kind,
      readModuleFile: workspaceEnvOf(session.root)?.readModuleFile,
      requireOk: reqProgram.outcomeSnap?.ok,
      requireModules: reqProgram.modules,
      loadOk: loadProgram.outcomeSnap?.ok,
      loadModules: loadProgram.modules,
    }).toEqual({
      statuslineBlocked: true,
      refreshBlocked: true,
      badCompact: "BAD_REQUEST",
      badClassifier: "BAD_REQUEST",
      compactFallback: true,
      compactLeakedExternal: false,
      projectKind: "virtual",
      readModuleFile: undefined,
      requireOk: false,
      requireModules: {},
      loadOk: false,
      loadModules: {},
    });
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

    const project = bare.project(ws);
    await project.ready;
    const session = await project.session("s-bare");

    await bareClients.control.sessions.eval({
      sessionId: "s-bare",
      requestId: "req-bare-math",
      expr: "(+ 20 22)",
      policy: "yolo",
    });
    const turn = findEvalTurnByRequestId(session.root, "req-bare-math")!;
    const program = evalProgramOf(turn)!;
    await when(() => program.completed && turn.reducerExited, { timeout: 10_000 });

    const leakedTools = MACHINE_RUNTIME_TOOL_NAMES.filter((name) => bare.catalog.catalogEntry(name) !== undefined);
    const leakedBots = [...MACHINE_RUNTIME_BOTS.map((b) => b.name), "web-research"].filter(
      (bot) => bare.catalog.recipe(bot) !== undefined,
    );
    const addendum = bare.catalog.TOOLS_SYSTEM_ADDENDUM;
    expect({
      leakedTools,
      leakedBots,
      addendumNeutral:
        addendum.includes("After the tools you need have answered") &&
        !addendum.includes("File paths resolve from the project root") &&
        !addendum.includes("write_file") &&
        !addendum.includes("shell"),
      projectHooks: {
        readModuleFile: project.workspaceEnv?.readModuleFile,
        probeWriteTarget: project.workspaceEnv?.probeWriteTarget,
        runStatusline: project.workspaceEnv?.runStatusline,
      },
      sessionReadModuleFile: workspaceEnvOf(session.root)?.readModuleFile,
      statuslineLeft: session.root.statuslineLeft,
      evalOutcome: program.outcomeSnap,
    }).toEqual({
      leakedTools: [],
      leakedBots: [],
      addendumNeutral: true,
      projectHooks: { readModuleFile: undefined, probeWriteTarget: undefined, runStatusline: undefined },
      sessionReadModuleFile: undefined,
      statuslineLeft: "",
      evalOutcome: { ok: true, value: ["42"] },
    });
  });

  it("wires machine-runtime + system-bots locally, confines modules, cleans spills, and supports toggling", async () => {
    const kernelRoot = tempDir("env-split-local-k-");
    const ws = tempDir("env-split-local-ws-");
    const outside = tempDir("env-split-local-out-");
    writeFileSync(join(ws, "AGENTS.md"), "Follow repo discipline.\n", "utf8");
    writeFileSync(join(ws, "helper.scm"), "(define helper-val 7)\n", "utf8");
    writeFileSync(join(outside, "escape.scm"), "(define escaped 1)\n", "utf8");

    const local = new KernelDaemon({ root: kernelRoot, runtimePlugins: localRuntimePlugins() });
    const localClients = createKernelTestClients(local);
    onTestFinished(() => {
      localClients.dispose();
      return local[Symbol.asyncDispose]();
    });
    await local.ready;

    const project = local.project(ws);
    await project.ready;
    const helperContent = await project.workspaceEnv?.readModuleFile?.(ws, "helper.scm");
    await expect(project.workspaceEnv!.readModuleFile!(ws, "../escape.scm")).rejects.toThrow(/escapes|no such file/);

    const sessionId = "s-local-spill-check";
    const session = await project.session(sessionId);
    const spillDir = join(tmpdir(), "harness-shell", sessionId);
    mkdirSync(spillDir, { recursive: true });
    writeFileSync(join(spillDir, "call_1.stdout"), "output", "utf8");
    const spillExistedBeforeDispose = existsSync(spillDir);
    await session[Symbol.asyncDispose]();
    const spillExistsAfterDispose = existsSync(spillDir);

    const missingTools = MACHINE_RUNTIME_TOOL_NAMES.filter((name) => local.catalog.catalogEntry(name) === undefined);
    const botsHome = defaultBotsHome(kernelRoot);
    const initialState = {
      missingTools,
      internalBots: local.catalog.compiledRecipes
        .filter((r) => r.category === "internal")
        .map((r) => r.spec.name)
        .toSorted(),
      botFiles: [existsSync(join(botsHome, "explore.md")), existsSync(join(botsHome, "web-research.md"))],
      helperHasVal: helperContent?.includes("helper-val") ?? false,
      loadedAgentsMd: (project.workspaceEnv?.loadInstructions?.() ?? []).some((row) => row.path.endsWith("AGENTS.md")),
      capturedCwd: project.workspaceEnv?.captureEnv?.()?.cwd,
      spillExistedBeforeDispose,
      spillExistsAfterDispose,
    };

    // Toggle machine-runtime off globally, then back on globally + off per-project.
    await localClients.control.plugins.patch({ plugin: MACHINE_RUNTIME_PLUGIN_NAME, enabled: false });
    const globalOff = {
      readFile: local.catalog.catalogEntry("read_file") !== undefined,
      shell: local.catalog.catalogEntry("shell") !== undefined,
      exploreBot: local.catalog.compiledRecipes.some((r) => r.spec.name === "explore"),
      webResearchBot: local.catalog.compiledRecipes.some((r) => r.spec.name === "web-research"),
      hasFsAddendum: local.catalog.TOOLS_SYSTEM_ADDENDUM.includes("File paths resolve from the project root"),
    };

    await localClients.control.plugins.patch({ plugin: MACHINE_RUNTIME_PLUGIN_NAME, enabled: true });
    await localClients.control.projects.create({
      workspacePath: ws,
      kind: "local",
      enabledPlugins: [METADATA_PLUGIN_NAME, SYSTEM_BOTS_PLUGIN_NAME],
    });
    const projectOverride = {
      projectReadFile: project.effectiveCatalog.catalogEntry("read_file") !== undefined,
      projectExploreBot: project.effectiveCatalog.compiledRecipes.some((r) => r.spec.name === "explore"),
      projectWebResearchBot: project.effectiveCatalog.compiledRecipes.some((r) => r.spec.name === "web-research"),
      globalReadFile: local.catalog.catalogEntry("read_file") !== undefined,
    };

    expect({ initialState, globalOff, projectOverride }).toEqual({
      initialState: {
        missingTools: [],
        internalBots: [...MACHINE_RUNTIME_BOTS.map((b) => b.name), "web-research"].toSorted(),
        botFiles: [true, true],
        helperHasVal: true,
        loadedAgentsMd: true,
        capturedCwd: ws,
        spillExistedBeforeDispose: true,
        spillExistsAfterDispose: false,
      },
      globalOff: {
        readFile: false,
        shell: false,
        exploreBot: false,
        webResearchBot: true,
        hasFsAddendum: false,
      },
      projectOverride: {
        projectReadFile: false,
        projectExploreBot: false,
        projectWebResearchBot: true,
        globalReadFile: true,
      },
    });
  });

  it("replayScheme replays a recorded ProgrammaticJob without a live catalog or Node FS", async () => {
    const kernelRoot = tempDir("env-split-replay-k-");
    const ws = tempDir("env-split-replay-ws-");
    writeFileSync(join(ws, "note.txt"), "from-replay\n", "utf8");

    const local = new KernelDaemon({ root: kernelRoot, runtimePlugins: localRuntimePlugins() });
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
    expect({
      ok: program.outcomeSnap?.ok,
      leafNames: leaves
        .map((leaf) => leaf.meta)
        .filter(isWorkflowLeafMeta)
        .map((meta) => meta.name),
    }).toEqual({
      ok: true,
      leafNames: ["read_file", "glob"],
    });
  });
});
