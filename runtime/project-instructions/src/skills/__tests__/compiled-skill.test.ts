import { EnvCapability } from "@here.build/arrival";
import { describe, expect, it } from "vitest";

import { resumeCompiledSkill, runCompiledSkill, type CompiledSkillProgram } from "../compiled-skill.js";

describe("compiled-skill SigmaStore runner", () => {
  it("suspends cleanly at a (human/ask ...) gate and resumes with zero re-execution of step 1", async () => {
    let step1Calls = 0;
    let step2Calls = 0;

    const toolsCap = EnvCapability.define("test/compiled-skill-tools", {
      symbols: (symbol, sz) => ({
        "step-one": symbol.rosetta`prepare release artifact`(
          { input: [sz.string], output: [sz.string] },
          (target: string) => {
            step1Calls += 1;
            return `artifact:${target}`;
          },
        ),
        "step-two": symbol.rosetta`finalize release with human approval`(
          { input: [sz.string, sz.string], output: [sz.string] },
          (artifact: string, approval: string) => {
            step2Calls += 1;
            return `shipped:${artifact}:${approval}`;
          },
        ),
      }),
    });

    const program: CompiledSkillProgram = {
      name: "release-pipeline",
      capabilities: [toolsCap],
      source: `
        (let* ((artifact (step-one "v1.0.0"))
               (approval (human/ask "deploy-approval" (string-append "Ship " artifact "?")))
               (result (step-two artifact approval)))
          result)
      `,
    };

    // Phase 1: run until the human gate suspends.
    const suspended = await runCompiledSkill(program);
    expect(suspended.status).toBe("suspended");
    if (suspended.status !== "suspended") return;

    expect(suspended.gateId).toBe("deploy-approval");
    expect(suspended.prompt).toBe("Ship artifact:v1.0.0?");
    expect(suspended.sigmaJson.length).toBeGreaterThan(0);
    expect(step1Calls).toBe(1);
    expect(step2Calls).toBe(0);

    // Phase 2: resume in a brand-new RustExecSession with savedSigmaJson + user answer.
    const completed = await resumeCompiledSkill(program, suspended.sigmaJson, "approved-by-v");
    expect(completed.status).toBe("completed");
    if (completed.status !== "completed") return;

    expect(completed.value).toBe("shipped:artifact:v1.0.0:approved-by-v");
    expect(completed.sigmaJson.length).toBeGreaterThan(0);
    // Step 1 MUST replay deterministically from SigmaStore with zero re-execution!
    expect(step1Calls).toBe(1);
    expect(step2Calls).toBe(1);
  });

  it("supports multi-gate compiled skills across multiple resume cycles without re-executing earlier steps", async () => {
    let fetchCalls = 0;
    let planCalls = 0;
    let applyCalls = 0;

    const workflowCap = EnvCapability.define("test/multi-gate-workflow", {
      symbols: (symbol, sz) => ({
        "fetch-state": symbol.rosetta`fetch current state`({ input: [], output: [sz.string] }, () => {
          fetchCalls += 1;
          return "state-A";
        }),
        "build-plan": symbol.rosetta`build plan from state and direction`(
          { input: [sz.string, sz.string], output: [sz.string] },
          (state: string, direction: string) => {
            planCalls += 1;
            return `plan(${state}->${direction})`;
          },
        ),
        "apply-plan": symbol.rosetta`apply approved plan`(
          { input: [sz.string, sz.string], output: [sz.string] },
          (plan: string, confirmation: string) => {
            applyCalls += 1;
            return `${plan}[${confirmation}]`;
          },
        ),
      }),
    });

    const program: CompiledSkillProgram = {
      name: "two-gate-skill",
      regionId: "custom:two-gate",
      capabilities: [workflowCap],
      source: `
        (let* ((st (fetch-state))
               (dir (human/ask "Choose direction"))
               (plan (build-plan st dir))
               (ok (human/ask "confirm-apply" (string-append "Apply " plan "?")))
               (out (apply-plan plan ok)))
          out)
      `,
    };

    const gate1 = await runCompiledSkill(program);
    expect(gate1.status).toBe("suspended");
    if (gate1.status !== "suspended") return;
    expect(gate1.gateId).toBe("custom:two-gate:gate:1");
    expect(gate1.prompt).toBe("Choose direction");
    expect(fetchCalls).toBe(1);
    expect(planCalls).toBe(0);

    const gate2 = await resumeCompiledSkill(program, gate1.sigmaJson, "north");
    expect(gate2.status).toBe("suspended");
    if (gate2.status !== "suspended") return;
    expect(gate2.gateId).toBe("confirm-apply");
    expect(gate2.prompt).toBe("Apply plan(state-A->north)?");
    expect(fetchCalls).toBe(1);
    expect(planCalls).toBe(1);
    expect(applyCalls).toBe(0);

    const done = await resumeCompiledSkill(program, gate2.sigmaJson, "confirmed");
    expect(done.status).toBe("completed");
    if (done.status !== "completed") return;
    expect(done.value).toBe("plan(state-A->north)[confirmed]");
    expect(fetchCalls).toBe(1);
    expect(planCalls).toBe(1);
    expect(applyCalls).toBe(1);
  });

  it("completes immediately when a compiled skill has no human gates", async () => {
    const program: CompiledSkillProgram = {
      name: "pure-math",
      source: "(+ 20 22)",
    };

    const res = await runCompiledSkill(program);
    expect(res.status).toBe("completed");
    if (res.status !== "completed") return;
    expect(res.value).toBe(42);
    expect(res.sigmaJson.length).toBeGreaterThan(0);
  });

  it("returns status: failed with error message on runtime errors", async () => {
    const program: CompiledSkillProgram = {
      name: "broken-skill",
      source: '(error "boom in skill")',
    };

    const res = await runCompiledSkill(program);
    expect(res.status).toBe("failed");
    if (res.status !== "failed") return;
    expect(res.error).toContain("boom in skill");
    expect(res.sigmaJson.length).toBeGreaterThan(0);
  });
});
