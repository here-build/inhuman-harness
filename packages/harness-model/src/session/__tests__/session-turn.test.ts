/**
 * Turn admission identity survives reconstruction; context follows the
 * owning turn, not session head.
 */
import { type WorkContainer } from "@inhuman.tools/expectations";
import { prompt } from "@inhuman.tools/harness-commons";
import { describe, expect, it } from "vitest";

import { documentRoot } from "../document-root.js";
import { evalProgramOf, findEvalTurnByRequestId, findTurnById, hostingTurnOf } from "../eval-context.js";
import { CompletionExpectation } from "../expectations/CompletionExpectation.js";
import { CompletionJob } from "../jobs/CompletionJob.js";
import { ProgrammaticJob } from "../jobs/ProgrammaticJob.js";
import { SystemToolJob } from "../jobs/SystemToolJob.js";
import { RegisteredToolsSet } from "../RegisteredToolsSet.js";
import { SessionDocument } from "../SessionDocument.js";
import type { SessionRoot } from "../SessionRoot.js";
import { SessionSystemPrompt } from "../SessionSystemPrompt.js";
import { SessionSystemPromptDerivation } from "../SessionSystemPromptDerivation.js";
import { SessionTurnEvalSpec } from "../turn/eval-spec.js";
import { ReACTChunk } from "../turn/react-chunk.js";
import { SessionTurn } from "../turn/session-turn.js";
import { systemPartsOf } from "../turn/system-parts.js";

function evalContextOfTurn(turn: SessionTurn) {
  const spec = turn.evalSpec;
  if (spec == null) return null;
  return {
    turn,
    program: evalProgramOf(turn),
    requestId: spec.requestId,
    permissionMode: spec.permissionMode,
    cancelRequested: turn.cancelRequested,
  };
}

function evalContextOfJob(root: SessionRoot, job: WorkContainer) {
  const turn = hostingTurnOf(root, job);
  return turn == null ? null : evalContextOfTurn(turn);
}

/** The `Agent.head` child edge reaches the session. */
function headOwned(turn: SessionTurn): boolean {
  return turn.parentFieldKey === "head" && documentRoot(turn) != null;
}

function replicaOf(owner: SessionDocument): { readonly root: SessionDocument["root"]; [Symbol.dispose](): void } {
  const doc = SessionDocument.fromSnapshot(owner.toSnapshot());
  return {
    get root() {
      return doc.root;
    },
    [Symbol.dispose]() {
      doc.destroy();
    },
  };
}

