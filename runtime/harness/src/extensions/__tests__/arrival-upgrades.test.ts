import { RustExecSession } from "@here.build/arrival";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyLambda,
  CallerLedger,
  callMethod,
  clearBehaviorSessionPool,
  Dict,
  dispatchTool,
  hostPropose,
  Lambda,
  loadProgram,
  Proc,
  programDigest,
  projectionOf,
  StateDirectory,
  toJS,
  type Ctx,
  type ReducerDecl,
  type Val,
} from "../index.js";
import { makeCtx } from "../behavior-session.js";

afterEach(() => {
  clearBehaviorSessionPool();
  vi.restoreAllMocks();
});

describe("warm pooled RustExecSession", () => {
  it("reuses one warm RustExecSession across 5 applyLambda calls while isolating ctx per call", async () => {
    const registry = await loadProgram({
      agentId: "pool-agent",
      source: `
        (define/tool 'echo
          :description "Echo with env call"
          :expose 'tool
          :input (s/object (s/field "v" (s/string)))
          :handler (lambda (input)
            (begin
              (record (:v input))
              (self/notify (:v input))
              (:v input))))
      `,
      filename: "/pkg/pool-test.scm",
      revision: "rev-1",
      root: "/pkg",
      read: () => {
        throw new Error("missing source");
      },
      kind: "behavior",
      environment: new Map([["record", new Proc("record", () => false)]]),
    });

    const tool = registry.tools.get("echo")!;
    const createSpy = vi.spyOn(RustExecSession, "create");

    const perCallSeen: string[][] = [];
    const perCallOrigins: string[][] = [];

    for (let i = 0; i < 5; i += 1) {
      const seen: string[] = [];
      const env = new Map([
        [
          "record",
          new Proc("record", (args) => {
            seen.push(String(args[0] ?? ""));
            return false;
          }),
        ],
      ]);
      const ctx: Ctx = makeCtx({
        mode: "run",
        agentId: `agent-${i}`,
        sourceText: "",
        file: "/pkg/pool-test.scm",
        root: "/pkg",
        read: () => {
          throw new Error("missing source");
        },
        config: registry.config,
        registry,
        environment: env,
      });

      const out = await applyLambda(tool.handler, [new Dict({ v: `call-${i}` })], ctx);
      expect(out).toBe(`call-${i}`);
      perCallSeen.push(seen);
      perCallOrigins.push([...ctx.originAtoms]);
    }

    // Only 1 warm session created across all 5 calls!
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(perCallSeen).toEqual([["call-0"], ["call-1"], ["call-2"], ["call-3"], ["call-4"]]);
    expect(perCallOrigins).toEqual([["call-0"], ["call-1"], ["call-2"], ["call-3"], ["call-4"]]);

    // Clearing the pool disposes warm sessions so the next call spawns a fresh one.
    clearBehaviorSessionPool();
    const freshCtx = makeCtx({
      mode: "run",
      agentId: "agent-after-clear",
      sourceText: "",
      file: "/pkg/pool-test.scm",
      root: "/pkg",
      read: () => {
        throw new Error("missing source");
      },
      config: registry.config,
      registry,
      environment: new Map([["record", new Proc("record", () => false)]]),
    });
    expect(await applyLambda(tool.handler, [new Dict({ v: "after-clear" })], freshCtx)).toBe("after-clear");
    expect(createSpy).toHaveBeenCalledTimes(2);
  });

  it("handles concurrent calls to the same template without leaking ctx", async () => {
    const registry = await loadProgram({
      agentId: "concurrent-agent",
      source: `
        (define/tool 'tag
          :description "Tag"
          :expose 'tool
          :input (s/object (s/field "v" (s/string)))
          :handler (lambda (input)
            (begin
              (self/notify (:v input))
              (:v input))))
      `,
      filename: "/pkg/concurrent-test.scm",
      revision: "rev-1",
      root: "/pkg",
      read: () => {
        throw new Error("missing source");
      },
      kind: "behavior",
    });

    const tool = registry.tools.get("tag")!;
    const ctxs = [0, 1, 2].map((i) =>
      makeCtx({
        mode: "run",
        agentId: `agent-${i}`,
        sourceText: "",
        file: "/pkg/concurrent-test.scm",
        root: "/pkg",
        read: () => {
          throw new Error("missing source");
        },
        config: registry.config,
        registry,
      }),
    );

    const results = await Promise.all(
      ctxs.map((ctx, i) => applyLambda(tool.handler, [new Dict({ v: `p-${i}` })], ctx)),
    );
    expect(results).toEqual(["p-0", "p-1", "p-2"]);
    expect(ctxs.map((c) => c.originAtoms)).toEqual([["p-0"], ["p-1"], ["p-2"]]);
  });
});

