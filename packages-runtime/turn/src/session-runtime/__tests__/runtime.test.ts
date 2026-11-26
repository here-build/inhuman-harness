import { createHash } from "node:crypto";

import { prompt } from "@inhuman.tools/harness-commons";
import "@inhuman.tools/harness-model/session/register";
import {
  RegisteredToolsSet,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
} from "@inhuman.tools/harness-model/session";
import type { SerializedModelRow } from "@inhuman.tools/model";
import { runInAction } from "mobx";
import { onTestFinished, describe, expect, it } from "vitest";

import type { SessionCommandHost } from "../../session/types.js";
import type { NewSessionEffectRow } from "../durability.js";
import {
  SessionRuntime,
  SessionOwnershipError,
  type SessionCheckpoint,
  type SessionNodeRestoreState,
  type SessionReceipt,
} from "../index.js";

function commands(runtime: SessionRuntime): SessionCommandHost {
  return {
    session: runtime.root,
    constitution: "Test the actual session runtime.",
    env: () => ({}),
    toolsFor: () => new RegisteredToolsSet(),
    queuedVerbs: () => new Set(),
    cancelOwned: (turn) => {
      turn.cancelRequested = true;
    },
  };
}

function applyCheckpointToTables(
  tables: {
    rootId: string;
    revision: number;
    nodes: Map<string, SerializedModelRow>;
    effects: Map<string, NewSessionEffectRow>;
  },
  checkpoint: SessionCheckpoint,
): void {
  tables.rootId = checkpoint.rootNodeId;
  tables.revision = checkpoint.revision;
  for (const nodeId of checkpoint.deletedNodeIds) {
    tables.nodes.delete(nodeId);
  }
  for (const row of checkpoint.upsertedNodes) {
    tables.nodes.set(row.uuid, structuredClone(row));
  }
  for (const eff of checkpoint.effectRecords) {
    tables.effects.set(eff.effectKey, structuredClone(eff));
  }
}

function stored() {
  const tables = {
    rootId: "",
    revision: 0,
    nodes: new Map<string, SerializedModelRow>(),
    effects: new Map<string, NewSessionEffectRow>(),
  };
  let next: "ok" | "before-commit" | "lost-ack" = "ok";
  return {
    state: (): SessionNodeRestoreState => ({
      rootId: tables.rootId,
      revision: tables.revision,
      rows: [...tables.nodes.values()],
      effectRecords: [...tables.effects.values()],
    }),
    apply: (checkpoint: SessionCheckpoint) => applyCheckpointToTables(tables, checkpoint),
    fail: (kind: "before-commit" | "lost-ack") => {
      next = kind;
    },
    durability: {
      kind: "durable" as const,
      async commit(checkpoint: SessionCheckpoint): Promise<SessionReceipt> {
        const failure = next;
        next = "ok";
        if (failure === "before-commit") throw new Error("storage refused commit");
        applyCheckpointToTables(tables, checkpoint);
        if (failure === "lost-ack") throw new Error("storage acknowledgement lost");
        return { sessionId: checkpoint.sessionId, incarnation: checkpoint.incarnation, revision: checkpoint.revision };
      },
    },
  };
}

function open(store = stored()): SessionRuntime {
  const runtime = SessionRuntime.create("conversation", store.durability);
  runtime.root.kvs.connection = "model";
  runtime.recover();
  runtime.activate();
  onTestFinished(async () => {
    await runtime[Symbol.asyncDispose]();
    runtime.session.destroy();
  });
  return runtime;
}

