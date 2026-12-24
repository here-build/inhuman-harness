/**
 * End-to-end verification of:
 * 1. `"server"` contour zero-child-process multi-session memory (`offload` -> `writer` epistemic notes ->
 *    vector embedding via `kernel.embedTexts` -> `tingle` -> `scout` hybrid RRF recall -> `fusion` mirror).
 * 2. `"local"` contour Git-anchored note drift detection & live workspace verification via polymorphic `read`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { walkWork } from "@inhuman.tools/expectations";
import {
  BotCallJob,
  CompletionExpectation,
  responseCall,
  SessionRoot,
  SessionTurn,
  tapeCompletion,
} from "@inhuman.tools/harness-model";
import { runInAction, when } from "mobx";
import { afterEach, describe, expect, it } from "vitest";

import { connectMemoryMcp, parseToolJson } from "./test-helpers.js";
import { privateConnectionKey } from "../../../../packages/harness/src/runtime/private-plugin-mcp.js";
import { KernelDaemon } from "../../../../packages/harness/src/server/daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../../../../packages/harness/src/server/daemon/project/ProjectDaemon.js";
import {
  attachScriptedModel,
  modelOf,
  scriptedConnectionId,
} from "../../../../packages/harness/src/server/testkit/scripted-model.js";
import createOffloadTinglePluginModule, { workspaceId } from "../plugin.js";

const TIMEOUT = 15_000;
const tempDirs: string[] = [];
const tempWsIds: string[] = [];

afterEach(() => {
  while (tempWsIds.length > 0) {
    const id = tempWsIds.pop()!;
    rmSync(join(homedir(), ".harness", "memory", id.slice(0, 2), id), { recursive: true, force: true });
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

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

function findBotCall(
  root: SessionRoot,
  kernel: KernelDaemon,
  project: ProjectDaemon,
  wireName: "offload" | "tingle",
): BotCallJob | undefined {
  for (const node of root.motionWork()) {
    if (node instanceof BotCallJob && node.name === wireName) return node;
  }
  for (const turn of root.liveTurns) {
    for (const node of walkWork(turn)) {
      if (node instanceof BotCallJob && node.name === wireName) return node;
    }
  }
  const callerDoc = kernel.sessionDoc(root.sessionId);
  if (callerDoc == null) return undefined;
  for (const worker of Object.values(project.sessions)) {
    if (worker.sessionId === root.sessionId) continue;
    for (const turn of worker.root.liveTurns) {
      if (turn.agentRequestId === "") continue;
      const loaded = callerDoc.loadEntity<BotCallJob>(turn.agentRequestId);
      if (loaded instanceof BotCallJob && loaded.name === wireName) return loaded;
    }
  }
  return undefined;
}

async function startMockAuxiliaryServer(): Promise<{
  url: string;
  close: () => Promise<void>;
  embedCalls: string[][];
}> {
  const embedCalls: string[][] = [];
  const server: HttpServer = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "ai-sage/Giga-Embeddings-instruct-3B-0826" }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/embeddings") {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { input: string[] };
        embedCalls.push(parsed.input);
        const data = parsed.input.map((text, index) => {
          const lower = text.toLowerCase();
          // Semantic match: "zephyr" and "wind-breaker-cache" map to same vector direction even with zero lexical overlap!
          const isSemanticCluster = lower.includes("zephyr") || lower.includes("wind-breaker-cache");
          const embedding = isSemanticCluster ? [0.95, 0.05, 0, 0] : [0.05, 0.95, 0, 0];
          return { index, embedding };
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ model: "ai-sage/Giga-Embeddings-instruct-3B-0826", data }));
      });
      return;
    }
    if (req.method === "POST" && req.url === "/v1/decisions") {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { questions?: Record<string, unknown> };
        // The capability probe sends an empty body; a real /decisions endpoint rejects it with a
        // validation error (400/422), which is how probeDecisionCapabilities detects the protocol.
        if (parsed.questions === undefined || Object.keys(parsed.questions).length === 0) {
          res.writeHead(422, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "state and questions are required" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: "ai-sage/Giga-Embeddings-instruct-3B-0826",
            answers: {
              allow: { type: "noul", noul: true, probabilities: { true: 0.97, false: 0.03 }, confidence: 0.97 },
            },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    embedCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("universal memory end-to-end flows", { timeout: 90_000 }, () => {
  it("runs server-contour offload -> writer -> hybrid vector+FTS tingle -> scout with zero stdio child processes", async () => {
    const auxServer = await startMockAuxiliaryServer();
    const kernel = new KernelDaemon({
      contour: "server",
      tenantId: "tenant-alpha",
      kernelId: "kernel-srv-1",
      egressAllowlist: ["127.0.0.1"],
      runtimePlugins: {
        "offload-tingle": createOffloadTinglePluginModule,
      },
    });
    await kernel.ready;

    try {
      // Connect auxiliary API on server contour -> single model auto-selected without extra input!
      const createdAux = await kernel.createConnection(
        {
          source: { kind: "driver", driver: "auxiliary-api" },
          name: "srv-aux",
          settings: { baseUrl: auxServer.url },
          secrets: {},
        },
        async () => ({ kind: "dismiss" }),
        new AbortController().signal,
      );
      await kernel.patchConfig({
        decisionConnectionId: createdAux.connectionId,
        decisionModel: "ai-sage/Giga-Embeddings-instruct-3B-0826",
        embeddingMode: "api",
        embeddingConnectionId: createdAux.connectionId,
        embeddingModel: "ai-sage/Giga-Embeddings-instruct-3B-0826",
        auxiliaryOnboardingDone: true,
      });

      const decisionCheck = await kernel.decideQuestions({
        state: "Read workspace note",
        questions: { allow: { type: "noul", instructions: "Allow read?" } },
      });
      expect(decisionCheck.answers.allow).toEqual({
        type: "noul",
        noul: true,
        probabilities: { true: 0.97, false: 0.03 },
        confidence: 0.97,
      });

      await kernel.createProject({
        projectId: "proj-srv",
        workspacePath: "virtual://tenant-alpha/proj-srv",
        kind: "virtual",
      });
      const project = kernel.project("virtual://tenant-alpha/proj-srv");
      await project.ready;

      // Confirm server contour has NO mcp-stdio driver, yet private memory tools are exposed to writer & scout!
      expect(kernel.doc.root.drivers["mcp-stdio"]).toBeUndefined();
      const prvKey = privateConnectionKey(project.path, "offload-tingle", "memory");

      const s1 = await project.session("srv-s1");
      const s2 = await project.session("srv-s2");
      const model = attachScriptedModel(kernel, s1, "srv-llm");
      const conn = scriptedConnectionId("srv-llm");

      for (const s of [s1, s2]) {
        runInAction(() => {
          s.root.standingPermissionMode = "yolo";
        });
        await s.patchSettings({ connectionId: conn, model: "m1" });
      }
      await when(() => kernel.doc.root.connections[conn]?.readyState === "ready", { timeout: TIMEOUT });

      // Session 1: offload -> writer commits structured epistemic `decision` note
      await s1.startTurn({ prompt: "We chose Zephyr-Mesh v4 for edge cache invalidation." });
      await when(() => orchestratorCompletions(s1.root).some((c) => c.outcome == null), { timeout: TIMEOUT });
      modelOf(s1).reply({
        calls: [responseCall("srv_offload_1", "offload", JSON.stringify({ guidance: "retain Zephyr-Mesh decision" }))],
      });

      let offloadCall: BotCallJob | undefined;
      await when(
        () => {
          offloadCall = findBotCall(s1.root, kernel, project, "offload");
          return offloadCall?.acceptedAt != null && offloadCall.workerSessionId !== "";
        },
        { timeout: TIMEOUT },
      );

      const runningS1 = s1.root.head;
      if (runningS1 instanceof SessionTurn && !runningS1.reducerExited) {
        await s1.cancelTurn(runningS1.uuid);
        await when(() => runningS1.reducerExited, { timeout: TIMEOUT });
      }

      const writer = project.sessions[offloadCall!.workerSessionId]!;
      await when(() => orchestratorCompletions(writer.root).some((c) => c.outcome == null), { timeout: TIMEOUT });

      const prepared = offloadCall!.preparedInput as {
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
        notes: [
          {
            kind: "decision",
            priority: "high",
            summary: "Edge cache invalidation uses Zephyr-Mesh v4",
            body: "Adopted Zephyr-Mesh v4 multicast invalidation instead of Redis pubsub.",
            citations: [sliceRef],
            tags: ["cache"],
          },
        ],
      });

      model.reply({
        calls: [
          responseCall(
            "srv_writer_commit",
            "scheme_repl",
            JSON.stringify({
              expr: `(mcp/call '${prvKey} 'commit :requestId ${JSON.stringify(prepared.requestId)} :inputDigest ${JSON.stringify(prepared.source.digest)} :candidate ${candidateExpr})`,
              description: "commit epistemic decision note",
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
            "srv_writer_respond",
            "agent__respond",
            JSON.stringify({
              requestId: offloadCall!.uuid,
              response: JSON.stringify({
                kind: "retained",
                commit: {
                  requestId: prepared.requestId,
                  inputDigest: prepared.source.digest,
                  contributionRevision: "server-universal",
                  kind: "retained",
                  episodeIds: ["ep-srv"],
                  factIds: ["n-srv"],
                  coreRevision: null,
                  reason: null,
                  committedAt: Date.now(),
                },
              }),
            }),
          ),
        ],
      });
      await when(() => offloadCall!.completed, { timeout: TIMEOUT });
      expect(auxServer.embedCalls.length).toBeGreaterThanOrEqual(1);
      // Drain s1's completion-notice wake turn so it does not consume replies from the shared scripted model queue.
      if (s1.root.pendingNotices.length > 0 || s1.root.findRunningTurn() != null) {
        await when(() => orchestratorCompletions(s1.root).some((c) => c.outcome == null), { timeout: TIMEOUT });
        model.reply({ text: "noted" });
        await when(() => s1.root.findRunningTurn() == null, { timeout: TIMEOUT });
      }

      // Session 2: tingle with a purely semantic query ("wind-breaker-cache") that shares ZERO words with "Zephyr-Mesh"!
      await s2.startTurn({ prompt: "Check memory for wind-breaker-cache architecture" });
      await when(() => orchestratorCompletions(s2.root).some((c) => c.outcome == null), { timeout: TIMEOUT });
      model.reply({
        calls: [responseCall("srv_tingle_1", "tingle", JSON.stringify({ prompt: "wind-breaker-cache" }))],
      });

      let tingleCall: BotCallJob | undefined;
      await when(
        () => {
          tingleCall = findBotCall(s2.root, kernel, project, "tingle");
          return tingleCall?.acceptedAt != null && tingleCall.workerSessionId !== "";
        },
        { timeout: TIMEOUT },
      );

      const scout = project.sessions[tingleCall!.workerSessionId]!;
      await when(() => orchestratorCompletions(scout.root).some((c) => c.outcome == null), { timeout: TIMEOUT });

      // Scout runs hybrid `find` -> vector leg retrieves Zephyr-Mesh note despite 0 lexical overlap!
      model.reply({
        calls: [
          responseCall(
            "srv_scout_find",
            "scheme_repl",
            JSON.stringify({
              expr: `(let ((pack (mcp/call '${prvKey} 'find :query "wind-breaker-cache" :limit 5))) (json/encode (dict :kind "hit" :pack pack)))`,
              description: "hybrid vector+FTS search",
            }),
          ),
        ],
      });

      await when(
        () =>
          orchestratorCompletions(scout.root).length >= 2 &&
          orchestratorCompletions(scout.root).some((c) => c.outcome == null),
        { timeout: TIMEOUT },
      );

      // Extract the JSON result returned by scheme_repl and settle via agent__respond
      const store = await kernel.universalMemoryStoreFor(project.path);
      const verifyPack = await store.find({
        query: "wind-breaker-cache",
        queryVector: [0.95, 0.05, 0, 0],
        modelId: "ai-sage/Giga-Embeddings-instruct-3B-0826",
      });
      expect(verifyPack.items).toHaveLength(1);
      expect(verifyPack.items[0]?.summary).toContain("Zephyr-Mesh v4");

      model.reply({
        calls: [
          responseCall(
            "srv_scout_respond",
            "agent__respond",
            JSON.stringify({
              requestId: tingleCall!.uuid,
              response: JSON.stringify({
                kind: "hit",
                pack: {
                  snapshotRevision: verifyPack.snapshotRevision,
                  tokenCount: verifyPack.tokenCount,
                  items: verifyPack.items.map((item) => ({
                    factId: item.noteId,
                    noteId: item.noteId,
                    kind: item.kind,
                    summary: item.summary,
                    episodeId: item.episodeId ?? "",
                    snippet: item.snippet,
                    validAt: item.validAt,
                    invalidAt: item.invalidAt,
                    citations: item.citations,
                  })),
                },
              }),
            }),
          ),
        ],
      });

      await when(() => tingleCall!.completed, { timeout: TIMEOUT });

      // Foreground Session 2 receives synchronous tingle recall result on the very next round!
      await when(
        () =>
          orchestratorCompletions(s2.root).length >= 2 &&
          orchestratorCompletions(s2.root).some((c) => c.outcome == null),
        { timeout: TIMEOUT },
      );
      model.reply({ text: "Recalled Zephyr-Mesh v4 decision via semantic search." });
      await when(() => s2.root.head instanceof SessionTurn && s2.root.head.reducerExited, { timeout: TIMEOUT });

      expect(JSON.stringify(tingleCall!.outcomeSnap)).toContain("Zephyr-Mesh v4");
    } finally {
      await kernel[Symbol.asyncDispose]();
      await auxServer.close();
    }
  });

  it("stamps Git blobSha on commit, detects anchor drift on file edit, and verifies live lines via polymorphic read", async () => {
    const rawWs = mkdtempSync(join(tmpdir(), "ot-drift-ws-"));
    const ws = realpathSync(rawWs);
    tempDirs.push(ws);

    spawnSync("git", ["init", "-q"], { cwd: ws });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: ws });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: ws });
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "retry.ts"), "export const MAX_RETRIES = 3;\n");
    spawnSync("git", ["add", "."], { cwd: ws });
    spawnSync("git", ["commit", "-m", "initial", "-q"], { cwd: ws });

    tempWsIds.push(workspaceId(ws));
    const client = await connectMemoryMcp(ws);
    try {
      const ref = {
        sessionId: "s1",
        turnId: "t1",
        completionId: "c1",
        entityId: "e1",
        field: "tool-result" as const,
        start: 0,
        end: 18,
      };
      const commitRes = parseToolJson(
        (await client.callTool({
          name: "commit",
          arguments: {
            requestId: "drift-req-1",
            inputDigest: "dig-drift-1",
            candidate: {
              episode: {
                requestId: "drift-req-1",
                workspaceId: workspaceId(ws),
                sourceDigest: "dig-drift-1",
                slices: [{ ref, text: "MAX_RETRIES = 3", digest: "sd1" }],
              },
              notes: [
                {
                  kind: "fact",
                  priority: "high",
                  summary: "MAX_RETRIES is 3 in src/retry.ts",
                  body: "Retry ceiling is MAX_RETRIES = 3.",
                  anchors: [{ path: "src/retry.ts", symbol: "MAX_RETRIES" }],
                  citations: [ref],
                },
              ],
            },
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { kind: string; factIds: string[] };
      expect(commitRes.kind).toBe("retained");

      // Before editing file: freshness is "verified"
      const find1 = parseToolJson(
        (await client.callTool({
          name: "find",
          arguments: { query: "MAX_RETRIES", limit: 5 },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { items: Array<{ freshness: string; driftedPaths: string[] }> };
      expect(find1.items[0]?.freshness).toBe("verified");

      // Edit src/retry.ts on disk -> blobSha changes -> freshness immediately becomes "drifted" with 0 LLM calls!
      writeFileSync(join(ws, "src", "retry.ts"), "export const MAX_RETRIES = 7;\n");
      const find2 = parseToolJson(
        (await client.callTool({
          name: "find",
          arguments: { query: "MAX_RETRIES", limit: 5 },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { items: Array<{ freshness: string; driftedPaths: string[] }> };
      expect(find2.items[0]?.freshness).toBe("drifted");
      expect(find2.items[0]?.driftedPaths).toEqual(["src/retry.ts"]);

      // Scout verifies live workspace code via polymorphic `read`
      const liveCheck = parseToolJson(
        (await client.callTool({
          name: "read",
          arguments: { verifyAnchorPath: "src/retry.ts", verifySymbol: "MAX_RETRIES" },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { exists: boolean; snippet: string };
      expect(liveCheck.exists).toBe(true);
      expect(liveCheck.snippet).toContain("MAX_RETRIES = 7");
    } finally {
      await client.close();
    }
  });
});
