/**
 * Privileged cut for inner scheme tools. The bag is not classified;
 * empty eval prompt uses the owning ProgrammaticJob expr.
 */
import { prompt } from "@inhuman.tools/harness-commons";
import {
  CompletionExpectation,
  CompletionJob,
  MCPToolJob,
  McpToolExpectation,
  ProgrammaticJob,
  SessionDocument,
  SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
  type CompletionPurpose,
} from "@inhuman.tools/harness-model";
import { describe, expect, it } from "vitest";

import { evidenceCuts } from "../evidence.js";

function nest(opts: { readonly prompt: string; readonly expr: string }): {
  readonly inner: SystemToolJob;
  [Symbol.dispose](): void;
} {
  const root = new SessionRoot({ sessionId: "s-ev", path: "/tmp/ev" });
  const doc = SessionDocument.bootstrap(root);
  const inner = new SystemToolJob({
    name: "list_dir",
    argsJson: JSON.stringify({ path: ".." }),
  });
  const program = new ProgrammaticJob({
    toolCallId: "program",
    argsJson: JSON.stringify({ expr: opts.expr }),
  });
  program.pushInvocation(inner);
  root.head = new SessionTurn({
    turnTail: new SessionSystemPrompt(),
    prompt: prompt.user`${opts.prompt}`,
    queue: [program],
  });
  return {
    inner,
    [Symbol.dispose]() {
      doc.destroy();
    },
  };
}

describe("evidenceCuts scheme inner", () => {
  it("eval empty prompt uses owning ProgrammaticJob expr as privileged", () => {
    using bag = nest({ prompt: "", expr: '(list_dir "..")' });
    expect(evidenceCuts(bag.inner).privileged).toBe('(list_dir "..")');
  });

  it("turn prompt outranks the program expr", () => {
    using bag = nest({ prompt: "list the project", expr: '(list_dir "..")' });
    expect(evidenceCuts(bag.inner).privileged).toBe("list the project");
  });

  it("a turn-level tool with no prompt and no tail stays empty", () => {
    const root = new SessionRoot({ sessionId: "s-bare", path: "/tmp/bare" });
    const doc = SessionDocument.bootstrap(root);
    const leaf = new SystemToolJob({
      name: "list_dir",
      argsJson: JSON.stringify({ path: ".." }),
    });
    root.head = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user``,
      queue: [leaf],
    });
    expect(evidenceCuts(leaf).privileged).toBe("");
    doc.destroy();
  });

  it("continue empty prompt uses tail user messages", () => {
    const root = new SessionRoot({ sessionId: "s-cont", path: "/tmp/cont" });
    const doc = SessionDocument.bootstrap(root);
    const prior = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`what do you think about the tools`,
      queue: [],
    });
    const head = new SessionTurn({
      turnTail: prior,
      prompt: prompt.user``,
      queue: [],
    });
    const leaf = new SystemToolJob({
      name: "shell",
      argsJson: JSON.stringify({ command: "curl x" }),
    });
    root.head = head;
    head.enqueue(leaf);
    expect(evidenceCuts(leaf).privileged).toBe("what do you think about the tools");
    head.prompt = prompt.user`fix the vocabulary first`;
    expect(evidenceCuts(leaf).privileged).toBe("what do you think about the tools\nfix the vocabulary first");
    doc.destroy();
  });
});

describe("evidenceCuts policy PIP", () => {
  it("keeps concrete findings and drops Tirith no-verdicts", () => {
    const leaf = new SystemToolJob({
      name: "shell",
      argsJson: JSON.stringify({ command: "curl x" }),
    });
    leaf.policyEvidenceJson = JSON.stringify({
      tirith: {
        action: "warn",
        findings: [
          {
            rule_id: "plain_http",
            severity: "MEDIUM",
            title: "Unencrypted download",
            description: "The command downloads over HTTP.",
            remediation: "Use HTTPS.",
          },
        ],
      },
    });
    expect(evidenceCuts(leaf).policy).toContain("The command downloads over HTTP.");
    leaf.policyEvidenceJson = JSON.stringify({
      tirith: {
        action: "warn",
        findings: [
          {
            rule_id: "analysis_incomplete",
            severity: "MEDIUM",
            title: "Package threat intelligence could not be completed",
            description: "Lookups were skipped by offline mode.",
            evidence: [{ type: "threat_intel" }],
          },
        ],
      },
    });
    expect(evidenceCuts(leaf).policy).toBe("");
    leaf.policyEvidenceJson = JSON.stringify({
      tirith: {
        action: "block",
        findings: [
          {
            rule_id: "analysis_incomplete",
            severity: "HIGH",
            title: "Nested executable body could not be resolved",
            description: "Could not prove the complete executable body.",
            evidence: [{ matched: "echo 'a()'|sed", type: "command_pattern" }],
          },
        ],
      },
    });
    expect(evidenceCuts(leaf).policy).toBe("");
  });
});

