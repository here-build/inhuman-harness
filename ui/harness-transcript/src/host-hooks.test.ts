import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AgentCallJob,
  CompletionExpectation,
  CompletionJob,
  FileMutateToolJob,
  KernelRoot,
  MCPToolJob,
  McpToolExpectation,
  ProgrammaticJob,
  projectPluginSpec,
  SessionDocument,
  SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
  SuccessfulOutcome,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import { defineVoiceCatalog, enVoiceCatalog, FilePreviewProvider, VoiceProvider } from "@inhuman.tools/harness-ui";
import { describe, expect, it } from "vitest";

import { TranscriptProvider, type TranscriptHost } from "./context.js";
import { createPrettyToolCallFormatter, formatPrettyToolCall } from "./pretty-tool.js";
import { schemeExprReady, schemeProgramUnwrap, schemeSideChannelOnly } from "./scheme-unwrap.js";
import { groupBeats } from "./tape-beats.js";
import { agentCell, agentFace, projectUserTurn, schemeProgramCells } from "./tape-read.js";
import { BeatTimeline, Outcome, Tape, ToolBodyView } from "./tape.js";

function baseHost(overrides: Partial<TranscriptHost> = {}): TranscriptHost {
  return {
    session: null,
    project: null,
    kernel: null,
    link: { kind: "connected" },
    attaching: false,
    requestedTarget: { kind: "kernel" },
    projects: new Map(),
    visuals: null,
    peek: async () => {
      throw new Error("peek unavailable");
    },
    ...overrides,
  };
}

