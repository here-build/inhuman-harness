/**
 * The daemon is the one decider for the session inbox. Explicit `queue.steer` and
 * `queue.remove` are RPCs serialized with the turn-close drain, so a queued row
 * becomes exactly one of {new turn, steer}, never both.
 */
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prompt } from "@inhuman.tools/harness-commons";
import { admitQueue, SessionSystemPrompt, SessionTurn } from "@inhuman.tools/harness-model";
import { when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { createKernelTestClients, type KernelTestRpcClients } from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../daemon/project/ProjectDaemon.js";
import type { SessionDaemon } from "../daemon/session/SessionDaemon.js";
import { attachScriptedModel, modelOf, scriptedConnectionId } from "../testkit/scripted-model.js";

async function openQueueSession(): Promise<{
  readonly kernel: KernelDaemon;
  readonly session: SessionDaemon;
  readonly clients: KernelTestRpcClients;
}> {
  const kernel = new KernelDaemon(await realpath(await mkdtemp(join(tmpdir(), "harness-queue-k-"))));
  await kernel.ready;
  const project = new ProjectDaemon(kernel, await realpath(await mkdtemp(join(tmpdir(), "harness-queue-p-"))));
  await project.ready;
  const session = await project.session("s1");
  attachScriptedModel(kernel, session);
  const clients = createKernelTestClients(kernel);
  onTestFinished(() => {
    clients.dispose();
    session[Symbol.dispose]();
    project[Symbol.dispose]();
    kernel[Symbol.dispose]();
  });
  return { kernel, session, clients };
}

function connect(session: SessionDaemon): void {
  session.root.applyKvs([{ form: "kv-set", key: "connection", value: scriptedConnectionId() }]);
}

function fate(session: SessionDaemon, text: string) {
  return {
    turns: session.root.head instanceof SessionTurn && session.root.head.prompt?.trim() === text ? 1 : 0,
    steers: session.root.steerQueue.filter((row) => row.text === text).length,
    queued: session.root.promptQueue.filter((row) => row.text === text).length,
  };
}

describe("session inbox door", () => {
  it("concurrent drain and queue.steer leave a queued row as exactly one of turn or steer", async () => {
    // Case 1: turn closes and drain promotes `"later"` into a new turn before `queue.steer` arrives -> promoted: false.
    const drainFirst = await openQueueSession();
    connect(drainFirst.session);
    const gate1 = Promise.withResolvers<void>();
    modelOf(drainFirst.session).reply({ text: "first", gate: gate1.promise });
    const started1 = await drainFirst.clients.runtime.turns.start({ sessionId: "s1", prompt: "first" });
    const queued1 = await drainFirst.clients.runtime.queue.enqueue({ sessionId: "s1", prompt: "later" });

    modelOf(drainFirst.session).reply({ text: "drained" });
    gate1.resolve();
    await when(
      () =>
        drainFirst.session.root.head?.uuid !== started1.turnId &&
        drainFirst.session.root.promptQueue.length === 0 &&
        drainFirst.session.root.head?.reducerExited === true,
      { timeout: 5_000 },
    );

    const lost = await drainFirst.clients.runtime.queue.steer({
      sessionId: "s1",
      itemId: queued1.itemId,
      targetTurnId: started1.turnId,
    });

    // Case 2: `queue.steer` arrives while target turn is still running -> promoted: true, and drain leaves it alone.
    const steerFirst = await openQueueSession();
    connect(steerFirst.session);
    const gate2 = Promise.withResolvers<void>();
    modelOf(steerFirst.session).reply({ text: "first", gate: gate2.promise });
    const started2 = await steerFirst.clients.runtime.turns.start({ sessionId: "s1", prompt: "first" });
    const queued2 = await steerFirst.clients.runtime.queue.enqueue({ sessionId: "s1", prompt: "later" });

    const mismatched = await steerFirst.clients.runtime.queue.steer({
      sessionId: "s1",
      itemId: queued2.itemId,
      targetTurnId: "wrong-turn-id",
    });
    expect(mismatched).toEqual({ promoted: false });

    const steering = steerFirst.clients.runtime.queue.steer({
      sessionId: "s1",
      itemId: queued2.itemId,
      targetTurnId: started2.turnId,
    });
    const won = await steering;
    await steerFirst.session.drainPromptQueue();

    expect({
      drainFirst: { result: lost, fate: fate(drainFirst.session, "later") },
      steerFirst: { result: won, fate: fate(steerFirst.session, "later") },
    }).toEqual({
      drainFirst: { result: { promoted: false }, fate: { turns: 1, steers: 0, queued: 0 } },
      steerFirst: { result: { promoted: true }, fate: { turns: 0, steers: 1, queued: 0 } },
    });

    // Cleanly drain the steered round before test teardown.
    modelOf(steerFirst.session).reply({ text: "steered-done" });
    gate2.resolve();
    await when(() => steerFirst.session.root.head?.reducerExited === true, { timeout: 5_000 });
  });

  it("queue.remove drops only the explicit itemId", async () => {
    const { session, clients } = await openQueueSession();
    const closed = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`done` });
    closed.reducerExited = true;
    session.root.head = closed;
    const first = admitQueue(session.root, prompt.user`one`, closed.uuid);
    const second = admitQueue(session.root, prompt.user`two`, closed.uuid);

    const removedSecond = await clients.runtime.queue.remove({ sessionId: "s1", itemId: second.uuid });
    const repeatSecond = await clients.runtime.queue.remove({ sessionId: "s1", itemId: second.uuid });
    const missing = await clients.runtime.queue.remove({ sessionId: "s1", itemId: "missing-item" });

    expect({
      removedSecond,
      repeatSecond,
      missing,
      remainingId: first.uuid,
      queue: session.root.promptQueue.map((row) => row.text),
    }).toEqual({
      removedSecond: { removed: true },
      repeatSecond: { removed: false },
      missing: { removed: false },
      remainingId: first.uuid,
      queue: ["one"],
    });
  });
});