function assistantJob(text: string, purpose: CompletionPurpose = "turn"): CompletionJob {
  const completion = new CompletionExpectation({ connectionId: "seed", purpose });
  completion.succeed("settled", "", "null", { result: { text } });
  return new CompletionJob({ expectation: completion });
}

function failedAssistantJob(text: string, purpose: CompletionPurpose = "turn"): CompletionJob {
  const completion = new CompletionExpectation({ connectionId: "seed", purpose });
  completion.responseText = text;
  completion.fail("settled", "stream aborted", "null");
  return new CompletionJob({ expectation: completion });
}

function mcpCall(name: string, args: Record<string, unknown>): MCPToolJob {
  const argsJson = JSON.stringify(args);
  return new MCPToolJob({
    toolCallId: "mcp-1",
    name,
    argsJson,
    expectation: new McpToolExpectation({ connectionId: "kley", argsJson }),
  });
}

describe("evidenceCuts priorTurn & agentAnswer across turnTail", () => {
  it("collects assistant proposals across multiple turnTail turns in chronological order without leaking into privileged", () => {
    const root = new SessionRoot({ sessionId: "s-pt-1", path: "/tmp/pt1" });
    const doc = SessionDocument.bootstrap(root);
    try {
      const turn0 = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`прикинь схему базы`,
        doneWork: [assistantJob("Предлагаю таблицы users и orders.")],
        reducerExited: true,
      });
      const turn1 = new SessionTurn({
        turnTail: turn0,
        prompt: prompt.user`добавь схему поиска`,
        doneWork: [assistantJob("Добавляю индекс search_docs.")],
        reducerExited: true,
      });
      const job = mcpCall("mcp__kley__create_field", { table: "users", field: "email" });
      const turn2 = new SessionTurn({
        turnTail: turn1,
        prompt: prompt.user`давай попробуем сделать`,
        doneWork: [],
        queue: [job],
      });
      root.head = turn2;

      const cuts = evidenceCuts(job);
      expect(cuts.privileged).toBe("прикинь схему базы\nдобавь схему поиска\nдавай попробуем сделать");
      expect(cuts.privileged).not.toContain("Предлагаю таблицы");
      expect(cuts.privileged).not.toContain("Добавляю индекс");
      expect(cuts.priorTurn).toContain("Предлагаю таблицы users и orders.");
      expect(cuts.priorTurn).toContain("Добавляю индекс search_docs.");
      expect(cuts.priorTurn.indexOf("Предлагаю таблицы users и orders.")).toBeLessThan(
        cuts.priorTurn.indexOf("Добавляю индекс search_docs."),
      );
      expect(cuts.agentAnswer).toBe("Добавляю индекс search_docs.");
    } finally {
      doc.destroy();
    }
  });

  it("combines earlier turnTail proposals with current-turn assistant text before job and excludes completions under job", () => {
    const root = new SessionRoot({ sessionId: "s-pt-2", path: "/tmp/pt2" });
    const doc = SessionDocument.bootstrap(root);
    try {
      const turn0 = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`схема`,
        doneWork: [assistantJob("План таблиц")],
        reducerExited: true,
      });
      const job = mcpCall("mcp__kley__create_field", { table: "users", field: "name" });
      const turn1 = new SessionTurn({
        turnTail: turn0,
        prompt: prompt.user`давай`,
        doneWork: [assistantJob("Начинаю создавать таблицы")],
        queue: [job],
      });
      job.children.push(assistantJob("internal judge output", "policy-ask"));
      job.children.push(assistantJob("internal turn-shaped child", "turn"));
      root.head = turn1;

      const cuts = evidenceCuts(job);
      expect(cuts.priorTurn).toContain("План таблиц");
      expect(cuts.priorTurn).toContain("Начинаю создавать таблицы");
      expect(cuts.priorTurn.indexOf("План таблиц")).toBeLessThan(cuts.priorTurn.indexOf("Начинаю создавать таблицы"));
      expect(cuts.priorTurn).not.toContain("internal judge output");
      expect(cuts.priorTurn).not.toContain("internal turn-shaped child");
    } finally {
      doc.destroy();
    }
  });

  it("ignores non-turn purposes (compact, policy-ask) and failed completions in priorTurn and agentAnswer", () => {
    const root = new SessionRoot({ sessionId: "s-pt-3", path: "/tmp/pt3" });
    const doc = SessionDocument.bootstrap(root);
    try {
      const turn0 = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`схема`,
        doneWork: [
          assistantJob("Реальное предложение ассистента", "turn"),
          assistantJob("COMPACT SNAPSHOT SUMMARY", "compact"),
          assistantJob("JUDGE RAW JSON", "policy-ask"),
          failedAssistantJob("Оборванный текст ошибки", "turn"),
        ],
        reducerExited: true,
      });
      const job = mcpCall("mcp__kley__create_field", { table: "users", field: "id" });
      const turn1 = new SessionTurn({
        turnTail: turn0,
        prompt: prompt.user`давай`,
        queue: [job],
      });
      root.head = turn1;

      const cuts = evidenceCuts(job);
      expect(cuts.priorTurn).toContain("Реальное предложение ассистента");
      expect(cuts.priorTurn).not.toContain("COMPACT SNAPSHOT SUMMARY");
      expect(cuts.priorTurn).not.toContain("JUDGE RAW JSON");
      expect(cuts.priorTurn).not.toContain("Оборванный текст ошибки");
      expect(cuts.agentAnswer).toBe("Реальное предложение ассистента");
    } finally {
      doc.destroy();
    }
  });

  it("bounds priorTurn to 16000 chars keeping the newest tail in chronological order", () => {
    const root = new SessionRoot({ sessionId: "s-pt-4", path: "/tmp/pt4" });
    const doc = SessionDocument.bootstrap(root);
    try {
      let tail: SessionTurn | SessionSystemPrompt = new SessionSystemPrompt();
      for (let i = 0; i < 6; i += 1) {
        tail = new SessionTurn({
          turnTail: tail,
          prompt: prompt.user`turn ${i}`,
          doneWork: [assistantJob(`TURN-${i}-MARKER ${"x".repeat(3980)}`)],
          reducerExited: true,
        });
      }
      const job = mcpCall("mcp__kley__create_field", { table: "users", field: "status" });
      const head = new SessionTurn({
        turnTail: tail,
        prompt: prompt.user`давай`,
        queue: [job],
      });
      root.head = head;

      const cuts = evidenceCuts(job);
      expect(cuts.priorTurn.length).toBeGreaterThan(0);
      expect(cuts.priorTurn.length).toBeLessThanOrEqual(16_000);
      expect(cuts.priorTurn).toContain("TURN-5-MARKER");
      expect(cuts.priorTurn).toContain("TURN-4-MARKER");
      expect(cuts.priorTurn).not.toContain("TURN-0-MARKER");
      expect(cuts.priorTurn.indexOf("TURN-4-MARKER")).toBeLessThan(cuts.priorTurn.indexOf("TURN-5-MARKER"));
    } finally {
      doc.destroy();
    }
  });

  it("continue turn with empty prompt still collects priorTurn from turnTail", () => {
    const root = new SessionRoot({ sessionId: "s-pt-5", path: "/tmp/pt5" });
    const doc = SessionDocument.bootstrap(root);
    try {
      const turn0 = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`предложи схему`,
        doneWork: [assistantJob("Таблица invoices")],
        reducerExited: true,
      });
      const turn1 = new SessionTurn({
        turnTail: turn0,
        prompt: prompt.user`давай`,
        doneWork: [],
        reducerExited: true,
      });
      const job = mcpCall("mcp__kley__create_field", { table: "invoices", field: "amount" });
      const turn2 = new SessionTurn({
        turnTail: turn1,
        prompt: prompt.user``,
        queue: [job],
      });
      root.head = turn2;

      const cuts = evidenceCuts(job);
      expect(cuts.privileged).toBe("предложи схему\nдавай");
      expect(cuts.priorTurn).toContain("Таблица invoices");
    } finally {
      doc.destroy();
    }
  });
});
