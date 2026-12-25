import { prompt } from "@inhuman.tools/harness-commons";
import {
  CompactJob,
  CompletionExpectation,
  CompletionJob,
  ProgrammaticJob,
  ResponseCall,
  responseCall,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import { expect, it, onTestFinished } from "vitest";

import { asToolResult, contextRecallTool } from "../../system-plugins/index.js";
import { bindSessionCatalog } from "#harness/tool-catalog/index.js";
import { executeSystemTool } from "#harness/tool-runtime/index.js";

import { KernelToolCatalog } from "../tool-table.js";

function fixture() {
  const doc = SessionDocument.create("exec-meta", "/tmp/exec-meta");
  const catalog = new KernelToolCatalog();
  onTestFinished(() => {
    catalog[Symbol.dispose]();
    doc.destroy();
  });
  bindSessionCatalog(doc.root, catalog);
  const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`p`, queue: [] });
  doc.root.head = turn;
  function call(name: string, args: Record<string, unknown>, home = turn) {
    const job = new SystemToolJob({
      triggersReactLoop: catalog.catalogEntry(name)?.triggersReactLoop ?? true,
      isSideChannel: catalog.catalogEntry(name)?.isSideChannel === true,
      tapeHidden: catalog.catalogEntry(name)?.tapeHidden === true,
      toolCallId: `${name}-${home.children.length}`,
      name,
      argsJson: JSON.stringify(args),
    });
    home.pushChild(job);
    home.doneWork.push(job);
    return job;
  }
  function round(calls: ResponseCall[], home = turn, finishReason?: string) {
    const expectation = new CompletionExpectation({ connectionId: "test", responseCalls: calls });
    if (finishReason != null) expectation.finishReason = finishReason;
    const job = new CompletionJob({ expectation });
    home.pushChild(job);
    home.doneWork.push(job);
    return expectation;
  }
  async function execute(job: SystemToolJob) {
    await executeSystemTool(job, new AbortController().signal);
    job.markComplete();
    return job.outcomeSnap;
  }
  return { doc, turn, call, round, execute };
}

it("metadata projects declaratively from responseCalls, clamps, preserves raw arguments, and rewinds", () => {
  const { doc, turn, round } = fixture();
  const title = `Fix ${"x".repeat(100)}`;
  expect(doc.root.title).toBe("p");
  const rawCall = responseCall(
    "m1",
    "update_metadata",
    JSON.stringify({ current_turn_title: title, current_turn_description: " patched " }),
  );
  round([rawCall]);
  expect({
    title: doc.root.title,
    description: doc.root.turnDescription,
    rawArgs: JSON.parse(rawCall.argsJson ?? "").current_turn_title,
  }).toEqual({ title: title.slice(0, 80), description: "patched", rawArgs: title });

  const next = new SessionTurn({ turnTail: turn, prompt: prompt.user`next`, queue: [] });
  doc.root.head = next;
  round([responseCall("m2", "update_metadata", JSON.stringify({ current_turn_title: "Later" }))], next);
  expect(doc.root.title).toBe("Later");
  doc.root.head = turn;
  expect(doc.root.title).toBe(title.slice(0, 80));
});

it("failed, blank, dropped, filtered, and imperative metadata calls cannot change session state", async () => {
  const { doc, turn, call, round, execute } = fixture();
  round([responseCall("m0", "update_metadata", JSON.stringify({ current_turn_title: "Kept" }))]);
  round([
    responseCall("m-invalid", "update_metadata", JSON.stringify({ current_turn_title: 42 })),
    responseCall("m-blank", "update_metadata", JSON.stringify({ current_turn_title: "   " })),
    responseCall("m-bad-json", "update_metadata", "not-json"),
    new ResponseCall({
      toolCallId: "m-dropped",
      name: "update_metadata",
      argsJson: JSON.stringify({ current_turn_title: "Dropped" }),
      dropReason: "truncated",
    }),
  ]);
  round(
    [responseCall("m-filtered", "update_metadata", JSON.stringify({ current_turn_title: "Filtered" }))],
    turn,
    "content_filter",
  );

  const imperative = call("update_metadata", { current_turn_title: "Imperative" });
  expect(await execute(imperative)).toMatchObject({ ok: false });
  expect({
    title: doc.root.title,
    need: turn.contextNeed,
    meta: imperative.pluginMeta,
  }).toEqual({ title: "Kept", need: null, meta: {} });
});

it("context requests project from ProgrammaticJob.declaredFacts, normalize, and expire at successful cutoffs", async () => {
  const { turn, call, execute } = fixture();
  const program = new ProgrammaticJob({ toolCallId: "program", argsJson: "{}" });
  turn.pushChild(program);
  turn.doneWork.push(program);
  expect(turn.contextNeed).toBeNull();
  program.recordDeclaredFact({
    type: "context-need",
    need: { min_remaining_tokens: 100, preserve: { rounds: 3 }, focus: " keep tests " },
  });
  expect(turn.contextNeed).toEqual({ min_remaining_tokens: 100, preserve: { rounds: 3 }, focus: "keep tests" });

  const invalid = call("context_need", { preserve: { rounds: 100 } });
  expect(await execute(invalid)).toMatchObject({ ok: false });
  expect(turn.contextNeed?.min_remaining_tokens).toBe(100);
  turn.doneWork.push(new CompactJob({ completed: true, failed: true, reason: "overflow" }));
  expect(turn.contextNeed?.min_remaining_tokens).toBe(100);
  turn.doneWork.push(new CompactJob({ completed: true, standIn: "summary" }));
  expect(turn.contextNeed).toBeNull();
  const afterCutoff = new ProgrammaticJob({ toolCallId: "program-2", argsJson: "{}" });
  afterCutoff.recordDeclaredFact({ type: "context-need", need: { current_phase_settled: true } });
  turn.pushChild(afterCutoff);
  turn.doneWork.push(afterCutoff);
  expect(turn.contextNeed).toEqual({ current_phase_settled: true });
});

it("recall executes through its catalog body, pages results, and preserves image metadata", async () => {
  const { doc, turn, call, execute } = fixture();
  doc.root.path = "";
  const source = call("read_file", { path: "note.txt" });
  source.outcomeSnap = { ok: true, value: "abcdefghij" };
  source.markComplete();
  const ref = `job:${source.uuid.slice(0, 8)}`;
  const page = await execute(call("context_recall", { ref, offset: 3, length: 4 }));
  expect(page?.value).toEqual(expect.stringContaining("\ndefg"));
  expect(await execute(call("context_recall", { ref: "job:deadbeef" }))).toMatchObject({ ok: false });
  turn.visuals = [{ id: "picture", mime: "image/png", width: 1, height: 1, resizedFrom: null, sourcePath: null }];
  const visual = call("context_recall", { ref: "visual:picture" });
  const direct = await contextRecallTool.execute(visual.args, { root: process.cwd(), invocation: visual });
  expect(asToolResult(direct)).toMatchObject({ ok: true, json: { visualId: "picture" } });
  expect(await execute(visual)).toMatchObject({ ok: true, json: { visualId: "picture" } });
  const branch = new SessionTurn({ turnTail: turn, prompt: prompt.user`branch`, queue: [] });
  doc.root.head = branch;
  const abandoned = call("read_file", { path: "other.txt" }, branch);
  abandoned.outcomeSnap = { ok: true, value: "other" };
  abandoned.markComplete();
  const abandonedRef = `job:${abandoned.uuid.slice(0, 8)}`;
  doc.root.head = turn;
  expect(await execute(call("context_recall", { ref: abandonedRef }))).toMatchObject({ ok: false });
});
