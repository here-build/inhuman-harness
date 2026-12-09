import { prompt } from "@inhuman.tools/harness-commons";
import {
  CompletionExpectation,
  CompletionJob,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  TurnPromptChunk,
  userAttachmentsJson,
} from "@inhuman.tools/harness-model";
import { describe, expect, it } from "vitest";

import { projectCompactRows, sliceCompactEat, textOfCell, Transcript } from "../index.js";

describe("Transcript compaction with user attachments", () => {
  it("counts attachment-only turns in sliceCompactEat and retains attachment refs in squeeze and textOfCell", () => {
    const doc = SessionDocument.create("s-compact-att", "/work");
    const att = {
      id: "att-pdf-9",
      name: "invoice.pdf",
      mime: "application/pdf",
      size: 5120,
      kind: "pdf" as const,
      summary: "2 pages",
    };

    const c0 = new CompletionExpectation({ connectionId: "c1", promptText: prompt.user`zero` });
    c0.responseText = "done 0";
    const t0 = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`zero`,
      doneWork: [new TurnPromptChunk(), new CompletionJob({ expectation: c0 })],
      queue: [],
    });

    const c1 = new CompletionExpectation({ connectionId: "c1", promptText: prompt.user`` });
    c1.responseText = "read the invoice";
    const t1 = new SessionTurn({
      turnTail: t0,
      prompt: prompt.user``,
      attachmentsJson: userAttachmentsJson([att]),
      doneWork: [new TurnPromptChunk(), new CompletionJob({ expectation: c1 })],
      queue: [],
    });

    const c2 = new CompletionExpectation({ connectionId: "c1", promptText: prompt.user`second` });
    c2.responseText = "done 2";
    const t2 = new SessionTurn({
      turnTail: t1,
      prompt: prompt.user`second`,
      doneWork: [new TurnPromptChunk(), new CompletionJob({ expectation: c2 })],
      queue: [],
    });

    const c3 = new CompletionExpectation({ connectionId: "c1", promptText: prompt.user`third` });
    c3.responseText = "done 3";
    const t3 = new SessionTurn({
      turnTail: t2,
      prompt: prompt.user`third`,
      doneWork: [new TurnPromptChunk(), new CompletionJob({ expectation: c3 })],
      queue: [],
    });
    doc.root.head = t3;

    // textOfCell includes attachment id & name
    expect(textOfCell(c1)).toContain('id=att-pdf-9 name="invoice.pdf"');

    // sliceCompactEat treats c1 (attachment-only, prompt === "") as a userTurn
    const eat = Transcript.fromCells([c0, c1, c2, c3]);
    const sliced = sliceCompactEat(eat, { userTurns: 3, rounds: 1 });
    expect(sliced.keep.rounds().length).toBe(3); // c1, c2, c3 kept; c0 in prefix

    // projectCompactRows includes attachment metadata in squeeze band (c1 & c2 squeezed, c3 kept, c0 in prefix)
    const { rows } = projectCompactRows(eat, { userTurns: 1, rounds: 2 });
    const squeezeUser = rows.find((r) => r.kind === "user");
    expect(squeezeUser?.kind === "user" && squeezeUser.text).toContain('id=att-pdf-9 name="invoice.pdf"');
    doc.destroy();
  });
});
