import { invariant } from "@inhuman.tools/error-with-invariant";
import { prompt, type ToolContinuation } from "@inhuman.tools/harness-commons";
import {
  admitSteer,
  CompletionExpectation,
  CompletionJob,
  decideRound,
  METADATA_SAME_ROUND_NOTE,
  ProgrammaticJob,
  ReACTChunk,
  responseCall,
  SystemToolJob,
} from "@inhuman.tools/harness-model/session";
import { expect, it } from "vitest";

import { turnFixture } from "./fixtures/turn-iterator.js";
import { catalogOf } from "../../tool-catalog/bindings.js";
import { boundaryNote } from "../round-boundary.js";

function policies(f: ReturnType<typeof turnFixture>, tools: Readonly<Record<string, ToolContinuation>>) {
  const catalog = catalogOf(f.session);
  invariant(catalog != null, "missing fixture catalog");
  catalog.replacePack([
    ...catalog.catalogEntries(),
    ...Object.entries(tools).map(([wireName, continuation]) => ({
      wireName,
      description: wireName,
      parameters: {},
      class: "effect",
      source: { kind: "pack", pluginName: "test" } as const,
      continuation,
    })),
  ]);
  return catalog;
}

it.each([
  { kind: "observation", speech: "Done", rounds: 2 },
  { kind: "auxiliary", speech: "", rounds: 2 },
  { kind: "auxiliary", speech: "Done", rounds: 1 },
  { kind: "none", speech: "", rounds: 1 },
] as const)("$kind with speech '$speech' produces $rounds rounds", async ({ kind, speech, rounds }) => {
  const f = turnFixture(
    (completion) => {
      completion.responseText = speech;
      completion.responseCalls.push(responseCall("custom", "custom", "{}"));
    },
    (completion) => {
      completion.responseText = "Finished";
    },
  );
  policies(f, { custom: { kind } });
  await f.run();
  expect(f.completions()).toHaveLength(rounds);
});

it("combines auxiliary requests once, deduplicates notes, and retains the admitted policy across catalog changes", async () => {
  const f = turnFixture(
    (completion) => {
      completion.responseCalls.push(
        responseCall("a", "first", "{}"),
        responseCall("b", "second", "{}"),
        responseCall("c", "third", "{}"),
      );
    },
    (completion) => {
      completion.responseText = "Finished";
    },
  );
  const catalog = policies(f, {
    first: { kind: "auxiliary", note: "Resume the task." },
    second: { kind: "auxiliary", note: "Resume the task." },
    third: { kind: "auxiliary", note: "Keep the answer visible." },
  });
  const resolve = f.resolvers.work.getMockImplementation();
  invariant(resolve != null, "missing resolver");
  f.resolvers.work.mockImplementation(async (job, signal) => {
    catalog.replacePack([]);
    return resolve(job, signal);
  });
  await f.run();
  expect(f.completions()).toHaveLength(2);
  expect(f.completions()[1]?.expectation.systemNote).toBe("Resume the task.\n\nKeep the answer visible.");
  const boundary = f.turn.doneWork.find((cell) => cell instanceof ReACTChunk);
  expect(boundary?.decision?.causes).toEqual([
    {
      kind: "auxiliary-repair",
      sources: f.resolvers.work.mock.calls.map(([job]) => job.uuid),
    },
  ]);
});

it("observation work authorizes one round without auxiliary repair notes, and none does not veto it", async () => {
  const f = turnFixture(
    (completion) => {
      completion.responseCalls.push(
        responseCall("a", "observe", "{}"),
        responseCall("b", "bookkeep", "{}"),
        responseCall("c", "silent", "{}"),
      );
    },
    (completion) => {
      completion.responseText = "Finished";
    },
  );
  policies(f, {
    observe: { kind: "observation" },
    bookkeep: { kind: "auxiliary", note: "Should not appear" },
    silent: { kind: "none" },
  });
  await f.run();
  expect(f.completions()).toHaveLength(2);
  expect(f.completions()[1]?.expectation.systemNote).toBe("");
});

