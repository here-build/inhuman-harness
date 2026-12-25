/**
 * Conversation rewind is a head write. Mint ends the episode. Redo walks
 * loadEntity, not liveTurns. Continue off-tip does not mint.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prompt } from "@inhuman.tools/harness-commons";
import {
  admitQueue,
  tapeCompletion,
  findTurnById,
  SessionSystemPrompt,
  SessionTurn,
} from "@inhuman.tools/harness-model";
import { isRpcContractError } from "@inhuman.tools/rpc-core";
import { mkdtemp, writeJson } from "fs-extra";
import { when } from "mobx";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { KernelDaemon } from "../../kernel/KernelDaemon.js";
import { ProjectDaemon } from "../../project/ProjectDaemon.js";
import { attachScriptedModel, scriptedConnectionId } from "../../../testkit/scripted-model.js";
import type { SessionDaemon } from "../SessionDaemon.js";

async function openSession(): Promise<SessionDaemon> {
  const system = await mkdtemp(join(tmpdir(), "harness-rewind-k-"));
  const workspace = await mkdtemp(join(tmpdir(), "harness-rewind-p-"));
  await writeJson(join(system, "config.json"), { connections: {} });
  const kernel = new KernelDaemon(system);
  await kernel.ready;
  const project = new ProjectDaemon(kernel, workspace);
  await project.ready;
  const session = await project.session("s1");
  onTestFinished(() => {
    session[Symbol.dispose]();
    project[Symbol.dispose]();
    kernel[Symbol.dispose]();
  });
  await session.patchSettings({ connectionId: scriptedConnectionId(), model: "grok-4.6" });
  attachScriptedModel(kernel, session);
  return session;
}

function closed(tail: SessionSystemPrompt | SessionTurn, promptText: string): SessionTurn {
  return new SessionTurn({ turnTail: tail, prompt: prompt.user`${promptText}`, queue: [], reducerExited: true });
}

async function refused(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "ok";
  } catch (error) {
    return isRpcContractError(error) && error instanceof Error ? error.message : String(error);
  }
}

describe("turn/rewind", () => {
  it("mint pairs tip; rewind/redo; refuse off-chain and continue; send ends the episode", async () => {
    const session = await openSession();
    const noHead = await refused(session.rewindTurn("missing"));

    const one = closed(new SessionSystemPrompt(), "one");
    const blank = closed(one, "");
    const two = closed(blank, "two");
    session.root.head = two;
    session.root.tip = two;

    const back = await session.rewindTurn(one.uuid);
    const afterBack = {
      result: back,
      head: session.root.head?.prompt,
      tip: session.root.tip?.prompt,
      liveHasTwo: findTurnById(session.root, two.uuid) != null,
      loadedTwo: session.doc.loadEntity(two.uuid) instanceof SessionTurn,
    };

    const redo = await session.rewindTurn(two.uuid);
    const afterRedo = {
      result: redo,
      head: session.root.head?.prompt,
      tip: session.root.tip?.prompt,
    };

    await session.rewindTurn(one.uuid);
    const missingId = one.uuid.replace(/.$/, (ch) => (ch === "0" ? "1" : "0"));
    const blankRefuse = await refused(session.rewindTurn(blank.uuid));
    const unknownRefuse = await refused(session.rewindTurn(missingId));
    const continueRefuse = await refused(session.continueTurn(one.uuid));
    const stuck = { head: session.root.head?.prompt, tip: session.root.tip?.prompt };

    const run = new SessionTurn({ turnTail: two, prompt: prompt.user`live` });
    session.root.head = run;
    session.root.tip = run;
    await when(() => run.work.some((chunk) => tapeCompletion(chunk)?.outcome == null), { timeout: 2_000 });
    const refusedWhileRunning = await refused(session.rewindTurn(missingId));
    expect({ reason: refusedWhileRunning, cancelled: run.cancelRequested, exited: run.reducerExited }).toEqual({
      reason: "unknown-id",
      cancelled: false,
      exited: false,
    });
    admitQueue(session.root, prompt.user`later`, run.uuid);
    admitQueue(session.root, prompt.user`also`, run.uuid);
    await session.rewindTurn(one.uuid);
    const afterCancel = {
      head: session.root.head?.prompt,
      tip: session.root.tip?.prompt,
      cancelled: run.cancelRequested,
      queue: session.root.promptQueue.map((row) => row.text),
    };

    await session.startTurn({ prompt: "three" });
    const afterSend = {
      paired: session.root.head?.uuid === session.root.tip?.uuid,
      prompt: session.root.head?.prompt,
      twoOffChain: await refused(session.rewindTurn(two.uuid)),
    };

    await session.rewindTurn(one.uuid);
    const lockSpy = vi.spyOn(session.kernel.db, "batch").mockRejectedValue(new Error("database is read-only"));
    onTestFinished(() => {
      lockSpy.mockRestore();
    });
    const beforeEval = { head: session.root.head?.prompt, tip: session.root.tip?.prompt };
    const persist = await refused(session.admitEval({ requestId: "req-rewind", expr: "(+ 1 2)", policy: "auto" }));
    const afterEval = { head: session.root.head?.prompt, tip: session.root.tip?.prompt };

    expect({
      noHead,
      afterBack,
      afterRedo,
      refuses: { blankRefuse, unknownRefuse, continueRefuse, stuck },
      afterCancel,
      afterSend,
      abandon: { persist, beforeEval, afterEval },
    }).toEqual({
      noHead: "no-head",
      afterBack: {
        result: { turnId: one.uuid },
        head: "one",
        tip: "two",
        liveHasTwo: false,
        loadedTwo: true,
      },
      afterRedo: {
        result: { turnId: two.uuid },
        head: "two",
        tip: "two",
      },
      refuses: {
        blankRefuse: "not-a-pin",
        unknownRefuse: "unknown-id",
        continueRefuse: "off-tip",
        stuck: { head: "one", tip: "two" },
      },
      afterCancel: {
        head: "one",
        tip: "live",
        cancelled: true,
        queue: [],
      },
      afterSend: {
        paired: true,
        prompt: "three",
        twoOffChain: "off-chain",
      },
      abandon: {
        persist: "eval admission could not be persisted",
        beforeEval: { head: "one", tip: "three" },
        afterEval: { head: "one", tip: "three" },
      },
    });
  });
});

it("restores the retained tip even when its last turn has no prompt", async () => {
  const session = await openSession();
  const one = closed(new SessionSystemPrompt(), "one");
  const tip = closed(one, "");
  session.root.head = tip;
  session.root.tip = tip;
  await session.rewindTurn(one.uuid);
  await session.rewindTurn(tip.uuid);
  expect(session.root.head).toBe(tip);
  expect(session.root.tip).toBe(tip);
});
