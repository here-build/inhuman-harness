/**
 * Hosted worker path. The model is the scripted completion driver.
 * The worker still inherits the caller's connection through production mint.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { walkWork } from "@inhuman.tools/harness-model/expectations";
import {
  BotCallJob,
  CompletionExpectation,
  responseCall,
  SessionRoot,
  SessionTurn,
  tapeCompletion,
} from "@inhuman.tools/harness-model";
import { runInAction, when } from "mobx";
import { describe, expect, it } from "vitest";

import { reflectKernel } from "../../../../runtime/harness/src/server/daemon/kernel/fs-reflection/reflectKernel.js";
import { KernelDaemon } from "../../../../runtime/harness/src/server/daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../../../../runtime/harness/src/server/daemon/project/ProjectDaemon.js";
import {
  attachScriptedModel,
  modelOf,
  scriptedConnectionId,
} from "../../../../runtime/harness/src/server/testkit/scripted-model.js";
import { createOffloadTinglePlugin, InMemoryMemoryStore } from "../plugin.js";
import { workspaceId } from "../workspace.js";

function privateConnectionKey(workspacePath: string, pluginName: string, serverName: string): string {
  const ws = createHash("sha256").update(workspacePath).digest("hex").slice(0, 12);
  return `__prv_${ws}__${pluginName}__${serverName}`;
}

function removeWorkspaceMemoryDir(id: string): void {
  rmSync(join(homedir(), ".harness", "memory", id.slice(0, 2), id), { recursive: true, force: true });
}

const PLUGIN_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TIMEOUT = 15_000;

function toSchemeExpr(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "#t" : "#f";
  if (Array.isArray(value)) return `(list ${value.map((item) => toSchemeExpr(item)).join(" ")})`;
  if (value != null && typeof value === "object") {
    const pairs: string[] = [];
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined && v !== null) {
        pairs.push(`${JSON.stringify(k)} ${toSchemeExpr(v)}`);
      }
    }
    return `(dict ${pairs.join(" ")})`;
  }
  return '""';
}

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
    const wsId = workspaceId(workspace);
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
      removeWorkspaceMemoryDir(wsId);
      rmSync(system, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 90_000);

  it("warms private memory MCP for writer and scout, mirrors commits to project Scheme state for fusion, and isolates workspaces", async () => {
    const system = realpathSync(mkdtempSync(join(tmpdir(), "hosted-e2e-k-")));
    const workspaceA = realpathSync(mkdtempSync(join(tmpdir(), "hosted-e2e-pa-")));
    const workspaceB = realpathSync(mkdtempSync(join(tmpdir(), "hosted-e2e-pb-")));
    const wsAId = workspaceId(workspaceA);
    const wsBId = workspaceId(workspaceB);
    const conn = scriptedConnectionId("e2e");

    const kernel = new KernelDaemon(system);
    await kernel.ready;
    installPluginOnKernel(system, kernel, PLUGIN_ROOT);
    await when(() => kernel.catalog.catalogEntry("offload")?.packMeta?.kind === "bot-call", { timeout: TIMEOUT });

    const projectA = new ProjectDaemon(kernel, workspaceA);
    await projectA.ready;
    const projectB = new ProjectDaemon(kernel, workspaceB);
    await projectB.ready;

    const s1 = await projectA.session("s1");
    const s2 = await projectA.session("s2");
    const sB = await projectB.session("sb");
    const model = attachScriptedModel(kernel, s1, "e2e");

    try {
      for (const s of [s1, s2, sB]) {
        runInAction(() => {
          s.root.standingPermissionMode = "yolo";
        });
        await s.patchSettings({ connectionId: conn, model: "m1" });
      }
      await when(() => kernel.doc.root.connections[conn]?.readyState === "ready", { timeout: TIMEOUT });

      // 1. Session 1 calls `offload` -> `writer` warms private MCP and commits cited fact
      await s1.startTurn({ prompt: "Borealis Kestrel-WAL runs on port 9417 with token AURORA-7749-OMEGA." });
      await when(() => orchestratorCompletions(s1.root).some((c) => c.outcome == null), { timeout: TIMEOUT });
      modelOf(s1).reply({
        calls: [responseCall("call_offload_e2e", "offload", JSON.stringify({ guidance: "retain Borealis port 9417" }))],
      });

      let offload: BotCallJob | undefined;
      await when(
        () => {
          offload = findOffloadCall(s1.root, kernel, projectA);
          return offload?.acceptedAt != null && offload.workerSessionId !== "";
        },
        { timeout: TIMEOUT },
      );

      // Cancel Session 1's foreground turn so only `writer` consumes subsequent replies on `conn`
      const runningS1 = s1.root.head;
      if (runningS1 instanceof SessionTurn && !runningS1.reducerExited) {
        await s1.cancelTurn(runningS1.uuid);
        await when(() => runningS1.reducerExited, { timeout: TIMEOUT });
      }
      offload = findOffloadCall(s1.root, kernel, projectA);
      expect(offload).toBeInstanceOf(BotCallJob);

      const writer = projectA.sessions[offload!.workerSessionId]!;
      await when(() => orchestratorCompletions(writer.root).some((c) => c.outcome == null), { timeout: TIMEOUT });

      const privateKeyA = privateConnectionKey(workspaceA, "offload-tingle", "memory");
      expect(kernel.doc.root.connections[privateKeyA]).toBeUndefined();

      const prepared = offload!.preparedInput as {
        requestId: string;
        source: { workspaceId: string; digest: string; slices: Array<{ ref: Record<string, unknown> }> };
      };
      const sliceRef = prepared.source.slices[0]!.ref;
      const candidateExpr = toSchemeExpr({
        episode: {
          requestId: prepared.requestId,
          workspaceId: prepared.source.workspaceId,
          sourceDigest: prepared.source.digest,
          slices: prepared.source.slices,
        },
        facts: [
          {
            body: "Project Borealis runs Kestrel-WAL on TCP port 9417 with token AURORA-7749-OMEGA.",
            validAt: Date.now(),
            citations: [sliceRef],
            tags: ["architecture"],
          },
        ],
      });

      model.reply({
        calls: [
          responseCall(
            "writer_repl_1",
            "scheme_repl",
            JSON.stringify({
              expr: `(storage/memory/commit :requestId ${JSON.stringify(prepared.requestId)} :inputDigest ${JSON.stringify(prepared.source.digest)} :candidate ${candidateExpr})`,
              description: "commit retained fact",
            }),
          ),
        ],
      });

      await when(
        () =>
          orchestratorCompletions(writer.root).length >= 2 &&
          orchestratorCompletions(writer.root).some((c) => c.outcome == null),
        { timeout: TIMEOUT },
      );
      model.reply({
        calls: [
          responseCall(
            "writer_done",
            "agent__respond",
            JSON.stringify({
              requestId: offload!.uuid,
              response: JSON.stringify({
                kind: "retained",
                commit: {
                  requestId: prepared.requestId,
                  inputDigest: prepared.source.digest,
                  contributionRevision: "rev",
                  kind: "retained",
                  episodeIds: ["ep-1"],
                  factIds: ["f-1"],
                  coreRevision: null,
                  reason: null,
                  committedAt: Date.now(),
                },
              }),
            }),
          ),
        ],
      });
      await when(() => offload!.completed, { timeout: TIMEOUT });
      expect(JSON.parse(offload!.receiptJson ?? "{}")).toMatchObject({ ok: true });
      // Drain s1's completion-notice wake turn so it does not consume replies from the shared scripted model queue.
      if (s1.root.pendingNotices.length > 0 || s1.root.findRunningTurn() != null) {
        await when(() => orchestratorCompletions(s1.root).some((c) => c.outcome == null), { timeout: TIMEOUT });
        model.reply({ text: "noted" });
        await when(() => s1.root.findRunningTurn() == null, { timeout: TIMEOUT });
      }

      // Verify project Scheme state (`offload-tingle`) received the mirrored fact so `fusion` search finds it!
      const schemeHit = await kernel.behavior.callState({
        plugin: "offload-tingle",
        scope: "project",
        agentId: s2.sessionId,
        projectId: projectA.projectId,
        method: "search",
        args: { query: "Verify Borealis Kestrel port" },
      });
      expect(String(schemeHit)).toContain("9417");

      // 2. Session 2 (`s2`) invokes `tingle` -> one-shot `scout` (`AskAgentSpec`) calls private MCP `find` without ceiling error!
      await s2.startTurn({ prompt: "Recall Borealis port" });
      await when(() => orchestratorCompletions(s2.root).some((c) => c.outcome == null), { timeout: TIMEOUT });
      model.reply({
        calls: [responseCall("call_tingle_s2", "tingle", JSON.stringify({ prompt: "Borealis port" }))],
      });

      let tingleA: BotCallJob | undefined;
      await when(
        () => {
          for (const node of s2.root.motionWork()) {
            if (node instanceof BotCallJob && node.name === "tingle") tingleA = node;
          }
          return tingleA?.workerSessionId !== "" && tingleA?.workerSessionId != null;
        },
        { timeout: TIMEOUT },
      );

      const scoutA = projectA.sessions[tingleA!.workerSessionId]!;
      await when(() => orchestratorCompletions(scoutA.root).some((c) => c.outcome == null), { timeout: TIMEOUT });
      model.reply({
        calls: [
          responseCall(
            "scout_repl_1",
            "scheme_repl",
            JSON.stringify({
              expr: `(json/stringify (dict :kind "hit" :pack (storage/memory/find :query "Borealis")))`,
              description: "find Borealis",
            }),
          ),
        ],
      });
      await when(
        () =>
          orchestratorCompletions(scoutA.root).length >= 2 &&
          orchestratorCompletions(scoutA.root).some((c) => c.outcome == null),
        { timeout: TIMEOUT },
      );
      const scoutReplResult = [...walkWork(scoutA.root.head!)]
        .map((n) => ("resultText" in n && typeof n.resultText === "function" ? String(n.resultText()) : ""))
        .join("\n");
      expect(scoutReplResult).toContain("9417");
      expect(scoutReplResult).toContain(s1.sessionId);

      model.reply({
        calls: [
          responseCall(
            "scout_done",
            "agent__respond",
            JSON.stringify({ requestId: tingleA!.uuid, response: scoutReplResult.trim() }),
          ),
        ],
      });
      await when(() => tingleA!.completed, { timeout: TIMEOUT });
      await when(
        () =>
          orchestratorCompletions(s2.root).length >= 2 &&
          orchestratorCompletions(s2.root).some((c) => c.outcome == null),
        { timeout: TIMEOUT },
      );
      model.reply({ text: "Port is 9417." });
      await when(() => s2.root.head instanceof SessionTurn && s2.root.head.reducerExited, { timeout: TIMEOUT });

      // 3. Workspace B (`sB`) invokes `tingle` -> `scout` sees zero items from Workspace A
      await sB.startTurn({ prompt: "Check Borealis in WsB" });
      await when(() => orchestratorCompletions(sB.root).some((c) => c.outcome == null), { timeout: TIMEOUT });
      model.reply({
        calls: [responseCall("call_tingle_sb", "tingle", JSON.stringify({ prompt: "Borealis" }))],
      });

      let tingleB: BotCallJob | undefined;
      await when(
        () => {
          for (const node of sB.root.motionWork()) {
            if (node instanceof BotCallJob && node.name === "tingle") tingleB = node;
          }
          return tingleB?.workerSessionId !== "" && tingleB?.workerSessionId != null;
        },
        { timeout: TIMEOUT },
      );
      const scoutB = projectB.sessions[tingleB!.workerSessionId]!;
      await when(() => orchestratorCompletions(scoutB.root).some((c) => c.outcome == null), { timeout: TIMEOUT });
      const privateKeyB = privateConnectionKey(workspaceB, "offload-tingle", "memory");
      expect(privateKeyB).not.toBe(privateKeyA);
      expect(kernel.doc.root.connections[privateKeyB]).toBeUndefined();

      model.reply({
        calls: [
          responseCall(
            "scout_b_repl",
            "scheme_repl",
            JSON.stringify({
              expr: `(json/stringify (storage/memory/find :query "Borealis"))`,
              description: "find Borealis",
            }),
          ),
        ],
      });
      await when(
        () =>
          orchestratorCompletions(scoutB.root).length >= 2 &&
          orchestratorCompletions(scoutB.root).some((c) => c.outcome == null),
        { timeout: TIMEOUT },
      );
      const scoutBResult = [...walkWork(scoutB.root.head!)]
        .map((n) => ("resultText" in n && typeof n.resultText === "function" ? String(n.resultText()) : ""))
        .join("\n");
      expect(JSON.parse(scoutBResult)).toMatchObject({ items: [], tokenCount: 0 });
    } finally {
      s1[Symbol.dispose]();
      s2[Symbol.dispose]();
      sB[Symbol.dispose]();
      projectA[Symbol.dispose]();
      projectB[Symbol.dispose]();
      kernel[Symbol.dispose]();
      removeWorkspaceMemoryDir(wsAId);
      removeWorkspaceMemoryDir(wsBId);
      rmSync(system, { recursive: true, force: true });
      rmSync(workspaceA, { recursive: true, force: true });
      rmSync(workspaceB, { recursive: true, force: true });
    }
  }, 90_000);
});
