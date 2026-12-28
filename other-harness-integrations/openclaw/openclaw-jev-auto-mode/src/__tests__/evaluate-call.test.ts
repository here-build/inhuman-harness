import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { BeforeToolCallEvent, Block, HookCtx, OpenClawApi } from "@inhuman.tools/policy-openclaw";
import { afterEach, describe, expect, it } from "vitest";

import plugin, { handle } from "../index.js";

describe("openclaw-jev-auto-mode", () => {
  const temps: string[] = [];

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  function api(config?: unknown): OpenClawApi {
    return { ...(config === undefined ? {} : { pluginConfig: config }), on() {} };
  }

  it("enforces jev key isolation, missing/literal programs, and plugin.register floor block", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "policy-openclaw-jev-"));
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
    if (regHandler === undefined) throw new Error("policy-openclaw-jev did not register");

    const pull = { toolName: "exec", params: { command: "git pull" } };
    expect({
      blankKey: await handle(pull, api({ jevApiKey: "" }), {}, { TYPESAFE_API_KEY: "t", JEV_API_KEY: "j" }),
      whitespaceKey: await handle(pull, api({ jevApiKey: "  " }), {}, { TYPESAFE_API_KEY: "t", JEV_API_KEY: "j" }),
      missingProgram: await handle(pull, api({ authorizationPath: "/no/such/policy-authorize.scm", jevApiKey: "k" })),
      sageIgnored: await handle(pull, api(), {}, { SAGE_API_KEY: "from-env" }),
      userProgramAllowed: await handle(pull, api({ authorizationPath: file }), {}, { JEV_API_KEY: "test-key" }),
      regHook,
      regMatcher,
      regFloorBlock: await regHandler({ toolName: "write", params: { path: ".env", content: "SECRET" } }, {}),
    }).toEqual({
      blankKey: { block: true, blockReason: "not authorized" },
      whitespaceKey: { block: true, blockReason: "not authorized" },
      missingProgram: { block: true, blockReason: "not authorized" },
      sageIgnored: { block: true, blockReason: "not authorized" },
      userProgramAllowed: undefined,
      regHook: "before_tool_call",
      regMatcher: ["exec", "write", "edit", "apply_patch", "read"],
      regFloorBlock: { block: true, blockReason: "blocked by policy floor" },
    });
  });
});
