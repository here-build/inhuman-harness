import { describe, expect, it } from "vitest";

import { evaluateCall, jevJudge } from "../index.js";

describe("jevJudge", () => {
  it("evaluates literal programs, floor verdicts, and missing keys without calling the model", async () => {
    const allowed = await evaluateCall({ kind: "bash", command: "git pull" }, jevJudge("test-key", { program: '"allow"' }));
    const blocked = await evaluateCall({ kind: "write", path: ".env" }, jevJudge("test-key"));
    const denied = await evaluateCall({ kind: "bash", command: "git pull" }, jevJudge("test-key", { program: '"deny"' }));
    const missing = await evaluateCall({ kind: "bash", command: "git pull" }, jevJudge(""));
    const approved = await evaluateCall({ kind: "bash", command: "ls" }, jevJudge("test-key"));
    expect({ allowed, blocked, denied, missing, approved }).toEqual({
      allowed: "allow",
      blocked: "deny",
      denied: "deny",
      missing: "deny",
      approved: "allow",
    });
  });
});
