import { describe, expect, it } from "vitest";

import {
  buildDecisionCapabilities,
  decisionFeaturesFor,
  executeDecisionRequest,
  normalizeDecisionAnswer,
  probeDecisionCapabilities,
  resolveKnownDecisionCapabilities,
  type DecisionQuestion,
} from "../index.js";

const UNKNOWN_BASE = "http://127.0.0.1:9/v1";

const noulQ: DecisionQuestion = { type: "noul", instructions: "Allow?" };
const choiceQ: DecisionQuestion = { type: "choice", instructions: "Pick", criteria: { a: "A", b: "B" } };
const scoreQ: DecisionQuestion = { type: "score", instructions: "Rate", levels: ["bad", "ok", "good"] };
const rankingQ: DecisionQuestion = { type: "ranking", instructions: "Order", candidates: ["x", "y"] };

/** Records request URLs and answers by URL suffix; unmatched requests get a 404. */
function recordingFetch(routes: Readonly<Record<string, () => Response>>, calls: string[]): typeof fetch {
  return async (input) => {
    const url = String(input);
    calls.push(url);
    for (const [suffix, make] of Object.entries(routes)) {
      if (url.endsWith(suffix)) return make();
    }
    return new Response("not found", { status: 404 });
  };
}

const json =
  (status: number, body: unknown): (() => Response) =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("resolveKnownDecisionCapabilities", () => {
  it("maps well-known hosts to their native protocol and endpoint without network I/O", () => {
    expect(resolveKnownDecisionCapabilities("https://api.typesafe.ai/v1")).toMatchObject({
      protocol: "jev",
      native: true,
      endpointUrl: "https://api.typesafe.ai/v1/systemone",
    });
    expect(resolveKnownDecisionCapabilities("https://api.openai.com/v1")).toMatchObject({
      protocol: "openai-decisions",
      endpointUrl: "https://api.openai.com/v1/decisions",
    });
    expect(resolveKnownDecisionCapabilities("https://generativelanguage.googleapis.com/v1beta/openai")).toMatchObject({
      protocol: "gemini-decisions",
      endpointUrl: "https://generativelanguage.googleapis.com/v1beta/decisions",
    });
    expect(resolveKnownDecisionCapabilities("https://sage.levanto.ai")).toMatchObject({
      protocol: "levanto-sage",
      endpointUrl: "https://sage.levanto.ai/decide/batch",
    });
    expect(resolveKnownDecisionCapabilities("https://openrouter.ai/api/v1")).toMatchObject({
      protocol: "jev",
      endpointUrl: "https://openrouter.ai/api/v1/decisions",
    });
  });

  it("returns undefined for unknown/custom hosts so callers can probe", () => {
    expect(resolveKnownDecisionCapabilities(UNKNOWN_BASE)).toBeUndefined();
    expect(resolveKnownDecisionCapabilities("not a url")).toBeUndefined();
  });
});

describe("decisionFeaturesFor", () => {
  it("gives ranking only to sage and the chat fallback, and images/batch only to native protocols", () => {
    expect(decisionFeaturesFor("levanto-sage")).toContain("ranking");
    expect(decisionFeaturesFor("jev")).not.toContain("ranking");
    expect(decisionFeaturesFor("chat-completions")).toContain("ranking");
    expect(decisionFeaturesFor("chat-completions")).not.toContain("images");
    expect(decisionFeaturesFor("jev")).toContain("batch");
  });
});

