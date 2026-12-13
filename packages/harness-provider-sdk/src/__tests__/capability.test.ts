import {
  CompletionExpectation,
  McpToolExpectation,
  WebExtractExpectation,
  WebSearchExpectation,
} from "@inhuman.tools/harness-model";
import { describe, expect, it } from "vitest";

import {
  admitCapability,
  buildDecideChoicePrompt,
  buildDecideYesnoPrompt,
  CAPABILITY_EXPECTATION,
  CAPABILITY_KINDS,
  CAPABILITY_METHOD,
  connectionSupports,
  connectionSupportsDecideChoice,
  connectionSupportsDecideYesno,
  decideChoiceQuestion,
  decideChoiceResponseSchema,
  decideYesnoQuestion,
  decideYesnoResponseSchema,
  extractDecideChoiceResult,
  extractDecideYesnoResult,
  isCapabilityKind,
  parseCapabilityKind,
  parseCapabilityRequest,
  parseDecideChoiceJson,
  parseDecideYesnoJson,
  type CapabilityConnection,
} from "../index.js";

describe("capability shape", () => {
  it("names the shipped Expectation/model kinds and no others", () => {
    expect(CAPABILITY_KINDS).toEqual(["completion", "mcp", "web-search", "web-extract", "embedding", "decision"]);
    expect(CAPABILITY_EXPECTATION).toEqual({
      completion: CompletionExpectation.modelName,
      mcp: McpToolExpectation.modelName,
      "web-search": WebSearchExpectation.modelName,
      "web-extract": WebExtractExpectation.modelName,
      embedding: "harness:expectation:embedding",
      decision: "harness:expectation:decision",
    });
    expect(isCapabilityKind("completion")).toBe(true);
    expect(isCapabilityKind("embedding")).toBe(true);
    expect(isCapabilityKind("decision")).toBe(true);
    expect(isCapabilityKind("telepathy")).toBe(false);
    expect(parseCapabilityKind("mcp")).toBe("mcp");
    expect(() => parseCapabilityKind("telepathy")).toThrow(/Invalid option|Invalid enum|expected one of/i);
  });

  it("admits from DriverSpec.can tokens, not vendor classes", () => {
    expect(admitCapability(["completion", "web-search"], "completion")).toBe(true);
    expect(admitCapability(["embedding", "decision"], "embedding")).toBe(true);
    expect(admitCapability(["embedding", "decision"], "decision")).toBe(true);
    expect(admitCapability(["completion"], "mcp")).toBe(false);
    expect(CAPABILITY_METHOD.completion).toBe("complete");
    expect(CAPABILITY_METHOD.mcp).toBe("callTool");
    expect(CAPABILITY_METHOD.embedding).toBe("embed");
    expect(CAPABILITY_METHOD.decision).toBe("decide");
  });

  it("parses a completion request against a real CompletionExpectation", () => {
    const round = new CompletionExpectation({ connectionId: "wire-1" });
    const parsed = parseCapabilityRequest({
      kind: "completion",
      request: { connectionId: "wire-1", model: "test-model", round },
    });
    expect(parsed.kind).toBe("completion");
    if (parsed.kind !== "completion") throw new Error("narrow");
    expect(parsed.request.round).toBe(round);
    expect(parsed.request.model).toBe("test-model");
  });

  it("rejects a completion request without a model round", () => {
    expect(() =>
      parseCapabilityRequest({
        kind: "completion",
        request: {
          connectionId: "wire-1",
          model: "test-model",
          round: { connectionId: "wire-1" },
        },
      }),
    ).toThrow(/completion round required/);
  });

  it("parses mcp, web-search, and web-extract envelopes", () => {
    expect(
      parseCapabilityRequest({
        kind: "mcp",
        request: {
          connectionId: "mcp-1",
          serverToolName: "list",
          args: { q: 1 },
        },
      }),
    ).toMatchObject({
      kind: "mcp",
      request: {
        connectionId: "mcp-1",
        serverToolName: "list",
        args: { q: 1 },
      },
    });
    expect(
      parseCapabilityRequest({
        kind: "web-search",
        request: { connectionId: "web-1", query: "site:example", limit: 3 },
      }),
    ).toMatchObject({
      kind: "web-search",
      request: { query: "site:example", limit: 3 },
    });
    expect(
      parseCapabilityRequest({
        kind: "web-extract",
        request: { connectionId: "web-1", url: "https://example.com" },
      }),
    ).toMatchObject({
      kind: "web-extract",
      request: { url: "https://example.com" },
    });
  });

  it("rejects an unknown capability kind", () => {
    expect(() => parseCapabilityRequest({ kind: "telepathy", request: {} })).toThrow();
  });

  it("duck-types interned capability methods without instanceof a vendor class", () => {
    const connection: CapabilityConnection = {
      connectionId: "wire-1",
      complete: async () => ({ text: "ok" }),
    };
    expect(connectionSupports(connection, "completion")).toBe(true);
    expect(connectionSupports(connection, "mcp")).toBe(false);
    expect(connectionSupports(connection, "web-search")).toBe(false);
    expect(connectionSupportsDecideChoice(connection)).toBe(true);
    expect(connectionSupportsDecideYesno(connection)).toBe(true);

    const decisionOnly: CapabilityConnection = {
      connectionId: "aux-1",
      decideChoice: async () => ({ choice: "allow", model: "sage" }),
      decideYesno: async () => ({ answer: true, model: "sage" }),
    };
    expect(connectionSupports(decisionOnly, "completion")).toBe(false);
    expect(connectionSupportsDecideChoice(decisionOnly)).toBe(true);
    expect(connectionSupportsDecideYesno(decisionOnly)).toBe(true);
  });

  it("builds schemas, prompts, and parses decideChoice / decideYesno results", () => {
    const criteria = { allow: "safe", deny: "unsafe" };
    expect(decideChoiceResponseSchema(criteria)).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["choice"],
      properties: {
        choice: { type: "string", enum: ["allow", "deny"] },
      },
    });
    expect(decideYesnoResponseSchema()).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["answer"],
      properties: {
        answer: { type: "boolean" },
      },
    });

    const choicePrompt = buildDecideChoicePrompt({
      instructions: "Classify tool call",
      criteria,
      state: "ls -la",
    });
    expect(choicePrompt.user).toContain("Classify tool call");
    expect(choicePrompt.user).toContain("- allow: safe");
    expect(choicePrompt.user).toContain("ls -la");

    const yesnoPrompt = buildDecideYesnoPrompt({
      instructions: "Is this a bypass?",
      state: "echo hi",
    });
    expect(yesnoPrompt.user).toContain("Is this a bypass?");
    expect(yesnoPrompt.user).toContain("echo hi");

    expect(parseDecideChoiceJson('{"choice":"allow"}', criteria, "m1")).toEqual({
      choice: "allow",
      model: "m1",
    });
    expect(() => parseDecideChoiceJson('{"choice":"maybe"}', criteria, "m1")).toThrow(/invalid choice/);

    expect(parseDecideYesnoJson('{"answer":false}', "m1")).toEqual({
      answer: false,
      model: "m1",
    });
    expect(() => parseDecideYesnoJson('{"answer":"yes"}', "m1")).toThrow(/non-boolean/);

    const qChoice = decideChoiceQuestion({ instructions: "Pick", criteria });
    expect(
      extractDecideChoiceResult(
        { model: "sage", answers: { decision: { type: "choice", choice: "deny", confidence: 0.9, probabilities: {} } } },
        criteria,
        "fallback",
      ),
    ).toEqual({ choice: "deny", model: "sage", confidence: 0.9, probabilities: {} });
    expect(qChoice.decision.type).toBe("choice");

    const qYesno = decideYesnoQuestion({ instructions: "Ok?" });
    expect(qYesno.decision.type).toBe("noul");
    expect(
      extractDecideYesnoResult(
        { model: "sage", answers: { decision: { type: "noul", noul: true, confidence: 0.8, probabilities: { true: 0.8, false: 0.2 } } } },
        "fallback",
      ),
    ).toEqual({
      answer: true,
      model: "sage",
      confidence: 0.8,
      probabilities: { true: 0.8, false: 0.2 },
    });
  });
});
