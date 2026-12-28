import {
  INTENT_TRIGGER_QUESTIONS,
  RE_ACT_LOOP_INTENT_DETECTED_TRIGGER_RESPONSE_SCHEMA_JSON,
} from "@inhuman.tools/tool-call-normalize/continuation";
import { SessionDocument, SessionTurn } from "@inhuman.tools/harness-model/session";
import { expect, onTestFinished, test } from "vitest";

import { assessTextOnlyContinueIntern, completeIntentDecision } from "../re-act-loop-intent-detected-trigger.js";

test.each([
  ["continue", "continue"],
  ["ask", "question"],
  ["done", "seal"],
  ["abstain", "seal"],
  ["invalid", null],
] as const)("assesses native choice %s", async (choice, verdict) => {
  const doc = SessionDocument.create("native-choice", "");
  onTestFinished(() => doc.destroy());
  const home = new SessionTurn({ queue: [] });
  doc.root.head = home;
  const haltKeys = new Set<string>();
  const speech = "База создана, сейчас настраиваю формулы…";
  const result = await assessTextOnlyContinueIntern({
    home,
    haltKeys,
    speech: `<think>private</think>${speech}`,
    wire: { connection: "kley-decisions", model: "decisions", key: "kley-decisions\ndecisions" },
    signal: new AbortController().signal,
    complete: (req) => {
      expect(req.round.purpose).toBe("intent-trigger");
      expect(req.responseSchemaJson).toBe(RE_ACT_LOOP_INTENT_DETECTED_TRIGGER_RESPONSE_SCHEMA_JSON);
      expect(req.promptText).toBe(speech);
      return completeIntentDecision(
        req,
        async (input) => {
          expect(input).toEqual({
            model: "decisions",
            questions: INTENT_TRIGGER_QUESTIONS,
            state: "База\n…\nмулы…",
            signal: req.signal,
          });
          return {
            model: input.model,
            answers: { "intent-trigger": { type: "choice", choice, confidence: 1, probabilities: {} } },
          };
        },
        12,
      );
    },
  });
  expect(result).toMatchObject({ verdict, status: verdict === null ? "invalid" : "judged" });
  expect(haltKeys.size).toBe(0);
});

test("assesses a structured chat completion on the judge wire", async () => {
  const doc = SessionDocument.create("chat-vote", "");
  onTestFinished(() => doc.destroy());
  const home = new SessionTurn({ queue: [] });
  doc.root.head = home;
  const result = await assessTextOnlyContinueIntern({
    home,
    haltKeys: new Set(),
    speech: "База создана.",
    wire: { connection: "chat", model: "judge", key: "chat\njudge" },
    signal: new AbortController().signal,
    complete: async (req) => {
      expect(req.responseSchemaJson).toBe(RE_ACT_LOOP_INTENT_DETECTED_TRIGGER_RESPONSE_SCHEMA_JSON);
      const text = JSON.stringify({ intent: false, awaiting_user: false });
      req.round.stampAnswer({ calls: [], text });
      req.round.succeed("settled", "", "null", { result: { text } });
      return { text };
    },
  });
  expect(result).toEqual({ verdict: "seal", status: "judged", detail: "" });
});
