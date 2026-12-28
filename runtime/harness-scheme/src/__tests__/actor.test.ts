import { prompt } from "@inhuman.tools/harness-commons";
import {
  applyDenyReceipt,
  ProgrammaticJob,
  SCHEME_WATCH_TOOL_NAME,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
  ToolCallJob,
  USER_REFUSED,
} from "@inhuman.tools/harness-model";
import { DoorSession } from "@inhuman.tools/substrate/doors";
import { KernelToolCatalog, type CatalogEntry } from "@inhuman.tools/turn/catalog";
import { runInAction } from "mobx";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { machineRuntimeSchemeCapability } from "@inhuman.tools/plugin-machine-runtime";
import { interpretSchemeRepl, type SchemeReplHost } from "../index.js";

// Same as the package testTimeout: 8s was tripped on a loaded 4-core CI runner (cold first test).
const TIMEOUT = 30_000;

function outcomeOf(chunk: ProgrammaticJob): {
  ok: boolean;
  text?: string;
  value?: unknown;
  code?: string;
} {
  return JSON.parse(chunk.receiptJson ?? "null") as {
    ok: boolean;
    text?: string;
    value?: unknown;
    code?: string;
  };
}

function packEntry(
  wireName: string,
  extra?: Partial<CatalogEntry> & { readonly execute?: CatalogEntry["execute"] },
): CatalogEntry {
  return {
    wireName,
    description: wireName,
    parameters: { type: "object", properties: {} },
    class: wireName === "write_file" ? "write" : "effect",
    source: { kind: "pack", pluginName: "toolkit" },
    ...extra,
  };
}

