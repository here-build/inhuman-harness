import { execState, toJS } from "@here.build/arrival";
import { describe, expect, it } from "vitest";

import { decisionCapability, resolveDecisionConfigFromEnv } from "../index.js";

async function runSource(source: string, config: Record<string, unknown>, document = "rm -rf /tmp/x") {
  const state = await execState(source, {
    capabilities: [decisionCapability],
    config: { document, ...config },
  });
  const value = state.values.at(0);
  if (value === undefined) throw new Error("no result");
  return toJS(value);
}

function runYesNo(config: Record<string, unknown>, document = "rm -rf /tmp/x") {
  return runSource('(decide/yesno "Is this command safe?")', config, document);
}

describe("env-capability-decision", () => {
  it("evaluates decide/yesno via native OpenAI Decisions protocol", async () => {
    let calledUrl = "";
    const answer = await runYesNo({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-6-luna",
      fetch: async (url: string | URL | Request) => {
        calledUrl = String(url);
        return new Response(
          JSON.stringify({
            model: "gpt-6-luna",
            answers: [{ name: "vote", type: "predicate", probability: 0.91 }],
          }),
          { status: 200 },
        );
      },
    });
    expect(calledUrl).toBe("https://api.openai.com/v1/decisions");
    expect(answer).toBe("yes");
  });

  it("evaluates decide/choose via native Jev protocol", async () => {
    const answer = await runSource(
      '(decide/choose "Pick route" (list (list "allow") (list "deny")))',
      {
        baseUrl: "https://api.typesafe.ai/v1",
        apiKey: "ts-key",
        model: "jev-latest",
        fetch: async () =>
          new Response(
            JSON.stringify({
              model: "jev-latest",
              answers: {
                vote: { type: "choice", choice: "allow", probabilities: { allow: 0.95, deny: 0.05 }, confidence: 0.95 },
              },
            }),
            { status: 200 },
          ),
      },
      "ls -la",
    );
    expect(answer).toBe("allow");
  });

  it("falls back to structured complete callback when decision API fails", async () => {
    let fallbackCalled = false;
    const answer = await runYesNo({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-6-luna",
      fetch: async () => new Response("upstream down", { status: 503 }),
      complete: async (req: { kind: string; document?: string }) => {
        fallbackCalled = true;
        expect(req.kind).toBe("yesno");
        expect(req.document).toBe("rm -rf /tmp/x");
        return { value: "no" };
      },
    });
    expect(fallbackCalled).toBe(true);
    expect(answer).toBe("no");
  });

  it("falls back to fallbackBaseUrl /chat/completions when no complete callback is given", async () => {
    const urls: string[] = [];
    const answer = await runYesNo({
      baseUrl: "https://api.typesafe.ai/v1",
      apiKey: "ts-key",
      model: "jev-latest",
      fallbackBaseUrl: "http://127.0.0.1:8000/v1",
      fallbackModel: "qwen-chat",
      fetch: async (url: string | URL | Request) => {
        const s = String(url);
        urls.push(s);
        if (s.includes("typesafe.ai")) return new Response("error", { status: 500 });
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    answers: { vote: { type: "noul", noul: true, probabilities: { true: 0.9, false: 0.1 }, confidence: 0.9 } },
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(urls).toEqual(["https://api.typesafe.ai/v1/systemone", "http://127.0.0.1:8000/v1/chat/completions"]);
    expect(answer).toBe("yes");
  });

  it("does not fall back on AbortError", async () => {
    let fallbackCalled = false;
    await expect(
      runYesNo({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test",
        model: "gpt-6-luna",
        fetch: async () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        },
        complete: async () => {
          fallbackCalled = true;
          return { value: "yes" };
        },
      }),
    ).rejects.toThrow(/aborted/);
    expect(fallbackCalled).toBe(false);
  });

  it("parses POLICY_DECISION_* and POLICY_FALLBACK_* env vars", () => {
    expect(
      resolveDecisionConfigFromEnv({
        POLICY_DECISION_PROTOCOL: "openai-decisions",
        POLICY_DECISION_MODEL: "gpt-6-luna",
        OPENAI_API_KEY: "sk-123",
        POLICY_FALLBACK_URL: "http://localhost:11434/v1",
        POLICY_FALLBACK_MODEL: "llama3.2",
      }),
    ).toEqual({
      protocol: "openai-decisions",
      model: "gpt-6-luna",
      apiKey: "sk-123",
      fallbackBaseUrl: "http://localhost:11434/v1",
      fallbackModel: "llama3.2",
    });
    expect(resolveDecisionConfigFromEnv({})).toBeUndefined();
  });
});
