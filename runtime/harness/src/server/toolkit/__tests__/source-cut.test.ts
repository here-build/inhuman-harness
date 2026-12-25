import { prompt } from "@inhuman.tools/harness-commons";
import {
  CompletionExpectation,
  CompletionJob,
  ProgrammaticJob,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import { describe, expect, it, onTestFinished } from "vitest";

import { buildSourceCut } from "../source-cut.js";

describe("buildSourceCut", () => {
  it("budgets tail-first so the newest turn survives when earlier spine history overflows, captures ProgrammaticJob, and scrubs recall tools", () => {
    const doc = SessionDocument.create("sess-cut-1", "/tmp/nonexistent-cut-workspace");
    onTestFinished(() => doc.destroy());

    const pushTape = <
      T extends Parameters<SessionTurn["pushChild"]>[0] & Parameters<SessionTurn["doneWork"]["push"]>[0],
    >(
      turn: SessionTurn,
      job: T,
    ): T => {
      turn.pushChild(job);
      turn.doneWork.push(job);
      return job;
    };

    // Turn 1: huge old history that exceeds a 450-char budget
    const turn1 = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`old`,
      queue: [],
    });
    const c1 = new CompletionExpectation({
      connectionId: "mock",
      promptText: prompt.user`${"OLD_TURN_PROMPT ".repeat(40)}`,
    });
    c1.responseText = "OLD_TURN_RESPONSE ".repeat(40);
    pushTape(turn1, new CompletionJob({ expectation: c1, turnTail: turn1, completed: true }));

    // Turn 2: recent work with a recall tool (`tingle`), a real `edit_file` tool, a `ProgrammaticJob`, and `offload`
    const turn2 = new SessionTurn({
      turnTail: turn1,
      prompt: prompt.user`new`,
      queue: [],
    });
    doc.root.head = turn2;

    const secondCompletion = new CompletionExpectation({
      connectionId: "mock",
      promptText: prompt.user`NEW_USER_DECISION: store SQLite WAL mode`,
      historyTail: c1,
    });
    secondCompletion.responseText = "NEW_ASSISTANT_ANSWER: enabled WAL";
    pushTape(turn2, new CompletionJob({ expectation: secondCompletion, turnTail: turn2, completed: true }));

    const tingleJob = new SystemToolJob({
      toolCallId: "t1",
      name: "tingle",
      argsJson: JSON.stringify({ cue: "sqlite wal" }),
    });
    tingleJob.outcomeSnap = { ok: true, value: "LEAKED_RECALLED_MEMORY_DO_NOT_INGEST" };
    tingleJob.markComplete();
    pushTape(turn2, tingleJob);

    const editJob = new SystemToolJob({
      toolCallId: "t2",
      name: "edit_file",
      argsJson: JSON.stringify({ path: "src/db.ts" }),
    });
    editJob.outcomeSnap = { ok: true, value: "Updated src/db.ts with journal_mode = WAL" };
    editJob.markComplete();
    pushTape(turn2, editJob);

    const replJob = new ProgrammaticJob({
      toolCallId: "t3",
      argsJson: "{}",
      outcomeJson: JSON.stringify({ ok: true, value: "REPL_OBSERVATION_42" }),
      completed: true,
    });
    pushTape(turn2, replJob);

    const offloadCall = new SystemToolJob({
      toolCallId: "t4",
      name: "offload",
      argsJson: JSON.stringify({ cue: "remember WAL setting" }),
    });
    pushTape(turn2, offloadCall);

    const cut = buildSourceCut(
      doc.root,
      secondCompletion,
      offloadCall,
      "offload",
      { cue: "remember WAL setting" },
      450,
    );

    const combinedText = cut.slices.map((s) => s.text).join("\n");
    expect(cut.truncated).toBe(true);
    expect(combinedText).toContain("NEW_USER_DECISION: store SQLite WAL mode");
    expect(combinedText).toContain("NEW_ASSISTANT_ANSWER: enabled WAL");
    expect(combinedText).toContain("REPL_OBSERVATION_42");
    expect(combinedText).not.toContain("LEAKED_RECALLED_MEMORY_DO_NOT_INGEST");
    expect(cut.touchedPaths).toContain("src/db.ts");
  });
});
