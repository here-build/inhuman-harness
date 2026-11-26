import { describe, expect, it } from "vitest";

import { CompletionExpectation, isPolicyJudgePurpose } from "../expectations/CompletionExpectation.js";
import { parseWebExtractArgs } from "../jobs/WebExtractToolJob.js";
import { parseWebSearchArgs } from "../jobs/WebSearchToolJob.js";

describe("web arg parse", () => {
  it("parseWebSearchArgs clamps limit and accepts q", () => {
    expect({
      q: parseWebSearchArgs('{"q":" hi ","numResults":99}'),
      zero: parseWebSearchArgs('{"query":"x","limit":0}'),
      empty: parseWebSearchArgs("{}"),
    }).toEqual({
      q: { query: "hi", limit: 10 },
      zero: { query: "x", limit: 1 },
      empty: { query: "", limit: 5 },
    });
  });

  it("parseWebExtractArgs clamps charLimit and accepts uri", () => {
    expect({
      uri: parseWebExtractArgs('{"uri":" https://a.test ","maxChars":99}'),
      huge: parseWebExtractArgs('{"url":"https://a.test","charLimit":999999}'),
      empty: parseWebExtractArgs("{}"),
    }).toEqual({
      uri: { url: "https://a.test", charLimit: 256 },
      huge: { url: "https://a.test", charLimit: 100_000 },
      empty: { url: "", charLimit: 15_000 },
    });
  });
});

describe("CompletionExpectation purpose", () => {
  it("defaults session completions to turn and isolated completions to isolated-prompt", () => {
    const turn = new CompletionExpectation({ connectionId: "c1" });
    const isolated = new CompletionExpectation({ connectionId: "c1", completionMode: "isolated" });
    const ask = new CompletionExpectation({ connectionId: "c1", completionMode: "isolated", purpose: "policy-ask" });
    const soft = new CompletionExpectation({
      connectionId: "c1",
      completionMode: "isolated",
      purpose: "policy-soft-deny",
    });
    const bypass = new CompletionExpectation({
      connectionId: "c1",
      completionMode: "isolated",
      purpose: "policy-bypass",
    });
    const intent = new CompletionExpectation({
      connectionId: "c1",
      completionMode: "isolated",
      purpose: "intent-trigger",
    });
    expect({
      turn: [turn.purpose, isPolicyJudgePurpose(turn.purpose)],
      isolated: [isolated.purpose, isPolicyJudgePurpose(isolated.purpose)],
      ask: [ask.purpose, isPolicyJudgePurpose(ask.purpose)],
      soft: [soft.purpose, isPolicyJudgePurpose(soft.purpose)],
      bypass: [bypass.purpose, isPolicyJudgePurpose(bypass.purpose)],
      intent: [intent.purpose, isPolicyJudgePurpose(intent.purpose)],
    }).toEqual({
      turn: ["turn", false],
      isolated: ["isolated-prompt", false],
      ask: ["policy-ask", true],
      soft: ["policy-soft-deny", true],
      bypass: ["policy-bypass", true],
      intent: ["intent-trigger", false],
    });
  });
});