it("none does not veto new user input", async () => {
  const f = turnFixture(
    (completion) => {
      completion.responseText = "Finished";
      completion.responseCalls.push(responseCall("s", "silent", "{}"));
      admitSteer(f.session, prompt.user`one more thing`, f.turn.uuid);
    },
    (completion) => {
      completion.responseText = "Handled";
    },
  );
  policies(f, { silent: { kind: "none" } });
  await f.run();
  expect(f.completions()).toHaveLength(2);
});

it.each([true, false])("repeated auxiliary success=%s cannot reset the repair budget", async (ok) => {
  const f = turnFixture(
    ...Array.from({ length: 10 }, () => (completion: CompletionExpectation) => {
      completion.responseCalls.push(responseCall("a", "custom", "{}"));
    }),
  );
  policies(f, { custom: { kind: "auxiliary", note: "Resume" } });
  f.resolvers.work.mockImplementation(async (job) => {
    job.outcomeSnap = { ok };
    job.markComplete();
    return "settled";
  });
  await f.run();
  expect(f.completions()).toHaveLength(5);
  expect(f.turn.doneWork.findLast((cell) => cell instanceof ReACTChunk)?.decision?.reason).toBe("trigger-budget");
});

it("omits exhausted auxiliary notes and recovers legacy completion-sourced auxiliary notes", () => {
  const f = turnFixture();
  const source = new CompletionJob({ expectation: new CompletionExpectation({ connectionId: "mock" }) });
  const job = new SystemToolJob({ name: "update_metadata", triggersReactLoop: false, toolCallId: "a" });
  const boundary = new ReACTChunk({ source });
  source.responseWork.push(job);
  f.turn.doneWork.push(source, job, boundary);
  boundary.decision = decideRound([
    { cause: { kind: "auxiliary-repair", sources: [job.uuid] }, budget: { used: 4, limit: 4 } },
    { cause: { kind: "input", sources: ["input"] } },
  ]);
  expect(boundaryNote(f.turn, boundary, f.host).note).toBe("");
  boundary.decision = decideRound([{ cause: { kind: "auxiliary-repair", sources: [source.uuid] } }]);
  expect(boundaryNote(f.turn, boundary, f.host).note).toBe(METADATA_SAME_ROUND_NOTE);
});

it("triggers auxiliary-repair for declarative update_metadata with no ToolCallJob", async () => {
  const f = turnFixture(
    (completion) => {
      completion.responseCalls.push(responseCall("meta-1", "update_metadata", '{"current_turn_title":"Working"}'));
    },
    (completion) => {
      completion.responseText = "Finished";
    },
  );
  await f.run();
  expect(f.host.admit).not.toHaveBeenCalled();
  expect(f.resolvers.work).not.toHaveBeenCalled();
  expect(f.completions()).toHaveLength(2);
  expect(f.completions()[1]?.expectation.systemNote).toBe(METADATA_SAME_ROUND_NOTE);
  const boundary = f.turn.doneWork.find((cell) => cell instanceof ReACTChunk);
  expect(boundary?.decision?.causes).toEqual([{ kind: "auxiliary-repair", sources: ["meta-1"] }]);
});

/**
 * Program-bag rounds: `scheme_repl` seals `ok: false` when any inner form fails, even if other
 * inner calls succeeded. The observation budget must see those successful inner receipts.
 */
