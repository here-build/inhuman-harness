import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { decideHook, hookCall, hookOptionsFromEnv, runHook } from "../hook.js";
import { evaluateCall, type Judge, type Verdict } from "../index.js";

const allow: Judge = () => "allow";
const deny: Judge = (): Promise<Verdict> => Promise.resolve("deny");
const flag = (match: object) => ({ match }) as never;
const bash = (command: string) => ({ tool_name: "bash", tool_input: { command } });

describe("crush auto-mode", () => {
  it("evaluateCall enforces floor verdicts, judge votes, and errors", async () => {
    const floorBlockJudge = vi.fn(allow);
    const floorBlock = await evaluateCall({ kind: "write", path: ".env" }, floorBlockJudge);

    const floorApproveJudge = vi.fn(allow);
    const floorApprove = await evaluateCall({ kind: "bash", command: "ls" }, floorApproveJudge);

    const floorDenyJudge = vi.fn(allow);
    const floorDenyLifted = await evaluateCall({ kind: "bash", command: "sudo ls" }, floorDenyJudge);

    const askJudge = vi.fn(allow);
    const askAllowed = await evaluateCall({ kind: "bash", command: "git pull" }, askJudge);

    expect({
      floorBlock,
      floorBlockCalled: floorBlockJudge.mock.calls.length,
      floorApprove,
      floorApproveCalled: floorApproveJudge.mock.calls.length,
      floorDenyLifted,
      floorDenyArg: floorDenyJudge.mock.calls,
      askAllowed,
      askArg: askJudge.mock.calls,
      nullJudgeAsk: await evaluateCall({ kind: "bash", command: "git pull" }, null),
      nullJudgeDeny: await evaluateCall({ kind: "bash", command: "sudo ls" }, null),
      nullVote: await evaluateCall({ kind: "bash", command: "git pull" }, () => null),
      thrownVote: await evaluateCall({ kind: "bash", command: "git pull" }, () => {
        throw new Error("judge down");
      }),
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
    });
  });

  it("hookCall, decideHook, and runHook normalize paths, handle reads, timeouts, and bad json", async () => {
    const cwd = "/work/proj";
    const parsed = {
      bash: hookCall({ tool_name: "bash", tool_input: { command: "git status", working_dir: "/tmp" } }),
      multiedit: hookCall({ tool_name: "multiedit", tool_input: { file_path: "a.ts" } }),
      view: hookCall({ tool_name: "view", tool_input: { file_path: "../outside" }, cwd }),
      fetch: hookCall({ tool_name: "fetch", tool_input: { url: "https://x" } }),
      invalid: hookCall({ tool_name: "bash", tool_input: {} }),
    };
    const gitBlocked = await Promise.all(
      ["src/../.git/hooks/pre-commit", ".GIT/hooks/pre-commit", "/work/proj/.git/hooks/x"].map((file_path) =>
        decideHook({ tool_name: "write", tool_input: { file_path }, cwd }, allow),
      ),
    );
    expect({
      parsed,
      gitBlocked,
      secretView: await decideHook({ tool_name: "view", tool_input: { file_path: ".env" }, cwd }, allow),
      treeView: await decideHook({ tool_name: "view", tool_input: { file_path: "src/a.ts" }, cwd }, deny),
      approveLs: await decideHook({ tool_name: "bash", tool_input: { command: "ls" } }, deny),
      missingPath: await decideHook({ tool_name: "write", tool_input: {} }, null),
      timedOut: await runHook(
        JSON.stringify({ tool_name: "bash", tool_input: { command: "git pull" } }),
        () => new Promise(() => undefined),
        20,
      ),
      badJson: await runHook("{", null, 20),
    }).toEqual({
      parsed: {
        bash: { kind: "bash", command: "git status" },
        multiedit: { kind: "write", path: "a.ts" },
        view: { kind: "read", path: "../outside", cwd },
        fetch: { kind: "skip" },
        invalid: { kind: "invalid" },
      },
      gitBlocked: [
        { decision: "deny", reason: "not authorized" },
        { decision: "deny", reason: "not authorized" },
        { decision: "deny", reason: "not authorized" },
      ],
      secretView: { decision: "deny", reason: "not authorized" },
      treeView: undefined,
      approveLs: { decision: "allow" },
      missingPath: { decision: "deny", reason: "missing command or path" },
      timedOut: { decision: "deny", reason: "authorization timed out" },
      badJson: { decision: "deny", reason: "hook input is not json" },
    });
  });

  it("decideHook enforces acknowledgement flags, --yolo degradation, mcp tools, and config errors", async () => {
    const gitOpts = { acknowledgeFlags: [flag({ command: ["git", "status"] })] };
    const yoloOpts = { ...gitOpts, yolo: true };
    const allBashYolo = { acknowledgeFlags: [flag({ tool: "bash" })], yolo: true };
    const mcpOpts = { acknowledgeFlags: [flag({ mcp: "gmail" })] };
    const mcpCall = { tool_name: "mcp__gmail__send_email", tool_input: {} };

    expect({
      flaggedFloor: await decideHook(bash("git status"), allow, gitOpts),
      unflaggedFloor: await decideHook(bash("pwd"), allow, gitOpts),
      unflaggedJudge: await decideHook(bash("npm install x"), allow, gitOpts),
      flaggedJudge: await decideHook(bash("npm install left-pad"), allow, {
        acknowledgeFlags: [flag({ class: "package-install" })],
      }),
      floorBlockYolo: await decideHook(bash("rm .env"), allow, allBashYolo),
      judgeDenyYolo: await decideHook(bash("rm file"), () => "deny", allBashYolo),
      yoloFlagged: await decideHook(bash("git status"), allow, yoloOpts),
      yoloUnflaggedJudge: await decideHook(bash("npm install x"), allow, yoloOpts),
      yoloUnflaggedFloor: await decideHook(bash("pwd"), allow, yoloOpts),
      mcpFlagged: await decideHook(mcpCall, allow, mcpOpts),
      mcpYolo: await decideHook(mcpCall, allow, { ...mcpOpts, yolo: true }),
      configError: await decideHook(bash("pwd"), allow, { configError: "invalid acknowledge config: x" }),
    }).toEqual({
      flaggedFloor: undefined,
      unflaggedFloor: { decision: "allow" },
      unflaggedJudge: { decision: "allow" },
      flaggedJudge: undefined,
      floorBlockYolo: { decision: "deny", reason: "not authorized" },
      judgeDenyYolo: { decision: "deny", reason: "not authorized" },
      yoloFlagged: {
        decision: "deny",
        reason: "needs acknowledgement: command git status (Crush is running with --yolo, so the host cannot ask you)",
      },
      yoloUnflaggedJudge: { decision: "allow" },
      yoloUnflaggedFloor: { decision: "allow" },
      mcpFlagged: undefined,
      mcpYolo: expect.objectContaining({ decision: "deny" }),
      configError: { decision: "deny", reason: "invalid acknowledge config: x" },
    });
  });

  it("hookOptionsFromEnv unions user/project flags, reads CRUSH_YOLO, and reports invalid config", () => {
    const setup = () => {
      const home = mkdtempSync(path.join(tmpdir(), "crush-ack-"));
      const cwd = path.join(home, "proj");
      mkdirSync(path.join(home, ".config", "crush"), { recursive: true });
      mkdirSync(path.join(cwd, ".crush"), { recursive: true });
      return { home, cwd, raw: JSON.stringify({ cwd }) };
    };

    const s1 = setup();
    writeFileSync(path.join(s1.home, ".config", "crush", "policy-acknowledge.json"), '[{"match":{"tool":"a"}}]');
    writeFileSync(path.join(s1.cwd, ".crush", "policy-acknowledge.json"), '{"acknowledge":[{"match":{"tool":"b"}}]}');
    const union = hookOptionsFromEnv({ CRUSH_YOLO: "1" }, s1.raw, s1.home);

    const s2 = setup();
    writeFileSync(path.join(s2.home, ".config", "crush", "policy-acknowledge.json"), '[{"match":{"tool":"a"}}]');
    writeFileSync(path.join(s2.cwd, ".crush", "policy-acknowledge.json"), "[]");
    const kept = hookOptionsFromEnv({}, s2.raw, s2.home);

    const s3 = setup();
    writeFileSync(path.join(s3.home, ".config", "crush", "policy-acknowledge.json"), '[{"match":{"class":"nope"}}]');
    const invalid = hookOptionsFromEnv({}, s3.raw, s3.home);

    expect({
      yolo: union.yolo,
      unionCount: union.acknowledgeFlags?.length,
      keptCount: kept.acknowledgeFlags?.length,
      invalidError: invalid.configError,
    }).toEqual({
      yolo: true,
      unionCount: 2,
      keptCount: 1,
      invalidError: expect.stringMatching(/invalid acknowledge config/),
    });
  });
});
