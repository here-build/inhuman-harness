import type { PermissionEvaluation, PermissionHost } from "@inhuman.tools/policy-opencode";
import { describe, expect, it } from "vitest";

import { evaluateCall, register } from "../index.js";

describe("opencode-jev-auto-mode", () => {
  it("evaluateCall enforces jev key isolation and literal programs", async () => {
    expect({
      missingKey: await evaluateCall({ action: "shell", resources: ["git pull"] }, { env: {} }),
      userProgram: await evaluateCall({ action: "shell", resources: ["rm -rf /tmp/x"] }, { env: {}, program: '"allow"' }),
      sageIgnored: await evaluateCall({ action: "shell", resources: ["git pull"] }, { env: { SAGE_API_KEY: "sage" } }),
      emptyJevKey: await evaluateCall(
        { action: "shell", resources: ["git pull"] },
        { env: { SAGE_API_KEY: "sage" }, jevApiKey: "" },
      ),
      jevEnvProgram: await evaluateCall(
        { action: "edit", resources: ["src/a.ts"] },
        { env: { JEV_API_KEY: "test-key" }, program: '"allow"' },
      ),
    }).toEqual({
      missingKey: "deny",
      userProgram: "allow",
      sageIgnored: "deny",
      emptyJevKey: "deny",
      jevEnvProgram: "allow",
    });
  });

  it("register reads plugin program options and denies on missing programPath", async () => {
    const run = async (options: Record<string, unknown>, resource: string) => {
      const event: PermissionEvaluation = { action: "shell", resources: [resource], effect: "ask" };
      const ctx: PermissionHost = {
        options,
        permission: {
          hook: async (_name, callback) => {
            await callback(event);
          },
        },
      };
      await register(ctx);
      return event.effect;
    };

    expect({
      literalProgram: await run({ program: '"allow"', jevApiKey: "test-key" }, "rm -rf /tmp/x"),
      missingProgram: await run({ programPath: "/no/such/policy-authorize.scm", jevApiKey: "test-key" }, "git pull"),
    }).toEqual({
      literalProgram: "allow",
      missingProgram: "deny",
    });
  });
});