describe("checkpointed incremental folding in StateDirectory", () => {
  it("folds only new delta actions (O(N) instead of O(N^2)) and handles rollback, reset, and earlier observedRevision", async () => {
    let initialCalls = 0;
    let reduceCalls = 0;

    const reducer: ReducerDecl = {
      initial: new Lambda(async () => {
        initialCalls += 1;
        return { sum: 0, count: 0 };
      }),
      reduce: new Lambda(async (state: unknown, action: unknown) => {
        reduceCalls += 1;
        const s = state as { sum: number; count: number };
        const a = action as { add: number };
        return { sum: s.sum + a.add, count: s.count + 1 };
      }),
      hostOnly: null,
    };

    const directory = new StateDirectory();
    const ownerId = directory.ownerId("counter", "session", "s1", "state");
    const owner = directory.open(ownerId, "session", "abi-1", reducer, new Map());

    // Initial projection at revision 0
    expect(toJS(await projectionOf(owner))).toEqual({ sum: 0, count: 0 });
    expect({ initialCalls, reduceCalls }).toEqual({ initialCalls: 1, reduceCalls: 0 });

    // Repeated projection at same revision hits cache with 0 calls
    expect(toJS(await projectionOf(owner))).toEqual({ sum: 0, count: 0 });
    expect({ initialCalls, reduceCalls }).toEqual({ initialCalls: 1, reduceCalls: 0 });

    // Append 5 actions one by one, projecting after each: each step must invoke reduce exactly once!
    for (let i = 1; i <= 5; i += 1) {
      hostPropose(directory, owner, new Dict({ add: i * 10 }));
      const projected = toJS(await projectionOf(owner));
      expect(projected).toEqual({ sum: (i * (i + 1) * 10) / 2, count: i });
    }
    expect(initialCalls).toBe(1);
    expect(reduceCalls).toBe(5);

    // Rollback to revision 2 (rewind): must replay cleanly from 0..2
    directory.rollback(ownerId, 2);
    expect(toJS(await projectionOf(owner))).toEqual({ sum: 30, count: 2 });
    expect(initialCalls).toBe(2);
    expect(reduceCalls).toBe(7); // 5 + 2

    // Append one more action after rollback: incremental delta from rev 2 -> rev 3 (only 1 reduce call)
    hostPropose(directory, owner, new Dict({ add: 100 }));
    expect(toJS(await projectionOf(owner))).toEqual({ sum: 130, count: 3 });
    expect(initialCalls).toBe(2);
    expect(reduceCalls).toBe(8);

    // Reset session log to a DIFFERENT log of the SAME length (3): must invalidate cache and recompute!
    directory.reset(ownerId, [new Dict({ add: 1 }), new Dict({ add: 2 }), new Dict({ add: 3 })]);
    expect(toJS(await projectionOf(owner))).toEqual({ sum: 6, count: 3 });
    expect(initialCalls).toBe(3);
    expect(reduceCalls).toBe(11);
  });

  it("works end-to-end with a real Arrival .scm reducer and callMethod observedRevision rewind", async () => {
    const registry = await loadProgram({
      agentId: "state-mod",
      source: `
        (define/reducer
          :initial (lambda () (dict "total" 0))
          :reduce (lambda (state action)
            (dict-put state "total" (+ (:total state) (:delta action)))))
        (define/method 'add
          :kind 'mutation
          :input (s/object (s/field "delta" (s/number)))
          :output (s/number)
          :handler (lambda (input state)
            (begin
              (state/propose (dict "delta" (:delta input)))
              (+ (:total state) (:delta input)))))
        (define/method 'get
          :kind 'query
          :input (s/object)
          :output (s/number)
          :handler (lambda (input state) (:total state)))
      `,
      filename: "/pkg/state.scm",
      revision: "rev-1",
      root: "/pkg",
      read: () => {
        throw new Error("missing source");
      },
      kind: "state",
    });

    const directory = new StateDirectory();
    const ownerId = directory.ownerId("tally", "session", "s1", "state");
    directory.open(ownerId, "session", "rev-1", registry.reducer!, registry.methods);

    const caller = new CallerLedger();
    const bindings = new Map([
      [
        "tally",
        {
          alias: "tally",
          ownerId,
          methods: new Set(["add", "get"]),
          abi: "rev-1",
        },
      ],
    ]);

    expect(
      await callMethod({ directory, caller, bindings, receiver: "tally", method: "add", args: { delta: 5 }, callId: "c1" }),
    ).toBe(5);
    expect(
      await callMethod({ directory, caller, bindings, receiver: "tally", method: "add", args: { delta: 7 }, callId: "c2" }),
    ).toBe(12);
    expect(
      await callMethod({ directory, caller, bindings, receiver: "tally", method: "get", args: {}, callId: "c3" }),
    ).toBe(12);

    // Query at an earlier observedRevision (1 < cachedRevision 2) falls back to 0..1 cleanly.
    expect(
      await callMethod({
        directory,
        caller,
        bindings,
        receiver: "tally",
        method: "get",
        args: {},
        callId: "c4",
        observedRevision: 1,
      }),
    ).toBe(5);

    // Subsequent query at latest revision (2) folds incrementally from 1..2.
    expect(
      await callMethod({ directory, caller, bindings, receiver: "tally", method: "get", args: {}, callId: "c5" }),
    ).toBe(12);
  });
});

