/** runProgram: argument doors, form results, display, source jail, runtime identity. */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EnvCapability, jsToScheme, type CallCtx } from "@here.build/arrival";
import { AString } from "@here.build/arrival/reflect-internals";
import { arrivalLoaderCapability } from "@here.build/arrival-modules";
import { ProgrammaticJob } from "@inhuman.tools/harness-model";
import { REPL_PERIOD_ERR } from "@inhuman.tools/harness-model/schemas";
import { ArgsFailureTracker, FutilityTracker } from "@inhuman.tools/substrate";
import { DoorSession } from "@inhuman.tools/substrate/doors";
import { describe, expect, it } from "vitest";

import { type ProgramHost } from "../host.js";
import { SCHEME_REPL_DISPLAY_NOTE, SCHEME_REPL_UNWRAP_NOTES } from "../notes.js";
import { runProgram } from "../run.js";
import { programRuntimeOf } from "../runtime.js";
import { SessionReplMemory } from "../session-memory.js";
import { programSourceLoader } from "../source-fs.js";

const boomCapability = EnvCapability.define("test/scheme-program-boom", {
  symbols: (declare, sz) => ({
    boom: declare.native`boom: throws`({ input: [], output: [sz.schemeValue] }, () => {
      throw new Error("boom: nope");
    }),
  }),
});

function outcomeOf(chunk: ProgrammaticJob): {
  ok: boolean;
  text?: string;
  value?: unknown;
  json?: unknown;
  jsonError?: string;
} {
  return JSON.parse(chunk.receiptJson ?? "null") as {
    ok: boolean;
    text?: string;
    value?: unknown;
    json?: unknown;
    jsonError?: string;
  };
}

function job(args: unknown, id = "r1"): ProgrammaticJob {
  const argsJson =
    typeof args === "string" ? args : JSON.stringify({ description: "test", ...(args as Record<string, unknown>) });
  return new ProgrammaticJob({ toolCallId: id, argsJson });
}

function host(extra: Partial<ProgramHost> = {}): ProgramHost {
  return {
    identity: extra.identity ?? {},
    signal: extra.signal,
    doors: extra.doors ?? new DoorSession(() => {}),
    root: extra.root ?? "/tmp",
    evalProgram: extra.evalProgram,
    moduleRoot: extra.moduleRoot,
    persistentBindings: extra.persistentBindings,
    futility: extra.futility,
    argsFailures: extra.argsFailures,
    tools: extra.tools ?? (() => new Map()),
    prepare:
      extra.prepare ??
      (() => ({
        capabilities: [],
        config: {},
      })),
  };
}

function sourceHost(root: string, evalProgram: boolean): ProgramHost {
  return host({
    root,
    evalProgram,
    prepare(opts) {
      const jail = opts.moduleRoot ?? root;
      return {
        capabilities: [arrivalLoaderCapability],
        config: { loader: programSourceLoader(jail), dirname: "" },
      };
    },
  });
}

it.each(["resolve", "reject"])("leaves an owned program untouched when authority changes during %s", async (mode) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let current = true;
  const deferred = EnvCapability.define(`test/scheme-owner-${mode}`, {
    symbols: (declare, sz) => ({
      wait: declare.native`wait: controlled host response`({ input: [], output: [sz.schemeValue] }, async () => {
        entered.resolve();
        await release.promise;
        if (mode === "reject") throw new Error("late host failure");
        return new AString("old response");
      }),
    }),
  });
  const chunk = job({ expr: "(wait)" });
  const running = runProgram(chunk, {
    ...host(),
    canApplyResults: () => current,
    prepare: () => ({ capabilities: [deferred], config: {} }),
  });
  await entered.promise;
  current = false;
  release.resolve();
  await running;
  expect({ completed: chunk.completed, cancelled: chunk.cancelled, receipt: chunk.receiptJson }).toEqual({
    completed: false,
    cancelled: false,
    receipt: null,
  });
  const replacement = EnvCapability.define(`test/scheme-owner-replacement-${mode}`, {
    symbols: (declare, sz) => ({
      wait: declare.native`wait: replacement host response`(
        { input: [], output: [sz.schemeValue] },
        () => new AString("replacement"),
      ),
    }),
  });
  await runProgram(chunk, {
    ...host(),
    prepare: () => ({ capabilities: [replacement], config: {} }),
  });
  expect(outcomeOf(chunk)).toEqual({ ok: true, value: ["replacement"] });
});

