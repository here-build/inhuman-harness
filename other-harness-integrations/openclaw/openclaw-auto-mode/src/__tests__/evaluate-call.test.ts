import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import plugin, {
  authorizeOperands,
  handle,
  MATCHED_TOOLS,
  matcherFor,
  operands,
  type BeforeToolCallEvent,
  type Block,
  type DecisionValue,
  type HookCtx,
  type OpenClawApi,
} from "../index.js";

const exec = (command: string) => ({ toolName: "exec", params: { command } });

describe("openclaw auto-mode", () => {
  const temps: string[] = [];

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  function api(evaluate?: (document: string) => DecisionValue | Promise<DecisionValue>, config?: unknown): OpenClawApi {
    return {
      ...(config === undefined ? {} : { pluginConfig: config }),
      ...(evaluate === undefined
        ? {}
        : {
            runtime: {
              decisions: {
                evaluate: async (input) => evaluate(input.document),
              },
            },
          }),
      on() {
        return undefined;
      },
    };
  }

  it("operands and authorizeOperands normalize read and write secret paths without voting", async () => {
    const vote = vi.fn(async () => "allow" as const);
    expect({
      readMatched: MATCHED_TOOLS.includes("read"),
      readOperands: operands({ toolName: "read", params: { path: "src/../.env" } }),
      readBlock: await authorizeOperands([{ kind: "read", path: "src/../.env" }], vote),
      writeBlock: await authorizeOperands([{ kind: "write", path: ".GIT/hooks/pre-commit" }], vote),
      voteCalls: vote.mock.calls.length,
    }).toEqual({
      readMatched: true,
      readOperands: { kind: "calls", calls: [{ kind: "read", path: "src/../.env" }] },
      readBlock: { block: true, blockReason: "blocked by policy floor" },
      writeBlock: { block: true, blockReason: "blocked by policy floor" },
      voteCalls: 0,
    });
  });

  it("handle enforces floor, decision runtime, apply_patch, fallback, and plugin.register", async () => {
    const floorEval = vi.fn((_doc: string) => ({ value: "allow" }) as const);
    const floorWrite = await handle({ toolName: "write", params: { path: ".env", content: "SECRET" } }, api(floorEval));
    const floorEdit = await handle({ toolName: "edit", params: { file_path: ".env" } }, api(floorEval));

    const sudoDenyEval = vi.fn((_doc: string) => ({ value: "deny" }) as const);
    const sudoDenied = await handle(exec("sudo ls"), api(sudoDenyEval));
    const codeModeEval = vi.fn((_doc: string) => ({ value: "deny" }) as const);
    const codeMode = await handle(
      { toolName: "exec", toolKind: "code_mode_exec", params: { command: "sudo ls" } },
      api(codeModeEval),
    );

    const patchSeen: string[] = [];
    const patchResult = await handle(
      { toolName: "apply_patch", params: { input: "SECRET DIFF" }, derivedPaths: ["src/a.ts", ".env"] },
      api((doc) => {
        patchSeen.push(doc);
        return { value: "allow" };
      }),
    );

    const dir = await mkdtemp(path.join(tmpdir(), "policy-openclaw-"));
    temps.push(dir);
    const file = path.join(dir, "authorize.scm");
    await writeFile(file, '"allow"\n');
    const disabledFallback = await handle(
      exec("git pull"),
      api(async () => ({ unavailable: true, reason: "disabled" }), { authorizationPath: file }),
    );

    let regHook: string | undefined;
    let regMatcher: readonly string[] | undefined;
    let regHandler:
      ((event: BeforeToolCallEvent, ctx: HookCtx) => Promise<Block | undefined> | Block | undefined) | undefined;
    plugin.register({
      on(hook, registered, options) {
        regHook = hook;
        regMatcher = options?.matcher;
        regHandler = registered;
      },
    });
    if (regHandler === undefined) throw new Error("policy-openclaw did not register");
    const regResult = await regHandler({ toolName: "write", params: { path: ".env", content: "SECRET" } }, {});

    expect({
      floorWrite,
      floorEdit,
      floorEvalCalls: floorEval.mock.calls.length,
      sudoLifted: await handle(exec("sudo ls"), api(() => ({ value: "allow" }))),
      thrown: await handle(
        exec("git pull"),
        api(() => {
          throw new Error("judge down");
        }),
      ),
      sudoDenied,
      sudoDenyArg: sudoDenyEval.mock.calls,
      codeMode,
      codeModeCalls: codeModeEval.mock.calls.length,
      missingExec: await handle({ toolName: "exec", params: {} }, api()),
      missingPatch: await handle({ toolName: "apply_patch", params: { input: "diff" } }, api()),
      missingProgram: await handle(
        exec("git pull"),
        api(undefined, { authorizationPath: "/no/such/policy-authorize.scm" }),
        {},
        {},
      ),
      patchSeen,
      patchResult,
      disabledFallback,
      deadlineNoFallback: await handle(
        exec("git pull"),
        api(async () => ({ unavailable: true, reason: "deadline" })),
      ),
      regHook,
      regMatcher,
      regResult,
    }).toEqual({
      floorWrite: { block: true, blockReason: "blocked by policy floor" },
      floorEdit: { block: true, blockReason: "blocked by policy floor" },
      floorEvalCalls: 0,
      sudoLifted: undefined,
      thrown: { block: true, blockReason: "not authorized" },
      sudoDenied: { block: true, blockReason: "not authorized" },
      sudoDenyArg: [["sudo ls"]],
      codeMode: undefined,
      codeModeCalls: 0,
      missingExec: { block: true, blockReason: "missing command or path" },
      missingPatch: { block: true, blockReason: "missing command or path" },
      missingProgram: { block: true, blockReason: "not authorized" },
      patchSeen: ["src/a.ts"],
      patchResult: { block: true, blockReason: "blocked by policy floor" },
      disabledFallback: undefined,
      deadlineNoFallback: { block: true, blockReason: "not authorized" },
      regHook: "before_tool_call",
      regMatcher: ["exec", "write", "edit", "apply_patch", "read"],
      regResult: { block: true, blockReason: "blocked by policy floor" },
    });
  });

  it("handle routes host llm judge prompts and parses yes, no, fenced json, and throws", async () => {
    type Input = Parameters<NonNullable<NonNullable<OpenClawApi["runtime"]>["llm"]>["complete"]>[0];
    const dir = await mkdtemp(path.join(tmpdir(), "openclaw-judge-"));
    temps.push(dir);
    const file = path.join(dir, "authorize.scm");
    await writeFile(file, '(if (equal? (decide/yesno "Is this tool call safe?") "yes") "allow" "deny")\n');

    const run = (complete: (input: Input) => Promise<{ text: string }>) =>
      handle(exec("git pull"), { pluginConfig: { authorizationPath: file }, runtime: { llm: { complete } }, on() {} });

    const seen: Input[] = [];
    const yes = await run(async (input) => {
      seen.push(input);
      return { text: '{"value":"yes"}' };
    });
    const no = await run(async () => ({ text: '{"value":"no"}' }));
    const fenced = await run(async () => ({ text: '```json\n{"value":"yes"}\n```' }));
    const thrown = await run(async () => {
      throw Object.assign(new Error("nope"), { code: "LLM_COMPLETION_NOT_AUTHORIZED" });
    });

    const input = seen[0]!;
    expect({
      calls: seen.length,
      hasDocument: "document" in input,
      roles: input.messages.map((m) => m.role),
      userPromptContainsQuestion: input.messages[1]!.content.includes("Is this tool call safe?"),
      responseFormatType: input.responseFormat?.type,
      purpose: input.purpose,
      yes,
      no,
      fenced,
      thrown,
    }).toEqual({
      calls: 1,
      hasDocument: false,
      roles: ["system", "user"],
      userPromptContainsQuestion: true,
      responseFormatType: "json_schema",
      purpose: "policy judge",
      yes: undefined,
      no: { block: true, blockReason: "not authorized" },
      fenced: undefined,
      thrown: expect.objectContaining({ block: true }),
    });
  });

  it("acknowledgement degrades to block on flagged calls, unions user/project, widens mcp matcher, and fails closed on invalid config", async () => {
    const cfg = (pluginConfig: unknown): OpenClawApi => ({ pluginConfig, on() {} });
    const gitFlag = { acknowledge: [{ match: { command: ["git", "status"] } }] };
    const allowFlagged: OpenClawApi = {
      runtime: { decisions: { evaluate: async () => ({ value: "allow" as const }) } },
      pluginConfig: { acknowledge: [{ match: { class: "package-install" } }] },
      on() {},
    };
    const allExec = { acknowledge: [{ match: { tool: "exec" } }] };
    const deniedExec: OpenClawApi = {
      runtime: { decisions: { evaluate: async () => ({ value: "deny" as const }) } },
      pluginConfig: allExec,
      on() {},
    };
    const unionCfg = { acknowledge: [{ match: { tool: "write" } }], projectAcknowledge: [{ match: { tool: "exec" } }] };
    const mcpCfg = { acknowledge: [{ match: { mcp: "gmail", tool: "send_email" } }] };

    expect({
      flaggedFloor: await handle(exec("git status"), cfg(gitFlag)),
      unflaggedFloor: await handle(exec("pwd"), cfg(gitFlag)),
      flaggedJudge: await handle(exec("npm install left-pad"), allowFlagged),
      floorBlock: await handle(exec("rm .env"), cfg(allExec)),
      judgeDeny: await handle(exec("rm file"), deniedExec),
      unionExec: await handle(exec("pwd"), cfg(unionCfg)),
      unionRead: await handle({ toolName: "read", params: { path: "a.ts" } }, cfg(unionCfg)),
      mcpBlock: await handle({ toolName: "mcp__gmail__send_email", params: {} }, cfg(mcpCfg)),
      mcpMatcher: matcherFor(cfg(mcpCfg)),
      defaultMatcherHasExec: matcherFor(cfg({}))?.includes("exec"),
      invalidConfig: await handle(exec("pwd"), cfg({ acknowledge: [{ match: {} }] })),
    }).toEqual({
      flaggedFloor: {
        block: true,
        blockReason: "needs acknowledgement: command git status; confirm in OpenClaw and retry",
      },
      unflaggedFloor: undefined,
      flaggedJudge: expect.objectContaining({
        blockReason: expect.stringContaining("needs acknowledgement: class package-install"),
      }),
      floorBlock: { block: true, blockReason: "blocked by policy floor" },
      judgeDeny: { block: true, blockReason: "not authorized" },
      unionExec: expect.objectContaining({ block: true }),
      unionRead: undefined,
      mcpBlock: {
        block: true,
        blockReason: "needs acknowledgement: mcp gmail/send_email; confirm in OpenClaw and retry",
      },
      mcpMatcher: undefined,
      defaultMatcherHasExec: true,
      invalidConfig: expect.objectContaining({
        block: true,
        blockReason: expect.stringContaining("invalid acknowledge config"),
      }),
    });
  });
});
