import {
  disposeRunContext,
  EnvCapability,
  execState,
  jsToScheme,
  makeCallCtx,
  RegionEscapeError,
  RunDisposedError,
  toJS,
  type SchemeValue,
} from "@here.build/arrival";
import { applyCallback } from "@here.build/arrival/host-internals";
import { describe, expect, it } from "vitest";

import { classifierResources, policyEnvCapability } from "../processor.js";

const SINK_SYMBOLS = [
  "classifier/bash",
  "classifier/read",
  "classifier/write",
  "classifier/mcp",
  "soft-deny/bash",
  "soft-deny/read",
  "soft-deny/write",
  "soft-deny/mcp",
  "bypass/judge",
] as const;

describe("policyEnvCapability outOfTime sinks", () => {
  it("declares every sink callback slot with outOfTime: true and void sink metadata", async () => {
    const state = await execState("(begin)", { capabilities: [policyEnvCapability] });
    try {
      const vocab = state.runCtx.vocabulary;
      expect(vocab).toBeDefined();
      for (const name of SINK_SYMBOLS) {
        const proc = vocab?.get(name) as
          | { provenanceMeta?: { callables?: ReadonlyArray<Record<string, unknown>> } & Record<string, unknown> }
          | undefined;
        expect(proc?.provenanceMeta, `${name} provenanceMeta`).toMatchObject({
          effectful: true,
          outputOrigin: "void",
          sink: true,
          outOfTime: true,
        });
        expect(proc?.provenanceMeta?.callables?.[0]).toMatchObject({
          kind: "positional",
          position: 0,
          outOfTime: true,
        });
      }
    } finally {
      await disposeRunContext(state.runCtx);
    }
  });

  it("invokes stored classifier, soft-deny, and bypass callbacks after execState returns without RegionEscapeError", async () => {
    const program = `
      (classifier/bash (lambda (cmd) (list (evidence :privileged) (call :tier) (risk-margin) cmd)))
      (soft-deny/write (lambda (round) (list round (call :classes))))
      (bypass/judge (lambda () (evidence :calls-json)))
    `;
    const state = await execState(program, {
      capabilities: [policyEnvCapability],
      config: {
        privileged: "priv-cut",
        callTier: "ask",
        callClasses: "write",
        riskMargin: 2,
        callsJson: '["ls"]',
      },
    });
    try {
      const bag = classifierResources(state.runCtx);
      expect(bag.bash).toBeDefined();
      expect(bag.softDeny.write).toBeDefined();
      expect(bag.bypass).toBeDefined();

      const bashOut = await applyCallback(
        bag.bash!,
        [jsToScheme(state.runCtx, "rm -rf /tmp/x") as SchemeValue],
        makeCallCtx(state.runCtx),
      );
      expect(toJS(bashOut)).toEqual(["priv-cut", "ask", 2, "rm -rf /tmp/x"]);

      const softRound1 = await applyCallback(
        bag.softDeny.write!,
        [jsToScheme(state.runCtx, 1) as SchemeValue],
        makeCallCtx(state.runCtx),
      );
      const softRound2 = await applyCallback(
        bag.softDeny.write!,
        [jsToScheme(state.runCtx, 2) as SchemeValue],
        makeCallCtx(state.runCtx),
      );
      expect(toJS(softRound1)).toEqual([1, "write"]);
      expect(toJS(softRound2)).toEqual([2, "write"]);

      const bypassOut = await applyCallback(bag.bypass!, [], makeCallCtx(state.runCtx));
      expect(toJS(bypassOut)).toBe('["ls"]');
    } finally {
      await disposeRunContext(state.runCtx);
    }
  });

  it("enforces outOfTime on reverse-membrane procedures: rejects without outOfTime, allows before dispose, rejects after dispose", async () => {
    let scopedCb: ((x: number) => Promise<number>) | undefined;
    let escapedCb: ((x: number) => Promise<number>) | undefined;
    const cap = EnvCapability.define("test/policy-out-of-time", {
      symbols: (symbol, sz) => ({
        "store/scoped": symbol.rosetta`store/scoped: store a region-bound callback`(
          { input: [sz.procedure(sz.number, sz.number)], output: [] },
          (cb) => {
            scopedCb = cb as (x: number) => Promise<number>;
          },
        ),
        "store/out-of-time": symbol.rosetta`store/out-of-time: store an outOfTime callback`(
          { input: [sz.procedure(sz.number, sz.number, { outOfTime: true })], output: [] },
          (cb) => {
            escapedCb = cb as (x: number) => Promise<number>;
          },
        ),
      }),
    });

    const state = await execState(
      `
        (store/scoped (lambda (x) (+ x 1)))
        (store/out-of-time (lambda (x) (+ x 10)))
      `,
      { capabilities: [cap] },
    );
    try {
      expect(scopedCb).toBeDefined();
      expect(escapedCb).toBeDefined();

      await expect(scopedCb!(5)).rejects.toThrow(RegionEscapeError);
      await expect(escapedCb!(5)).resolves.toBe(15);
    } finally {
      await disposeRunContext(state.runCtx);
    }

    await expect(escapedCb!(5)).rejects.toThrow(RunDisposedError);
  });
});