describe("runProgram", () => {
  it("rejects a bad argument bag, an empty expr, and period", async () => {
    const repl = host();
    const empty = job({});
    const raw = job("(+ 1 2)");
    const zeroTimeout = job({ expr: "(+ 1 2)", timeoutMs: 0 });
    const blank = job({ expr: "" });
    const period = job({ expr: "(+ 1 2)", period: "1 minutes" });
    const captioned = job({ expr: "(+ 1 2)", description: "Add one and two" });
    await Promise.all([empty, raw, zeroTimeout, blank, period, captioned].map((chunk) => runProgram(chunk, repl)));
    expect({
      empty: outcomeOf(empty),
      raw: outcomeOf(raw),
      zeroTimeout: outcomeOf(zeroTimeout),
      blank: outcomeOf(blank).text,
      period: outcomeOf(period).text,
      captioned: outcomeOf(captioned),
    }).toEqual({
      empty: { ok: false, text: "Error: expr must be a string" },
      raw: { ok: false, text: "Error: arguments must be a JSON object" },
      zeroTimeout: { ok: false, text: "Error: timeoutMs must be >= 1" },
      blank: expect.stringMatching(/expr is empty/i),
      period: `Error: ${REPL_PERIOD_ERR}`,
      captioned: { ok: true, value: ["3"] },
    });
  });

  it("evaluates forms, unwraps top-level wrappers, and does not leak defines", async () => {
    const repl = host();
    // A ProgrammaticJob is thenable. Return it from async and the caller awaits the job, not the bag.
    async function run(expr: string, id: string): Promise<{ chunk: ProgrammaticJob }> {
      const chunk = job({ expr }, id);
      await runProgram(chunk, repl);
      return { chunk };
    }
    const defined = await run("(define x 41) (+ x 1)", "defined");
    const later = await run("x", "later");
    const wrapped = await run("(begin (+ 1 2) (+ 3 4))", "wrapped");
    const listed = await run("(list (+ 1 2) (+ 3 4))", "listed");
    const vector = await run("[(+ 1 2) (+ 3 4)]", "vector");
    const mixed = await run("(list (begin (+ 1 2)) [(+ 3 4)])", "mixed");
    const nestedBegin = await run("(if #t (begin 1 2))", "nested");
    const dotted = await run("(cons 'a 1)", "dotted");
    const printed = await run('(+ 1 2)\n(string-append "hello" " " "world")', "printed");
    expect({
      defined: outcomeOf(defined.chunk),
      later: outcomeOf(later.chunk).text,
      wrapped: outcomeOf(wrapped.chunk),
      listed: outcomeOf(listed.chunk),
      vector: outcomeOf(vector.chunk),
      mixed: outcomeOf(mixed.chunk),
      nestedBegin: outcomeOf(nestedBegin.chunk),
      dotted: outcomeOf(dotted.chunk),
      printed: outcomeOf(printed.chunk),
    }).toEqual({
      defined: { ok: true, value: ["42"] },
      later: expect.stringMatching(/unbound/i),
      wrapped: { ok: true, value: [SCHEME_REPL_UNWRAP_NOTES.begin, "3", "7"] },
      listed: { ok: true, value: [SCHEME_REPL_UNWRAP_NOTES.list, "3", "7"] },
      vector: { ok: true, value: [SCHEME_REPL_UNWRAP_NOTES.vector, "3", "7"] },
      mixed: {
        ok: true,
        value: [
          SCHEME_REPL_UNWRAP_NOTES.list,
          SCHEME_REPL_UNWRAP_NOTES.begin,
          SCHEME_REPL_UNWRAP_NOTES.vector,
          "3",
          "7",
        ],
      },
      nestedBegin: { ok: true, value: ["2"] },
      dotted: { ok: true, value: ["[a 1]"] },
      printed: { ok: true, value: ["3", "hello world"] },
    });
  });

  it("a failed define does not cascade into a second unbound-variable fault", async () => {
    const chunk = job({ expr: "(define bad (boom)) (* bad 2)" });
    await runProgram(
      chunk,
      host({
        prepare: () => ({ capabilities: [boomCapability], config: {} }),
      }),
    );
    const outcome = outcomeOf(chunk);
    expect({ ok: outcome.ok, text: outcome.text }).toEqual({
      ok: false,
      text: expect.stringMatching(/boom: nope/),
    });
    expect(outcome.text).toMatch(/Skipped: 'bad' was not bound/);
    expect(outcome.text).not.toMatch(/Unbound variable/);
  });

  it("does not swallow an unrelated unbound variable after an earlier non-define error", async () => {
    const chunk = job({ expr: "(boom) (defined? 'x) (+ 1 2)" });
    await runProgram(
      chunk,
      host({
        prepare: () => ({ capabilities: [boomCapability], config: {} }),
      }),
    );
    const outcome = outcomeOf(chunk);
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toMatch(/boom: nope/);
    expect(outcome.text).toMatch(/Unbound variable.*defined\?/);
    expect(outcome.text).toContain("3");
  });

  it("reports transitive skips across chained defines without swallowing later independent forms", async () => {
    const chunk = job({ expr: "(define a (boom)) (define b (* a 2)) (+ b 1) (+ 2 3)" });
    await runProgram(
      chunk,
      host({
        prepare: () => ({ capabilities: [boomCapability], config: {} }),
      }),
    );
    const outcome = outcomeOf(chunk);
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toMatch(/boom: nope/);
    expect(outcome.text).toMatch(/Skipped: 'a' was not bound/);
    expect(outcome.text).toMatch(/Skipped: 'b' was not bound/);
    expect(outcome.text).not.toMatch(/Unbound variable/);
    expect(outcome.text).toContain("5");
  });

  it("display: top-level passes through, nested echoes beside the result", async () => {
    const repl = host();
    const top = job({ expr: '(display "hello")' }, "top");
    const nested = job({ expr: "(length (display (list 1 2 3)))" }, "nested");
    const mixed = job({ expr: '(+ 1 2) (display "showme") (* 3 4)' }, "mixed");
    await Promise.all([top, nested, mixed].map((chunk) => runProgram(chunk, repl)));
    const nestedValues = outcomeOf(nested).value as unknown[];
    const mixedValues = outcomeOf(mixed).value as unknown[];
    expect({
      top: outcomeOf(top),
      nested: nestedValues.map((value) => (typeof value === "string" ? value : "")),
      mixed: mixedValues.map((value) => (typeof value === "string" ? value : "")),
    }).toEqual({
      top: { ok: true, value: [`${SCHEME_REPL_DISPLAY_NOTE}\nhello`] },
      nested: ["3", expect.stringMatching(/^#\| \(display \(list 1 2 3\)\):.*\|#$/)],
      mixed: ["3", `${SCHEME_REPL_DISPLAY_NOTE}\nshowme`, "12"],
    });
  });

  it("unterminated dict literal teaches a no-comma retry", async () => {
    const chunk = job({
      expr: '(read_file "packages/harness/src/eval/__tests__/eval-cli.test.ts" {offset: 90',
    });
    await runProgram(chunk, host());
    const outcome = outcomeOf(chunk);
    expect({
      ok: outcome.ok,
      diagnosis: outcome.text?.includes("unterminated dict literal '{'"),
      retry: outcome.text?.includes("{offset: 90 limit: 40}"),
      balance: outcome.text?.includes("check bracket balance"),
      sampler: outcome.text,
    }).toEqual({
      ok: false,
      diagnosis: true,
      retry: true,
      balance: false,
      sampler: expect.stringMatching(/sampler/i),
    });
  });

  it("loads source in two phases, returns structured json, and jails require", async () => {
    const parent = await mkdtemp(join(tmpdir(), "scheme-program-source-"));
    const sub = join(parent, "sub");
    await mkdir(sub);
    const sourcePath = join(sub, "main.scm");
    await writeFile(sourcePath, ";; entry\n");
    await writeFile(join(parent, "lib.scm"), "(define (inc n) (+ n 1))\n");
    await writeFile(join(parent, "n.json"), '{"n": 7}\n');
    const interactive = sourceHost(parent, false);
    const program = sourceHost(parent, true);

    const doubled = job({ source: "(define (double x) (* x 2))", sourcePath, expr: "(double 21)" }, "doubled");
    const blocked = job({ source: "(not-bound)", sourcePath, expr: "99" }, "blocked");
    const missingPath = job({ source: "(define leaked 1)", expr: "(+ 1 2)" }, "missing-path");
    const ignored = job({ source: "(not-bound)", sourcePath, expr: "(+ 2 3)" }, "ignored");
    const scalar = job({ expr: "#t" }, "scalar");
    const dict = job({ expr: "{ :passed #t :repairs 0 }" }, "dict");
    const loaded = job({ expr: '(require "lib.scm") (inc 40)' }, "loaded");
    const jsonFile = job({ expr: '(require "n.json")' }, "json");
    const escaped = job({ expr: '(require "../lib.scm")', sourcePath }, "escaped");

    await runProgram(doubled, program);
    await runProgram(blocked, program);
    await runProgram(missingPath, program);
    await runProgram(ignored, interactive);
    await runProgram(scalar, program);
    await runProgram(dict, program);
    await runProgram(loaded, interactive);
    await runProgram(jsonFile, interactive);
    await runProgram(escaped, program);

    const scalarOutcome = outcomeOf(scalar);
    expect({
      doubled: outcomeOf(doubled),
      blocked: outcomeOf(blocked).text,
      blockedValue: outcomeOf(blocked).value,
      missingPath: outcomeOf(missingPath).text,
      ignored: outcomeOf(ignored),
      scalar: scalarOutcome,
      scalarJson: "json" in scalarOutcome,
      dict: outcomeOf(dict),
      loaded: outcomeOf(loaded),
      jsonFile: outcomeOf(jsonFile),
      escaped: outcomeOf(escaped).text,
    }).toEqual({
      doubled: { ok: true, value: ["42"] },
      blocked: expect.stringMatching(/Unbound|unbound|not-bound/),
      blockedValue: undefined,
      missingPath: "Error: source requires sourcePath",
      ignored: { ok: true, value: ["5"] },
      scalar: { ok: true, value: ["#t"] },
      scalarJson: false,
      dict: { ok: true, value: [expect.any(String)], json: { passed: true, repairs: 0 } },
      loaded: { ok: true, value: ["41"] },
      jsonFile: { ok: true, value: ["{:n 7}"] },
      escaped: expect.stringMatching(/escape|jail|\.\.|no such file/i),
    });
  });

  it("remints a runtime after park and rejects a live second host", () => {
    const chunk = new ProgrammaticJob({ toolCallId: "wrap", argsJson: "{}" });
    const park = new AbortController();
    const first = host({ signal: park.signal });
    const armed = programRuntimeOf(chunk, first);
    let live: unknown;
    try {
      live = programRuntimeOf(chunk, host());
    } catch (error) {
      live = error instanceof Error ? error.message : String(error);
    }
    park.abort("park");
    const leftover = programRuntimeOf(chunk, host());
    expect({ live, leftoverNew: leftover !== armed }).toEqual({
      live: expect.stringMatching(/rebound to a different host/),
      leftoverNew: true,
    });
  });

  it("persists pure (define ...) bindings across calls without re-running side effects, and resets cleanly", async () => {
    let sideEffects = 0;
    const effectCapability = EnvCapability.define("test/scheme-program-side-effect", {
      symbols: (declare, sz) => ({
        "touch!": declare.native`touch!: increments side-effect counter`(
          { input: [], output: [sz.schemeValue] },
          function (this: CallCtx) {
            sideEffects += 1;
            return jsToScheme(this.runCtx, sideEffects);
          },
        ),
      }),
    });

    const memory = new SessionReplMemory();
    const repl = host({
      persistentBindings: memory,
      prepare: () => ({ capabilities: [effectCapability], config: {} }),
    });

    const call1 = job({ expr: "(define (double x) (* x 2)) (define offset 10) (define impure (touch!)) impure" }, "p1");
    await runProgram(call1, repl);

    const call2 = job({ expr: "(double 21)" }, "p2");
    await runProgram(call2, repl);

    const call3 = job({ expr: "(+ (double 10) offset)" }, "p3");
    await runProgram(call3, repl);

    const callImpure = job({ expr: "impure" }, "p4");
    await runProgram(callImpure, repl);

    // Rewind / reset clears all persisted definitions cleanly.
    memory.reset();
    const afterReset = job({ expr: "(double 21)" }, "p5");
    await runProgram(afterReset, repl);

    expect({
      call1: outcomeOf(call1),
      call2: outcomeOf(call2),
      call3: outcomeOf(call3),
      sideEffects,
      callImpure: outcomeOf(callImpure).text,
      afterReset: outcomeOf(afterReset).text,
    }).toEqual({
      call1: { ok: true, value: ["1"] },
      call2: { ok: true, value: ["42"] },
      call3: { ok: true, value: ["30"] },
      sideEffects: 1,
      callImpure: expect.stringMatching(/Unbound variable.*impure/i),
      afterReset: expect.stringMatching(/Unbound variable.*double/i),
    });
  });

  it("escalates repeated identical errors via ArgsFailureTracker and FutilityTracker", async () => {
    let shouldFail = true;
    const flakyCapability = EnvCapability.define("test/scheme-program-flaky", {
      symbols: (declare, sz) => ({
        flaky: declare.native`flaky: throws while shouldFail is true`(
          { input: [], output: [sz.schemeValue] },
          function (this: CallCtx) {
            if (shouldFail) throw new Error("flaky: nope");
            return jsToScheme(this.runCtx, "ok");
          },
        ),
      }),
    });

    const futility = new FutilityTracker();
    const argsFailures = new ArgsFailureTracker();
    const repl = host({
      futility,
      argsFailures,
      prepare: () => ({ capabilities: [flakyCapability], config: {} }),
    });

    const first = job({ expr: "(flaky)" }, "f1");
    await runProgram(first, repl);

    const second = job({ expr: "(flaky)" }, "f2");
    await runProgram(second, repl);

    const third = job({ expr: "(flaky)" }, "f3");
    await runProgram(third, repl);

    // Succeeding resets ArgsFailureTracker escalation back to L1.
    shouldFail = false;
    const recovered = job({ expr: "(flaky)" }, "f4");
    await runProgram(recovered, repl);

    shouldFail = true;
    const freshFail = job({ expr: "(flaky)" }, "f5");
    await runProgram(freshFail, repl);

    expect(outcomeOf(first).ok).toBe(false);
    expect(outcomeOf(first).text).toContain("flaky: nope");
    expect(outcomeOf(first).text).not.toMatch(/Repeated error/);

    expect(outcomeOf(second).ok).toBe(false);
    expect(outcomeOf(second).text).toMatch(/Repeated error \(#2\)/);
    expect(outcomeOf(second).text).toMatch(/Note:.*flaky/i);

    expect(outcomeOf(third).ok).toBe(false);
    expect(outcomeOf(third).text).toMatch(/Repeated error \(#3\+, escalated\)/);

    expect(outcomeOf(recovered)).toEqual({ ok: true, value: ["ok"] });

    expect(outcomeOf(freshFail).ok).toBe(false);
    expect(outcomeOf(freshFail).text).not.toMatch(/Repeated error/);
  });
});