describe("ProgrammaticJob actor", () => {
  it(
    "cancel, timeout, watch, and a denied inner call stay on the expectation guard path",
    async () => {
      const session = SessionDocument.create("scheme-actor", "/tmp/scheme-actor");
      onTestFinished(() => {
        session.destroy();
      });

      let catalogBodies = 0;
      let executorBodies = 0;
      const catalog = new KernelToolCatalog();
      catalog.replacePack([
        packEntry("write_file", {
          execute: async () => {
            catalogBodies += 1;
            return "catalog-write";
          },
        }),
        packEntry("shell", {
          execute: async () => {
            catalogBodies += 1;
            return "catalog-shell";
          },
        }),
        packEntry("ping", {
          class: "read",
          source: { kind: "pack", pluginName: "eval-pack" },
          execute: async () => {
            catalogBodies += 1;
            return "catalog-ping";
          },
        }),
      ]);

      async function execute(job: ToolCallJob | ProgrammaticJob): Promise<void> {
        if (!(job instanceof SystemToolJob) || job.completed || job.cancelled) return;
        const ok = runInAction(() => {
          if (job.humanApprove === false) {
            applyDenyReceipt(job);
            job.orchestrationResult = false;
            job.markComplete();
            return false;
          }
          job.orchestrationResult = true;
          job.markStarted();
          return true;
        });
        if (!ok) return;
        executorBodies += 1;
        runInAction(() => {
          job.receiptJson = JSON.stringify({ ok: true, value: `${job.name}:ok` });
          job.markComplete();
        });
      }

      function attach(bag: ProgrammaticJob): void {
        const turn = new SessionTurn({
          turnTail: new SessionSystemPrompt(),
          prompt: prompt.user`scheme actor`,
          queue: [bag],
        });
        turn.pushChild(bag);
        session.root.head = turn;
      }

      function hostOf(): SchemeReplHost {
        return {
          catalog,
          root: "/tmp/scheme-actor",
          extraCapabilities: [machineRuntimeSchemeCapability],
          doors: new DoorSession(),
          admit: (call) =>
            new SystemToolJob({
              name: call.function.name,
              toolCallId: call.id,
              argsJson: call.function.arguments,
              humanApprove: call.function.name === "write_file" ? false : true,
            }),
          execute,
        };
      }

      const ac = new AbortController();
      ac.abort(new DOMException("This operation was aborted", "AbortError"));
      const aborted = new ProgrammaticJob({
        toolCallId: "r-abort",
        argsJson: JSON.stringify({ description: "test", expr: "(+ 1 2)" }),
      });
      await interpretSchemeRepl(aborted, { ...hostOf(), signal: ac.signal });

      const hanging = new SystemToolJob({
        name: "shell",
        toolCallId: "hang",
        argsJson: JSON.stringify({ command: "sleep 5" }),
      });
      const timed = new ProgrammaticJob({
        toolCallId: "r-timeout",
        argsJson: JSON.stringify({ description: "test", expr: '(shell "sleep 5")', timeoutMs: 40 }),
      });
      // The 40ms eval timer is a wall-clock deadline: on a slow box it fires before the shell call is
      // even admitted, so the inner job is never cancelled. Take that one timer's callback and fire it
      // ourselves once the hanging call is admitted; the real timer is pushed out so it cannot race.
      let fireTimeout: (() => void) | undefined;
      const realSetTimeout = globalThis.setTimeout;
      const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        fn: (...a: unknown[]) => void,
        ms?: number,
        ...rest: unknown[]
      ) => {
        if (ms === 40 && fireTimeout === undefined) {
          fireTimeout = () => fn();
          return realSetTimeout(() => undefined, 600_000);
        }
        return realSetTimeout(fn, ms, ...rest);
      }) as typeof setTimeout);
      try {
        await interpretSchemeRepl(timed, {
          catalog,
          root: "/tmp/scheme-actor",
          extraCapabilities: [machineRuntimeSchemeCapability],
          doors: new DoorSession(),
          admit: () => {
            setImmediate(() => fireTimeout?.());
            return hanging;
          },
        });
      } finally {
        timerSpy.mockRestore();
      }

      const watch = new ProgrammaticJob({
        toolName: SCHEME_WATCH_TOOL_NAME,
        toolCallId: "r-watch",
        argsJson: JSON.stringify({
          description: "test",
          expr: '(self/notify "tick") (meta-reactivity/done-condition #t "done")',
          period: "1 minutes",
        }),
      });
      await interpretSchemeRepl(watch, hostOf());

      const denied = new ProgrammaticJob({
        toolCallId: "r-deny",
        argsJson: JSON.stringify({ description: "test", expr: '(write_file "x" "y")' }),
      });
      attach(denied);
      await interpretSchemeRepl(denied, hostOf());

      const allowed = new ProgrammaticJob({
        toolCallId: "r-allow",
        argsJson: JSON.stringify({ description: "test", expr: "(ping)" }),
      });
      attach(allowed);
      await interpretSchemeRepl(allowed, hostOf());

      expect({
        abort: outcomeOf(aborted),
        timeout: {
          bag: outcomeOf(timed),
          inner: hanging.receiptJson,
          cancelled: hanging.cancelled,
          orchestrated: hanging.orchestrated,
        },
        watch: {
          outcome: outcomeOf(watch),
          notes: watch.notifications.map((note) => note.message),
        },
        denied: {
          outcome: outcomeOf(denied),
          inner: denied.toolCalls[0]?.receiptJson,
          humanApprove: denied.toolCalls[0]?.humanApprove,
          orchestrated: denied.toolCalls[0]?.orchestrationResult,
          completed: denied.toolCalls[0]?.completed,
        },
        allowed: {
          outcome: outcomeOf(allowed),
          inner: allowed.toolCalls[0]?.receiptJson,
          orchestrated: allowed.toolCalls[0]?.orchestrationResult,
        },
        bodies: { catalog: catalogBodies, executor: executorBodies },
      }).toEqual({
        abort: { ok: false, text: "Error: Scheme REPL call cancelled" },
        timeout: {
          bag: { ok: false, text: expect.stringMatching(/timed out after 40ms/) },
          inner: JSON.stringify({ ok: false, text: "evaluation timed out after 40ms" }),
          cancelled: true,
          orchestrated: false,
        },
        watch: {
          outcome: { ok: true, value: ["done"] },
          notes: ["tick"],
        },
        denied: {
          outcome: { ok: false, text: expect.stringMatching(new RegExp(USER_REFUSED)) },
          inner: JSON.stringify({ ok: false, text: USER_REFUSED, refusalReason: USER_REFUSED }),
          humanApprove: false,
          orchestrated: false,
          completed: true,
        },
        allowed: {
          outcome: { ok: true, value: ["ping:ok"] },
          inner: JSON.stringify({ ok: true, value: "ping:ok" }),
          orchestrated: true,
        },
        bodies: { catalog: 0, executor: 1 },
      });
    },
    TIMEOUT,
  );

  it("a failed tool names its arguments and keeps earlier statements", async () => {
    const session = SessionDocument.create("scheme-fail", "/tmp/scheme-fail");
    onTestFinished(() => {
      session.destroy();
    });
    const catalog = new KernelToolCatalog();
    catalog.replacePack([
      packEntry("ping", { class: "read", source: { kind: "pack", pluginName: "eval-pack" } }),
      packEntry("shell"),
    ]);
    const bag = new ProgrammaticJob({
      toolCallId: "r-shell-fail",
      argsJson: JSON.stringify({
        description: "test",
        expr: '(+ 1 2)\n(ping)\n(list (ping) (shell "vitest"))',
      }),
    });
    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`scheme fail`,
      queue: [bag],
    });
    turn.pushChild(bag);
    session.root.head = turn;
    await interpretSchemeRepl(bag, {
      catalog,
      root: "/tmp/scheme-fail",
      extraCapabilities: [machineRuntimeSchemeCapability],
      doors: new DoorSession(),
      admit: (call) =>
        new SystemToolJob({
          name: call.function.name,
          toolCallId: call.id,
          argsJson: call.function.arguments,
          humanApprove: true,
        }),
      execute: (job) => {
        if (!(job instanceof SystemToolJob)) return;
        runInAction(() => {
          job.orchestrationResult = true;
          job.markStarted();
          job.receiptJson =
            job.name === "shell"
              ? JSON.stringify({
                  ok: false,
                  value: { exitCode: 1, stdout: "No test files found", stderr: "" },
                })
              : JSON.stringify({ ok: true, value: "pong" });
          job.markComplete();
        });
      },
    });
    expect(outcomeOf(bag).text ?? "").toBe(
      [
        "3",
        "pong",
        "pong",
        [
          'Error: shell {:command vitest} failed: {:exitCode 1 :stdout "No test files found" :stderr ""}',
          'raw {:exitCode 1 :stdout "No test files found" :stderr ""}',
        ].join("\n"),
      ].join("\n\n"),
    );
  });

  it("records update_metadata and context_need on declaredFacts without admitting inner ToolCallJobs", async () => {
    const catalog = new KernelToolCatalog();
    catalog.replacePack([
      packEntry("update_metadata", { class: "meta", isSideChannel: true }),
      packEntry("context_need", { class: "meta", isSideChannel: true }),
    ]);
    const admit = vi.fn(() => {
      throw new Error("declarative round tools must not call host.admit");
    });
    const bag = new ProgrammaticJob({
      toolCallId: "r-declared",
      argsJson: JSON.stringify({
        description: "declare",
        expr: [
          '(update_metadata "  Ship Step 1  " "  declarative  ")',
          '(update_metadata "   ")',
          '(context_need :min_remaining_tokens 2048 :focus "  keep  ")',
          "(context_need)",
        ].join("\n"),
      }),
    });
    await interpretSchemeRepl(bag, {
      catalog,
      root: "/tmp/scheme-declared",
      doors: new DoorSession(),
      admit,
    });
    expect(admit).not.toHaveBeenCalled();
    expect(bag.toolCalls).toHaveLength(0);
    expect(outcomeOf(bag).ok).toBe(true);
    expect(bag.declaredFacts).toEqual([
      { type: "metadata-updated", title: "Ship Step 1", description: "declarative" },
      { type: "context-need", need: { min_remaining_tokens: 2048, focus: "keep" } },
    ]);
  });
});
