import { AgentCallJob, FailureOutcome, SessionOverview, SuccessfulOutcome } from "@inhuman.tools/harness-model";
import {
  agentSpans,
  groupBeats,
  modelSpans,
  stickyBeats,
  type TapeBeat,
} from "@inhuman.tools/harness-transcript/tape-beats";
import { agentCell, agentFace, type AgentCell } from "@inhuman.tools/harness-transcript/tape-read";
import { describe, expect, it } from "vitest";

import { session } from "../../__stories__/world.js";

function beat(id: string, title = false, thought = false, model = ""): TapeBeat {
  return {
    id,
    mark: title ? { title: id, description: "", items: [] } : null,
    model,
    connection: model === "" ? "" : "grok",
    cells: [],
    thoughts: thought ? [{ id: `${id}:thought`, text: id }] : [],
    memories: [],
    agents: [],
    settles: [],
  };
}

describe("sticky side-note spans", () => {
  it("ends each span at the next entity in its own lane, not the next round", () => {
    const beats = [beat("one", true, true), beat("two"), beat("three", false, true), beat("four", true), beat("five")];
    const spans = stickyBeats(beats);
    expect(spans.map(({ row, titleEnd, thoughtsEnd }) => [row, titleEnd, thoughtsEnd])).toEqual([
      [1, 4, 3],
      [2, 4, 3],
      [3, 4, 6],
      [4, 6, 6],
      [5, 6, 6],
    ]);
    expect(spans.map(({ id }) => id)).toEqual(beats.map(({ id }) => id));
    expect(beats[0]).not.toHaveProperty("row");
  });

  it("ends thoughtsEnd at the next user ask even when the ask has no thoughts", () => {
    const beats = [
      { ...beat("ask-1"), ask: true },
      beat("round-1", false, true),
      beat("round-2", false, false),
      { ...beat("ask-2"), ask: true },
      beat("round-3", false, false),
    ];
    const spans = stickyBeats(beats);
    expect(spans.map(({ row, thoughtsEnd }) => [row, thoughtsEnd])).toEqual([
      [1, 2],
      [2, 4],
      [3, 4],
      [4, 6],
      [5, 6],
    ]);
  });

  it("supports empty tapes, adjacent anchors, and notes extending to the tape end", () => {
    expect(stickyBeats([])).toEqual([]);
    expect(stickyBeats([beat("one", true, true), beat("two", true, true)])).toMatchObject([
      { row: 1, titleEnd: 2, thoughtsEnd: 2 },
      { row: 2, titleEnd: 3, thoughtsEnd: 3 },
    ]);
  });

  it("preserves thought-only rounds and recomputes endpoints as new notes arrive", () => {
    const initial = groupBeats([
      { kind: "round", id: "one" },
      { kind: "speech", id: "thought", text: "", thought: "Long reasoning" },
      { kind: "round", id: "two" },
      { kind: "speech", id: "answer", text: "Answer", thought: "" },
    ]);
    expect(stickyBeats(initial)[0]).toMatchObject({ thoughtsEnd: 3, cells: [] });
    const appended = [...initial, beat("three", false, true)];
    expect(stickyBeats(appended)[0].thoughtsEnd).toBe(3);
    expect(stickyBeats(appended)[2].thoughtsEnd).toBe(4);
    expect(stickyBeats(initial)[0].thoughtsEnd).toBe(3);
  });

  it("spans consecutive rounds on one model, across the ask between them", () => {
    const spans = modelSpans([
      beat("ask"),
      beat("one", true, false, "grok-4.7"),
      beat("two", false, false, "grok-4.7"),
      beat("ask-again"),
      beat("three", false, false, "grok-4.7"),
      beat("four", false, false, "gpt-6.1-sol"),
      beat("five", false, false, "grok-4.7"),
    ]);
    expect(spans.map(({ modelSpan }) => (modelSpan == null ? null : [modelSpan.model, modelSpan.lastRow]))).toEqual([
      null,
      ["grok-4.7", 5],
      null,
      null,
      null,
      ["gpt-6.1-sol", 6],
      ["grok-4.7", 7],
    ]);
    // The model lane is its own: a span never ends a progress note's.
    expect(stickyBeats(spans).map(({ titleEnd }) => titleEnd)).toEqual([2, 8, 8, 8, 8, 8, 8]);
  });

  it("splits a span when the same model runs on another connection", () => {
    const spans = modelSpans([
      { ...beat("one", false, false, "gpt-6.1-sol"), connection: "chatgpt" },
      { ...beat("two", false, false, "gpt-6.1-sol"), connection: "openrouter" },
    ]);
    expect(spans.map(({ modelSpan }) => modelSpan?.connection)).toEqual(["chatgpt", "openrouter"]);
  });

  it("keeps each round's model on its beat", () => {
    expect(
      groupBeats([
        { kind: "user", id: "ask", text: "Hello" },
        { kind: "round", id: "one", model: "grok-4.7", connection: "grok" },
        { kind: "speech", id: "answer", text: "Hi", thought: "" },
      ]).map(({ id, model, connection }) => [id, model, connection]),
    ).toEqual([
      ["ask", "", ""],
      ["one", "grok-4.7", "grok"],
    ]);
  });
});

