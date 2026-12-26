/**
 * scheme_watch. Same evaluation as a one-shot program, plus the period clock.
 * This tool roots meta-reactivity; the host still passes the vocabulary.
 */
import { disposeRunContext } from "@here.build/arrival";
import { metaReactivityCapability } from "@inhuman.tools/env-capability-meta-reactivity";
import { PERIOD_BREAKER_ERR, type ProgrammaticJob } from "@inhuman.tools/harness-model";
import { watchArgsSchema } from "@inhuman.tools/harness-model/schemas";
import {
  appendNotify,
  canApplyProgramResults,
  cancelLiveInvocations,
  cancelled,
  displayPrinted,
  evaluateForms,
  fail,
  guardProgram,
  hostAbortReason,
  moduleRootOf,
  observationText,
  observed,
  openProgram,
  parked,
  prepareForms,
  printedValues,
  programRuntimeOf,
  sealChunk,
  waitPeriod,
  type PreparedProgram,
  type ProgramHost,
  type WarmEval,
} from "@inhuman.tools/scheme-program/eval";

function formsMayObserveBaseline(forms: readonly string[]): boolean {
  return forms.some(
    (form) =>
      form.includes("meta-reactivity/added") ||
      form.includes("meta-reactivity/removed") ||
      form.includes("meta-reactivity/changed") ||
      form.includes("require"),
  );
}

async function disposeWarm(warm: WarmEval): Promise<void> {
  const runCtx = warm.runCtx;
  warm.scope = undefined;
  warm.runCtx = undefined;
  if (runCtx !== undefined) {
    try {
      await disposeRunContext(runCtx);
    } catch {
      /* best-effort cleanup of Wasm session */
    }
  }
}

export function watchHost(host: ProgramHost): ProgramHost {
  let cachedTools: ReturnType<ProgramHost["tools"]> | undefined;
  let cachedPrepared:
    | {
        readonly moduleRoot: string | undefined;
        readonly job: ProgrammaticJob;
        readonly prepared: PreparedProgram;
      }
    | undefined;
  return {
    identity: host.identity,
    signal: host.signal,
    canApplyResults: host.canApplyResults,
    doors: host.doors,
    root: host.root,
    abort: host.abort,
    notify: host.notify,
    evalProgram: host.evalProgram,
    moduleRoot: host.moduleRoot,
    observe: host.observe,
    replayOnly: host.replayOnly,
    persistentBindings: host.persistentBindings,
    futility: host.futility,
    argsFailures: host.argsFailures,
    tools() {
      cachedTools ??= host.tools();
      return cachedTools;
    },
    prepare(opts) {
      if (
        cachedPrepared !== undefined &&
        cachedPrepared.moduleRoot === opts.moduleRoot &&
        cachedPrepared.job === opts.job
      ) {
        return cachedPrepared.prepared;
      }
      const prepared = host.prepare(opts);
      const next: PreparedProgram = {
        capabilities: [...prepared.capabilities, metaReactivityCapability],
        config: prepared.config,
      };
      cachedPrepared = { moduleRoot: opts.moduleRoot, job: opts.job, prepared: next };
      return next;
    },
  };
}

