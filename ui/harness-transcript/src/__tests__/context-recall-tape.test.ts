import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prompt } from "@inhuman.tools/harness-commons";
import {
  CompletionExpectation,
  CompletionJob,
  KernelRoot,
  ProgrammaticJob,
  SessionDocument,
  SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import { enVoiceCatalog, FilePreviewProvider, VoiceProvider } from "@inhuman.tools/harness-ui";
import { describe, expect, it } from "vitest";

import { TranscriptProvider, type TranscriptHost } from "../context.js";
import { projectUserTurn } from "../tape-read.js";
import { Tape } from "../tape.js";

function completion(text: string): CompletionJob {
  const expectation = new CompletionExpectation({ connectionId: "conn", model: "grok-4" });
  expectation.responseText = text;
  return new CompletionJob({ expectation, completed: true });
}

function hostFor(root: SessionRoot): TranscriptHost {
  return {
    session: { root },
    project: null,
    kernel: { root: new KernelRoot() },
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

describe("context_recall tape rendering", () => {
  it("hides recalls of same-turn tools and read-family tools, and deduplicates earlier-turn revisits", () => {
    const earlierRead = new SystemToolJob({
      name: "read_file",
      argsJson: JSON.stringify({ path: "src/app.ts" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "code" }),
    });
    const earlierList = new SystemToolJob({
      name: "list_dir",
      argsJson: JSON.stringify({ path: "src" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "app.ts" }),
    });
    const earlierShell = new SystemToolJob({
      name: "shell",
      argsJson: JSON.stringify({ command: "pnpm test" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, value: { exitCode: 0, stdout: "ok", stderr: "" } }),
    });
    const earlierTurn = new SessionTurn({
      prompt: prompt.user`Run the test suite\nand check why build failed`,
      turnTail: new SessionSystemPrompt(),
      queue: [],
      doneWork: [completion("Running tests."), earlierRead, earlierList, earlierShell],
      reducerExited: true,
    });
    for (const chunk of earlierTurn.doneWork) earlierTurn.pushChild(chunk);

    const sameTurnShell = new SystemToolJob({
      name: "shell",
      argsJson: JSON.stringify({ command: "git status" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, value: { exitCode: 0, stdout: "", stderr: "" } }),
    });
    const recallSameTurn = new SystemToolJob({
      name: "context_recall",
      argsJson: JSON.stringify({ ref: `job:${sameTurnShell.uuid.slice(0, 8)}` }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "same turn" }),
    });
    const recallSameTurnProgram = new ProgrammaticJob({
      toolCallId: "prog-recall",
      toolName: "scheme_repl",
      argsJson: JSON.stringify({ expr: `(context_recall "job:${sameTurnShell.uuid.slice(0, 8)}")` }),
      outcomeJson: JSON.stringify({ ok: true, value: ["same turn"] }),
      completed: true,
    });
    recallSameTurnProgram.pushInvocation(
      new SystemToolJob({
        name: "context_recall",
        argsJson: JSON.stringify({ ref: `job:${sameTurnShell.uuid.slice(0, 8)}` }),
        completed: true,
        outcomeJson: JSON.stringify({ ok: true, text: "same turn" }),
      }),
    );
    const recallRead = new SystemToolJob({
      name: "context_recall",
      argsJson: JSON.stringify({ ref: `job:${earlierRead.uuid.slice(0, 8)}` }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "file" }),
    });
    const recallList = new SystemToolJob({
      name: "context_recall",
      argsJson: JSON.stringify({ ref: `job:${earlierList.uuid.slice(0, 8)}` }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "dir" }),
    });
    const recallEarlierPage1 = new SystemToolJob({
      name: "context_recall",
      argsJson: JSON.stringify({ ref: `job:${earlierShell.uuid.slice(0, 8)}`, offset: 0 }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "page 1" }),
    });
    const recallEarlierPage2 = new SystemToolJob({
      name: "context_recall",
      argsJson: JSON.stringify({ ref: `job:${earlierShell.uuid.slice(0, 8)}`, offset: 4000 }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "page 2" }),
    });
    const failedRecall = new SystemToolJob({
      name: "context_recall",
      argsJson: JSON.stringify({ ref: `job:${earlierShell.uuid.slice(0, 8)}` }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: false, text: "context_recall: unreachable" }),
    });

    const currentTurn = new SessionTurn({
      prompt: prompt.user`Now fix the build`,
      turnTail: earlierTurn,
      queue: [],
      doneWork: [
        completion("Round 1."),
        sameTurnShell,
        completion("Round 2."),
        recallSameTurn,
        recallSameTurnProgram,
        recallRead,
        recallList,
        recallEarlierPage1,
        recallEarlierPage2,
        failedRecall,
      ],
      reducerExited: true,
    });
    for (const chunk of currentTurn.doneWork) currentTurn.pushChild(chunk);

    const root = new SessionRoot({ sessionId: "sess-recall", path: "/work" });
    root.head = currentTurn;
    const doc = SessionDocument.bootstrap(root);
    try {
      const cells = projectUserTurn(currentTurn, "/work");
      const revisits = cells.filter((cell) => cell.kind === "revisit");
      expect(revisits).toHaveLength(1);
      expect(revisits[0]).toMatchObject({
        kind: "revisit",
        turnId: earlierTurn.uuid,
        prompt: "Run the test suite and check why build failed",
        outcome: "ok",
      });
      // Suppressed scheme_repl wrapper is also omitted.
      expect(cells.some((cell) => cell.kind === "tool" && cell.id === recallSameTurnProgram.uuid)).toBe(false);
      // Failed recall remains visible.
      expect(cells.some((cell) => cell.kind === "tool" && cell.id === failedRecall.uuid && cell.outcome === "failed")).toBe(
        true,
      );

      const html = renderToStaticMarkup(
        createElement(
          VoiceProvider,
          { catalog: enVoiceCatalog },
          createElement(
            FilePreviewProvider,
            null,
            createElement(TranscriptProvider, { host: hostFor(root) }, createElement(Tape)),
          ),
        ),
      );
      expect(html).toContain("Revisited “Run the test suite and check why build failed”");
      expect(html.match(/Revisited “Run the test suite and check why build failed”/g)).toHaveLength(1);
    } finally {
      doc.destroy();
    }
  });
});
