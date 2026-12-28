import { describe, expect, it } from "vitest";

import { evaluateCall, sageJudge } from "../index.js";

describe("sageJudge", () => {
  it("evaluates literal programs, floor verdicts, and missing keys without calling the model", async () => {
    const allowed = await evaluateCall({ kind: "bash", command: "git pull" }, sageJudge("test-key", { program: '"allow"' }));
    const blocked = await evaluateCall({ kind: "write", path: ".env" }, sageJudge("test-key"));
    const denied = await evaluateCall({ kind: "bash", command: "git pull" }, sageJudge("test-key", { program: '"deny"' }));
    const missing = await evaluateCall({ kind: "bash", command: "git pull" }, sageJudge(""));
    const approved = await evaluateCall({ kind: "bash", command: "ls" }, sageJudge("test-key"));
    expect({ allowed, blocked, denied, missing, approved }).toEqual({
      allowed: "allow",
      blocked: "deny",
      denied: "deny",
      missing: "deny",
      approved: "allow",
    });
  });
});
