import { describe, expect, it, vi } from "vitest";

import { evaluateCall, evaluateCallWithReason, type Judge } from "../index.js";

const allow: Judge = () => "allow";
const flag = (match: object) => ({ match }) as never;
const bash = (command: string) => ({ kind: "bash" as const, command });

describe("evaluateCall", () => {
  it("enforces floor verdicts, judge votes, errors, and deadlines", async () => {
    const floorBlockJudge = vi.fn(allow);
    const floorBlock = await evaluateCall({ kind: "write", path: ".env" }, floorBlockJudge);

    const floorApproveJudge = vi.fn(allow);
    const floorApprove = await evaluateCall(bash("ls"), floorApproveJudge);

    const floorDenyJudge = vi.fn(allow);
    const floorDenyLifted = await evaluateCall(bash("sudo ls"), floorDenyJudge);

    const askJudge = vi.fn(allow);
    const askAllowed = await evaluateCall(bash("git pull"), askJudge);

    const nullJudgeAsk = await evaluateCall(bash("git pull"), null);
    const nullJudgeDeny = await evaluateCall(bash("sudo ls"), null);
    const nullVote = await evaluateCall(bash("git pull"), () => null);
    const thrownVote = await evaluateCall(bash("git pull"), () => {
      throw new Error("judge down");
    });
    const hungVote = await evaluateCall(bash("git pull"), () => new Promise(() => undefined), 20);
    const numericDeadline = await evaluateCall(bash("git status"), null, 10);

    expect({
      floorBlock,
      floorBlockCalled: floorBlockJudge.mock.calls.length,
      floorApprove,
      floorApproveCalled: floorApproveJudge.mock.calls.length,
      floorDenyLifted,
      floorDenyArg: floorDenyJudge.mock.calls,
      askAllowed,
      askArg: askJudge.mock.calls,
      nullJudgeAsk,
      nullJudgeDeny,
      nullVote,
      thrownVote,
      hungVote,
      numericDeadline,
    }).toEqual({
      floorBlock: "deny",
      floorBlockCalled: 0,
      floorApprove: "allow",
      floorApproveCalled: 0,
      floorDenyLifted: "allow",
      floorDenyArg: [[{ kind: "bash", command: "sudo ls", floor: "deny" }]],
      askAllowed: "allow",
      askArg: [[{ kind: "bash", command: "git pull", floor: "ask" }]],
      nullJudgeAsk: "deny",
      nullJudgeDeny: "deny",
      nullVote: "deny",
      thrownVote: "deny",
      hungVote: "deny",
      numericDeadline: "allow",
    });
  });

  it("normalizes write and read paths before checking the floor", async () => {
    const cwd = "/work/proj";
    const judge = vi.fn(allow);
    const blockedWrites = await Promise.all(
      [
        "src/../.git/hooks/pre-commit",
        ".GIT/hooks/pre-commit",
        "/work/proj/.git/hooks/pre-commit",
        "/work/proj/src/../.env",
      ].map((target) => evaluateCall({ kind: "write", path: target, cwd }, judge)),
    );
    const secretRead = await evaluateCall({ kind: "read", path: "src/../.env", cwd }, judge);
    const treeRead = await evaluateCall({ kind: "read", path: "src/index.ts", cwd }, judge);

    expect({ blockedWrites, secretRead, treeRead, judgeCalls: judge.mock.calls.length }).toEqual({
      blockedWrites: ["deny", "deny", "deny", "deny"],
      secretRead: "deny",
      treeRead: "allow",
      judgeCalls: 0,
    });
  });

  it("enforces acknowledgement flags on floor-approved and judge-allowed calls only", async () => {
    const gitFlags = [flag({ command: ["git", "status"] })];
    const ackYes = vi.fn(async () => true);
    const floorAccepted = await evaluateCall(bash("git status"), null, {
      acknowledgeFlags: gitFlags,
      acknowledge: ackYes,
    });
    const floorDeclined = await evaluateCallWithReason(bash("git status"), null, {
      acknowledgeFlags: gitFlags,
      acknowledge: async () => false,
    });
    const noPromptPath = await evaluateCallWithReason(bash("git status"), null, { acknowledgeFlags: gitFlags });

    const judgeAck = vi.fn(async () => true);
    const pkgOpts = { acknowledgeFlags: [flag({ class: "package-install" })], acknowledge: judgeAck };
    const judgeFlagged = await evaluateCall(bash("npm install left-pad"), allow, pkgOpts);
    const judgeUnflagged = await evaluateCall(bash("rm file"), allow, pkgOpts);

    const neverPrompt = vi.fn(async () => true);
    const allBash = { acknowledgeFlags: [flag({ tool: "bash" })], acknowledge: neverPrompt };
    const blocked = await evaluateCallWithReason(bash("rm .env"), allow, allBash);
    const denied = await evaluateCallWithReason(bash("rm file"), () => "deny", allBash);

    expect({
      floorAccepted,
      ackYesCalls: ackYes.mock.calls.length,
      floorDeclined,
      noPromptPath,
      judgeFlagged,
      judgeUnflagged,
      judgeAckCalls: judgeAck.mock.calls.length,
      blocked,
      denied,
      neverPromptCalls: neverPrompt.mock.calls.length,
    }).toEqual({
      floorAccepted: "allow",
      ackYesCalls: 1,
      floorDeclined: { verdict: "deny", reason: "acknowledgement declined: command git status" },
      noPromptPath: { verdict: "deny", reason: "needs acknowledgement: command git status" },
      judgeFlagged: "allow",
      judgeUnflagged: "allow",
      judgeAckCalls: 1,
      blocked: { verdict: "deny" },
      denied: { verdict: "deny" },
      neverPromptCalls: 0,
    });
  });
});
