/**
 * Hosted worker path. The model is the scripted completion driver.
 * The worker still inherits the caller's connection through production mint.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { walkWork } from "@inhuman.tools/expectations";
import {
  BotCallJob,
  CompletionExpectation,
  responseCall,
  SessionRoot,
  SessionTurn,
  tapeCompletion,
} from "@inhuman.tools/harness-model";
import { when } from "mobx";
import { describe, expect, it } from "vitest";

import { reflectKernel } from "../../../../packages/harness/src/server/daemon/kernel/fs-reflection/reflectKernel.js";
import { KernelDaemon } from "../../../../packages/harness/src/server/daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../../../../packages/harness/src/server/daemon/project/ProjectDaemon.js";
import {
  attachScriptedModel,
  modelOf,
  scriptedConnectionId,
} from "../../../../packages/harness/src/server/testkit/scripted-model.js";
import { createOffloadTinglePlugin, InMemoryMemoryStore } from "../plugin.js";

const PLUGIN_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TIMEOUT = 45_000;

function findOffloadCall(root: SessionRoot, kernel: KernelDaemon, project: ProjectDaemon): BotCallJob | undefined {
  for (const node of root.motionWork()) {
    if (node instanceof BotCallJob && node.name === "offload") return node;
  }
  const seen = new Set<string>();
  for (const turn of root.liveTurns) {
    if (seen.has(turn.uuid)) continue;
    seen.add(turn.uuid);
    for (const node of walkWork(turn)) {
      if (node instanceof BotCallJob && node.name === "offload") return node;
    }
  }
  const callerDoc = kernel.sessionDoc(root.sessionId);
  if (callerDoc == null) return undefined;
  for (const worker of Object.values(project.sessions)) {
    if (worker.sessionId === root.sessionId) continue;
    for (const turn of worker.root.liveTurns) {
      const requestId = turn.agentRequestId;
      if (requestId === "") continue;
      const loaded = callerDoc.loadEntity<BotCallJob>(requestId);
      if (loaded instanceof BotCallJob && loaded.name === "offload") return loaded;
    }
  }
  return undefined;
}

function orchestratorCompletions(root: SessionRoot): CompletionExpectation[] {
  const out: CompletionExpectation[] = [];
  const seen = new Set<CompletionExpectation>();
  for (const node of root.motionWork()) {
    const completion = tapeCompletion(node) ?? (node instanceof CompletionExpectation ? node : null);
    if (completion == null || seen.has(completion)) continue;
    seen.add(completion);
    out.push(completion);
  }
  return out;
}

function installPluginOnKernel(kernelRoot: string, kernel: KernelDaemon, pluginRoot: string): void {
  const pkgPath = join(kernelRoot, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    dependencies?: Record<string, string>;
  };
  pkg.dependencies = {
    ...pkg.dependencies,
    "@inhuman.tools/plugin-offload-tingle": "0.0.1",
  };
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  const link = join(kernelRoot, "node_modules", "@inhuman.tools", "plugin-offload-tingle");
  mkdirSync(dirname(link), { recursive: true });
  try {
    symlinkSync(pluginRoot, link);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
  }
  reflectKernel(kernelRoot, kernel.doc.root);
}

describe("hosted extraction", { timeout: 90_000 }, () => {
  it("supports portable createOffloadTinglePlugin with InMemoryMemoryStore", async () => {
    const plugin = createOffloadTinglePlugin({
      storeFactory: (workspaceRoot) => new InMemoryMemoryStore(workspaceRoot),
    });
    const offload = plugin.tools.find((tool) => tool.name === "offload")!;
    const tingle = plugin.tools.find((tool) => tool.name === "tingle")!;
    const retained = await offload.execute(
      { guidance: "keep portable FTS fallback note" },
      { root: "/virtual/ws", invocation: { uuid: "inv-portable-1" }, turn: { uuid: "turn-1" } },
    );
    expect(retained).toMatchObject({ kind: "retained", commit: { requestId: "inv-portable-1", kind: "retained" } });

    const hit = await tingle.execute({ prompt: "portable fallback" }, { root: "/virtual/ws" });
    expect(hit).toMatchObject({
      kind: "hit",
      pack: {
        items: [expect.objectContaining({ snippet: expect.stringContaining("portable") })],
      },
    });

    const miss = await tingle.execute({ prompt: "nonexistent token" }, { root: "/virtual/ws" });
    expect(miss).toEqual({ kind: "miss", reason: "no retained facts matched" });
  });

  it("production_offload_worker_completion", async () => {
    const system = realpathSync(mkdtempSync(join(tmpdir(), "hosted-k-")));
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "hosted-p-")));
    const connectionId = scriptedConnectionId("work");

    const kernel = new KernelDaemon(system);
    await kernel.ready;
    installPluginOnKernel(system, kernel, PLUGIN_ROOT);
    await when(() => kernel.catalog.catalogEntry("offload")?.packMeta?.kind === "bot-call", { timeout: TIMEOUT });

    const project = new ProjectDaemon(kernel, workspace);
    await project.ready;
    const session = await project.session("caller");
    session.root.standingPermissionMode = "yolo";
    attachScriptedModel(kernel, session, "work");

    try {
      await session.patchSettings({ connectionId, model: "m1" });
      await when(() => kernel.doc.root.connections[connectionId]?.readyState === "ready", { timeout: TIMEOUT });

      await expect(session.startTurn({ prompt: "retain this unit" })).resolves.toMatchObject({
        turnId: expect.any(String),
      });
      await when(() => orchestratorCompletions(session.root).some((completion) => completion.outcome == null), {
        timeout: TIMEOUT,
      });
      modelOf(session).reply({
        calls: [responseCall("call_offload_1", "offload", JSON.stringify({ guidance: "keep unit" }))],
      });

      expect(kernel.catalog.catalogEntry("offload")?.packMeta?.kind).toBe("bot-call");

      let offload: BotCallJob | undefined;
      await when(
        () => {
          offload = findOffloadCall(session.root, kernel, project);
          return offload?.acceptedAt != null && offload.workerSessionId !== "";
        },
        { timeout: TIMEOUT },
      );

      const running = session.root.head;
      if (running instanceof SessionTurn && !running.reducerExited) {
        await session.cancelTurn(running.uuid);
        await when(() => running.reducerExited, { timeout: TIMEOUT });
      }

      offload = findOffloadCall(session.root, kernel, project);
      expect(
        offload,
        `offload missing; work=${[...session.root.motionWork()].map((n) => `${n.constructor.name}:${"name" in n ? String(n.name) : ""}`).join(",")}`,
      ).toBeInstanceOf(BotCallJob);
      expect(offload!.workerSessionId).not.toBe("");
      expect(offload!.acceptedAt).not.toBeNull();

      const worker = project.sessions[offload!.workerSessionId]!;
      expect(worker).toBeDefined();
      expect(worker.root.kvs.connection).toBe(connectionId);
      expect(worker.root.kvs.model).toBe("m1");
      expect(worker.root.agent.spec.instructions).toContain("Retain bounded");

      let workerCompletion: CompletionExpectation | undefined;
      await when(
        () => {
          const minted = orchestratorCompletions(worker.root);
          if (minted.length === 0) return false;
          workerCompletion = minted[0];
          return workerCompletion instanceof CompletionExpectation;
        },
        { timeout: TIMEOUT },
      );
      expect(workerCompletion).toBeInstanceOf(CompletionExpectation);
      expect(workerCompletion!.connectionId).toBe(connectionId);
      expect(workerCompletion!.model).toBe("m1");
    } finally {
      session[Symbol.dispose]();
      project[Symbol.dispose]();
      kernel[Symbol.dispose]();
      rmSync(system, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 90_000);
});
