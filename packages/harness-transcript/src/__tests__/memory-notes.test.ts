import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AgentCallJob,
  BotCallJob,
  CompletionExpectation,
  CompletionJob,
  FailureOutcome,
  KernelRoot,
  ProgrammaticJob,
  SessionDocument,
  SessionOverview,
  SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
  SuccessfulOutcome,
} from "@inhuman.tools/harness-model";
import { enVoiceCatalog, FilePreviewProvider, VoiceProvider } from "@inhuman.tools/harness-ui";
import { describe, expect, it } from "vitest";

import { TranscriptProvider, type TranscriptHost } from "../context.js";
import { groupBeats } from "../tape-beats.js";
import { memoryCell, memoryFace, tapeCells } from "../tape-read.js";
import { Tape } from "../tape.js";

function completion(text: string): CompletionJob {
  const expectation = new CompletionExpectation({
    connectionId: "conn",
    model: "grok-4",
  });
  expectation.responseText = text;
  return new CompletionJob({
    expectation,
    completed: true,
  });
}

function hostFor(root: SessionRoot, kernel: KernelRoot): TranscriptHost {
  return {
    session: { root },
    project: null,
    kernel: { root: kernel },
    link: { kind: "connected" },
    attaching: false,
    requestedTarget: { kind: "session", sessionId: root.sessionId },
    projects: new Map(),
    visuals: null,
    peek: async () => {
      throw new Error("peek unavailable");
    },
  };
}

