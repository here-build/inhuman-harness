import { CompletionExpectation, CompletionJob, SessionTurn, responseCall } from "@inhuman.tools/harness-model";
import {
  internJudgeWire,
  THOUGHT_CONTINUE_NOTE,
  thoughtWithoutAnswer,
} from "@inhuman.tools/turn/runtime";
import { expect, test } from "vitest";

import {
  boundaries,
  configureJudge,
  liveSession,
  replicaOf,
  rounds,
  startTurn,
  wait,
} from "./fixtures/live-continuation.js";

const intentDecisions = (turn: SessionTurn) =>
  boundaries(turn).flatMap((cell) => cell.decision?.assessments.filter((item) => item.cause.kind === "intent") ?? []);

test("judge configuration requires an explicit wire and uses that wire's configured model", () => {
  expect([
    internJudgeWire({ connection: "actor", model: "actor-model" }, {}, () => "configured"),
    internJudgeWire({ judgeConnection: "judge" }, {}, () => "configured"),
    internJudgeWire({ judgeConnection: "judge", judgeModel: "fast" }, {}, () => "ignored"),
  ]).toEqual([
    null,
    { connection: "judge", model: "configured", key: "judge\nconfigured" },
    { connection: "judge", model: "fast", key: "judge\nfast" },
  ]);
});

test("all provider reasoning channels require an answer but spoken text ends that condition", () => {
  const samples = [
    { responseThought: "plan" },
    { responseText: "<think>plan</think>" },
    { responseReasoningEncrypted: "encrypted" },
    { reasoningTokens: 128 },
    { responseThoughtKind: "raw" as const },
    { responseText: "Done", responseThought: "plan" },
    {},
  ];
  expect(
    samples.map((fields) =>
      thoughtWithoutAnswer(Object.assign(new CompletionExpectation({ connectionId: "c1" }), fields)),
    ),
  ).toEqual([true, true, true, true, true, false, false]);
});

test("promised work with metadata seals without running the continuation judge", async () => {
  const live = await liveSession();
  await configureJudge(live);
  const { turn } = await startTurn(live);
  live.model.reply({
    text: "I will inspect the files now.",
    calls: [responseCall("need-0", "context_need", JSON.stringify({ current_phase_settled: true }))],
  });
  await wait(() => turn.reducerExited);
  const replica = replicaOf(live.session);
  const restored = replica.root.head as SessionTurn;
  expect({
    rounds: rounds(restored).length,
    assessments: intentDecisions(restored),
    reason: boundaries(restored).at(-1)?.decision?.reason,
    incomplete: restored.lastTurnIncomplete,
    judgeChildren: restored.children.filter(
      (job) => job instanceof CompletionJob && job.expectation.completionMode === "isolated",
    ).length,
  }).toEqual({
    rounds: 1,
    assessments: [],
    reason: "no-trigger",
    incomplete: false,
    judgeChildren: 0,
  });
});

test("reasoning repairs work without a judge and stop after their persisted allowance", async () => {
  const live = await liveSession();
  live.kernel.doc.root.reActLoopIntentDetectedTrigger.enabled = false;
  const { turn } = await startTurn(live);
  for (let index = 0; index < 9; index += 1) {
    live.model.reply(index % 2 === 0 ? { thought: "plan" } : { text: "<think>still planning</think>" });
    await wait(() => (index < 8 ? rounds(turn).length === index + 2 : turn.reducerExited));
  }
  const replica = replicaOf(live.session);
  const restored = replica.root.head as SessionTurn;
  expect({
    rounds: rounds(restored).length,
    notes: rounds(restored)
      .slice(1)
      .map((job) => job.expectation.systemNote.includes(THOUGHT_CONTINUE_NOTE)),
    final: boundaries(restored).at(-1)?.decision,
    judgeChildren: restored.children.filter(
      (job) => job instanceof CompletionJob && job.expectation.completionMode === "isolated",
    ).length,
    incomplete: restored.lastTurnIncomplete,
  }).toMatchObject({
    rounds: 9,
    notes: Array.from({ length: 8 }, () => true),
    final: {
      kind: "halt",
      reason: "trigger-budget",
      assessments: [{ cause: { kind: "thought-repair" }, budget: { used: 8, limit: 8 }, disposition: "exhausted" }],
    },
    judgeChildren: 0,
    incomplete: true,
  });
});