function programFixture(
  rounds: number,
  inner: "success" | "failure" | "auxiliary-success" | "none",
  opts?: { readonly sealWrapper?: boolean },
) {
  const f = turnFixture(
    ...Array.from({ length: rounds }, () => (completion: CompletionExpectation) => {
      completion.responseCalls.push(responseCall("p", "scheme_repl", "{}"));
    }),
    (completion) => {
      completion.responseText = "Finished";
    },
  );
  const baseAdmit = f.host.admit.getMockImplementation();
  invariant(baseAdmit != null, "missing fixture admit");
  f.host.admit.mockImplementation((call) =>
    call.function.name === "scheme_repl"
      ? new ProgrammaticJob({ toolCallId: call.id, argsJson: call.function.arguments })
      : baseAdmit(call),
  );
  f.resolvers.work.mockImplementation(async (job) => {
    if (!(job instanceof ProgrammaticJob)) {
      job.outcomeSnap = { ok: true, text: "tool result" };
      job.markComplete();
      return "settled";
    }
    if (inner !== "none") {
      const auxiliary = inner === "auxiliary-success";
      const child = new SystemToolJob({
        toolCallId: `${job.toolCallId}-inner`,
        name: auxiliary ? "update_metadata" : "read_file",
        argsJson: "{}",
        ...(auxiliary
          ? { triggersReactLoop: false, continuationJson: JSON.stringify({ kind: "auxiliary", note: "Resume" }) }
          : {}),
      });
      job.pushInvocation(child);
      child.outcomeSnap = { ok: inner !== "failure", text: "inner receipt" };
      child.markComplete();
    }
    // A background bag stays open at the boundary; its inner receipts are already durable facts.
    if (opts?.sealWrapper === false) return "settled";
    job.outcomeSnap = { ok: false, text: "Error: one inner form failed" };
    job.markComplete();
    return "settled";
  });
  return f;
}

it("successful inner receipts inside a failed program bag do not accumulate the observation budget", async () => {
  const f = programFixture(8, "success");
  await f.run();
  expect(f.completions()).toHaveLength(9);
  expect(f.turn.doneWork.findLast((cell) => cell instanceof ReACTChunk)?.decision?.reason).not.toBe("trigger-budget");
});

it("successful inner receipts inside an open background bag count as progress", async () => {
  const f = programFixture(8, "success", { sealWrapper: false });
  await f.run();
  expect(f.completions()).toHaveLength(9);
});

it("a program bag whose inner calls all failed still exhausts the observation budget", async () => {
  const f = programFixture(10, "failure");
  await f.run();
  expect(f.completions()).toHaveLength(5);
  expect(f.turn.doneWork.findLast((cell) => cell instanceof ReACTChunk)?.decision?.reason).toBe("trigger-budget");
});

it("a program bag with no inner receipts still exhausts the observation budget", async () => {
  const f = programFixture(10, "none");
  await f.run();
  expect(f.completions()).toHaveLength(5);
  expect(f.turn.doneWork.findLast((cell) => cell instanceof ReACTChunk)?.decision?.reason).toBe("trigger-budget");
});

it("successful auxiliary inner receipts do not reset the observation budget", async () => {
  const f = programFixture(10, "auxiliary-success");
  await f.run();
  expect(f.completions()).toHaveLength(5);
  expect(f.turn.doneWork.findLast((cell) => cell instanceof ReACTChunk)?.decision?.reason).toBe("trigger-budget");
});

it("a successful native round between failed program rounds resets the streak", async () => {
  const f = turnFixture(
    ...Array.from({ length: 7 }, (_, i) => (completion: CompletionExpectation) => {
      completion.responseCalls.push(responseCall("p", i === 3 ? "read_file" : "scheme_repl", "{}"));
    }),
    (completion) => {
      completion.responseText = "Finished";
    },
  );
  const baseAdmit = f.host.admit.getMockImplementation();
  invariant(baseAdmit != null, "missing fixture admit");
  f.host.admit.mockImplementation((call) =>
    call.function.name === "scheme_repl"
      ? new ProgrammaticJob({ toolCallId: call.id, argsJson: call.function.arguments })
      : baseAdmit(call),
  );
  f.resolvers.work.mockImplementation(async (job) => {
    job.outcomeSnap =
      job instanceof ProgrammaticJob ? { ok: false, text: "Error: one inner form failed" } : { ok: true, text: "body" };
    job.markComplete();
    return "settled";
  });
  await f.run();
  expect(f.completions()).toHaveLength(8);
  expect(f.turn.doneWork.findLast((cell) => cell instanceof ReACTChunk)?.decision?.reason).not.toBe("trigger-budget");
});