describe("agent spans", () => {
  const mark = (id: string, background: boolean, live: boolean) => ({ id, background, live });
  const at = (agents: ReturnType<typeof mark>[], settles: string[] = []) => ({ agents, settles });

  it("closes a call that waited in its own round, a sent one where its result is claimed, and holds the rest open", () => {
    const spans = agentSpans([
      at([mark("waited", false, false), mark("sent", true, false), mark("out", true, true)]),
      at([]),
      at([], ["sent"]),
      at([mark("still", false, true)]),
    ]);
    expect(spans.flatMap(({ agentSpans: made }) => made.map(({ id, lastRow }) => [id, lastRow]))).toEqual([
      ["waited", 1],
      ["sent", 3],
      ["out", null],
      ["still", null],
    ]);
  });

  it("keeps a finished background call open until a round claims its result", () => {
    expect(agentSpans([at([mark("done", true, false)])])[0].agentSpans).toEqual([{ id: "done", lastRow: null }]);
  });
});

describe("agent face", () => {
  const cell = (outcome: AgentCell["outcome"]): AgentCell => ({
    kind: "agent",
    id: "call",
    sessionId: "worker",
    spec: "explore",
    message: "Map the paint path",
    background: true,
    outcome,
  });

  it("takes the worker's title and status from its glance", () => {
    const glance = new SessionOverview({
      title: "Why paint is slow",
      model: "grok-4.7",
      status: "Reading vite.config.ts",
    });
    expect(agentFace(cell("live"), glance)).toEqual({
      name: "explore",
      model: "grok-4.7",
      task: "Why paint is slow",
      status: "Reading vite.config.ts",
      state: "live",
    });
  });

  it("falls back to the spawn message before the worker has a title", () => {
    expect(agentFace(cell("live"), null)).toMatchObject({ task: "Map the paint path", status: "Working" });
  });

  it("says what a live worker asks and names each settled state", () => {
    const glance = new SessionOverview({ asking: true, unfinished: "ask", askLine: "run pnpm test" });
    expect(agentFace(cell("live"), glance)).toMatchObject({ state: "asking", status: "run pnpm test" });
    expect(agentFace(cell("ok"), glance)).toMatchObject({ state: "ok", status: "Completed" });
    expect(agentFace(cell("cancelled"), glance)).toMatchObject({ state: "cancelled", status: "Cancelled" });
  });
});

describe("agent receipts", () => {
  it("reads stored cancellation code even when the legacy cancelled flag is false", () => {
    const job = new AgentCallJob({
      completed: true,
      cancelled: false,
      outcome: new FailureOutcome({ code: "cancelled", message: "Stopped because the parent finished." }),
    });
    const root = session({ id: "cancelled-receipt", turns: [{ prompt: "", work: [job] }] });
    expect(agentCell(job)).toMatchObject({ outcome: "cancelled", detail: "Stopped because the parent finished." });
    expect(agentFace(agentCell(job), null)).toMatchObject({ state: "cancelled", status: "Cancelled" });
    expect(job.cancelled).toBe(false);
    root.destroy();
  });
  it("preserves failure reasons and successful values independently of the brief", () => {
    const failed = new AgentCallJob({
      completed: true,
      outcome: new FailureOutcome({ code: "denied", message: "Access was declined." }),
    });
    const root = session({ id: "failure-receipt", turns: [{ prompt: "", work: [failed] }] });
    expect(agentCell(failed)).toMatchObject({ outcome: "failed", detail: "Access was declined." });
    const completed = new AgentCallJob({
      completed: true,
      outcome: new SuccessfulOutcome({ valueJson: JSON.stringify("Found the cause.") }),
    });
    const successRoot = session({ id: "success-receipt", turns: [{ prompt: "", work: [completed] }] });
    expect(agentCell(completed)).toMatchObject({ outcome: "ok", detail: "Found the cause." });
    expect(agentFace(agentCell(completed), null).status).toBe("Completed");
    root.destroy();
    successRoot.destroy();
  });
});
