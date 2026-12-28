import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { evaluateCall } from "@inhuman.tools/policy-crush";
import { afterEach, describe, expect, it } from "vitest";

import { jevJudge } from "../index.js";

describe("jevJudge", () => {
  const temps: string[] = [];

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("reads TYPESAFE_API_KEY, then JEV_API_KEY, rejects missing/SAGE keys, and respects floor blocks", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "policy-crush-jev-"));
    temps.push(dir);
    const file = path.join(dir, "authorize.scm");
    await writeFile(file, '"allow"\n');

    const call = { kind: "bash" as const, command: "git pull" };
    expect({
      missing: await evaluateCall(call, jevJudge({ POLICY_AUTHORIZE: file })),
      typesafe: await evaluateCall(call, jevJudge({ TYPESAFE_API_KEY: "test-key", POLICY_AUTHORIZE: file })),
      jev: await evaluateCall(call, jevJudge({ TYPESAFE_API_KEY: "", JEV_API_KEY: "test-key", POLICY_AUTHORIZE: file })),
      sage: await evaluateCall(call, jevJudge({ SAGE_API_KEY: "sage", POLICY_AUTHORIZE: file })),
      blocked: await evaluateCall({ kind: "write", path: ".env" }, jevJudge({ JEV_API_KEY: "test-key" })),
    }).toEqual({
      missing: "deny",
      typesafe: "allow",
      jev: "allow",
      sage: "deny",
      blocked: "deny",
    });
  });
});