describe("define/guard capability wiring", () => {
  it("registers guards into registry.guards and executes them through dispatchTool", async () => {
    const source = `
      (define/guard
        :point 'read
        :paths (list "secret/**")
        :capability 'narrow
        :contract 'redaction
        :handler (lambda (path invoke)
          (if (equal? path "secret/blocked.txt")
            (refuse "secret file blocked")
            (invoke "secret/redacted.txt"))))
    `;
    const registry = await loadProgram({
      agentId: "guard-agent",
      source,
      filename: "/pkg/guard.scm",
      revision: "rev-1",
      root: "/pkg",
      read: () => {
        throw new Error("missing source");
      },
      kind: "behavior",
    });

    expect(registry.guards).toHaveLength(1);
    const guard = registry.guards[0]!;
    expect({
      point: guard.point,
      matchers: guard.matchers,
      guardCapability: guard.guardCapability,
      contract: guard.contract,
      hash: guard.hash,
      program: guard.program,
      declarationId: guard.declarationId,
    }).toEqual({
      point: "read",
      matchers: ["secret/**"],
      guardCapability: "narrow",
      contract: "redaction",
      hash: programDigest(registry.loaded),
      program: "/pkg/guard.scm",
      declarationId: "guard:read:0",
    });

    // 1. Refused path does not reach core
    let coreCalled = false;
    const refused = await dispatchTool({
      registry,
      point: "read",
      paths: ["secret/blocked.txt"],
      raw: "secret/blocked.txt",
      floor: (value) => value,
      core: (value) => {
        coreCalled = true;
        return value;
      },
    });
    expect(coreCalled).toBe(false);
    expect(refused.entered).toBe(true);
    expect(refused.refusal).toBe("secret file blocked");

    // 2. Allowed/narrowed path forwards transformed argument through invoke to core
    let seenByCore: Val = false;
    const narrowed = await dispatchTool({
      registry,
      point: "read",
      paths: ["secret/ok.txt"],
      raw: "secret/ok.txt",
      floor: (value) => value,
      core: (value) => {
        seenByCore = value;
        return `contents:${String(value)}`;
      },
    });
    expect(narrowed.entered).toBe(true);
    expect(narrowed.refusal).toBe("");
    expect(seenByCore).toBe("secret/redacted.txt");
    expect(narrowed.result).toBe("contents:secret/redacted.txt");

    // 3. Non-matching path skips guard
    const skipped = await dispatchTool({
      registry,
      point: "read",
      paths: ["public/readme.md"],
      raw: "public/readme.md",
      floor: (value) => value,
      core: (value) => value,
    });
    expect(skipped.entered).toBe(false);
  });

  it("validates define/guard arguments and forbids guards in state modules", async () => {
    const loadBehavior = (source: string) =>
      loadProgram({
        agentId: "guard-agent",
        source,
        filename: "/pkg/bad-guard.scm",
        revision: "rev-1",
        root: "/pkg",
        read: () => {
          throw new Error("missing source");
        },
        kind: "behavior",
      });

    await expect(loadBehavior(`(define/guard :point 'unknown :handler (lambda (x invoke) (invoke x)))`)).rejects.toThrow(
      /:point/,
    );
    await expect(loadBehavior(`(define/guard :point 'read)`)).rejects.toThrow(/:handler/);
    await expect(
      loadBehavior(`(define/guard :point 'read :capability 'bogus :handler (lambda (x invoke) (invoke x)))`),
    ).rejects.toThrow(/:capability/);
    await expect(
      loadBehavior(`(define/guard :point 'read :contract 'bogus :handler (lambda (x invoke) (invoke x)))`),
    ).rejects.toThrow(/:contract/);

    await expect(
      loadProgram({
        agentId: "state-mod",
        source: `
          (define/reducer :initial (lambda () 0) :reduce (lambda (s a) s))
          (define/guard :point 'read :handler (lambda (x invoke) (invoke x)))
        `,
        filename: "/pkg/bad-state.scm",
        revision: "rev-1",
        root: "/pkg",
        read: () => {
          throw new Error("missing source");
        },
        kind: "state",
      }),
    ).rejects.toThrow(/state module cannot register tools, guards, or hooks/);
  });
});
