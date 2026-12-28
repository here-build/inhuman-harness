import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { evaluateCall } from "@inhuman.tools/policy-crush";
import { afterEach, describe, expect, it } from "vitest";

import { sageJudge } from "../index.js";

describe("sageJudge", () => {
  const temps: string[] = [];

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("only SAGE_API_KEY unlocks a user program, and floor verdicts hold without the model", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "policy-crush-sage-"));
    temps.push(dir);
    const file = path.join(dir, "authorize.scm");
    await writeFile(file, '"allow"\n');

    const call = { kind: "bash" as const, command: "git pull" };
    expect({
      empty: await evaluateCall(call, sageJudge({})),
      missing: await evaluateCall(call, sageJudge({ POLICY_AUTHORIZE: file })),
      sage: await evaluateCall(call, sageJudge({ SAGE_API_KEY: "test-key", POLICY_AUTHORIZE: file })),
      other: await evaluateCall(
        call,
        sageJudge({ JEV_API_KEY: "jev", TYPESAFE_API_KEY: "typesafe", POLICY_AUTHORIZE: file }),
      ),
      blocked: await evaluateCall({ kind: "write", path: ".env" }, sageJudge({ SAGE_API_KEY: "test-key" })),
      approved: await evaluateCall({ kind: "bash", command: "ls" }, sageJudge({ SAGE_API_KEY: "test-key" })),
    }).toEqual({
      empty: "deny",
      missing: "deny",
      sage: "allow",
      other: "deny",
      blocked: "deny",
      approved: "allow",
    });
  });
});