describe("portable session lifecycle and durable effects", () => {
  it.each(["mutation", "admission", "command"] as const)(
    "queues %s behind a healthy background checkpoint",
    async (kind) => {
      const store = stored();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let first = true;
      const runtime = SessionRuntime.create("conversation", {
        kind: "durable",
        async commit(checkpoint) {
          if (first) {
            first = false;
            entered.resolve();
            await release.promise;
          }
          return store.durability.commit(checkpoint);
        },
      });
      runtime.root.kvs.connection = "model";
      runtime.recover();
      runtime.activate();
      onTestFinished(async () => {
        release.resolve();
        await runtime[Symbol.asyncDispose]();
        runtime.session.destroy();
      });
      const background = runtime.flush();
      await entered.promise;
      let applied = false;
      const host = {
        ...commands(runtime),
        applyBotNotice() {
          applied = true;
        },
      };
      const queued =
        kind === "mutation"
          ? runtime.commitMutation("next", "{}", () => {
              applied = true;
              runtime.root.kvs.next = "saved";
            })
          : kind === "admission"
            ? runtime.admit(host, { prompt: "next" })
            : runtime.compact(host);
      let settled = false;
      void queued.then(
        () => {
          settled = true;
          return undefined;
        },
        () => {
          settled = true;
          return undefined;
        },
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect({ applied, settled, head: runtime.root.head }).toEqual({ applied: false, settled: false, head: null });
      release.resolve();
      await background;
      await queued;
      expect(runtime.admissionHeld).toBe(false);
      if (kind === "mutation") expect(runtime.root.kvs.next).toBe("saved");
      if (kind === "admission") expect(runtime.root.head?.prompt).toBe("next");
    },
  );

  it("queues parallel read tools behind a background save without dispatching them twice", async () => {
    const store = stored();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;
    const runtime = SessionRuntime.create("conversation", {
      kind: "durable",
      async commit(checkpoint) {
        if (first) {
          first = false;
          entered.resolve();
          await release.promise;
        }
        return store.durability.commit(checkpoint);
      },
    });
    runtime.recover();
    runtime.activate();
    onTestFinished(async () => {
      release.resolve();
      await runtime[Symbol.asyncDispose]();
      runtime.session.destroy();
    });
    const background = runtime.flush();
    await entered.promise;
    const dispatches: string[] = [];
    const reads = ["describe_tool", "list_saved_agents"].map((method) =>
      runtime.effect(
        method,
        method,
        "{}",
        {
          async invoke() {
            dispatches.push(method);
            return { kind: "success", payload: method };
          },
        },
        (outcome) => {
          if (outcome.kind === "success") runtime.root.kvs[method] = outcome.payload;
        },
      ),
    );
    const done = Promise.all(reads);
    void done.catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(dispatches).toEqual([]);
    release.resolve();
    await background;
    await done;
    expect(dispatches.sort()).toEqual(["describe_tool", "list_saved_agents"]);
    const restored = SessionRuntime.restore("conversation", store.state(), { kind: "memory" });
    onTestFinished(async () => {
      await restored[Symbol.asyncDispose]();
      restored.session.destroy();
    });
    expect([restored.root.kvs.describe_tool, restored.root.kvs.list_saved_agents]).toEqual([
      "describe_tool",
      "list_saved_agents",
    ]);
  });

  it("retries a failed checkpoint before a new mutation and never applies it while storage fails", async () => {
    const store = stored();
    const runtime = open(store);
    store.fail("before-commit");
    await expect(runtime.flush()).rejects.toThrow("storage refused commit");
    let mutations = 0;
    const mutate = () => {
      mutations++;
      runtime.root.kvs.next = "saved";
    };
    store.fail("before-commit");
    await expect(runtime.commitMutation("next", "{}", mutate)).rejects.toThrow("storage refused commit");
    expect({ mutations, held: runtime.admissionHeld }).toEqual({ mutations: 0, held: true });
    await runtime.commitMutation("next", "{}", mutate);
    await runtime.commitMutation("next", "{}", mutate);
    expect({ mutations, held: runtime.admissionHeld }).toEqual({ mutations: 1, held: false });
    const restored = SessionRuntime.restore("conversation", store.state(), { kind: "memory" });
    onTestFinished(async () => {
      await restored[Symbol.asyncDispose]();
      restored.session.destroy();
    });
    expect(restored.root.kvs.next).toBe("saved");
  });

  it.each(["cancel", "replace"] as const)(
    "does not apply a mutation after %s while awaiting a checkpoint",
    async (kind) => {
      const runtime = open();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const isolated = new SessionRuntime(runtime.session, {
        kind: "durable",
        async commit(checkpoint) {
          entered.resolve();
          await release.promise;
          return {
            sessionId: checkpoint.sessionId,
            incarnation: checkpoint.incarnation,
            revision: checkpoint.revision,
          };
        },
      });
      isolated.recover();
      isolated.activate();
      onTestFinished(async () => {
        release.resolve();
        await isolated[Symbol.asyncDispose]();
      });
      const background = isolated.flush();
      const backgroundResult = background.catch((error: unknown) => error);
      await entered.promise;
      const controller = new AbortController();
      let applied = false;
      const mutation = isolated.commitMutation(
        "late",
        "{}",
        () => {
          applied = true;
        },
        controller.signal,
      );
      const rejected = expect(mutation).rejects.toThrow(
        kind === "cancel" ? "cancelled" : "session execution no longer owns this document",
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (kind === "cancel") controller.abort(new Error("cancelled"));
      else {
        const replacement = new SessionRuntime(runtime.session, { kind: "memory" });
        onTestFinished(async () => {
          await replacement[Symbol.asyncDispose]();
        });
      }
      release.resolve();
      await backgroundResult;
      await rejected;
      expect(applied).toBe(false);
    },
  );

  it("retains binding authority for parked drains and revokes it on disposal", async () => {
    const runtime = open();
    runtime.park();
    expect({
      current: runtime.isCurrent,
      execution: runtime.signal.aborted,
      ownership: runtime.ownershipSignal.aborted,
    }).toEqual({
      current: true,
      execution: true,
      ownership: false,
    });
    await runtime[Symbol.asyncDispose]();
    expect({ current: runtime.isCurrent, ownership: runtime.ownershipSignal.aborted }).toEqual({
      current: false,
      ownership: true,
    });
  });

  it("durably interrupts an abandoned turn and reconciles a lost acknowledgement before another admission", async () => {
    const store = stored();
    const runtime = open(store);
    await runtime.admit(commands(runtime), { prompt: "abandoned" });
    store.fail("lost-ack");
    await expect(runtime.interrupt("stop-abandoned", "storage recovered; execution interrupted")).rejects.toThrow(
      "lost",
    );
    expect({ exited: runtime.root.head?.reducerExited, held: runtime.admissionHeld }).toEqual({
      exited: true,
      held: true,
    });
    await runtime.interrupt("stop-abandoned", "storage recovered; execution interrupted");
    await runtime.admit(commands(runtime), { prompt: "next request" });
    await runtime.interrupt("stop-abandoned", "storage recovered; execution interrupted");
    expect({ prompt: runtime.root.head?.prompt, exited: runtime.root.head?.reducerExited }).toEqual({
      prompt: "next request",
      exited: false,
    });
  });

  it("refuses a cancelled effect result waiting behind another durable command", async () => {
    const runtime = open();
    const enteredEffect = Promise.withResolvers<void>();
    const result = Promise.withResolvers<{ kind: "success"; payload: string }>();
    const enteredCommit = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    let commits = 0;
    const isolated = new SessionRuntime(runtime.session, {
      kind: "durable",
      async commit(checkpoint) {
        if (++commits === 2) {
          enteredCommit.resolve();
          await releaseCommit.promise;
        }
        return { sessionId: checkpoint.sessionId, incarnation: checkpoint.incarnation, revision: checkpoint.revision };
      },
    });
    onTestFinished(async () => {
      await isolated[Symbol.asyncDispose]();
    });
    isolated.recover();
    isolated.activate();
    const controller = new AbortController();
    const effect = isolated.effect(
      "cancel-queued",
      "write",
      "{}",
      {
        invoke() {
          enteredEffect.resolve();
          return result.promise;
        },
      },
      () => {
        isolated.root.kvs.cancelledResult = "applied";
      },
      controller.signal,
    );
    await enteredEffect.promise;
    const hold = isolated.commitMutation("hold", "{}", () => {
      isolated.root.kvs.hold = "committed";
    });
    await enteredCommit.promise;
    result.resolve({ kind: "success", payload: "too late" });
    await Promise.resolve();
    controller.abort(new Error("operation cancelled"));
    releaseCommit.resolve();
    await hold;
    await expect(effect).rejects.toThrow("operation cancelled");
    expect({ value: isolated.root.kvs.cancelledResult, phase: isolated.phase, held: isolated.admissionHeld }).toEqual({
      value: undefined,
      phase: "active",
      held: false,
    });
  });

  it("covers changes made while a prior checkpoint acknowledgement is pending", async () => {
    const runtime = open();
    const first = Promise.withResolvers<void>();
    const enteredFirst = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const enteredSecond = Promise.withResolvers<void>();
    let commits = 0;
    const savedStore = stored();
    const isolated = new SessionRuntime(runtime.session, {
      kind: "durable",
      async commit(checkpoint) {
        commits += 1;
        if (commits === 1) {
          enteredFirst.resolve();
          await first.promise;
        }
        if (commits === 2) {
          enteredSecond.resolve();
          await second.promise;
        }
        savedStore.apply(checkpoint);
        return { sessionId: checkpoint.sessionId, incarnation: checkpoint.incarnation, revision: checkpoint.revision };
      },
    });
    onTestFinished(async () => {
      await isolated[Symbol.asyncDispose]();
    });
    isolated.recover();
    isolated.activate();
    const pending = isolated.admit(commands(isolated), { prompt: "before checkpoint" });
    await enteredFirst.promise;
    isolated.root.kvs.resourceSnapshot = "captured module bytes";
    first.resolve();
    await enteredSecond.promise;
    expect(isolated.admissionHeld).toBe(true);
    second.resolve();
    await pending;
    const restored = SessionRuntime.restore("conversation", savedStore.state(), { kind: "memory" });
    onTestFinished(async () => {
      await restored[Symbol.asyncDispose]();
      restored.session.destroy();
    });
    expect({ snapshot: restored.root.kvs.resourceSnapshot, held: isolated.admissionHeld, commits }).toEqual({
      snapshot: "captured module bytes",
      held: false,
      commits: 2,
    });
  });

  it("parks a partially admitted turn when a host callback fails", async () => {
    const runtime = open();
    await expect(
      runtime.admit(
        {
          ...commands(runtime),
          applyBotNotice() {
            throw new Error("host callback failed");
          },
        },
        { prompt: "partly created" },
      ),
    ).rejects.toThrow("host callback failed");
    expect({ head: runtime.root.head?.prompt, phase: runtime.phase, stopped: runtime.signal.aborted }).toEqual({
      head: "partly created",
      phase: "parked",
      stopped: true,
    });
    await expect(runtime.admit(commands(runtime), { prompt: "must not start" })).rejects.toBeInstanceOf(
      SessionOwnershipError,
    );
  });

  it("stages cancellation while retrying an unacknowledged checkpoint and persists it before release", async () => {
    const store = stored();
    const runtime = open(store);
    store.fail("lost-ack");
    await expect(runtime.admit(commands(runtime), { prompt: "cancel me" }, "send-cancel")).rejects.toThrow("lost");
    const turn = runtime.root.head;
    if (!(turn instanceof SessionTurn)) throw new TypeError("expected admitted turn");
    store.fail("before-commit");
    await expect(runtime.cancel(commands(runtime), { turnId: turn.uuid })).rejects.toThrow("refused commit");
    expect({ cancelled: turn.cancelRequested, held: runtime.admissionHeld }).toEqual({ cancelled: true, held: true });
    store.fail("before-commit");
    await expect(runtime.admit(commands(runtime), { prompt: "must wait for cancellation" })).rejects.toThrow(
      "storage refused commit",
    );
    const unacknowledged = SessionRuntime.restore("conversation", store.state(), { kind: "memory" });
    onTestFinished(async () => {
      await unacknowledged[Symbol.asyncDispose]();
      unacknowledged.session.destroy();
    });
    expect(unacknowledged.root.head?.cancelRequested).toBe(false);
    await runtime.cancel(commands(runtime), { turnId: turn.uuid });
    const restored = SessionRuntime.restore("conversation", store.state(), { kind: "memory" });
    onTestFinished(async () => {
      await restored[Symbol.asyncDispose]();
      restored.session.destroy();
    });
    expect({ cancelled: restored.root.head?.cancelRequested, held: runtime.admissionHeld }).toEqual({
      cancelled: true,
      held: false,
    });
  });

  it("keeps committed command identity through a lost acknowledgement and a fresh document", async () => {
    const store = stored();
    const runtime = open(store);
    store.fail("lost-ack");
    await expect(runtime.admit(commands(runtime), { prompt: "keep this exact request" }, "send-1")).rejects.toThrow(
      "storage acknowledgement lost",
    );
    const id = runtime.root.head?.uuid;
    expect({ held: runtime.admissionHeld, turns: runtime.root.liveTurns.size }).toEqual({ held: true, turns: 1 });
    await runtime[Symbol.asyncDispose]();
    const restored = SessionRuntime.restore("conversation", store.state(), store.durability);
    onTestFinished(async () => {
      await restored[Symbol.asyncDispose]();
      restored.session.destroy();
    });
    restored.recover({ kind: "interrupt", message: "interrupted by host policy" });
    restored.activate();
    const result = await restored.admit(commands(restored), { prompt: "keep this exact request" }, "send-1");
    expect({ result, id: restored.root.head?.uuid, prompt: restored.root.head?.prompt }).toEqual({
      result: { ok: true, action: "mint" },
      id,
      prompt: "keep this exact request",
    });
    await expect(restored.admit(commands(restored), { prompt: "different request" }, "send-1")).rejects.toThrow(
      "different input",
    );
  });

  it("does not dispatch a tool before its intent commit and keeps an unacknowledged result on restore", async () => {
    const store = stored();
    const runtime = open(store);
    const commit = Promise.withResolvers<void>();
    let commits = 0;
    let dispatches = 0;
    const savedStore = stored();
    const isolated = new SessionRuntime(runtime.session, {
      kind: "durable",
      async commit(checkpoint) {
        if (++commits === 1) await commit.promise;
        savedStore.apply(checkpoint);
        if (commits === 2) throw new Error("result committed; acknowledgement lost");
        return { sessionId: checkpoint.sessionId, incarnation: checkpoint.incarnation, revision: checkpoint.revision };
      },
    });
    isolated.recover();
    isolated.activate();
    onTestFinished(async () => {
      await isolated[Symbol.asyncDispose]();
    });
    const result = isolated.effect(
      "write-1",
      "write",
      '{"value":1}',
      {
        async invoke() {
          dispatches += 1;
          return { kind: "success", payload: "written" };
        },
      },
      (outcome) => {
        if (outcome.kind === "success") isolated.root.kvs.effect = outcome.payload;
      },
    );
    expect({ dispatches, held: isolated.admissionHeld }).toEqual({ dispatches: 0, held: false });
    await Promise.resolve();
    expect(dispatches).toBe(0);
    commit.resolve();
    await expect(result).rejects.toThrow("acknowledgement lost");
    expect({ dispatches, held: isolated.admissionHeld }).toEqual({ dispatches: 1, held: true });
    await isolated[Symbol.asyncDispose]();
    const restored = SessionRuntime.restore("conversation", savedStore.state(), store.durability);
    onTestFinished(async () => {
      await restored[Symbol.asyncDispose]();
      restored.session.destroy();
    });
    restored.recover();
    restored.activate();
    const recovered = await restored.effect(
      "write-1",
      "write",
      '{"value":1}',
      {
        async invoke() {
          dispatches += 1;
          return { kind: "success", payload: "repeated" };
        },
      },
      () => {
        throw new Error("committed result must not be applied twice");
      },
    );
    expect({ dispatches, outcome: recovered, value: restored.root.kvs.effect }).toEqual({
      dispatches: 1,
      outcome: { kind: "success", payload: "written" },
      value: "written",
    });
  });

  it("recovers an intent committed without an acknowledgement as unknown without dispatch", async () => {
    const store = stored();
    const runtime = open(store);
    store.fail("lost-ack");
    let dispatches = 0;
    const port = {
      async invoke() {
        dispatches += 1;
        return { kind: "success" as const, payload: "changed" };
      },
    };
    await expect(runtime.effect("write-2", "write", "{}", port, () => {})).rejects.toThrow("lost");
    await runtime[Symbol.asyncDispose]();
    const restored = SessionRuntime.restore("conversation", store.state(), store.durability);
    onTestFinished(async () => {
      await restored[Symbol.asyncDispose]();
      restored.session.destroy();
    });
    restored.recover();
    restored.activate();
    const result = await restored.effect("write-2", "write", "{}", port, (outcome) => {
      restored.root.kvs.recovery = outcome.kind;
    });
    expect({ dispatches, kind: result.kind, recovery: restored.root.kvs.recovery }).toEqual({
      dispatches: 0,
      kind: "unknown",
      recovery: "unknown",
    });
  });

  it("rejects a late effect against a replacement runtime sharing the live document", async () => {
    const runtime = open();
    const entered = Promise.withResolvers<void>();
    const result = Promise.withResolvers<{ kind: "success"; payload: string }>();
    const running = runtime.effect(
      "late",
      "write",
      "{}",
      {
        invoke() {
          entered.resolve();
          return result.promise;
        },
      },
      () => {
        runtime.root.kvs.late = "applied";
      },
    );
    await entered.promise;
    const replacement = new SessionRuntime(runtime.session, { kind: "memory" });
    onTestFinished(async () => {
      await replacement[Symbol.asyncDispose]();
    });
    replacement.recover();
    replacement.activate();
    result.resolve({ kind: "success", payload: "late" });
    await expect(running).rejects.toBeInstanceOf(SessionOwnershipError);
    expect({ same: replacement.session === runtime.session, value: replacement.root.kvs.late }).toEqual({
      same: true,
      value: undefined,
    });
  });

  it("interrupts execution without erasing a child delivery obligation", async () => {
    const runtime = open();
    await runtime.admit(commands(runtime), { prompt: "unfinished" });
    const turn = runtime.root.head;
    if (!(turn instanceof SessionTurn)) throw new TypeError("expected admitted turn");
    runtime.root.ensureAgentCallback("request", "parent");
    const state = runtime.exportRestoreState();
    const restored = SessionRuntime.restore("conversation", state, { kind: "memory" });
    onTestFinished(async () => {
      await restored[Symbol.asyncDispose]();
      restored.session.destroy();
    });
    restored.recover({ kind: "interrupt", message: "host interrupted" });
    expect({ exited: restored.root.head?.reducerExited, callback: restored.root.agentCallbacks.request }).toEqual({
      exited: true,
      callback: "parent",
    });
  });

  it("emits structured sessionRow, dirtyTurns, upsertedNodes, and effectRecords with O(delta) nodes across sequential mutations", async () => {
    const committedCheckpoints: SessionCheckpoint[] = [];
    const tableStore = stored();
    const runtime = SessionRuntime.create("conversation", {
      kind: "durable",
      async commit(checkpoint) {
        committedCheckpoints.push(checkpoint);
        return tableStore.durability.commit(checkpoint);
      },
    });
    runtime.recover();
    runtime.activate();
    onTestFinished(async () => {
      await runtime[Symbol.asyncDispose]();
      runtime.session.destroy();
    });

    // Checkpoint 0: initial mutation and flush
    runtime.root.kvs.connection = "model";
    await runtime.flush();
    expect(committedCheckpoints).toHaveLength(1);
    const cp0 = committedCheckpoints[0];
    expect(cp0.sessionId).toBe("conversation");
    expect(cp0.fromRevision).toBe(0);
    expect(cp0.revision).toBeGreaterThanOrEqual(1);
    expect(cp0.upsertedNodes.length).toBeGreaterThan(0);
    expect(cp0.sessionRow).toMatchObject({
      sessionId: "conversation",
      running: false,
      headTurnId: null,
      revision: cp0.revision,
    });
    expect(cp0.dirtyTurns).toHaveLength(0);
    expect(cp0.effectRecords).toHaveLength(0);

    // Mutation 1: kvs change
    await runtime.commitMutation("mutation-1", "{}", () => {
      runtime.root.kvs.foo = "bar";
    });
    expect(committedCheckpoints).toHaveLength(2);
    const cp1 = committedCheckpoints[1];
    expect(cp1.fromRevision).toBe(cp0.revision);
    expect(cp1.revision).toBeGreaterThan(cp0.revision);
    // O(delta): only the dirty root node from mutation-1, not initial subtree nodes
    expect(cp1.upsertedNodes).toHaveLength(1);
    expect(cp1.upsertedNodes[0]?.uuid).toBe(runtime.root.uuid);

    // Mutation 2: admission
    await runtime.admit(commands(runtime), { prompt: "first turn" });
    const cp2 = committedCheckpoints[committedCheckpoints.length - 1];
    expect(cp2.fromRevision).toBe(cp1.revision);
    expect(cp2.revision).toBeGreaterThan(cp1.revision);
    expect(cp2.sessionRow).toMatchObject({
      sessionId: "conversation",
      running: true,
      headTurnId: runtime.root.head?.uuid,
      revision: cp2.revision,
    });
    expect(cp2.dirtyTurns).toHaveLength(1);
    expect(cp2.dirtyTurns[0].turnId).toBe(runtime.root.head?.uuid);
    expect(cp2.dirtyTurns[0].ordinal).toBe(0);
    expect("snapshotJson" in cp2.dirtyTurns[0]).toBe(false);

    // Mutation 3: effect
    const port = {
      async invoke() {
        return { kind: "success" as const, payload: "effect-result" };
      },
    };
    await runtime.effect("eff-delta", "write", '{"test":1}', port, (outcome) => {
      if (outcome.kind === "success") runtime.root.kvs.effectOut = outcome.payload;
    });

    const cp3 = committedCheckpoints[committedCheckpoints.length - 1];
    expect(cp3.revision).toBeGreaterThan(cp2.revision);
    expect(cp3.effectRecords.length).toBeGreaterThanOrEqual(1);
    const eff = cp3.effectRecords.find((r) => r.effectKey === "eff-delta");
    expect(eff).toMatchObject({
      sessionId: "conversation",
      effectKey: "eff-delta",
      kind: "effect",
      phase: "result",
      inputHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      outcomeJson: JSON.stringify({ kind: "success", payload: "effect-result" }),
    });

    // Verification of restoration from accumulated relational rows
    const restored = SessionRuntime.restore("conversation", tableStore.state(), { kind: "memory" });
    onTestFinished(async () => {
      await restored[Symbol.asyncDispose]();
      restored.session.destroy();
    });
    expect(restored.root.kvs.foo).toBe("bar");
    expect(restored.root.head?.prompt).toBe("first turn");
    expect(restored.root.kvs.effectOut).toBe("effect-result");
  });
});

it("distinguishes retry fingerprints from literal input and preserves Unicode inputs", async () => {
  const runtime = open();
  const text = `${"x".repeat(64)}\ud800`;
  await runtime.commitMutation("digest-test", text, () => {});
  const digest = `sha256:${createHash("sha256").update(JSON.stringify(text)).digest("hex")}`;
  await expect(runtime.commitMutation("digest-test", digest, () => {})).rejects.toThrow("different input");
  await expect(runtime.commitMutation("digest-test", `${"x".repeat(64)}\ud801`, () => {})).rejects.toThrow(
    "different input",
  );
  await expect(runtime.commitMutation("digest-test", text, () => {})).resolves.toMatchObject({
    sessionId: "conversation",
  });
});

it("checkpoint pendingApprovals includes human-resolved soft-deny leaves and judge-escalated asks while excluding blocks, pending judges, granted asks, and approved calls", () => {
  const runtime = open();
  const softDenyLeaf = new SystemToolJob({
    toolCallId: "soft-deny-call",
    name: "shell",
    argsJson: JSON.stringify({ command: "rm -rf build" }),
  });
  const blockLeaf = new SystemToolJob({
    toolCallId: "block-call",
    name: "shell",
    argsJson: JSON.stringify({ command: "cat .env" }),
  });
  const grantedAskLeaf = new SystemToolJob({
    toolCallId: "granted-ask-call",
    name: "write_file",
    argsJson: JSON.stringify({ path: "src/b.ts", content: "ok" }),
  });
  const judgePendingLeaf = new SystemToolJob({
    toolCallId: "judge-pending-call",
    name: "write_file",
    argsJson: JSON.stringify({ path: "src/c.ts", content: "ok" }),
  });

  runInAction(() => {
    runtime.root.standingPermissionMode = "auto";
    runtime.root.authorizationUserJson = JSON.stringify({
      version: 2,
      auto: {
        default: {
          "soft-deny": "human",
          ask: { judge: {}, onDeny: "human", onFail: "human" },
        },
      },
    });
    runtime.root.head = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`delete build artifacts`,
      queue: [softDenyLeaf, blockLeaf, grantedAskLeaf, judgePendingLeaf],
    });
    softDenyLeaf.stampPolicy("deny", "Destructive removal requires confirmation", null, {
      classesJson: '["workspace-write"]',
      votesJson: JSON.stringify([{ disposition: "deny", class: "workspace-write", ruleId: "soft-deny-rm" }]),
    });
    blockLeaf.stampPolicy("block", "Blocked secret access", null, {
      classesJson: '["workspace-read"]',
      votesJson: JSON.stringify([{ disposition: "block", class: "workspace-read", ruleId: "block-env" }]),
    });
    grantedAskLeaf.stampPolicy("ask", null, null, {
      classesJson: '["workspace-write"]',
      votesJson: JSON.stringify([{ disposition: "ask", class: "workspace-write", ruleId: "write" }]),
      grantedBy: "grant-1",
    });
    judgePendingLeaf.stampPolicy("ask", null, null, {
      classesJson: '["workspace-write"]',
      votesJson: JSON.stringify([{ disposition: "ask", class: "workspace-write", ruleId: "write" }]),
    });
  });

  // Only softDenyLeaf needs human input initially (judgePendingLeaf is still awaiting judge decision).
  const initialApprovals = runtime.checkpoint().pendingApprovals;
  expect(initialApprovals).toEqual([
    expect.objectContaining({
      approvalId: softDenyLeaf.uuid,
      kind: "ask",
      tool: "shell",
    }),
  ]);
  const initialCreatedAt = initialApprovals[0]!.createdAtMs;

  // Escalating judgePendingLeaf via classifierResult="deny" surfaces it in pendingApprovals while preserving softDenyLeaf createdAtMs.
  runInAction(() => {
    judgePendingLeaf.classifierResult = "deny";
  });
  const secondApprovals = runtime.checkpoint().pendingApprovals;
  expect(secondApprovals.map((row) => row.approvalId).sort()).toEqual(
    [judgePendingLeaf.uuid, softDenyLeaf.uuid].sort(),
  );
  expect(secondApprovals.find((row) => row.approvalId === softDenyLeaf.uuid)?.createdAtMs).toBe(initialCreatedAt);

  runInAction(() => {
    softDenyLeaf.humanApprove = true;
    judgePendingLeaf.humanApprove = false;
  });

  expect(runtime.checkpoint().pendingApprovals).toEqual([]);
});
