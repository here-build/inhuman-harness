import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prompt } from "@inhuman.tools/harness-commons";
import { McpToolExpectation, MCPToolJob, SessionSystemPrompt, SessionTurn } from "@inhuman.tools/harness-model";
import { connectionSupports, type CapabilityConnection } from "@inhuman.tools/harness-provider-sdk";
import { runInAction, when } from "mobx";
import { expect, it, onTestFinished } from "vitest";

import { createSharedPgliteKvStore } from "@inhuman.tools/scope-plane-postgres/pglite";
import { KernelDaemon } from "../../kernel/KernelDaemon.js";
import { createKernelTestClients } from "../../../__tests__/rpc-test-helper.js";
import { listenCompat } from "../../../../providers/openai-compat/__tests__/compat-server.js";

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function listenMockSage(
  decide: (q: { id: string; kind: string; instructions: string; state: string }) => {
    choice?: string;
    noul?: boolean;
  },
): Promise<{ readonly baseUrl: string; readonly requests: unknown[]; close(): Promise<void> }> {
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.url?.endsWith("/models") && req.method === "GET") {
      sendJson(res, 200, { data: [{ id: "levanto-sage-v1" }] });
      return;
    }
    if (req.url?.endsWith("/decide/batch") && req.method === "POST") {
      const raw = await readBody(req);
      const parsed = JSON.parse(raw) as {
        requests?: Array<{
          content?: { value?: string; text?: string };
          questions?: Array<{ id: string; kind: string; instructions: string }>;
        }>;
      };
      if (!Array.isArray(parsed.requests) || parsed.requests.length === 0) {
        sendJson(res, 422, { detail: "requests field is required" });
        return;
      }
      requests.push(parsed);
      const batch = parsed.requests[0]!;
      const state = batch.content?.value ?? batch.content?.text ?? "";
      const answers = (batch.questions ?? []).map((q) => {
        const decided = decide({ id: q.id, kind: q.kind, instructions: q.instructions, state });
        return {
          id: q.id,
          result:
            q.kind === "choice"
              ? { chosen: decided.choice ?? "allow", probability: 0.95 }
              : { noul: decided.noul ?? true, confidence: 0.95 },
          meta: { model: "levanto-sage-v1" },
        };
      });
      sendJson(res, 200, { results: [answers] });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("expected tcp address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

it("runs auto-mode policy judge on auxiliary-api (Levanto Sage without complete()) without 'cannot complete'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aux-auto-judge-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const db = await createSharedPgliteKvStore("aux_auto_judge");

  const compatChat = await listenCompat({
    models: [{ id: "chat-m1" }],
    reply: () => ({ content: "Done.", finish_reason: "stop" }),
  });
  const sage = await listenMockSage((q) => {
    if (q.kind === "choice") {
      return { choice: q.state.includes("update_row") ? "allow" : "deny" };
    }
    return { noul: q.state.includes("update_row") };
  });

  const kernel = new KernelDaemon({
    contour: "server",
    kernelId: "k-aux-judge",
    db,
    ownsDb: true,
    egressAllowlist: ["127.0.0.1"],
  });
  onTestFinished(async () => {
    await kernel[Symbol.asyncDispose]();
    await Promise.all([compatChat.close(), sage.close()]);
  });
  await kernel.ready;

  const clients = createKernelTestClients(kernel);
  onTestFinished(() => clients.dispose());

  const chatConn = await clients.driveFlow(
    await clients.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "Chat",
      settings: { baseUrl: compatChat.baseUrl, model: "chat-m1" },
      secrets: { apiKey: "k-chat" },
    }),
    () => ({ kind: "dismiss" }),
  );
  const auxConn = await clients.driveFlow(
    await clients.control.connections.create({
      source: { kind: "driver", driver: "auxiliary-api" },
      name: "Levanto Sage",
      settings: { baseUrl: sage.baseUrl, role: "decision", model: "levanto-sage-v1" },
      secrets: { apiKey: "k-sage" },
    }),
    () => ({ kind: "dismiss" }),
  );
  if (chatConn.status !== "done" || auxConn.status !== "done") {
    throw new Error("expected connections to create");
  }

  kernel.writeKvs([
    { form: "kv-set", key: "connection", value: chatConn.result.connectionId },
    { form: "kv-set", key: "model", value: "chat-m1" },
    { form: "kv-set", key: "decisionConnection", value: auxConn.result.connectionId },
    { form: "kv-set", key: "decisionModel", value: "levanto-sage-v1" },
    { form: "kv-set", key: "judgeConnection", value: auxConn.result.connectionId },
    { form: "kv-set", key: "judgeModel", value: "levanto-sage-v1" },
  ]);

  const proj = kernel.project("/virtual/aux-judge");
  await proj.ready;
  const sess = await proj.session("s-aux-1");

  const auxInstance = (await sess.orchestrator.ensure(auxConn.result.connectionId)) as CapabilityConnection;
  expect(connectionSupports(auxInstance, "completion")).toBe(false);
  expect(connectionSupports(auxInstance, "decision")).toBe(true);

  await clients.runtime.policy.setMode({ sessionId: "s-aux-1", mode: "auto" });

  const allowedJob = new MCPToolJob({
    toolCallId: "mcp-sage-allow",
    name: "mcp__kley__update_row",
    argsJson: JSON.stringify({ rowId: "r1" }),
    connectionKey: "kley",
    serverToolName: "update_row",
    expectation: new McpToolExpectation({
      connectionId: "kley",
      serverToolName: "update_row",
      argsJson: JSON.stringify({ rowId: "r1" }),
    }),
  });
  const deniedJob = new MCPToolJob({
    toolCallId: "mcp-sage-deny",
    name: "mcp__kley__drop_table",
    argsJson: JSON.stringify({ table: "users" }),
    connectionKey: "kley",
    serverToolName: "drop_table",
    expectation: new McpToolExpectation({
      connectionId: "kley",
      serverToolName: "drop_table",
      argsJson: JSON.stringify({ table: "users" }),
    }),
  });

  runInAction(() => {
    sess.root.head = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`please update row r1 in kley`,
      permissionMode: "auto",
      queue: [allowedJob, deniedJob],
    });
  });

  await when(
    () => allowedJob.orchestrationResult !== null && deniedJob.orchestrationResult !== null,
    { timeout: 10_000 },
  );

  expect({
    allowed: {
      classifierResult: allowedJob.classifierResult,
      orchestrationResult: allowedJob.orchestrationResult,
    },
    denied: {
      classifierResult: deniedJob.classifierResult,
      orchestrationResult: deniedJob.orchestrationResult,
    },
    problems: { ...sess.root.autoModeProblems },
    sageRequestsGreaterThanZero: sage.requests.length > 0,
  }).toEqual({
    allowed: {
      classifierResult: "allow",
      orchestrationResult: true,
    },
    denied: {
      classifierResult: "deny",
      orchestrationResult: false,
    },
    problems: {},
    sageRequestsGreaterThanZero: true,
  });
});
