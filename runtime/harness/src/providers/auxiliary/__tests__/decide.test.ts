import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { ConnectionMiss } from "@inhuman.tools/harness-model/expectations/driver";
import { describe, expect, it, onTestFinished } from "vitest";

import { AuxiliaryApiDriverConnection, LocalMlDriverConnection } from "../index.js";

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

async function listenMockAux(opts: {
  readonly mode: "levanto-sage" | "embedding-only";
  readonly onBatch?: (body: unknown) => unknown;
}): Promise<{ readonly baseUrl: string; readonly batches: unknown[]; close(): Promise<void> }> {
  const batches: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.url?.endsWith("/models") && req.method === "GET") {
      sendJson(res, 200, { data: [{ id: opts.mode === "levanto-sage" ? "sage-judge" : "embed-v1" }] });
      return;
    }
    if (opts.mode === "levanto-sage" && req.url?.endsWith("/decide/batch") && req.method === "POST") {
      const raw = await readBody(req);
      const parsed = JSON.parse(raw) as { requests?: unknown[] };
      if (!Array.isArray(parsed.requests) || parsed.requests.length === 0) {
        sendJson(res, 422, { detail: "requests field is required" });
        return;
      }
      batches.push(parsed);
      const result = opts.onBatch?.(parsed) ?? { results: [] };
      sendJson(res, 200, result);
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("expected tcp address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    batches,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe("auxiliary drivers: decideChoice and decideYesno", () => {
  it("AuxiliaryApiDriverConnection dispatches decideChoice and decideYesno over Levanto Sage /decide/batch", async () => {
    const server = await listenMockAux({
      mode: "levanto-sage",
      onBatch: (body) => {
        const reqs = (body as { requests: Array<{ questions: Array<{ id: string; kind: string }> }> }).requests;
        const q = reqs[0]!.questions[0]!;
        if (q.kind === "choice") {
          return {
            results: [
              [
                {
                  id: q.id,
                  result: {
                    chosen: "allow",
                    probability: 0.92,
                    probabilities: [
                      { option: "allow", probability: 0.92 },
                      { option: "deny", probability: 0.08 },
                    ],
                  },
                  meta: { model: "sage-judge" },
                },
              ],
            ],
          };
        }
        return {
          results: [
            [
              {
                id: q.id,
                result: {
                  noul: true,
                  confidence: 0.87,
                  probabilities: { true: 0.87, false: 0.13 },
                },
                meta: { model: "sage-judge" },
              },
            ],
          ],
        };
      },
    });
    onTestFinished(() => server.close());

    const conn = new AuxiliaryApiDriverConnection("auxiliary-api", {
      baseUrl: server.baseUrl,
      role: "decision",
      model: "sage-judge",
      models: ["sage-judge"],
    });
    onTestFinished(() => conn[Symbol.asyncDispose]());
    await conn.ensureBootstrapStarted();

    expect(conn.state.capabilities).toContain("decision");
    expect(conn.state.decisionModels).toEqual(["sage-judge"]);
    expect(conn.state.decision?.protocol).toBe("levanto-sage");

    const choice = await conn.decideChoice({
      model: "sage-judge",
      instructions: "Is this command authorized?",
      criteria: { allow: "authorized", deny: "unauthorized" },
      state: "user: run ls\ncall: shell ls",
    });
    expect(choice).toEqual({
      choice: "allow",
      model: "sage-judge",
      confidence: 0.92,
      probabilities: { allow: 0.92, deny: 0.08 },
    });

    const yesno = await conn.decideYesno({
      model: "sage-judge",
      instructions: "Does authorization cover risk?",
      state: "user: run ls\ncall: shell ls",
    });
    expect(yesno).toEqual({
      answer: true,
      model: "sage-judge",
      confidence: 0.87,
      probabilities: { true: 0.87, false: 0.13 },
    });

    expect(server.batches).toHaveLength(2);
  });

  it("AuxiliaryApiDriverConnection rejects decideChoice / decideYesno with ConnectionMiss when embedding-only", async () => {
    const server = await listenMockAux({ mode: "embedding-only" });
    onTestFinished(() => server.close());

    const conn = new AuxiliaryApiDriverConnection("auxiliary-api", {
      baseUrl: server.baseUrl,
      role: "embedding",
      model: "embed-v1",
      models: ["embed-v1"],
    });
    onTestFinished(() => conn[Symbol.asyncDispose]());
    await conn.ensureBootstrapStarted();

    expect(conn.state.capabilities).toEqual(["embedding"]);

    await expect(
      conn.decideChoice({
        model: "embed-v1",
        instructions: "Pick",
        criteria: { a: "A", b: "B" },
        state: "ctx",
      }),
    ).rejects.toBeInstanceOf(ConnectionMiss);

    await expect(
      conn.decideYesno({
        model: "embed-v1",
        instructions: "Yes or no?",
        state: "ctx",
      }),
    ).rejects.toMatchObject({ name: "ConnectionMiss", code: "noconnect" });
  });

  it("LocalMlDriverConnection rejects decideChoice / decideYesno when role is embedding", async () => {
    const conn = new LocalMlDriverConnection("local-embed", {
      source: "hf",
      role: "embedding",
      model: "BAAI/bge-m3",
    });
    onTestFinished(() => conn[Symbol.asyncDispose]());

    await expect(
      conn.decideChoice({
        model: "BAAI/bge-m3",
        instructions: "Pick",
        criteria: { a: "A", b: "B" },
        state: "ctx",
      }),
    ).rejects.toMatchObject({ name: "ConnectionMiss", code: "noconnect" });

    await expect(
      conn.decideYesno({
        model: "BAAI/bge-m3",
        instructions: "Ok?",
        state: "ctx",
      }),
    ).rejects.toMatchObject({ name: "ConnectionMiss", code: "noconnect" });
  });
});