describe("probeDecisionCapabilities", () => {
  it("honors an explicit preferredProtocol without probing", async () => {
    const calls: string[] = [];
    const caps = await probeDecisionCapabilities({
      baseUrl: UNKNOWN_BASE,
      preferredProtocol: "jev",
      fetchImpl: recordingFetch({}, calls),
    });
    expect(caps).toMatchObject({ protocol: "jev", native: true });
    expect(calls).toEqual([]);
  });

  it("resolves well-known hosts without probing", async () => {
    const calls: string[] = [];
    const caps = await probeDecisionCapabilities({
      baseUrl: "https://api.openai.com/v1",
      fetchImpl: recordingFetch({}, calls),
    });
    expect(caps.protocol).toBe("openai-decisions");
    expect(calls).toEqual([]);
  });

  it("skips probing unknown hosts when probeUnknown is false", async () => {
    const calls: string[] = [];
    const caps = await probeDecisionCapabilities({
      baseUrl: UNKNOWN_BASE,
      probeUnknown: false,
      fetchImpl: recordingFetch({}, calls),
    });
    expect(caps).toMatchObject({ protocol: "chat-completions", native: false });
    expect(calls).toEqual([]);
  });

  it("detects jev from a validation rejection on /systemone", async () => {
    const calls: string[] = [];
    const caps = await probeDecisionCapabilities({
      baseUrl: UNKNOWN_BASE,
      fetchImpl: recordingFetch({ "/systemone": json(400, { error: "bad request" }) }, calls),
    });
    expect(caps).toMatchObject({ protocol: "jev", native: true, endpointUrl: `${UNKNOWN_BASE}/systemone` });
  });

  it("detects openai-decisions from an input/predicate validation body on /decisions", async () => {
    const caps = await probeDecisionCapabilities({
      baseUrl: UNKNOWN_BASE,
      fetchImpl: recordingFetch(
        { "/systemone": json(404, {}), "/decisions": json(422, { error: "input and predicate are required" }) },
        [],
      ),
    });
    expect(caps.protocol).toBe("openai-decisions");
  });

  it("detects jev from a state/questions validation body on /decisions", async () => {
    const caps = await probeDecisionCapabilities({
      baseUrl: UNKNOWN_BASE,
      fetchImpl: recordingFetch(
        { "/systemone": json(404, {}), "/decisions": json(400, { error: "state and questions are required" }) },
        [],
      ),
    });
    expect(caps.protocol).toBe("jev");
  });

  it("detects levanto-sage from a requests validation body on /decide/batch", async () => {
    const caps = await probeDecisionCapabilities({
      baseUrl: UNKNOWN_BASE,
      fetchImpl: recordingFetch(
        {
          "/systemone": json(404, {}),
          "/decisions": json(404, {}),
          "/decide/batch": json(400, { error: "requests are required" }),
        },
        [],
      ),
    });
    expect(caps).toMatchObject({ protocol: "levanto-sage", endpointUrl: `${UNKNOWN_BASE}/decide/batch` });
  });

  it("falls back to chat-completions when no endpoint rejects the empty probe", async () => {
    const calls: string[] = [];
    const caps = await probeDecisionCapabilities({
      baseUrl: UNKNOWN_BASE,
      fetchImpl: recordingFetch({}, calls),
    });
    expect(caps).toMatchObject({ protocol: "chat-completions", native: false });
    expect(calls).toEqual([`${UNKNOWN_BASE}/systemone`, `${UNKNOWN_BASE}/decisions`, `${UNKNOWN_BASE}/decide/batch`]);
  });
});

describe("normalizeDecisionAnswer", () => {
  it("normalizes a numeric noul probability into a boolean verdict with complement", () => {
    expect(normalizeDecisionAnswer(noulQ, { noul: 0.9 })).toEqual({
      type: "noul",
      noul: true,
      probabilities: { true: 0.9, false: 0.1 },
      confidence: 0.9,
    });
  });

  it("accepts the legacy value/probability shape", () => {
    expect(normalizeDecisionAnswer(noulQ, { value: true, probability: 0.97 })).toEqual({
      type: "noul",
      noul: true,
      probabilities: { true: 0.97, false: 0.03 },
      confidence: 0.97,
    });
  });

  it("treats a bare probability as P(true)", () => {
    expect(normalizeDecisionAnswer(noulQ, { probability: 0.2 })).toMatchObject({
      noul: false,
      probabilities: { true: 0.2 },
    });
  });

  it("normalizes choice, score (numeric and level label), and ranking", () => {
    expect(normalizeDecisionAnswer(choiceQ, { choice: "a", probability: 0.8 })).toEqual({
      type: "choice",
      choice: "a",
      probabilities: { a: 0.8 },
      confidence: 0.8,
    });
    expect(normalizeDecisionAnswer(scoreQ, { score: 5 })).toMatchObject({ type: "score", score: 5 });
    expect(normalizeDecisionAnswer(scoreQ, { score: "good" })).toMatchObject({ type: "score", score: 2 });
    expect(normalizeDecisionAnswer(rankingQ, { scores: [0.9, 0.2] })).toEqual({ type: "ranking", scores: [0.9, 0.2] });
  });

  it("returns undefined for non-answers", () => {
    expect(normalizeDecisionAnswer(noulQ, null)).toBeUndefined();
    expect(normalizeDecisionAnswer(noulQ, {})).toBeUndefined();
    expect(normalizeDecisionAnswer(choiceQ, { nope: 1 })).toBeUndefined();
  });
});

