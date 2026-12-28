import { describe, expect, it } from "vitest";

import { evaluateCall, register, type CallJudge, type PermissionEvaluation, type PermissionHost } from "../index.js";

const closed = { env: {} };
const flag = (match: object) => ({ match }) as never;
const allow: CallJudge = async () => "allow";

describe("opencode auto-mode", () => {
  it("evaluateCall enforces floor verdicts, action/path normalization, judge votes, deadlines, and programs", async () => {
    let blockCalls = 0;
    const countAllow: CallJudge = async () => {
      blockCalls += 1;
      return "allow";
    };
    const editBlocked = await Promise.all(
      [".env", "src/../.git/hooks/pre-commit", ".GIT/hooks/pre-commit"].map((target) =>
        evaluateCall({ action: "edit", resources: [target] }, { env: {}, judge: countAllow }),
      ),
    );

    let approveCalls = 0;
    const approveStatus = await evaluateCall(
      { action: "shell", resources: ["git status"] },
      {
        env: {},
        judge: async () => {
          approveCalls += 1;
          return "deny";
        },
      },
    );

    let throwSeen = "";
    const judgeThrow = await evaluateCall(
      { action: "shell", resources: ["sudo ls"] },
      {
        env: {},
        judge: (doc) => {
          throwSeen = doc;
          throw new Error("judge down");
        },
      },
    );

    let askSeen = "";
    const askAllowed = await evaluateCall(
      { action: "shell", resources: ["rm -rf /tmp/x"] },
      {
        env: {},
        judge: async (doc) => {
          askSeen = doc;
          return "allow";
        },
      },
    );

    const multiSeen: string[] = [];
    const multiJudge: CallJudge = async (doc) => {
      multiSeen.push(doc);
      return doc === "git pull" ? "allow" : "deny";
    };
    const multiBlocked = await evaluateCall({ action: "edit", resources: ["src/a.ts", ".env"] }, { env: {}, judge: multiJudge });
    const multiVoted = await evaluateCall({ action: "shell", resources: ["git status", "git pull"] }, { env: {}, judge: multiJudge });
    const multiStopped = await evaluateCall(
      { action: "shell", resources: ["git pull", "rm -rf /tmp/y"] },
      {
        env: {},
        judge: async (doc) => {
          multiSeen.push(doc);
          return "deny";
        },
      },
    );

    expect({
      bashGated: await evaluateCall({ action: "bash", resources: ["sudo ls"] }, closed),
      shellDenied: await evaluateCall({ action: "shell", resources: ["sudo ls"] }, closed),
      editBlocked,
      blockCalls,
      secretReadRel: await evaluateCall({ action: "read", resources: ["src/../.env"] }, closed),
      secretReadDirect: await evaluateCall({ action: "read", resources: [".env"] }, closed),
      treeRead: await evaluateCall({ action: "read", resources: ["src/a.ts"] }, { ...closed, cwd: "/work/proj" }),
      otherAction: await evaluateCall({ action: "webfetch", resources: ["https://x"] }, closed),
      deadline: await evaluateCall(
        { action: "bash", resources: ["rm -rf /tmp/x"] },
        { env: {}, judge: () => new Promise(() => undefined), deadlineMs: 20 },
      ),
      judgeThrow,
      throwSeen,
      nullVote: await evaluateCall({ action: "shell", resources: ["rm -rf /tmp/x"] }, { env: {}, judge: async () => null }),
      askAllowed,
      askSeen,
      approveStatus,
      approveCalls,
      userProgram: await evaluateCall({ action: "shell", resources: ["rm -rf /tmp/x"] }, { env: {}, program: '"allow"' }),
      missingProgram: await evaluateCall(
        { action: "shell", resources: ["git pull"] },
        { env: {}, programPath: "/no/such/policy-authorize.scm" },
      ),
      multiBlocked,
      multiVoted,
      multiStopped,
      multiEmpty: await evaluateCall({ action: "shell", resources: [] }, closed),
      multiSeen,
    }).toEqual({
      bashGated: "deny",
      shellDenied: "deny",
      editBlocked: ["deny", "deny", "deny"],
      blockCalls: 0,
      secretReadRel: "deny",
      secretReadDirect: "deny",
      treeRead: "skip",
      otherAction: "skip",
      deadline: "deny",
      judgeThrow: "deny",
      throwSeen: "sudo ls",
      nullVote: "deny",
      askAllowed: "allow",
      askSeen: "rm -rf /tmp/x",
      approveStatus: "allow",
      approveCalls: 0,
      userProgram: "allow",
      missingProgram: "deny",
      multiBlocked: "deny",
      multiVoted: "allow",
      multiStopped: "deny",
      multiEmpty: "skip",
      multiSeen: ["git pull", "git pull"],
    });
  });

  it("register wires evaluate hook, preserves skip/empty effects, and reads plugin options", async () => {
    const hookNames: string[] = [];
    const run = async (event: PermissionEvaluation, options?: Record<string, unknown>) => {
      const ctx: PermissionHost = {
        ...(options === undefined ? {} : { options }),
        permission: {
          hook: async (name, callback) => {
            hookNames.push(name);
            await callback(event);
          },
        },
      };
      await register(ctx, options === undefined ? closed : undefined);
      return event.effect;
    };

    expect({
      skipRead: await run({ action: "read", resources: ["src/a.ts"], effect: "ask" }),
      denySudo: await run({ action: "shell", resources: ["sudo ls"], effect: "ask" }),
      optionProgram: await run({ action: "shell", resources: ["rm -rf /tmp/x"], effect: "ask" }, { program: '"allow"' }),
      blockedMulti: await run({ action: "edit", resources: ["src/a.ts", ".env"], effect: "ask" }),
      emptyMulti: await run({ action: "shell", resources: [], effect: "ask" }),
      allEvaluate: hookNames.every((n) => n === "evaluate"),
    }).toEqual({
      skipRead: "ask",
      denySudo: "deny",
      optionProgram: "allow",
      blockedMulti: "deny",
      emptyMulti: "ask",
      allEvaluate: true,
    });
  });

  it("acknowledgement turns flagged floor/judge/mcp/read calls into ask while leaving deny/block intact", async () => {
    const gitOpts = { env: {}, acknowledgeFlags: [flag({ command: ["git", "status"] })] };
    const denyOpts = { env: {}, judge: async () => "deny" as const, acknowledgeFlags: [flag({ tool: "bash" })] };

    async function hosted(opts: object, effect: PermissionEvaluation["effect"]) {
      let hook: ((event: PermissionEvaluation) => Promise<void>) | undefined;
      const host: PermissionHost = {
        options: opts,
        permission: {
          async hook(_name, callback) {
            hook = callback as never;
          },
        },
      };
      await register(host);
      const event: PermissionEvaluation = { action: "bash", resources: ["git status"], effect };
      await hook!(event);
      return event.effect;
    }

    const user = { acknowledge: [{ match: { command: ["git"] } }] };
    expect({
      flaggedFloor: await evaluateCall({ action: "bash", resources: ["git status"] }, gitOpts),
      unflaggedFloor: await evaluateCall({ action: "bash", resources: ["pwd"] }, gitOpts),
      flaggedJudge: await evaluateCall(
        { action: "bash", resources: ["npm install left-pad"] },
        { env: {}, judge: allow, acknowledgeFlags: [flag({ class: "package-install" })] },
      ),
      judgeDeny: await evaluateCall({ action: "bash", resources: ["rm file"] }, denyOpts),
      floorBlock: await evaluateCall({ action: "bash", resources: ["rm .env"] }, denyOpts),
      mcpFlag: await evaluateCall(
        { action: "mcp__gmail__send", resources: ["x"] },
        { env: {}, cwd: "/w", acknowledgeFlags: [flag({ mcp: "gmail" })] },
      ),
      readFlag: await evaluateCall(
        { action: "read", resources: ["a.ts"] },
        { env: {}, cwd: "/w", acknowledgeFlags: [flag({ tool: "read" })] },
      ),
      hostedUser: await hosted(user, "allow"),
      hostedProject: await hosted({ projectAcknowledge: [{ match: { command: ["git"] } }] }, "allow"),
      hostedUnion: await hosted({ ...user, projectAcknowledge: [] }, "allow"),
      hostedNone: await hosted({}, "allow"),
      hostedDenyKept: await hosted(user, "deny"),
    }).toEqual({
      flaggedFloor: "ask",
      unflaggedFloor: "allow",
      flaggedJudge: "ask",
      judgeDeny: "deny",
      floorBlock: "deny",
      mcpFlag: "ask",
      readFlag: "ask",
      hostedUser: "ask",
      hostedProject: "ask",
      hostedUnion: "ask",
      hostedNone: "allow",
      hostedDenyKept: "deny",
    });

    await expect(hosted({ acknowledge: [{ match: { class: "nope" } }] }, "allow")).rejects.toThrow(/invalid acknowledge/);
  });
});