describe("SessionTurn admission and reconstruction", () => {
  it("skipped continuations survive reconstruction without reopening a finished turn", () => {
    const owner = SessionDocument.create("skipped-continuation", "/tmp/skipped-continuation");
    try {
      expect(new ReACTChunk().skipped).toBe(false);
      const completion = new CompletionExpectation({ connectionId: "mock" });
      completion.succeed("settled", "", "null", { result: { text: "Done." } });
      owner.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        doneWork: [new CompletionJob({ expectation: completion }), new ReACTChunk({ openPage: true, skipped: true })],
        queue: [],
        reducerExited: true,
      });
      using replica = replicaOf(owner);
      expect(replica.root.head?.doneWork.at(-1)).toMatchObject({ skipped: true });
      expect(replica.root.head?.lastTurnIncomplete).toBe(false);
      expect(replica.root.head?.queuedContinuation).toBe(false);
    } finally {
      owner.destroy();
    }
  });

  it("eval fields reconstruct; context follows the owning turn", () => {
    const older = SessionDocument.create("s-old", "/tmp/old");
    older.root.head = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`hello`,
      queue: [],
    });
    using olderReplica = replicaOf(older);

    const evalDoc = SessionDocument.create("s-eval", "/tmp/eval");
    const program = new ProgrammaticJob({
      toolCallId: "program",
      argsJson: JSON.stringify({ expr: "(+ 1 2)" }),
      outcomeJson: JSON.stringify({ ok: false, text: "needs a person", code: "interaction_required" }),
    });
    const evalTurn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user``,
      evalSpec: new SessionTurnEvalSpec({ requestId: "req-1", permissionMode: "auto" }),
      cancelRequested: true,
      queue: [program],
    });
    evalDoc.root.head = evalTurn;
    const turnId = evalTurn.uuid;
    const programId = program.uuid;
    using evalReplica = replicaOf(evalDoc);
    const found = findEvalTurnByRequestId(evalReplica.root, "req-1");
    const replicaProgram = found?.queue[0];

    const ctxDoc = SessionDocument.create("s-ctx", "/tmp/ctx");
    const inner = new SystemToolJob({ name: "bash" });
    const ctxProgram = new ProgrammaticJob({
      toolCallId: "program",
      argsJson: JSON.stringify({ expr: "(bash)" }),
    });
    ctxProgram.pushInvocation(inner);
    const owned = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user``,
      evalSpec: new SessionTurnEvalSpec({ requestId: "req-owned", permissionMode: "yolo" }),
      queue: [ctxProgram],
      reducerExited: true,
    });
    ctxDoc.root.head = owned;
    ctxDoc.root.head = new SessionTurn({
      turnTail: owned,
      prompt: prompt.user`interactive follow-up`,
      queue: [],
    });
    using ctxReplica = replicaOf(ctxDoc);
    const replicaEval = findEvalTurnByRequestId(ctxReplica.root, "req-owned");
    const replicaInner = evalProgramOf(replicaEval!)?.toolCalls[0];
    const innerCtx = replicaInner ? evalContextOfJob(ctxReplica.root, replicaInner) : null;

    expect({
      older: {
        evalSpec: olderReplica.root.head?.evalSpec ?? null,
        cancelRequested: olderReplica.root.head?.cancelRequested,
        prompt: olderReplica.root.head?.prompt,
        cancelled: olderReplica.root.cancelledEvalRequests,
        context: evalContextOfTurn(olderReplica.root.head!),
      },
      identity: {
        found: found && findTurnById(evalReplica.root, turnId) === found,
        uuid: found?.uuid,
        cancelRequested: found?.cancelRequested,
        requestId: found?.evalSpec?.requestId,
        policy: found?.evalSpec?.permissionMode,
        program: replicaProgram instanceof ProgrammaticJob,
        programId: replicaProgram?.uuid,
        outcome: replicaProgram instanceof ProgrammaticJob ? replicaProgram.outcomeSnap : undefined,
      },
      afterHead: {
        headEval: ctxReplica.root.head?.evalSpec ?? null,
        headContext: evalContextOfTurn(ctxReplica.root.head!),
        inner: innerCtx && {
          requestId: innerCtx.requestId,
          permissionMode: innerCtx.permissionMode,
          cancelRequested: innerCtx.cancelRequested,
        },
        ownedId: replicaEval?.uuid,
      },
    }).toEqual({
      older: {
        evalSpec: null,
        cancelRequested: false,
        prompt: "hello",
        cancelled: {},
        context: null,
      },
      identity: {
        found: true,
        uuid: turnId,
        cancelRequested: true,
        requestId: "req-1",
        policy: "auto",
        program: true,
        programId,
        outcome: { ok: false, text: "needs a person", code: "interaction_required" },
      },
      afterHead: {
        headEval: null,
        headContext: null,
        inner: { requestId: "req-owned", permissionMode: "yolo", cancelRequested: false },
        ownedId: owned.uuid,
      },
    });
    older.destroy();
    evalDoc.destroy();
    ctxDoc.destroy();
  });

  it("connect hydrates leftover questionLine omitted from the session image", () => {
    const source = SessionDocument.create("s-ql", "/tmp/ql");
    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`hello`,
      queue: [],
      reducerExited: true,
    });
    source.root.head = turn;
    source.root.tip = turn;
    turn.questionLine = null as unknown as string;
    using replica = replicaOf(source);
    const head = replica.root.head;
    expect({
      questionLine: head instanceof SessionTurn ? head.questionLine : null,
      unfinished: replica.root.unfinished,
    }).toEqual({ questionLine: "", unfinished: "" });
    source.destroy();
  });

  it("connect adopts a head saved without a parent edge", () => {
    const source = SessionDocument.create("s-reown", "/tmp/reown");
    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`hello`,
      queue: [],
      reducerExited: true,
    });
    source.root.head = turn;
    source.root.tip = turn;
    (turn as unknown as { parent: unknown }).parent = null;
    (turn as unknown as { parentFieldKey: unknown }).parentFieldKey = null;
    using replica = replicaOf(source);
    const head = replica.root.head;
    expect({
      sourceLive: headOwned(turn),
      replica:
        head instanceof SessionTurn
          ? {
              live: headOwned(head),
              field: head.parentFieldKey,
              root: documentRoot(head) === replica.root,
            }
          : null,
    }).toEqual({
      sourceLive: false,
      replica: { live: true, field: "head", root: true },
    });
    source.destroy();
  });

  it("head owns the live turn and orphans the previous one", () => {
    const doc = SessionDocument.create("s-own", "/tmp/own");
    const prior = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`prior`,
      queue: [],
      reducerExited: true,
    });
    const leaf = new SystemToolJob({ name: "echo" });
    prior.pushChild(leaf);
    doc.root.head = prior;
    doc.root.tip = prior;
    const head = new SessionTurn({
      turnTail: prior,
      prompt: prompt.user`head`,
      queue: [],
    });
    doc.root.head = head;
    using replica = replicaOf(doc);
    const replicaHead = replica.root.head;
    const replicaPrior = replicaHead instanceof SessionTurn ? replicaHead.turnTail : null;
    const owned = {
      live: headOwned(head) && documentRoot(head) === doc.root,
      owner: head.parent?.constructor.name ?? null,
      recipeLink: head.parent?.parent ?? null,
    };
    doc.root.enqueueAgentRequest("req", "caller", prompt.user`in`);
    const inbound = doc.root.head;
    expect({
      owned,
      prior: { live: headOwned(prior), parent: prior.parent, tail: head.turnTail === prior },
      leaf: documentRoot(leaf) === doc.root,
      replica: {
        live:
          replicaHead instanceof SessionTurn && headOwned(replicaHead) && documentRoot(replicaHead) === replica.root,
        priorLive: replicaPrior instanceof SessionTurn && headOwned(replicaPrior),
      },
      inbound: inbound instanceof SessionTurn && headOwned(inbound) && inbound !== head && !headOwned(head),
    }).toEqual({
      owned: { live: true, owner: "Agent", recipeLink: null },
      prior: { live: false, parent: null, tail: true },
      leaf: true,
      replica: { live: true, priorLive: false },
      inbound: true,
    });
    doc.destroy();
  });

  it("connect leaves leftover pluginProblem omitted from the session image as null", () => {
    const source = SessionDocument.create("s-pp", "/tmp/pp");
    source.root.pluginProblem = null;
    using replica = replicaOf(source);
    expect(replica.root.pluginProblem).toBeNull();
    source.destroy();
  });
});

