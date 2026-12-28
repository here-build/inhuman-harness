import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { BeforeToolCallEvent, Block, HookCtx, OpenClawApi } from "@inhuman.tools/policy-openclaw";
import { afterEach, describe, expect, it } from "vitest";

import plugin, { handle } from "../index.js";

describe("openclaw-sage-auto-mode", () => {
  const temps: string[] = [];

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  function api(config?: unknown): OpenClawApi {
    return { ...(config === undefined ? {} : { pluginConfig: config }), on() {} };
  }

  it("enforces sage key isolation, missing/literal programs, floor blocks, and plugin.register", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "policy-openclaw-sage-"));
    temps.push(dir);
    const file = path.join(dir, "authorize.scm");
    await writeFile(file, '"allow"\n');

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
    if (regHandler === undefined) throw new Error("policy-openclaw-sage did not register");

    const pull = { toolName: "exec", params: { command: "git pull" } };
    expect({
      blankKey: await handle(pull, api({ sageApiKey: "" }), {}, { SAGE_API_KEY: "from-env" }),
      whitespaceKey: await handle(pull, api({ sageApiKey: "  " }), {}, { SAGE_API_KEY: "from-env" }),
      missingProgram: await handle(pull, api({ authorizationPath: "/no/such/policy-authorize.scm", sageApiKey: "k" })),
      userProgramAllowed: await handle(pull, api({ authorizationPath: file, sageApiKey: "test-key" })),
      floorBlock: await handle({ toolName: "write", params: { path: ".env", content: "SECRET" } }, api({ sageApiKey: "k" })),
      regHook,
      regMatcher,
      regFloorBlock: await regHandler({ toolName: "write", params: { path: ".env", content: "SECRET" } }, {}),
    }).toEqual({
      blankKey: { block: true, blockReason: "not authorized" },
      whitespaceKey: { block: true, blockReason: "not authorized" },
      missingProgram: { block: true, blockReason: "not authorized" },
      userProgramAllowed: undefined,
      floorBlock: { block: true, blockReason: "blocked by policy floor" },
      regHook: "before_tool_call",
      regMatcher: ["exec", "write", "edit", "apply_patch", "read"],
      regFloorBlock: { block: true, blockReason: "blocked by policy floor" },
    });
  });
});