describe("executeDecisionRequest", () => {
  it("simulates decisions over /chat/completions for the chat-completions protocol", async () => {
    const calls: string[] = [];
    const content = JSON.stringify({
      answers: { allow: { type: "noul", noul: true, probabilities: { true: 0.9, false: 0.1 }, confidence: 0.9 } },
    });
    const result = await executeDecisionRequest({
      capabilities: buildDecisionCapabilities(UNKNOWN_BASE, "chat-completions"),
      baseUrl: UNKNOWN_BASE,
      model: "m",
      state: "s",
      questions: { allow: noulQ },
      fetchImpl: recordingFetch(
        { "/chat/completions": json(200, { model: "m", choices: [{ message: { content } }] }) },
        calls,
      ),
    });
    expect(result.answers.allow).toEqual({
      type: "noul",
      noul: true,
      probabilities: { true: 0.9, false: 0.1 },
      confidence: 0.9,
    });
    expect(result.model).toBe("m");
    expect(calls).toEqual([`${UNKNOWN_BASE}/chat/completions`]);
  });

  it("calls the native jev endpoint and normalizes its answers", async () => {
    const calls: string[] = [];
    const result = await executeDecisionRequest({
      capabilities: buildDecisionCapabilities(UNKNOWN_BASE, "jev"),
      baseUrl: UNKNOWN_BASE,
      model: "jev-m",
      state: "s",
      questions: { allow: noulQ },
      fetchImpl: recordingFetch(
        {
          "/decisions": json(200, {
            answers: { allow: { type: "noul", value: true, probability: 0.97 } },
            model: "jev-m",
          }),
        },
        calls,
      ),
    });
    expect(result.answers.allow).toMatchObject({ type: "noul", noul: true, probabilities: { true: 0.97 } });
    expect(result.model).toBe("jev-m");
    expect(calls).toEqual([`${UNKNOWN_BASE}/decisions`]);
  });

  it("routes unsupported question kinds (ranking on jev) to the chat fallback and merges answers", async () => {
    const calls: string[] = [];
    const rankingContent = JSON.stringify({ answers: { order: { type: "ranking", scores: [0.9, 0.2] } } });
    const result = await executeDecisionRequest({
      capabilities: buildDecisionCapabilities(UNKNOWN_BASE, "jev"),
      baseUrl: UNKNOWN_BASE,
      model: "jev-m",
      state: "s",
      questions: { allow: noulQ, order: rankingQ },
      fetchImpl: recordingFetch(
        {
          "/decisions": json(200, {
            answers: { allow: { type: "noul", noul: true, probabilities: { true: 0.9, false: 0.1 }, confidence: 0.9 } },
          }),
          "/chat/completions": json(200, { choices: [{ message: { content: rankingContent } }] }),
        },
        calls,
      ),
    });
    expect(result.answers.allow).toMatchObject({ type: "noul", noul: true });
    expect(result.answers.order).toEqual({ type: "ranking", scores: [0.9, 0.2] });
    expect(calls).toEqual([`${UNKNOWN_BASE}/decisions`, `${UNKNOWN_BASE}/chat/completions`]);
  });
});
