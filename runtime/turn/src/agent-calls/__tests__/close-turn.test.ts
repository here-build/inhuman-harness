/**
 * One turn close. Every ending closes what is open under the turn; a finish
 * leaves background work alone; the record of a failure lands on the turn.
 */
import {
  AgentCallJob,
  CompletionExpectation,
  CompletionJob,
  ProgrammaticJob,
  SessionAdmission,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import { describe, expect, it } from "vitest";

import { closeTurn, forceStopLoop } from "../index.js";
import { sessionOf } from "./fixtures.js";

function openTurn(): { turn: SessionTurn; completion: CompletionExpectation; tool: SystemToolJob } {
  const completion = new CompletionExpectation({ connectionId: "c", model: "m" });
  const tool = new SystemToolJob({ toolCallId: "t1", name: "echo", argsJson: "{}", humanApprove: true });
  const turn = new SessionTurn({
    turnTail: new SessionSystemPrompt(),
    queue: [],
    doneWork: [new CompletionJob({ expectation: completion }), tool],
  });
  return { turn, completion, tool };
}

function row(against: string): SessionAdmission {
  return new SessionAdmission({ text: "x" as never, composedAtMs: 1, composedAgainst: against });
}

describe("closeTurn", () => {
  it("a broke ending records the error and closes the open completion and tool", () => {
    const { turn, completion, tool } = openTurn();
    sessionOf("broke").root.head = turn;
    closeTurn(turn, { kind: "broke", detail: "history exploded" });
    expect({
      broke: turn.broke,
      exited: turn.reducerExited,
      completed: turn.completed,
      completionDone: completion.isDone,
      toolCompleted: tool.completed,
    }).toEqual({ broke: "history exploded", exited: true, completed: true, completionDone: true, toolCompleted: true });
  });

  it("a finish leaves open work alone", () => {
    const { turn, completion, tool } = openTurn();
    sessionOf("finish").root.head = turn;
    closeTurn(turn, { kind: "finish" });
    expect({
      exited: turn.reducerExited,
      completionDone: completion.isDone,
      toolCompleted: tool.completed,
      broke: turn.broke,
    }).toEqual({ exited: true, completionDone: false, toolCompleted: false, broke: "" });
  });

  it("a cancel acks with cancelled and moves the steers composed against the turn to the queue lane", () => {
    const { turn } = openTurn();
    const root = sessionOf("cancel").root;
    root.head = turn;
    turn.cancelRequested = true;
    root.steerQueue.push(row(turn.uuid), row("later"));
    closeTurn(turn, { kind: "cancel" }, { session: root });
    expect({
      cancelled: turn.cancelled,
      steers: root.steerQueue.map((steer) => steer.composedAgainst),
      prompts: root.promptQueue.length,
    }).toEqual({ cancelled: true, steers: ["later"], prompts: 1 });
  });

  it("a finish demotes its own steers to the queue lane", () => {
    const { turn } = openTurn();
    const root = sessionOf("demote").root;
    root.head = turn;
    root.steerQueue.push(row(turn.uuid));
    closeTurn(turn, { kind: "finish" }, { session: root });
    expect({ steers: root.steerQueue.length, prompts: root.promptQueue.length }).toEqual({ steers: 0, prompts: 1 });
  });

  it("the close of a turn that is not on the live chain does not touch the inbox", () => {
    const { turn } = openTurn();
    const root = sessionOf("rewound").root;
    root.head = turn;
    const owner = turn.uuid;
    root.head = new SessionTurn({ turnTail: new SessionSystemPrompt(), queue: [] });
    root.steerQueue.push(row(owner));
    closeTurn(turn, { kind: "rewound" }, { session: root });
    expect({ steers: root.steerQueue.length, prompts: root.promptQueue.length, exited: turn.reducerExited }).toEqual({
      steers: 1,
      prompts: 0,
      exited: true,
    });
  });

  it("forceStopLoop fails the completion it leaves open", () => {
    const { turn, completion } = openTurn();
    const root = sessionOf("forced").root;
    root.head = turn;
    forceStopLoop(root);
    expect({ exited: turn.reducerExited, completionDone: completion.isDone, endCause: completion.endCause }).toEqual({
      exited: true,
      completionDone: true,
      endCause: "cancel",
    });
  });

  it("a broke ending leaves open background programmatic jobs and their inner subagent calls running", () => {
    const { turn, completion, tool } = openTurn();
    tool.orchestrationResult = true;
    const bg = new ProgrammaticJob({ toolCallId: "bg1", argsJson: "{}", background: true });
    bg.orchestrationResult = true;
    const ask = new AgentCallJob({
      toolCallId: "ask1",
      name: "agent__ask",
      argsJson: JSON.stringify({ message: "work" }),
      voidLegal: false,
      humanApprove: true,
    });
    ask.orchestrationResult = true;
    ask.workerSessionId = "worker-1";
    bg.pushInvocation(ask);
    turn.pushChild(bg);
    turn.doneWork.push(bg);
    sessionOf("broke-bg").root.head = turn;

    const aborted: unknown[] = [];
    const released: unknown[] = [];
    closeTurn(
      turn,
      { kind: "broke", detail: "Continuation check unavailable" },
      {
        abort: (job) => aborted.push(job),
        releaseCall: (call) => released.push(call),
      },
    );

    expect({
      broke: turn.broke,
      exited: turn.reducerExited,
      completionDone: completion.isDone,
      toolCompleted: tool.completed,
      bgCompleted: bg.completed,
      bgCancelled: bg.cancelled,
      askCompleted: ask.completed,
      askCancelled: ask.cancelled,
      abortedCount: aborted.length,
      releasedCount: released.length,
      openBg: turn.openBackgroundWork.length,
    }).toEqual({
      broke: "Continuation check unavailable",
      exited: true,
      completionDone: true,
      toolCompleted: true,
      bgCompleted: false,
      bgCancelled: false,
      askCompleted: false,
      askCancelled: false,
      abortedCount: 1,
      releasedCount: 0,
      openBg: 1,
    });
    expect(aborted).toEqual([tool]);
  });

  it("a broke ending leaves promoted background CallJob subagents running", () => {
    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), queue: [] });
    const wrapper = new ProgrammaticJob({ toolCallId: "p1", argsJson: "{}", background: false });
    const ask = new AgentCallJob({
      toolCallId: "ask2",
      name: "agent__ask",
      argsJson: JSON.stringify({ message: "work" }),
      voidLegal: false,
      humanApprove: true,
    });
    ask.background = true;
    ask.workerSessionId = "worker-2";
    wrapper.pushInvocation(ask);
    wrapper.markComplete();
    turn.pushChild(wrapper);
    turn.doneWork.push(wrapper);
    sessionOf("broke-promoted-bg").root.head = turn;

    const aborted: unknown[] = [];
    const released: unknown[] = [];
    closeTurn(
      turn,
      { kind: "broke", detail: "provider failed" },
      {
        abort: (job) => aborted.push(job),
        releaseCall: (call) => released.push(call),
      },
    );

    expect({
      askCompleted: ask.completed,
      askCancelled: ask.cancelled,
      abortedCount: aborted.length,
      releasedCount: released.length,
      openBg: turn.openBackgroundWork.length,
    }).toEqual({
      askCompleted: false,
      askCancelled: false,
      abortedCount: 0,
      releasedCount: 0,
      openBg: 1,
    });
  });

  it("a cancel ending still closes open background programmatic jobs and their inner subagent calls", () => {
    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), queue: [] });
    const bg = new ProgrammaticJob({ toolCallId: "bg2", argsJson: "{}", background: true });
    const ask = new AgentCallJob({
      toolCallId: "ask3",
      name: "agent__ask",
      argsJson: JSON.stringify({ message: "work" }),
      voidLegal: false,
      humanApprove: true,
    });
    ask.workerSessionId = "worker-3";
    bg.pushInvocation(ask);
    turn.pushChild(bg);
    turn.doneWork.push(bg);
    turn.cancelRequested = true;
    sessionOf("cancel-bg").root.head = turn;

    const released: unknown[] = [];
    closeTurn(turn, { kind: "cancel" }, { releaseCall: (call) => released.push(call) });

    expect({
      cancelled: turn.cancelled,
      bgCompleted: bg.completed,
      bgCancelled: bg.cancelled,
      askCompleted: ask.completed,
      askCancelled: ask.cancelled,
      releasedCount: released.length,
    }).toEqual({
      cancelled: true,
      bgCompleted: true,
      bgCancelled: true,
      askCompleted: true,
      askCancelled: true,
      releasedCount: 1,
    });
  });

  it("a broke ending with cancelRequested still closes open background work", () => {
    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), queue: [] });
    const bg = new ProgrammaticJob({ toolCallId: "bg3", argsJson: "{}", background: true });
    const ask = new AgentCallJob({
      toolCallId: "ask4",
      name: "agent__ask",
      argsJson: JSON.stringify({ message: "work" }),
      voidLegal: false,
      humanApprove: true,
    });
    ask.workerSessionId = "worker-4";
    bg.pushInvocation(ask);
    turn.pushChild(bg);
    turn.doneWork.push(bg);
    turn.cancelRequested = true;
    sessionOf("broke-cancel-bg").root.head = turn;

    closeTurn(turn, { kind: "broke", detail: "stopped" });

    expect({
      cancelled: turn.cancelled,
      bgCompleted: bg.completed,
      bgCancelled: bg.cancelled,
      askCompleted: ask.completed,
      askCancelled: ask.cancelled,
    }).toEqual({
      cancelled: true,
      bgCompleted: true,
      bgCancelled: true,
      askCompleted: true,
      askCancelled: true,
    });
  });
});