export async function runWatch(chunk: ProgrammaticJob, host: ProgramHost): Promise<void> {
  const watching = watchHost(host);
  await guardProgram(chunk, watching, async () => {
    const parsed = watchArgsSchema.safeParse(chunk.args);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]?.message ?? "invalid arguments";
      sealChunk(chunk, fail(`Error: ${issue}`));
      return;
    }
    const opened = await openProgram(chunk, watching, parsed.data);
    if (opened == null || !canApplyProgramResults(watching)) return;
    if (opened.periodMs === undefined) {
      sealChunk(chunk, fail(`Error: ${PERIOD_BREAKER_ERR}`));
      return;
    }
    const periodMs = opened.periodMs;
    const root = moduleRootOf(undefined, watching.moduleRoot, watching.root);
    const runtime = programRuntimeOf(chunk, watching);
    runtime.arm({ watching: true, moduleRoot: root });
    const preparedForms = await prepareForms(opened.forms);
    const mayObserveBaseline = formsMayObserveBaseline(opened.forms);
    let lastBaselineJson = chunk.watchBaselineJson;
    if (lastBaselineJson !== "") {
      metaReactivityCapability.hydrate(chunk, lastBaselineJson);
    }
    const warm: WarmEval = {};
    try {
      while (!chunk.completed) {
        if (!canApplyProgramResults(watching)) return;
        if (parked(watching)) return;
        if (cancelled(watching)) {
          cancelLiveInvocations(chunk, watching, hostAbortReason(watching));
          return;
        }

        if (watching.replayOnly !== true && chunk.periodWaitUntilMs != null) {
          const left = chunk.periodWaitUntilMs - Date.now();
          if (left > 0) {
            const waited = await waitPeriod(left, watching.signal);
            if (!canApplyProgramResults(watching)) return;
            if (waited === "park") return;
            if (waited === "abort") {
              cancelLiveInvocations(chunk, watching, hostAbortReason(watching));
              return;
            }
          }
          chunk.periodWaitUntilMs = null;
        }

        const inners = chunk.toolCalls;
        if (inners.length <= chunk.periodChildAt) chunk.periodChildAt = inners.length;

        metaReactivityCapability.begin(chunk);
        const outcome = await observed(watching, (trace) =>
          evaluateForms(
            chunk,
            watching,
            opened.forms,
            {
              kind: "period",
              timeoutMs: opened.timeoutMs,
              maxInternalCalls: opened.maxInternalCalls,
              tick: { origin: chunk.periodChildAt },
              trace,
              // Reusing a warm RunContext across ticks advances its monotonic stamp counter
              // (`1`, `2`, `3`, ...), which breaks per-tick numeric provenance key stability
              // for meta-reactivity baselines when `keyOf` is omitted.
              ...(mayObserveBaseline ? {} : { warm }),
              preparedForms,
            },
            runtime,
          ),
        );
        if (!canApplyProgramResults(watching)) return;
        if (outcome.kind === "park") return;
        if (outcome.kind === "halt") {
          await disposeWarm(warm);
          if (cancelled(watching)) return;
          metaReactivityCapability.abandon(chunk);
          appendNotify(chunk, watching, `period tick failed: ${outcome.result.text}`);
          if (watching.replayOnly !== true) {
            chunk.periodChildAt = chunk.toolCalls.length;
            chunk.periodWaitUntilMs = Date.now() + periodMs;
          }
          continue;
        }
        if (outcome.kind === "fail") {
          await disposeWarm(warm);
          metaReactivityCapability.abandon(chunk);
          if (watching.replayOnly !== true) {
            appendNotify(chunk, watching, `period tick failed: ${outcome.values.map(displayPrinted).join("\n\n")}`);
            chunk.periodChildAt = chunk.toolCalls.length;
            chunk.periodWaitUntilMs = Date.now() + periodMs;
          }
          continue;
        }

        const sealed = metaReactivityCapability.commit(chunk);
        if (!sealed.doneChecked) {
          if (watching.replayOnly === true) return;
          sealChunk(chunk, fail(`Error: ${PERIOD_BREAKER_ERR}`));
          return;
        }
        if (watching.replayOnly !== true) {
          chunk.periodChildAt = chunk.toolCalls.length;
          if (mayObserveBaseline) {
            const nextBaselineJson = metaReactivityCapability.snapshot(chunk);
            if (nextBaselineJson !== lastBaselineJson) {
              chunk.watchBaselineJson = nextBaselineJson;
              lastBaselineJson = nextBaselineJson;
            }
          }
        }
        if (sealed.done) {
          if (watching.replayOnly === true) return;
          sealChunk(chunk, {
            ok: true,
            value: printedValues(
              sealed.result !== undefined ? [observationText(sealed.result)] : outcome.values,
              opened.kinds,
            ),
          });
          return;
        }
        if (watching.replayOnly !== true) chunk.periodWaitUntilMs = Date.now() + periodMs;
      }
    } finally {
      await disposeWarm(warm);
    }
  });
}