describe("memory lane notes (tingle / offload)", () => {
  it("projects tingle and offload BotCallJobs into beat.memories instead of agents or body cells", () => {
    const tingle = new BotCallJob({
      name: "tingle",
      botName: "scout",
      workerSessionId: "worker-scout-1",
      argsJson: JSON.stringify({ prompt: "How does auth token refresh work?" }),
    });
    const offload = new BotCallJob({
      name: "offload",
      botName: "writer",
      workerSessionId: "worker-writer-1",
      background: true,
      argsJson: JSON.stringify({ guidance: "Save the auth refresh decision" }),
    });
    const program = new ProgrammaticJob({
      toolCallId: "prog-mem",
      toolName: "scheme_repl",
      argsJson: JSON.stringify({ expr: '(define x 1) (tingle :prompt "Check cache")' }),
      outcomeJson: JSON.stringify({ ok: true, value: [1] }),
      completed: true,
    });
    const nestedTingle = new BotCallJob({
      name: "tingle",
      botName: "scout",
      workerSessionId: "worker-scout-2",
      argsJson: JSON.stringify({ prompt: "Check cache" }),
    });
    program.pushInvocation(nestedTingle);

    const regularAgent = new AgentCallJob({
      name: "agent__ask",
      faceName: "Reviewer",
      workerSessionId: "worker-reviewer",
      argsJson: JSON.stringify({ description: "Review diff" }),
    });

    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      queue: [],
      doneWork: [completion("Checking memory."), tingle, offload, program, regularAgent],
      reducerExited: true,
    });
    for (const chunk of turn.doneWork) turn.pushChild(chunk);
    const root = new SessionRoot({ sessionId: "sess-1", path: "/work" });
    root.head = turn;
    const doc = SessionDocument.bootstrap(root);
    try {
      const cells = tapeCells(root);
      const beats = groupBeats(cells);
      expect(beats).toHaveLength(1);
      const beat = beats[0]!;
      expect(beat.memories.map((m) => [m.memoryKind, m.prompt, m.sessionId])).toEqual([
        ["tingle", "How does auth token refresh work?", "worker-scout-1"],
        ["offload", "Save the auth refresh decision", "worker-writer-1"],
        ["tingle", "Check cache", "worker-scout-2"],
      ]);
      // Only the regular agent remains in beat.agents and beat.cells.
      expect(beat.agents.map((a) => a.sessionId)).toEqual(["worker-reviewer"]);
      expect(beat.cells.some((c) => c.kind === "agent" && c.sessionId === "worker-scout-1")).toBe(false);
      expect(beat.cells.some((c) => c.kind === "agent" && c.sessionId === "worker-writer-1")).toBe(false);
    } finally {
      doc.destroy();
    }
  });

  it("formats memoryFace across live, settled dispositions, asking, failed, and cancelled states", () => {
    const liveTingle = new BotCallJob({
      name: "tingle",
      botName: "scout",
      workerSessionId: "w1",
      argsJson: JSON.stringify({ prompt: "Prior deploy steps" }),
    });
    const glance = new SessionOverview({
      title: "Searching deploy notes",
      status: "Verifying anchor in scripts/deploy.ts",
    });
    expect(memoryFace(memoryCell(liveTingle, "tingle"), glance)).toEqual({
      heading: "Trying to recall",
      prompt: "Prior deploy steps",
      title: "Searching deploy notes",
      description: "Verifying anchor in scripts/deploy.ts",
      state: "live",
    });

    const hitTingle = new BotCallJob({
      name: "tingle",
      botName: "scout",
      argsJson: JSON.stringify({ prompt: "Prior deploy steps" }),
      completed: true,
      outcome: new SuccessfulOutcome({
        valueJson: JSON.stringify(
          JSON.stringify({
            kind: "hit",
            pack: {
              items: [{ summary: "Deploy via pnpm release", snippet: "Run pnpm release after tagging main." }],
            },
          }),
        ),
      }),
    });
    expect(memoryFace(memoryCell(hitTingle, "tingle"), glance)).toEqual({
      heading: "Recalled",
      prompt: "Deploy via pnpm release\nRun pnpm release after tagging main.",
      title: "",
      description: "",
      state: "ok",
    });

    const missTingle = new BotCallJob({
      name: "tingle",
      botName: "scout",
      argsJson: JSON.stringify({ prompt: "Arrival positioning" }),
      completed: true,
      outcome: new SuccessfulOutcome({
        valueJson: JSON.stringify({ kind: "miss", reason: "no retained facts matched" }),
      }),
    });
    expect(memoryFace(memoryCell(missTingle, "tingle"), glance)).toEqual({
      heading: "Recalled nothing about",
      prompt: "Arrival positioning",
      title: "",
      description: "",
      state: "ok",
    });

    const liveOffload = new BotCallJob({
      name: "offload",
      botName: "writer",
      background: true,
      argsJson: JSON.stringify({ guidance: "Record lane design" }),
    });
    expect(memoryFace(memoryCell(liveOffload, "offload"), glance)).toMatchObject({
      heading: "Saving to memory",
      prompt: "Record lane design",
      title: "Searching deploy notes",
      description: "Verifying anchor in scripts/deploy.ts",
      state: "live",
    });

    const emptyOffload = new BotCallJob({
      name: "offload",
      botName: "writer",
      completed: true,
      outcome: new SuccessfulOutcome({ valueJson: JSON.stringify({ kind: "empty", commit: {} }) }),
    });
    expect(memoryFace(memoryCell(emptyOffload, "offload"), null).heading).toBe("Nothing saved");

    const failedTingle = new BotCallJob({
      name: "tingle",
      botName: "scout",
      completed: true,
      outcome: new FailureOutcome({ code: "error", message: "boom" }),
    });
    expect(memoryFace(memoryCell(failedTingle, "tingle"), null)).toMatchObject({
      heading: "Recall failed",
      state: "failed",
    });
  });

  it("renders tingle/offload in the right annotation lane with prompt, latest title, and latest description", () => {
    const tingle = new BotCallJob({
      name: "tingle",
      botName: "scout",
      workerSessionId: "worker-scout",
      argsJson: JSON.stringify({ prompt: "Why did CI fail on Node 22?" }),
    });
    const offload = new BotCallJob({
      name: "offload",
      botName: "writer",
      workerSessionId: "worker-writer",
      background: true,
      argsJson: JSON.stringify({ guidance: "Keep the Node 22 workaround" }),
    });
    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      queue: [],
      doneWork: [completion("Looking into it."), tingle, offload],
      reducerExited: true,
    });
    for (const chunk of turn.doneWork) turn.pushChild(chunk);
    const root = new SessionRoot({ sessionId: "sess-ui", path: "/work" });
    root.head = turn;
    const kernel = new KernelRoot({
      sessions: {
        "worker-scout": new SessionOverview({
          title: "Searching CI notes",
          status: "Checking workflow anchors",
        }),
        "worker-writer": new SessionOverview({
          title: "Recording workaround",
          status: "Committing note to memory",
        }),
      },
    });
    const doc = SessionDocument.bootstrap(root);
    try {
      const html = renderToStaticMarkup(
        createElement(
          VoiceProvider,
          { catalog: enVoiceCatalog },
          createElement(
            FilePreviewProvider,
            null,
            createElement(TranscriptProvider, { host: hostFor(root, kernel) }, createElement(Tape)),
          ),
        ),
      );
      expect(html).toContain('data-kind="memory"');
      expect(html).toContain("Trying to recall");
      expect(html).toContain("Why did CI fail on Node 22?");
      expect(html).toContain("Searching CI notes");
      expect(html).toContain("Checking workflow anchors");
      expect(html).toContain("Saving to memory");
      expect(html).toContain("Keep the Node 22 workaround");
      expect(html).toContain("Recording workaround");
      expect(html).toContain("Committing note to memory");
      expect(html).not.toContain("agent-list");
      expect(html).not.toContain("agent-deck");
    } finally {
      doc.destroy();
    }
  });
});
