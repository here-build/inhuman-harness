import { rmSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { packageStrategyPath, resolveCompactStrategyPath } from "../index.js";
import { shippedPolicyFile } from "../policy-asset.js";

describe("resolveCompactStrategyPath", () => {
  it("resolves shipped strategy and policy-processor assets while rejecting judge-processor and unknown package prefixes", async () => {
    const unusedRoot = join(tmpdir(), "compact-strategy-unused");
    const tempRoot = await mkdtemp(join(tmpdir(), "compact-strategy-"));
    onTestFinished(() => rmSync(tempRoot, { recursive: true, force: true }));
    await writeFile(join(tempRoot, "package.json"), JSON.stringify({ name: "kernel", private: true }));

    expect({
      shippedCompact: resolveCompactStrategyPath("@inhuman.tools/harness/compact.scm", unusedRoot),
      shippedAskPolicy: resolveCompactStrategyPath("@inhuman.tools/policy-processor/auto-mode-ask.scm", unusedRoot),
    }).toEqual({
      shippedCompact: packageStrategyPath(),
      shippedAskPolicy: shippedPolicyFile("auto-mode-ask.scm"),
    });
    expect(() =>
      resolveCompactStrategyPath("@inhuman.tools/judge-processor/auto-mode-judge.scm", unusedRoot),
    ).toThrow();
    expect(() => resolveCompactStrategyPath("@inhuman.tools/not-harness/compact.scm", tempRoot)).toThrow(
      expect.objectContaining({ code: "MODULE_NOT_FOUND" }),
    );
  });
});
