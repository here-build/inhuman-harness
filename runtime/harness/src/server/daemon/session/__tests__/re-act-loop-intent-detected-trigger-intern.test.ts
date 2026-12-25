import { CompletionJob, SessionDocument, SessionTurn } from "@inhuman.tools/harness-model";
import { expect, onTestFinished, test } from "vitest";

import { assessTextOnlyContinueIntern } from "../re-act-loop-intent-detected-trigger.js";
import { boundaries, configureJudge, liveSession, rounds, startTurn, wait } from "./fixtures/live-continuation.js";

test("text-only replies seal without invoking a configured continuation judge", async () => {
  const live = await liveSession();
  await configureJudge(live);
  live.model.judge({ fail: "judge should not be called" });
  const { turn } = await startTurn(live);
  live.model.reply({ text: "Which files should I edit?" });
  await wait(() => turn.reducerExited);
  expect({
    decision: boundaries(turn).at(-1)?.decision?.kind,
    reason: boundaries(turn).at(-1)?.decision?.reason,
    rounds: rounds(turn).length,
    incomplete: turn.lastTurnIncomplete,
    judgeChildren: turn.children.filter(
      (child) => child instanceof CompletionJob && child.expectation.completionMode === "isolated",
    ).length,
  }).toEqual({
    decision: "halt",
    reason: "no-trigger",
    rounds: 1,
    incomplete: false,
    judgeChildren: 0,
  });
});

test("an already-aborted assessment settles without dispatching the provider", async () => {
  const doc = SessionDocument.create("cancelled-assessment", "");
  onTestFinished(() => doc.destroy());
  const turn = new SessionTurn({ queue: [] });
  doc.root.head = turn;
  let dispatches = 0;
  const result = await assessTextOnlyContinueIntern({
    speech: "I will edit now.",
    wire: { connection: "judge", model: "fast", key: "judge\nfast" },
    haltKeys: new Set(),
    home: turn,
    signal: AbortSignal.abort(new Error("already cancelled")),
    complete: async () => {
      dispatches += 1;
      return { text: "" };
    },
  });
  const judge = turn.children[0] as CompletionJob;
  expect({ result, dispatches, completed: judge.completed, outcome: judge.expectation.outcome }).toEqual({
    result: { verdict: null, status: "failed", detail: "already cancelled" },
    dispatches: 0,
    completed: true,
    outcome: "failed",
  });
});
