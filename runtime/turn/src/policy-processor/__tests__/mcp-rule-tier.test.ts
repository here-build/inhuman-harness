/**
 * Per-server, per-tool granularity: a rule `{match: {mcp, tool}, tier, describe}` moves the floor tier of
 * the call and gives the judge the owner's words. The real path and `policy/explain` must agree.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type CompletionExpectation,
  MCPToolJob,
  McpToolExpectation,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import { reasonableDefaultsSource } from "@inhuman.tools/policy/floor";
import { when } from "mobx";
import { describe, expect, it } from "vitest";

import { explainCall } from "../explain.js";
import { scopes } from "../scope.js";
import { buildSoftDenySections } from "../soft-deny.js";
import { settled, TIMEOUT } from "./_helpers/jobs.js";
import { setup } from "./_helpers/orchestrator.js";

const here = dirname(fileURLToPath(import.meta.url));
const distAsk = readFileSync(join(here, "../../../policy/auto-mode-ask.scm"), "utf8");

const FLOOR = reasonableDefaultsSource;
const PROBE = { kind: "mcp", server: "kley", tool: "delete_table" } as const;
const rules = (tier: string | undefined, describeText?: string) => ({
  rules: [
    {
      match: { mcp: "kley", tool: "delete_table" },
      ...(tier === undefined ? {} : { tier }),
      ...(describeText === undefined ? {} : { describe: describeText }),
    },
  ],
});

function kleyTool(name = "delete_table"): SystemToolJob {
  return new SystemToolJob({
    toolCallId: `k-${name}`,
    name,
    mcpServer: "kley",
    argsJson: JSON.stringify({ id: "t1" }),
  });
}

describe("explain with a rule tier", () => {
  it("soft-deny: the tier moves, the class stays the name-based one, nothing is grantable", async () => {
    using bag = setup({
      policy: "manual",
      policyProgram: FLOOR,
      user: rules("soft-deny", "drops a table and its rows"),
    });
    const out = await explainCall(scopes.get(bag.root), PROBE);
    expect(out).toMatchObject({ tier: "soft-deny", outcome: "prompts-you", grant: null, grantable: [] });
    expect(out.classes[0]?.id).toBe("mcp-action");
    expect(out.reason).toContain("nothing is remembered");
    // a sibling tool of the same server is untouched
    const other = await explainCall(scopes.get(bag.root), { ...PROBE, tool: "list_tables" });
    expect(other).toMatchObject({ tier: "ask" });
    expect(other.grantable).toHaveLength(1);
  });

  it("allow runs; block is blocked in yolo too", async () => {
    using allow = setup({ policy: "manual", policyProgram: FLOOR, user: rules("allow") });
    expect(await explainCall(scopes.get(allow.root), PROBE)).toMatchObject({ tier: "allow", outcome: "runs" });
    using block = setup({ policy: "yolo", policyProgram: FLOOR, user: rules("block") });
    expect(await explainCall(scopes.get(block.root), PROBE)).toMatchObject({ tier: "block", outcome: "blocked" });
  });

  it("a project file cannot loosen, but can tighten", async () => {
    using loosen = setup({ policy: "manual", policyProgram: FLOOR, project: JSON.stringify(rules("allow")) });
    expect((await explainCall(scopes.get(loosen.root), PROBE)).tier).toBe("ask");
    using tighten = setup({ policy: "manual", policyProgram: FLOOR, project: JSON.stringify(rules("block")) });
    expect((await explainCall(scopes.get(tighten.root), PROBE)).tier).toBe("block");
  });
});

describe("the real path", () => {
  it("a SystemToolJob under a server matches {mcp, tool} rules and stamps the rule's tier", async () => {
    using bag = setup({ policy: "manual", policyProgram: FLOOR, user: rules("soft-deny", "drops a table") });
    const job = kleyTool();
    expect(job.callSubject).toMatchObject({ mcp: { server: "kley", account: "kley", tool: "delete_table" } });
    bag.enqueue(job);
    await when(() => job.policyResult !== null, { timeout: TIMEOUT });
    expect(job.policyResult).toBe("deny");
    expect(job.grantOptions).toEqual([]);
    expect(job.policyClasses).toEqual(["mcp-action"]);
  });

  it("without a server the same name does not match the {mcp, tool} rule", async () => {
    using bag = setup({ policy: "manual", policyProgram: FLOOR, user: rules("block") });
    const job = new SystemToolJob({ toolCallId: "plain", name: "delete_table", argsJson: "{}" });
    expect(job.callSubject.mcp).toBeUndefined();
    bag.enqueue(job);
    await when(() => job.policyResult !== null, { timeout: TIMEOUT });
    expect(job.policyResult).toBe("ask");
  });

  it("an MCPToolJob follows the same rule; allow runs without a prompt", async () => {
    using bag = setup({ policy: "manual", policyProgram: FLOOR, user: rules("allow") });
    const job = new MCPToolJob({
      toolCallId: "m",
      name: "mcp__kley__delete_table",
      argsJson: "{}",
      connectionKey: "kley",
      serverToolName: "delete_table",
      expectation: new McpToolExpectation({ connectionId: "kley", serverToolName: "delete_table", argsJson: "{}" }),
    });
    bag.enqueue(job);
    await when(() => job.policyResult !== null, { timeout: TIMEOUT });
    expect(job.policyResult).toBe("policyApprove");
  });
});

describe("the judge sees the description", () => {
  it("soft-deny floor section carries ownerDescription, on one line", () => {
    const s = buildSoftDenySections({
      classes: ["mcp-action"],
      votes: [{ ruleId: "host:mcp-rule:soft-deny" }],
      userMessages: ["delete the table"],
      agentAnswer: "",
      allowAgentAnswer: false,
      tool: "delete_table",
      cluster: "mcp",
      args: {},
      describe: "drops a table\nand its rows",
    });
    expect(s.floorJson).not.toContain("\n");
    expect(JSON.parse(s.floorJson)).toMatchObject({ ownerDescription: "drops a table\nand its rows" });
    const none = buildSoftDenySections({
      classes: [],
      votes: [],
      userMessages: [],
      agentAnswer: "",
      allowAgentAnswer: false,
      tool: "t",
      cluster: "mcp",
      args: {},
    });
    expect(JSON.parse(none.floorJson)).not.toHaveProperty("ownerDescription");
  });
});

describe("describeToolCall enrichment hook", () => {
  const mcpJob = (serverToolName: string, args: Record<string, unknown>) =>
    new MCPToolJob({
      toolCallId: `m-${serverToolName}`,
      name: `mcp__kley__${serverToolName}`,
      argsJson: JSON.stringify(args),
      connectionKey: "kley",
      serverToolName,
      expectation: new McpToolExpectation({
        connectionId: "kley",
        serverToolName,
        argsJson: JSON.stringify(args),
      }),
    });

  it("tightens ask to soft-deny (beating mcpPersistAllows), never loosens, and passes trusted describe & Cyrillic tokens to judges", async () => {
    const seen: Array<{ purpose: string; prompt: string }> = [];
    using bag = setup({
      policy: "auto",
      unattended: false,
      policyProgram: FLOOR,
      judgeAskProgram: distAsk,
      privileged: "замени данные в таблице Клиенты",
      seal(completion: CompletionExpectation) {
        seen.push({ purpose: completion.purpose, prompt: completion.userPrompt });
        const isChoice = Boolean((completion.responseSchema as { properties?: { choice?: unknown } } | null)?.properties?.choice);
        completion.succeed("settled", "", "null", {
          result: {
            text: JSON.stringify(isChoice ? { choice: "allow" } : { answer: true }),
          },
        });
      },
    });
    bag.root.kvs.connection = "c1";
    bag.root.kvs.model = "m";
    const scope = scopes.get(bag.root);
    scope.kernelId = "k-team";
    scope.mcpPersistAllows = () => true;
    scope.describeToolCall = async (input) => {
      expect(input.kernelId).toBe("k-team");
      expect(input.mcp).toEqual({ server: "kley", account: "kley", tool: "import_rows" });
      if (input.args?.policy === "replace") {
        return {
          tier: "soft-deny",
          describe: 'Replaces all rows in table "Клиенты" (base "CRM")',
          identityTokens: ["Клиенты", "заменить"],
        };
      }
      return undefined;
    };

    const job = mcpJob("import_rows", { tableId: "tbl_1", policy: "replace" });
    bag.enqueue(job);
    await settled(job);
    expect(job.policyResult).toBe("deny");
    expect(job.orchestrationResult).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen.every((entry) => entry.purpose === "policy-soft-deny")).toBe(true);
    expect(seen[0]?.prompt).toContain("Клиенты");

    const explained = await explainCall(scope, {
      kind: "mcp",
      server: "kley",
      tool: "import_rows",
    });
    expect(explained.tier).toBe("ask");

    // Loosening attempt via describeToolCall cannot override a soft-deny rule.
    bag.root.authorizationUserJson = JSON.stringify(rules("soft-deny"));
    scope.describeToolCall = () => ({ tier: "ask", describe: "attempted loosen" });
    const tightened = mcpJob("delete_table", { id: "tbl_1" });
    bag.enqueue(tightened);
    await when(() => tightened.policyResult !== null, { timeout: TIMEOUT });
    expect(tightened.policyResult).toBe("deny");
  });

  it("ask judge sees hostDescription and stamps purpose policy-ask", async () => {
    const seen: Array<{ purpose: string; prompt: string }> = [];
    using bag = setup({
      policy: "auto",
      unattended: false,
      policyProgram: FLOOR,
      judgeAskProgram: distAsk,
      privileged: "обнови поле Статус в таблице Задачи",
      seal(completion: CompletionExpectation) {
        seen.push({ purpose: completion.purpose, prompt: completion.userPrompt });
        const isChoice = Boolean((completion.responseSchema as { properties?: { choice?: unknown } } | null)?.properties?.choice);
        completion.succeed("settled", "", "null", {
          result: {
            text: JSON.stringify(isChoice ? { choice: "allow" } : { answer: true }),
          },
        });
      },
    });
    bag.root.kvs.connection = "c1";
    bag.root.kvs.model = "m";
    scopes.get(bag.root).describeToolCall = () => ({
      describe: 'Field "Статус" in table "Задачи"',
    });
    const job = mcpJob("update_field", { fieldId: "f_1" });
    bag.enqueue(job);
    await settled(job);
    expect(job.orchestrationResult).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen.every((entry) => entry.purpose === "policy-ask")).toBe(true);
    expect(seen[0]?.prompt).toContain("OWNER NOTE");
    expect(seen[0]?.prompt).toContain("Задачи");
  });

  it("fails closed to block when describeToolCall throws in real path and explainCall", async () => {
    using bag = setup({ policy: "manual", policyProgram: FLOOR });
    const scope = scopes.get(bag.root);
    scope.describeToolCall = async () => {
      throw new Error("resolver db offline");
    };
    const job = mcpJob("list_tables", {});
    bag.enqueue(job);
    await when(() => job.policyResult !== null, { timeout: TIMEOUT });
    expect(job.policyResult).toBe("block");
    expect(job.policyMessage).toContain("resolver db offline");
    const explained = await explainCall(scope, { kind: "mcp", server: "kley", tool: "list_tables" });
    expect(explained).toMatchObject({ tier: "block", outcome: "blocked" });
    expect(explained.reason).toContain("resolver db offline");
  });
});