describe("tail walks", () => {
  it("fold the spine oldest first without recursing per turn", () => {
    const genesis = new SessionSystemPrompt({ constitution: prompt.system`base`, env: { cwd: "/a" } });
    const tools = new RegisteredToolsSet();
    let head = new SessionTurn({ turnTail: genesis, permissionMode: "auto", toolsDefinition: tools, queue: [] });
    const first = head;
    head.derivation = new SessionSystemPromptDerivation({ reason: "cwd changed", env: { cwd: "/b" } });
    for (let index = 0; index < 10_000; index += 1) head = new SessionTurn({ turnTail: head, queue: [] });
    head.derivation = new SessionSystemPromptDerivation({ reason: "date changed", env: { date: "today" } });
    const parts = systemPartsOf(head);
    expect({
      constitution: parts.constitution,
      env: parts.env,
      tools: head.tools === tools,
      mode: head.effectivePermissionMode,
      need: head.contextNeed,
      firstEnv: systemPartsOf(first).env,
    }).toEqual({
      constitution: "base",
      env: { cwd: "/b", date: "today" },
      tools: true,
      mode: "auto",
      need: null,
      firstEnv: { cwd: "/b" },
    });
  });

  it("end at a turnTail cycle", () => {
    const genesis = new SessionSystemPrompt();
    const a = new SessionTurn({ turnTail: genesis, queue: [] });
    const b = new SessionTurn({ turnTail: a, queue: [] });
    a.turnTail = b;
    expect({
      mode: b.effectivePermissionMode,
      need: b.contextNeed,
      metadata: b.metadata,
      tools: (() => {
        try {
          return b.tools;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      })(),
    }).toEqual({ mode: "manual", need: null, metadata: null, tools: "turnTail cycle" });
  });
});

describe("ReACTChunk safe JSON decoding (#17)", () => {
  it("falls back cleanly when persisted decisionJson, intentJson, or notesJson are corrupt", () => {
    const doc = SessionDocument.create("react-corrupt", "/tmp/react-corrupt");
    try {
      const chunk = new ReACTChunk();
      chunk.contextNotes = [{ id: "n1", text: "note", mode: "ambient" }];
      chunk.intentAssessment = { verdict: "continue", status: "judged", detail: "keep going" };
      chunk.decision = {
        kind: "advance",
        reason: "triggered",
        causes: [{ kind: "input", sources: ["user"] }],
        assessments: [{ cause: { kind: "input", sources: ["user"] }, disposition: "eligible" }],
        detail: "",
        intent: { verdict: "continue", status: "judged", detail: "keep going" },
        nextRoundId: null,
      };
      doc.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        doneWork: [chunk],
        queue: [],
      });
      const rows = doc.toNodeRows().map((row) => {
        if (row.uuid !== chunk.uuid) return row;
        return {
          ...row,
          state: {
            ...row.state,
            decisionJson: "{corrupt",
            intentJson: JSON.stringify({ verdict: 123, status: "bad" }),
            notesJson: JSON.stringify([{ wrong: true }]),
          },
        };
      });
      const restored = SessionDocument.fromNodeRows(rows, { rootId: doc.root.uuid, sessionId: "react-corrupt" });
      try {
        const loaded = restored.root.head?.doneWork.find((cell) => cell instanceof ReACTChunk);
        expect(loaded).toBeInstanceOf(ReACTChunk);
        expect(loaded?.decision).toBeNull();
        expect(loaded?.intentAssessment).toBeNull();
        expect(loaded?.contextNotes).toEqual([]);
      } finally {
        restored.destroy();
      }
    } finally {
      doc.destroy();
    }
  });
});
