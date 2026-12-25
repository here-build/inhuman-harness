import { createServer } from "node:http";

import {
  CompletionExpectation,
  CompletionJob,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
} from "@inhuman.tools/harness-model";
import { prompt } from "@inhuman.tools/harness-commons";
import { describe, expect, it, onTestFinished } from "vitest";

import { OpenAiCompatDriverConnection } from "../index.js";
import { listenCompat } from "./compat-server.js";

describe("openai-compat connection: decideChoice and decideYesno via structured output", () => {
  it("supports decideChoice and decideYesno via response_format json_schema (with and without round)", async () => {
    const compat = await listenCompat({
      models: [{ id: "m1" }],
      reply: (post) => {
        const schema = (
          post as {
            response_format?: { json_schema?: { schema?: { properties?: { choice?: unknown; answer?: unknown } } } };
          }
        )?.response_format?.json_schema?.schema;
        if (schema?.properties?.choice != null) {
          return { content: JSON.stringify({ choice: "allow" }), finish_reason: "stop" };
        }
        return { content: JSON.stringify({ answer: false }), finish_reason: "stop" };
      },
    });
    onTestFinished(() => compat.close());

    const conn = new OpenAiCompatDriverConnection("compat-1", { baseUrl: compat.baseUrl, model: "m1" });
    onTestFinished(() => conn[Symbol.asyncDispose]());
    await conn.ensureBootstrapStarted();

    // Without round (ephemeral SessionDocument)
    const choiceRes = await conn.decideChoice({
      model: "m1",
      instructions: "Classify tool call",
      criteria: { allow: "safe", deny: "unsafe" },
      state: "ls -la",
    });
    expect(choiceRes).toEqual({ choice: "allow", model: "m1" });

    // With explicit homed round
    const doc = SessionDocument.create("decide-round", "/ws");
    onTestFinished(() => doc.destroy());
    const round = new CompletionExpectation({
      connectionId: "compat-1",
      model: "m1",
      completionMode: "isolated",
      purpose: "policy-ask",
      promptText: prompt.user`pending`,
    });
    doc.root.head = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`pending`,
      doneWork: [new CompletionJob({ expectation: round })],
      queue: [],
    });

    const yesnoRes = await conn.decideYesno({
      model: "m1",
      instructions: "Is this a bypass?",
      state: "rm -rf /",
      round,
    });
    expect(yesnoRes).toEqual({ answer: false, model: "m1" });
    expect(round.outcome).toBe("successful");

    expect(compat.posts).toHaveLength(2);
    const first = compat.posts[0] as { response_format?: { type?: string; json_schema?: { schema?: unknown } } };
    const second = compat.posts[1] as { response_format?: { type?: string; json_schema?: { schema?: unknown } } };
    expect(first.response_format?.type).toBe("json_schema");
    expect(first.response_format?.json_schema?.schema).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["choice"],
      properties: { choice: { type: "string", enum: ["allow", "deny"] } },
    });
    expect(second.response_format?.type).toBe("json_schema");
    expect(second.response_format?.json_schema?.schema).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["answer"],
      properties: { answer: { type: "boolean" } },
    });
  });

  it("rejects invalid choice returned by structured output", async () => {
    const compat = await listenCompat({
      models: [{ id: "m1" }],
      reply: () => ({ content: JSON.stringify({ choice: "unexpected" }), finish_reason: "stop" }),
    });
    onTestFinished(() => compat.close());

    const conn = new OpenAiCompatDriverConnection("compat-bad", { baseUrl: compat.baseUrl, model: "m1" });
    onTestFinished(() => conn[Symbol.asyncDispose]());
    await conn.ensureBootstrapStarted();

    await expect(
      conn.decideChoice({
        model: "m1",
        instructions: "Pick",
        criteria: { allow: "yes", deny: "no" },
        state: "ctx",
      }),
    ).rejects.toThrow(/not in enum|invalid choice/);
  });

  it("does not mark connection needsAuth when speculative decision probe routes return 401/403", async () => {
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m1" }] }));
        return;
      }
      if (req.method === "POST" && (req.url === "/v1/systemone" || req.url === "/v1/decisions" || req.url === "/v1/decide/batch")) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden probe route" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (addr == null || typeof addr === "string") throw new Error("unexpected address");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    onTestFinished(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const conn = new OpenAiCompatDriverConnection("compat-probe-403", {
      baseUrl,
      model: "m1",
      decisionProbe: true,
    });
    onTestFinished(() => conn[Symbol.asyncDispose]());
    await conn.ensureBootstrapStarted();

    expect(conn.needsAuth).toBe(false);
    expect(conn.state.auth).not.toBe("needs-auth");
  });
});
