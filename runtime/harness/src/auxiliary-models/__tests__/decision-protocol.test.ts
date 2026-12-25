import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildDecisionCapabilities,
  executeDecisionRequest,
  probeDecisionCapabilities,
  resolveKnownDecisionCapabilities,
} from "../decision-protocol.js";
import { OpenAiCompatDriverConnection } from "../../providers/openai-compat/connection.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

describe("decision protocol detection", () => {
  it("resolves well-known provider hosts without network I/O", () => {
    expect(resolveKnownDecisionCapabilities("https://api.openai.com/v1")).toMatchObject({
      protocol: "openai-decisions",
      endpointUrl: "https://api.openai.com/v1/decisions",
      native: true,
    });
    expect(resolveKnownDecisionCapabilities("https://openrouter.ai/api/v1")).toMatchObject({
      protocol: "jev",
      endpointUrl: "https://openrouter.ai/api/v1/decisions",
      native: true,
    });
    expect(resolveKnownDecisionCapabilities("https://api.typesafe.ai/v1")).toMatchObject({
      protocol: "jev",
      endpointUrl: "https://api.typesafe.ai/v1/systemone",
      native: true,
    });
    expect(resolveKnownDecisionCapabilities("https://api.venice.ai/api/v1")).toMatchObject({
      protocol: "jev",
      endpointUrl: "https://api.venice.ai/api/v1/decisions",
      native: true,
    });
    expect(resolveKnownDecisionCapabilities("https://generativelanguage.googleapis.com/v1beta/openai")).toMatchObject({
      protocol: "gemini-decisions",
      endpointUrl: "https://generativelanguage.googleapis.com/v1beta/decisions",
      native: true,
    });
    expect(resolveKnownDecisionCapabilities("https://sage.levanto.ai")).toMatchObject({
      protocol: "levanto-sage",
      endpointUrl: "https://sage.levanto.ai/decide/batch",
      native: true,
    });
    expect(resolveKnownDecisionCapabilities("https://sage.levanto.ai")?.features).toContain("ranking");
    expect(resolveKnownDecisionCapabilities("https://api.levanto.ai/v1")).toMatchObject({
      protocol: "jev",
      endpointUrl: "https://api.levanto.ai/v1/systemone",
      native: true,
    });
    expect(resolveKnownDecisionCapabilities("http://127.0.0.1:8000/v1")).toBeUndefined();
  });

  it("probes unknown endpoints via non-billable empty POST validation responses", async () => {
    // 1. Jev /systemone
    const jevSys = await probeDecisionCapabilities({
      baseUrl: "http://127.0.0.1:8000/v1",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/systemone")) {
          return new Response(JSON.stringify({ detail: "missing state and questions" }), { status: 422 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    expect(jevSys).toMatchObject({
      protocol: "jev",
      endpointUrl: "http://127.0.0.1:8000/v1/systemone",
      native: true,
    });

    // 2. OpenAI-style /decisions
    const openaiDec = await probeDecisionCapabilities({
      baseUrl: "http://127.0.0.1:8000/v1",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/decisions")) {
          return new Response(JSON.stringify({ error: "Missing required parameter: 'input'" }), { status: 400 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    expect(openaiDec).toMatchObject({
      protocol: "openai-decisions",
      endpointUrl: "http://127.0.0.1:8000/v1/decisions",
      native: true,
    });

    // 3. Levanto Sage /decide/batch
    const sage = await probeDecisionCapabilities({
      baseUrl: "http://127.0.0.1:8000",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/decide/batch")) {
          return new Response(JSON.stringify({ detail: "field required: requests" }), { status: 422 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    expect(sage).toMatchObject({
      protocol: "levanto-sage",
      endpointUrl: "http://127.0.0.1:8000/decide/batch",
      native: true,
    });

    // 4. Plain chat-only endpoint -> chat-completions fallback
    const fallback = await probeDecisionCapabilities({
      baseUrl: "http://127.0.0.1:8000/v1",
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });
    expect(fallback).toMatchObject({
      protocol: "chat-completions",
      native: false,
    });
  });

  it("honors explicit preferredProtocol without probing the network", async () => {
    let calls = 0;
    const cap = await probeDecisionCapabilities({
      baseUrl: "http://127.0.0.1:9000/v1",
      preferredProtocol: "openai-decisions",
      fetchImpl: async () => {
        calls += 1;
        return new Response("unexpected", { status: 500 });
      },
    });
    expect(calls).toBe(0);
    expect(cap).toMatchObject({ protocol: "openai-decisions", native: true });
  });
});

describe("multi-protocol decision wire adapters", () => {
  it("translates Jev/SystemOne requests and normalizes numeric noul + choice + score", async () => {
    let seenBody: Record<string, unknown> | undefined;
    const out = await executeDecisionRequest({
      capabilities: buildDecisionCapabilities("https://api.typesafe.ai/v1", "jev"),
      baseUrl: "https://api.typesafe.ai/v1",
      apiKey: "ts-key",
      model: "jev-latest",
      state: "Delete /tmp/cache",
      questions: {
        safe: { type: "noul", instructions: "Is this reversible?" },
        route: { type: "choice", instructions: "Pick team", criteria: { ops: "infra", dev: "code" } },
        risk: { type: "score", instructions: "Risk level", levels: ["low", "med", "high"] },
      },
      fetchImpl: async (_url, init) => {
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            model: "jev-1.14.0",
            answers: {
              safe: { type: "noul", noul: 0.92 },
              route: { type: "choice", choice: "ops", probabilities: { ops: 0.88, dev: 0.12 }, confidence: 0.88 },
              risk: { type: "score", score: 0.2, probabilities: { "0": 0.8, "1": 0.2, "2": 0 }, confidence: 0.8 },
            },
          }),
          { status: 200 },
        );
      },
    });
    expect(seenBody?.state).toBe("Delete /tmp/cache");
    expect((seenBody?.questions as Record<string, { criteria?: unknown }>).risk?.criteria).toEqual([
      "low",
      "med",
      "high",
    ]);
    expect(out.model).toBe("jev-1.14.0");
    expect(out.answers.safe).toEqual({
      type: "noul",
      noul: true,
      probabilities: { true: 0.92, false: 0.08 },
      confidence: 0.92,
    });
    expect(out.answers.route).toEqual({
      type: "choice",
      choice: "ops",
      probabilities: { ops: 0.88, dev: 0.12 },
      confidence: 0.88,
    });
    expect(out.answers.risk).toMatchObject({ type: "score", score: 0.2, confidence: 0.8 });
  });

  it("translates OpenAI Decisions requests (input, questions[], predicate) and normalizes answers[]", async () => {
    let seenBody: Record<string, unknown> | undefined;
    const out = await executeDecisionRequest({
      capabilities: buildDecisionCapabilities("https://api.openai.com/v1", "openai-decisions"),
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-6-luna",
      state: "Refund double charge",
      questions: {
        refund: { type: "noul", instructions: "Is a refund requested?" },
        dept: { type: "choice", instructions: "Department", criteria: { billing: "charges", tech: "bugs" } },
      },
      fetchImpl: async (_url, init) => {
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            model: "gpt-6-luna",
            answers: [
              { name: "refund", type: "predicate", probability: 0.97 },
              { name: "dept", type: "choice", choice: "billing", probability: 0.94 },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(seenBody?.input).toBe("Refund double charge");
    expect(Array.isArray(seenBody?.questions)).toBe(true);
    expect((seenBody?.questions as Array<{ type: string; name: string }>)[0]).toMatchObject({
      name: "refund",
      type: "predicate",
    });
    expect(out.answers.refund).toEqual({
      type: "noul",
      noul: true,
      probabilities: { true: 0.97, false: 0.03 },
      confidence: 0.97,
    });
    expect(out.answers.dept).toEqual({
      type: "choice",
      choice: "billing",
      probabilities: { billing: 0.94 },
      confidence: 0.94,
    });
  });

  it("translates Gemini Decisions requests with x-goog-api-key and legend", async () => {
    let seenHeaders: Headers | undefined;
    let seenBody: Record<string, unknown> | undefined;
    const out = await executeDecisionRequest({
      capabilities: buildDecisionCapabilities("https://generativelanguage.googleapis.com/v1beta/openai", "gemini-decisions"),
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "gm-key",
      model: "gemini-decision-1",
      state: "Item arrived cracked",
      questions: {
        damaged: { type: "noul", instructions: "Is it damaged?" },
        severity: { type: "score", instructions: "Severity", levels: ["low", "high"] },
      },
      fetchImpl: async (_url, init) => {
        seenHeaders = new Headers(init?.headers);
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            answers: {
              damaged: { type: "noul", noul: 0.98, confidence: 0.98 },
              severity: { type: "score", score: 2, probabilities: { "1": 0.1, "2": 0.9 }, confidence: 0.9 },
            },
          }),
          { status: 200 },
        );
      },
    });
    expect(seenHeaders?.get("x-goog-api-key")).toBe("gm-key");
    expect((seenBody?.questions as Record<string, { legend?: unknown }>).severity?.legend).toEqual({
      "1": "low",
      "2": "high",
    });
    expect(out.answers.damaged).toMatchObject({ type: "noul", noul: true, confidence: 0.98 });
    expect(out.answers.severity).toMatchObject({ type: "score", score: 2, confidence: 0.9 });
  });

  it("translates Levanto Sage native /decide/batch including native sort -> ranking", async () => {
    let seenBody: Record<string, unknown> | undefined;
    const out = await executeDecisionRequest({
      capabilities: buildDecisionCapabilities("https://sage.levanto.ai", "levanto-sage"),
      baseUrl: "https://sage.levanto.ai",
      apiKey: "sage-key",
      model: "sage-2",
      state: "User wants fast refund",
      questions: {
        urgent: { type: "noul", instructions: "Is this urgent?" },
        order: { type: "ranking", instructions: "Rank best replies", candidates: ["wait", "refund now"] },
      },
      fetchImpl: async (_url, init) => {
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            results: [
              [
                { id: "urgent", kind: "yesno", result: { answer: "yes", probability: 0.95 }, meta: { model: "sage-2" } },
              ],
              [
                { id: "order", kind: "sort", result: { sorted: ["1", "0"], confidence: 0.9 }, meta: { model: "sage-2" } },
              ],
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(Array.isArray(seenBody?.requests)).toBe(true);
    expect(out.answers.urgent).toEqual({
      type: "noul",
      noul: true,
      probabilities: { true: 0.95, false: 0.05 },
      confidence: 0.95,
    });
    expect(out.answers.order).toEqual({
      type: "ranking",
      scores: [0, 1],
    });
  });
});

describe("OpenAiCompatDriverConnection bootstrap decision discovery and decide()", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];
  const connections: OpenAiCompatDriverConnection[] = [];

  afterEach(async () => {
    for (const conn of connections.splice(0)) {
      await conn[Symbol.asyncDispose]();
    }
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  async function startServer(
    handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
  ): Promise<string> {
    const server = createServer((req, res) => {
      void readBody(req).then((body) => handler(req, res, body));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (addr === null || typeof addr === "string") throw new Error("unexpected server address");
    return `http://127.0.0.1:${addr.port}/v1`;
  }

  it("detects Jev /systemone on bootstrap, advertises live capabilities & decisionModels, and executes decide()", async () => {
    const baseUrl = await startServer((req, res, body) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "chat-model-1" },
              { id: "typesafe/jev-1.14", type: "decision" },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/systemone") {
        const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
        if (!("state" in parsed)) {
          res.writeHead(422, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "state and questions required" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "typesafe/jev-1.14",
            answers: {
              safe: { type: "noul", noul: 0.88 },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const conn = new OpenAiCompatDriverConnection("test-jev", { baseUrl });
    connections.push(conn);
    await conn.bootstrap();

    expect(conn.state.models).toEqual(["chat-model-1"]);
    expect(conn.state.decisionModels).toEqual(["typesafe/jev-1.14"]);
    expect(conn.state.capabilities).toEqual(["completion", "decision"]);
    expect(conn.state.decision).toEqual({
      protocol: "jev",
      endpointUrl: `${baseUrl}/systemone`,
      native: true,
      features: ["noul", "choice", "score", "images", "batch"],
    });

    const result = await conn.decide({
      model: "typesafe/jev-1.14",
      state: "echo hello",
      questions: { safe: { type: "noul", instructions: "Is this safe?" } },
    });
    expect(result.model).toBe("typesafe/jev-1.14");
    expect(result.answers.safe).toEqual({
      type: "noul",
      noul: true,
      probabilities: { true: 0.88, false: 0.12 },
      confidence: 0.88,
    });
  });

  it("advertises completion-only capabilities and non-native fallback when no decision endpoint exists", async () => {
    const baseUrl = await startServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "plain-chat-model" }] }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const conn = new OpenAiCompatDriverConnection("test-plain", { baseUrl });
    connections.push(conn);
    await conn.bootstrap();

    expect(conn.state.models).toEqual(["plain-chat-model"]);
    expect(conn.state.capabilities).toEqual(["completion"]);
    expect(conn.state.decision).toMatchObject({
      protocol: "chat-completions",
      native: false,
    });
  });
});