describe("harness-transcript host hooks and exports", () => {
  it("reads AgentCallJob.faceName as fallback spec and supports localized agentFace copy", () => {
    const withFace = new AgentCallJob({
      faceName: "Analyst",
      argsJson: JSON.stringify({ description: "Inspect the log" }),
      completed: true,
      outcome: new SuccessfulOutcome({ valueJson: JSON.stringify("ok") }),
    });
    const cellWithFace = agentCell(withFace);
    expect(cellWithFace.spec).toBe("Analyst");
    expect(agentFace(cellWithFace, null, { completedStatus: "Done" })).toMatchObject({
      name: "Analyst",
      status: "Done",
      state: "ok",
    });

    const withExplicitSpec = new AgentCallJob({
      faceName: "Analyst",
      argsJson: JSON.stringify({ spec: "Reviewer", message: "Review changes" }),
    });
    expect(agentCell(withExplicitSpec).spec).toBe("Reviewer");
  });

  it("exports schemeProgramCells and schemeProgramUnwrap with host-call and braces handling", async () => {
    const exprMapCall = '(list_tables {filter: "active"})';
    await schemeExprReady(exprMapCall);
    const unwrappedProgram = new ProgrammaticJob({
      toolCallId: "prog-unwrap",
      toolName: "scheme_repl",
      argsJson: JSON.stringify({ expr: exprMapCall }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, value: ["ok"] }),
    });
    const innerList = new SystemToolJob({
      toolCallId: "inner-list",
      name: "list_tables",
      argsJson: "{}",
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, value: "tables" }),
    });
    unwrappedProgram.pushInvocation(innerList);

    const unwrapped = schemeProgramCells(unwrappedProgram, "/workspace");
    expect(unwrapped).toHaveLength(1);
    expect(unwrapped[0]).toMatchObject({
      kind: "tool",
      id: innerList.uuid,
      call: { name: "list_tables", genericBody: true },
    });
    expect(schemeProgramUnwrap(unwrappedProgram, unwrapped.length)).toBe(true);

    const exprMetaOnly = "(update_metadata {})";
    await schemeExprReady(exprMetaOnly);
    const metaOnlyProgram = new ProgrammaticJob({
      toolCallId: "prog-meta",
      toolName: "scheme_repl",
      argsJson: JSON.stringify({ expr: exprMetaOnly }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, value: [] }),
    });
    metaOnlyProgram.pushInvocation(
      new SystemToolJob({
        toolCallId: "inner-meta",
        name: "update_metadata",
        argsJson: "{}",
        completed: true,
      }),
    );
    const metaCells = schemeProgramCells(metaOnlyProgram, "/workspace");
    expect(metaCells).toHaveLength(0);
    expect(schemeProgramUnwrap(metaOnlyProgram, metaCells.length)).toBe(false);

    const exprMixed = '(begin (custom_op "a") 42)';
    await schemeExprReady(exprMixed);
    const retainedProgram = new ProgrammaticJob({
      toolCallId: "prog-keep",
      toolName: "scheme_repl",
      argsJson: JSON.stringify({ expr: exprMixed }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, value: [42] }),
    });
    retainedProgram.pushInvocation(
      new SystemToolJob({
        toolCallId: "inner-op",
        name: "custom_op",
        argsJson: JSON.stringify({ id: "a" }),
        completed: true,
        outcomeJson: JSON.stringify({ ok: true, value: "ok" }),
      }),
    );

    const retained = schemeProgramCells(retainedProgram, "/workspace");
    expect(retained).toHaveLength(1);
    expect(schemeProgramUnwrap(retainedProgram, retained.length)).toBe(false);
  });

  it("applies formatToolCall, renderAnnotation, VoiceProvider overrides, and gates GraphButton on host.workflow", () => {
    const expectation = new CompletionExpectation({ connectionId: "test" });
    expectation.responseText = "Checking now.";
    expectation.responseThought = "Need to verify tool metadata.";
    const completion = new CompletionJob({ expectation });

    const meta = new SystemToolJob({
      toolCallId: "meta-1",
      name: "update_metadata",
      argsJson: JSON.stringify({ current_turn_title: "Audit phase" }),
      completed: true,
    });
    const program = new ProgrammaticJob({
      toolCallId: "prog-1",
      toolName: "scheme_repl",
      argsJson: JSON.stringify({ expr: "(define x 1) (lookup x)", description: "Compute x" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, value: ["raw output"] }),
    });
    const lookup = new SystemToolJob({
      toolCallId: "call-1",
      name: "lookup",
      argsJson: JSON.stringify({ query: "alpha" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "raw tool result" }),
    });
    program.pushInvocation(lookup);

    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      queue: [],
      doneWork: [completion, meta, program],
      reducerExited: true,
    });
    for (const chunk of turn.doneWork) turn.pushChild(chunk);

    const root = new SessionRoot({ sessionId: "sess-hooks", path: "/workspace" });
    root.head = turn;
    const doc = SessionDocument.bootstrap(root);

    try {
      const voice = defineVoiceCatalog({
        ...enVoiceCatalog,
        transcript: {
          ...enVoiceCatalog.transcript,
          reasoningLabel: "Thinking notes",
          emptyResultNotice: "No output returned.",
          outcomeLiveLabel: "Running now",
          outcomeFailedLabel: "Errored",
        },
      });

      const hostWithoutWorkflow = baseHost({
        session: { root },
        formatToolCall: (call) =>
          call.name === "lookup"
            ? {
                title: "Lookup: alpha",
                subtitle: "custom subtitle",
                body: { kind: "markdown", text: "**Formatted** receipt" },
              }
            : null,
        renderAnnotation: (kind, content) => createElement("div", { "data-custom-annotation": kind }, content),
      });

      const htmlNoWorkflow = renderToStaticMarkup(
        createElement(
          VoiceProvider,
          { catalog: voice },
          createElement(
            TranscriptProvider,
            { host: hostWithoutWorkflow },
            createElement(FilePreviewProvider, { resetKey: "sess-hooks" }, createElement(Tape)),
          ),
        ),
      );

      expect(htmlNoWorkflow).toContain("Lookup: alpha");
      expect(htmlNoWorkflow).toContain('<span class="tool-subtitle">custom subtitle</span>');
      expect(htmlNoWorkflow).toContain("<strong>Formatted</strong> receipt");
      expect(htmlNoWorkflow).toContain('data-custom-annotation="progress"');
      expect(htmlNoWorkflow).toContain('data-custom-annotation="thoughts"');
      expect(htmlNoWorkflow).toContain("Thinking notes");
      expect(htmlNoWorkflow).not.toContain('class="tool-graph"');

      const hostWithWorkflow = baseHost({
        session: { root },
        workflow: () => undefined,
      });
      const htmlWithWorkflow = renderToStaticMarkup(
        createElement(
          TranscriptProvider,
          { host: hostWithWorkflow },
          createElement(FilePreviewProvider, { resetKey: "sess-hooks" }, createElement(Tape)),
        ),
      );
      expect(htmlWithWorkflow).toContain("tool-graph");

      const customReceiptHtml = renderToStaticMarkup(
        createElement(
          VoiceProvider,
          { catalog: voice },
          createElement(ToolBodyView, { body: { kind: "empty" } }),
          createElement(Outcome, { outcome: "live" }),
          createElement(Outcome, { outcome: "failed" }),
        ),
      );
      expect(customReceiptHtml).toContain("No output returned.");
      expect(customReceiptHtml).toContain('aria-label="Running now"');
      expect(customReceiptHtml).toContain("Errored");

      const emptyTurn = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        queue: [],
        doneWork: [],
        reducerExited: true,
      });
      const cells = projectUserTurn(emptyTurn, "/workspace");
      const timelineHtml = renderToStaticMarkup(
        createElement(
          TranscriptProvider,
          { host: hostWithoutWorkflow },
          createElement(BeatTimeline, { beats: groupBeats(cells), onOpen: () => undefined }),
        ),
      );
      expect(timelineHtml).not.toContain('data-custom-annotation="progress"');
    } finally {
      doc.destroy();
    }
  });

  it("supports tool/describe unwrapping/suppression, full VoiceCatalog localization, formatTurnStop, and renderToolDetails", async () => {
    const sideOnly = "(tool/describe 'update_field)";
    await schemeExprReady(sideOnly);
    expect(schemeSideChannelOnly(sideOnly)).toBe(true);

    const mixedDescribe = '(tool/describe \'update_field) (list_tables {filter: "active"})';
    await schemeExprReady(mixedDescribe);
    expect(schemeSideChannelOnly(mixedDescribe)).toBe(false);
    const mixedProgram = new ProgrammaticJob({
      toolCallId: "prog-describe",
      toolName: "scheme_repl",
      argsJson: JSON.stringify({ expr: mixedDescribe }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, value: ["{schema}", "ok"] }),
    });
    mixedProgram.pushInvocation(
      new SystemToolJob({
        toolCallId: "inner-tables",
        name: "list_tables",
        argsJson: "{}",
        completed: true,
        outcomeJson: JSON.stringify({ ok: true, value: "tables" }),
      }),
    );
    expect(schemeProgramUnwrap(mixedProgram, 1)).toBe(true);

    const sideProgram = new ProgrammaticJob({
      toolCallId: "prog-side-only",
      toolName: "scheme_repl",
      argsJson: JSON.stringify({ expr: sideOnly }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, value: ["{schema}"] }),
    });
    const brokeTurn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      queue: [],
      doneWork: [sideProgram],
      broke: "rate_limited",
      reducerExited: true,
    });
    const cells = projectUserTurn(brokeTurn, "/workspace");
    expect(cells.some((cell) => cell.kind === "tool" && cell.id === sideProgram.uuid)).toBe(false);
    expect(cells.some((cell) => cell.kind === "tool" && cell.turnStop === "rate_limited")).toBe(true);

    const customVoice = defineVoiceCatalog(
      {
        locale: "en-US",
        transcript: {
          lookReadVerb: "Inspecting",
          openAgentSessionLabel: "View worker thread",
          spawnedAgentsLabel: "Workers",
          connectingDaemonHint: "Booting daemon…",
          turnStoppedSummary: "Halted",
        },
      },
      enVoiceCatalog,
    );

    const detailCalls: { kind: string; reason?: string; label?: string; resultInBody?: boolean }[] = [];
    const host = baseHost({
      formatTurnStop: (detail) => ({
        title: "Stopped by host",
        detailsLabel: "Stop detail",
        reason: `Reason: ${detail}`,
        body: { kind: "text", text: detail },
      }),
      formatToolCall: (call) =>
        call.name === "lookup"
          ? {
              title: "Custom lookup",
              subtitle: "sub",
              body: { kind: "markdown", text: "**Formatted** body" },
            }
          : null,
      renderToolDetails: (details) => {
        detailCalls.push({
          kind: details.kind,
          reason: details.reason,
          label: details.label,
          resultInBody: details.resultInBody,
        });
        const body = typeof details.children === "function" ? details.children(() => undefined) : details.children;
        return createElement("div", { "data-details": details.kind }, body);
      },
    });

    const timelineHtml = renderToStaticMarkup(
      createElement(
        VoiceProvider,
        { catalog: customVoice },
        createElement(
          TranscriptProvider,
          { host },
          createElement(
            FilePreviewProvider,
            { resetKey: "sess-custom" },
            createElement(BeatTimeline, {
              beats: groupBeats([
                { kind: "round", id: "r1" },
                {
                  kind: "reads",
                  id: "rd1",
                  items: [{ id: "rd1-a", verb: "read", label: "a.ts", path: "a.ts", outcome: "ok" }],
                  receipts: [
                    {
                      kind: "tool",
                      id: "rd1-a",
                      summary: "read_file a.ts",
                      outcome: "ok",
                      body: { kind: "text", text: "const x = 1;" },
                    },
                  ],
                },
                {
                  kind: "tool",
                  id: "t-lookup",
                  summary: "lookup alpha",
                  outcome: "ok",
                  body: { kind: "text", text: "raw" },
                  call: {
                    name: "lookup",
                    args: { q: "alpha" },
                    completed: true,
                    outcome: "ok",
                    outcomeSnap: { ok: true, text: "raw" },
                    genericBody: true,
                  },
                },
                {
                  kind: "tool",
                  id: "t-broke",
                  summary: "turn stopped",
                  turnStop: "rate_limited",
                  systemKind: "turn-stopped",
                  outcome: "failed",
                  body: { kind: "text", text: "rate_limited" },
                },
                {
                  kind: "agent",
                  id: "ag-1",
                  sessionId: "worker-1",
                  spec: "Reviewer",
                  message: "Check PR",
                  background: false,
                  outcome: "ok",
                },
              ]),
              onOpen: () => undefined,
            }),
          ),
        ),
      ),
    );

    expect(timelineHtml).toContain("Inspecting a.ts");
    expect(timelineHtml).toContain("Custom lookup");
    expect(timelineHtml).toContain('<span class="tool-subtitle">sub</span>');
    expect(timelineHtml).toContain("<strong>Formatted</strong> body");
    expect(timelineHtml).toContain("Stopped by host");
    expect(timelineHtml).toContain("View worker thread");
    expect(timelineHtml).toContain('aria-label="Workers"');
    // ReadLine renders receipts directly without recursively nesting another renderToolDetails wrapper.
    expect(detailCalls.filter((item) => item.kind === "reads")).toHaveLength(1);
    expect(detailCalls.find((item) => item.label === "Stop detail")).toEqual({
      kind: "tool",
      label: "Stop detail",
      reason: "Reason: rate_limited",
      resultInBody: true,
    });
    expect(detailCalls.find((item) => item.resultInBody === true && item.label === undefined)).toBeDefined();

    const connectingHtml = renderToStaticMarkup(
      createElement(
        VoiceProvider,
        { catalog: customVoice },
        createElement(
          TranscriptProvider,
          { host: baseHost({ link: null, kernel: null, session: null }) },
          createElement(FilePreviewProvider, { resetKey: "none" }, createElement(Tape)),
        ),
      ),
    );
    expect(connectingHtml).toContain("Booting daemon…");
  });

  it("formats Playwright MCP, harness-toolkit, and PluginSpec tools via pretty-mcp without touching specialized bodies", () => {
    const kernel = new KernelRoot();
    projectPluginSpec(kernel, "deploy", [
      {
        name: "deploy_app",
        question: "deploy **{{env}}**?",
        effect: "deployed **{{env}}**",
        caption: "prod rollout",
      },
    ]);

    const liveClick = new MCPToolJob({
      toolCallId: "pw-live",
      name: "mcp__playwright__browser_click",
      connectionKey: "playwright",
      serverToolName: "browser_click",
      argsJson: JSON.stringify({ target: "e1", element: "Save", doubleClick: true }),
      expectation: new McpToolExpectation({ connectionId: "playwright", serverToolName: "browser_click" }),
    });
    const screenshot = new MCPToolJob({
      toolCallId: "pw-done",
      name: "mcp__playwright__browser_take_screenshot",
      connectionKey: "playwright",
      serverToolName: "browser_take_screenshot",
      argsJson: JSON.stringify({ type: "png", scale: "css" }),
      completed: true,
      outcomeJson: JSON.stringify({
        ok: true,
        value: [
          { type: "text", text: "![Screenshot](output/page.png)" },
          { type: "image", mimeType: "image/png", data: "iVBOR-not-rendered" },
        ],
      }),
      expectation: new McpToolExpectation({ connectionId: "playwright", serverToolName: "browser_take_screenshot" }),
    });
    const recall = new SystemToolJob({
      toolCallId: "recall-1",
      name: "context_recall",
      argsJson: JSON.stringify({ ref: "job:ab12" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "page 1 text" }),
    });
    const customPlugin = new SystemToolJob({
      toolCallId: "dep-1",
      name: "deploy_app",
      argsJson: JSON.stringify({ env: "staging" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "release v4" }),
    });
    const shell = new SystemToolJob({
      toolCallId: "sh-1",
      name: "shell",
      argsJson: JSON.stringify({ command: "echo hi" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, value: { exitCode: 0, stdout: "hi\n", stderr: "" } }),
    });
    const edit = new FileMutateToolJob({
      toolCallId: "ed-1",
      name: "edit_file",
      argsJson: JSON.stringify({ path: "a.ts", old_string: "a", new_string: "b" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true }),
    });
    const uncoveredMcp = new MCPToolJob({
      toolCallId: "gh-1",
      name: "mcp__github__issue_read",
      connectionKey: "github",
      serverToolName: "issue_read",
      argsJson: JSON.stringify({ issue_number: 42 }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "Issue #42" }),
      expectation: new McpToolExpectation({ connectionId: "github", serverToolName: "issue_read" }),
    });

    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      queue: [],
      doneWork: [liveClick, screenshot, recall, customPlugin, shell, edit, uncoveredMcp],
      reducerExited: true,
    });
    for (const chunk of turn.doneWork) turn.pushChild(chunk);
    const root = new SessionRoot({ sessionId: "sess-pretty", path: "/workspace" });
    root.head = turn;
    const doc = SessionDocument.bootstrap(root);

    try {
      const cells = projectUserTurn(turn, "/workspace");
      const formatter = createPrettyToolCallFormatter(() => kernel);
      const html = renderToStaticMarkup(
        createElement(
          TranscriptProvider,
          { host: baseHost({ kernel: { root: kernel }, session: { root }, formatToolCall: formatter }) },
          createElement(
            FilePreviewProvider,
            { resetKey: "sess-pretty" },
            createElement(BeatTimeline, { beats: groupBeats(cells), onOpen: () => undefined }),
          ),
        ),
      );

      expect(html).toContain('title="mcp__playwright__browser_click"');
      expect(html).toContain("Playwright · double-click <strong>Save</strong>");
      expect(html).toContain('title="mcp__playwright__browser_take_screenshot"');
      expect(html).toContain('src="output/page.png"');
      expect(html).toContain('alt=""');
      expect(html).not.toContain("iVBOR-not-rendered");
      expect(html).toContain('title="context_recall"');
      expect(html).toContain('recalled <span class="mono">job:ab12</span>');
      expect(html).toContain("page 1 text");
      expect(html).toContain("deployed <strong>staging</strong>");
      expect(html).toContain("prod rollout");
      expect(html).toContain("GitHub · issue read");
      expect(html).toContain('class="diff"');
      expect(html).toContain("shell-term");

      const shellCell = cells.find((cell) => cell.kind === "tool" && cell.id === shell.uuid);
      if (shellCell?.kind === "tool" && shellCell.call != null) {
        expect(formatPrettyToolCall(shellCell.call, { kernel })).toBeNull();
      }
      const editCell = cells.find((cell) => cell.kind === "tool" && cell.id === edit.uuid);
      if (editCell?.kind === "tool" && editCell.call != null) {
        expect(formatPrettyToolCall(editCell.call, { kernel })).toBeNull();
      }
    } finally {
      doc.destroy();
    }
  });
});
