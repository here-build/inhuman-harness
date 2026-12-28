import type { PermissionEvaluation, PermissionHost } from "@inhuman.tools/policy-opencode";
import { describe, expect, it } from "vitest";

import { evaluateCall, register } from "../index.js";

describe("opencode-sage-auto-mode", () => {
  it("evaluateCall enforces sage key isolation, floor blocks, and literal programs", async () => {
    expect({
      missingKey: await evaluateCall({ action: "shell", resources: ["git pull"] }, { env: {} }),
      userProgram: await evaluateCall({ action: "shell", resources: ["rm -rf /tmp/x"] }, { env: {}, program: '"allow"' }),
      otherKeysIgnored: await evaluateCall(
        { action: "shell", resources: ["git pull"] },
        { env: { JEV_API_KEY: "jev", TYPESAFE_API_KEY: "typesafe" } },
      ),
      emptySageKey: await evaluateCall(
        { action: "shell", resources: ["git pull"] },
        { env: { JEV_API_KEY: "jev" }, sageApiKey: "" },
      ),
      floorBlock: await evaluateCall({ action: "edit", resources: [".env"] }, { env: { SAGE_API_KEY: "test-key" } }),
    }).toEqual({
      missingKey: "deny",
      userProgram: "allow",
      otherKeysIgnored: "deny",
      emptySageKey: "deny",
      floorBlock: "deny",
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
      literalProgram: await run({ program: '"allow"', sageApiKey: "test-key" }, "rm -rf /tmp/x"),
      missingProgram: await run({ programPath: "/no/such/policy-authorize.scm", sageApiKey: "test-key" }, "git pull"),
    }).toEqual({
      literalProgram: "allow",
      missingProgram: "deny",
    });
  });
});
