/**
 * One Arrival evaluation of a ProgrammaticJob. Inner tools parent onto
 * `job.children`. Wait is Arrival's trampoline. Not catalog execute.
 */
import {
  disposeRunContext,
  execState,
  type LexicalScope,
  type RunContext,
  type SchemeValue,
} from "@here.build/arrival";
import { createDisplaySink } from "@here.build/arrival/host-internals";
import { tokenize } from "@here.build/arrival/lsp-internals";
import { EvalTrace } from "@here.build/arrival/provenance";
import { AString, AVoid } from "@here.build/arrival/reflect-internals";
import { toSExprString } from "@here.build/arrival-serializer";
import {
  AgentCallJob,
  armCrossings,
  BotCallJob,
  crossingEpoch,
  markReplaying,
  CallJob,
  type ApprovableJob,
  cancelOutcomeText,
  isAbortError,
  isTimeoutAbortReason,
  MCPToolJob,
  ProgrammaticJob,
  cancelUnstarted,
  rememberJobResult,
  RESULT_NOTE_CHARS,
  SCHEME_REPL_NAMING,
  SCHEME_REPL_TOOL_NAME,
  ToolCallJob,
} from "@inhuman.tools/harness-model";
import type { ArgsFailureTracker, FutilityTracker } from "@inhuman.tools/substrate";
import { stripTopLevelDisplaySource } from "@inhuman.tools/substrate/display";
import { implicatedTool, importDoor, isToolMisuseError, unboundInExprDoor } from "@inhuman.tools/substrate/doors";
import { orderedFields, type ToolJsonSchema } from "@inhuman.tools/substrate/tool-schema";
import { type TopLevelSplice } from "@inhuman.tools/substrate/unwrap-begin";
import { action, runInAction } from "mobx";

import { harnessEmission, type ProgramEmission } from "./emission.js";
import { failureCodeOf } from "./failure.js";
import { filePathOf } from "./file-path.js";
import type { ProgramHost, ProgramRuntime } from "./host.js";
import { SCHEME_REPL_DISPLAY_NOTE, SCHEME_REPL_UNWRAP_NOTES } from "./notes.js";
import {
  extractPureDefine,
  persistentBindingCount,
  readPersistentEntries,
  writePersistentBinding,
  type PersistentBindingsLike,
} from "./session-memory.js";
import { structuredJson } from "./source.js";

const rejectInner = action((leaf: ApprovableJob, reason?: unknown): void => {
  cancelUnstarted(leaf, reason);
  if (leaf instanceof CallJob) return;
});

const UNBOUND_VARIABLE = /Unbound variable [`']?([^`'\s]+)/;

export type FailResult = { readonly ok: false; readonly text: string; readonly code?: string };
export type FilePrint = {
  readonly text: string;
  readonly face: { readonly kind: "file"; readonly path: string };
};
export type PrintedValue = string | FilePrint;
export type ValueResult = {
  readonly ok: boolean;
  readonly value: PrintedValue[];
  readonly json?: unknown;
  readonly jsonError?: string;
};
export type CallResult = FailResult | ValueResult;

export type EvalOutcome =
  | {
      readonly kind: "ok";
      readonly values: PrintedValue[];
      readonly json?: unknown;
      readonly jsonError?: string;
    }
  | { readonly kind: "fail"; readonly values: PrintedValue[]; readonly code?: string }
  | { readonly kind: "halt"; readonly result: FailResult }
  | { readonly kind: "park" };

export type SharedEval = {
  scope?: LexicalScope;
  runCtx?: RunContext;
  readonly signal: AbortSignal;
  emission?: ProgramEmission;
};

export type WarmEval = {
  scope?: LexicalScope;
  runCtx?: RunContext;
};

export type PreparedForm = {
  readonly code: string | SchemeValue;
  readonly unwrappedTopLevel: boolean;
};

export async function prepareForms(forms: readonly string[]): Promise<readonly PreparedForm[]> {
  return Promise.all(forms.map((raw) => stripTopLevelDisplaySource(raw)));
}

export type EvaluateOpts = {
  readonly timeoutMs: number | undefined;
  readonly maxInternalCalls: number | undefined;
  /** The host's trace for this run. Absent: a period tick mints its own, a one-shot goes untraced. */
  readonly trace?: EvalTrace;
  /** Optional session-scoped pure `(define ...)` bindings preloaded before evaluation and updated on success. */
  readonly persistentBindings?: PersistentBindingsLike;
  /** Optional session-scoped futility tracker for repeated non-progress calls/errors. */
  readonly futility?: FutilityTracker;
  /** Optional session-scoped failure escalation tracker for repeated Scheme/tool errors. */
  readonly argsFailures?: ArgsFailureTracker;
  /** Optional pre-stripped forms hoisted outside repeated tick loops. */
  readonly preparedForms?: readonly PreparedForm[];
} & (
  | { readonly kind: "once" }
  | { readonly kind: "period"; readonly tick: { readonly origin: number }; readonly warm?: WarmEval }
  | { readonly kind: "source-load"; readonly shared: SharedEval }
  | { readonly kind: "source-body"; readonly shared: SharedEval }
);

function isBareCancelReason(reason: unknown): boolean {
  if (reason == null || reason === "cancel" || reason === "cancelled") return true;
  if (isAbortError(reason) && !isTimeoutAbortReason(reason)) return true;
  return reason instanceof Error && /^cancelled$/i.test(reason.message.trim());
}

export function errorText(error: unknown): string {
  if (isBareCancelReason(error)) return "Error: Scheme REPL call cancelled";
  if (isTimeoutAbortReason(error)) {
    const text = cancelOutcomeText(error);
    return text.startsWith("Error:") ? text : `Error: ${text}`;
  }
  const raw = error instanceof Error ? error.message : String(error);
  return raw.startsWith("Error:") ? raw : `Error: ${raw}`;
}

export function fail(text: string, code?: string): FailResult {
  return code != null && code !== "" ? { ok: false, text, code } : { ok: false, text };
}

/** Strings stay raw (display); path-stamped file strings keep a TUI face. */
export function observationText(value: SchemeValue): PrintedValue {
  if (typeof value === "string") return value;
  if (value instanceof AString) {
    const text = value.valueOf();
    const path = filePathOf(value);
    if (path !== undefined && path !== "") return { text, face: { kind: "file", path } };
    return text;
  }
  return toSExprString(value);
}

export function displayPrinted(value: PrintedValue): string {
  return typeof value === "string" ? value : value.text;
}

function isParkAbort(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason === "park";
}

function timedOutText(timeoutMs: number | undefined): string {
  return timeoutMs == null ? "Error: evaluation timed out" : `Error: evaluation timed out after ${timeoutMs}ms`;
}

function haltResult(signal: AbortSignal, timeoutMs: number | undefined, error?: unknown): FailResult | undefined {
  if (isParkAbort(signal)) return undefined;
  if (signal.aborted) {
    const text = cancelOutcomeText(signal.reason);
    if (text === "timed out") return fail(timedOutText(timeoutMs));
    return fail(text === "cancelled" ? "Error: Scheme REPL call cancelled" : `Error: ${text}`);
  }
  if (error instanceof Error && /execution budget exceeded/.test(error.message)) {
    return fail(timedOutText(timeoutMs));
  }
  return undefined;
}

function resultNoteText(result: CallResult): string {
  if ("text" in result) return result.text;
  return result.value.map((item) => (typeof item === "string" ? item : item.text)).join(" ");
}

export function sealChunk(chunk: ProgrammaticJob, result: CallResult): void {
  if (chunk.completed) return;
  rememberJobResult(chunk, resultNoteText(result), RESULT_NOTE_CHARS);
  chunk.outcomeSnap = result;
  chunk.markComplete();
}

export function canApplyProgramResults(host: ProgramHost): boolean {
  return host.canApplyResults?.() !== false;
}

const TIMEOUT_PREVIEW_CHARS = 1200;

function safeJobRef(job: ToolCallJob): string | undefined {
  try {
    const id = job.uuid;
    return id.length >= 8 ? `job:${id.slice(0, 8)}` : undefined;
  } catch {
    return undefined;
  }
}

function boundedPreview(value: unknown): string {
  const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return raw.length <= TIMEOUT_PREVIEW_CHARS
    ? raw
    : `${raw.slice(0, TIMEOUT_PREVIEW_CHARS)}…(+${raw.length - TIMEOUT_PREVIEW_CHARS} chars)`;
}

function formatTimeoutResult(base: FailResult, chunk: ProgrammaticJob): FailResult {
  const calls = chunk.toolCalls;
  if (calls.length === 0) return base;
  const lines = calls.map((inner) => {
    const ref = safeJobRef(inner);
    const label = `[${ref ?? (inner.toolCallId || inner.name)}] ${inner.name}`;
    if (inner instanceof CallJob) {
      const spec = inner.argString("spec").trim() || (inner instanceof BotCallJob ? inner.botName.trim() : "");
      const meta: string[] = [];
      if (spec !== "") meta.push(`spec=${spec}`);
      if (inner.workerSessionId !== "") meta.push(`workerSessionId=${inner.workerSessionId}`);
      if (inner.toolCallId !== "") meta.push(`job_id=${inner.toolCallId}`);
      if (inner instanceof AgentCallJob) meta.push(`description=${JSON.stringify(inner.description)}`);
      const metaText = meta.length > 0 ? ` (${meta.join(", ")})` : "";
      if (inner.completed) {
        const snap = inner.outcomeSnap;
        if (snap?.ok === true) {
          const recall = ref != null ? ` (full result: context_recall ${JSON.stringify({ ref })})` : "";
          return `- ${label}${metaText}: status=completed${recall} — result: ${boundedPreview(inner.observationPayload())}`;
        }
        return `- ${label}${metaText}: status=failed — ${snap?.text ?? "failed"}`;
      }
      const handle = inner.workerSessionId || (ref ?? inner.toolCallId);
      const recallAgent =
        inner.workerSessionId !== ""
          ? ` or context_recall ${JSON.stringify({ ref: `agent:${inner.workerSessionId}` })}`
          : "";
      const stopHint =
        inner.toolCallId !== "" ? `, or stop with (job_stop :job_id ${JSON.stringify(inner.toolCallId)})` : "";
      return `- ${label}${metaText}: status=running_in_background — inspect log with (agent/log ${JSON.stringify(handle)})${recallAgent}, await or continue with (agent/continue ${JSON.stringify(handle)})${stopHint}`;
    }
    if (inner.completed) {
      const state = inner.outcomeSnap?.ok === false ? "failed" : "completed";
      const recall = ref != null && !inner.regenerateable ? ` (recall ${ref})` : "";
      return `- ${label}: status=${state}${recall}`;
    }
    return `- ${label}: status=cancelled`;
  });
  return fail(`${base.text}\nInner calls at timeout:\n${lines.join("\n")}`, base.code);
}

export function cancelLiveInvocations(job: ProgrammaticJob, host: ProgramHost, reason?: unknown): void {
  if (!canApplyProgramResults(host)) return;
  const timedOut = isTimeoutAbortReason(reason);
  for (const inner of job.children) {
    if (!(inner instanceof ToolCallJob)) continue;
    if (inner.completed || inner.cancelled) continue;
    if (inner instanceof MCPToolJob && inner.dispatched) continue; // on-wire mutation — do not cancel a dispatched call

    // Timeout ends the parent wrapper wait, not live subagents: promote started Calls to background.
    if (timedOut && inner instanceof CallJob && (inner.orchestrated || inner.workerSessionId !== "")) {
      runInAction(() => {
        inner.background = true;
        inner.walkBoundary = true;
      });
      continue;
    }

    if (inner.orchestrated) {
      host.abort?.(inner, reason);
      inner.cancelled = true;
      continue;
    }
    rejectInner(inner, reason);
  }
}

export function hostAbortReason(host: ProgramHost): unknown {
  return host.signal?.aborted === true ? host.signal.reason : undefined;
}

export function parked(host: ProgramHost): boolean {
  return host.signal != null && isParkAbort(host.signal);
}

export function cancelled(host: ProgramHost): boolean {
  return host.signal != null && host.signal.aborted && !isParkAbort(host.signal);
}

export async function waitPeriod(ms: number, signal?: AbortSignal): Promise<"elapsed" | "park" | "abort"> {
  if (signal == null) {
    await new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
    return "elapsed";
  }
  const live = signal;
  if (live.aborted) return isParkAbort(live) ? "park" : "abort";
  return await new Promise((resolve) => {
    const timer = setTimeout(() => finish("elapsed"), ms);
    const onAbort = (): void => finish(isParkAbort(live) ? "park" : "abort");
    function finish(result: "elapsed" | "park" | "abort"): void {
      clearTimeout(timer);
      live.removeEventListener("abort", onAbort);
      resolve(result);
    }
    live.addEventListener("abort", onAbort, { once: true });
  });
}

export function createEvaluationTimeout(
  hostSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const controller = new AbortController();
  const timer =
    timeoutMs == null
      ? undefined
      : setTimeout(() => controller.abort(new Error(`evaluation timed out after ${timeoutMs}ms`)), timeoutMs);
  const signal =
    timeoutMs == null
      ? (hostSignal ?? controller.signal)
      : hostSignal == null
        ? controller.signal
        : AbortSignal.any([hostSignal, controller.signal]);
  return { signal, dispose: () => clearTimeout(timer) };
}

function handleEvaluationStop(
  chunk: ProgrammaticJob,
  host: ProgramHost,
  signal: AbortSignal,
  timeoutMs: number | undefined,
  error: unknown,
): Extract<EvalOutcome, { kind: "park" | "halt" }> | undefined {
  if (!canApplyProgramResults(host) || parked(host) || isParkAbort(signal)) return { kind: "park" };
  if (cancelled(host)) {
    const reason = hostAbortReason(host);
    cancelLiveInvocations(chunk, host, reason);
    const result = fail(reason == null ? "Error: Scheme REPL call cancelled" : errorText(reason));
    return { kind: "halt", result: isTimeoutAbortReason(reason) ? formatTimeoutResult(result, chunk) : result };
  }
  const halt = haltResult(signal, timeoutMs, error);
  if (halt) {
    const timedOut = isTimeoutAbortReason(signal.reason) || /timed out/.test(halt.text);
    const stopReason = signal.aborted ? signal.reason : timedOut ? new Error(halt.text) : undefined;
    cancelLiveInvocations(chunk, host, stopReason);
    return { kind: "halt", result: timedOut ? formatTimeoutResult(halt, chunk) : halt };
  }
  return undefined;
}

/** One run under the host's trace, if it keeps one. */
export function observed<T>(host: ProgramHost, run: (trace: EvalTrace | undefined) => Promise<T>): Promise<T> {
  return host.observe === undefined ? run(undefined) : host.observe(run);
}

export async function evaluateForms(
  chunk: ProgrammaticJob,
  host: ProgramHost,
  forms: readonly string[],
  opts: EvaluateOpts,
  runtime: ProgramRuntime,
): Promise<EvalOutcome> {
  if (!canApplyProgramResults(host)) return { kind: "park" };
  const { timeoutMs, maxInternalCalls } = opts;
  const tick = opts.kind === "period" ? opts.tick : undefined;
  const warm = opts.kind === "period" ? opts.warm : undefined;
  const shared = opts.kind === "source-load" || opts.kind === "source-body" ? opts.shared : undefined;
  const loadSource = opts.kind === "source-load";
  const collectPrintedValues = !loadSource;
  const persistentBindings = opts.persistentBindings ?? host.persistentBindings;
  const futility = opts.futility ?? host.futility;
  const argsFailures = opts.argsFailures ?? host.argsFailures;
  const trackSessionState = !loadSource && host.replayOnly !== true;
  const tools = host.tools();
  const capabilities = runtime.capabilities;
  const config = runtime.config;
  const stopOnFormError = tick != null || loadSource;
  // Per tick, not per watch: remint so numeric provenance ids are path-stable across periods.
  const trace = opts.trace ?? (tick == null ? undefined : new EvalTrace());
  let timeout: { readonly signal: AbortSignal; readonly dispose: () => void } | undefined;
  let signal: AbortSignal | undefined = shared?.signal;
  let ownedRunCtx: RunContext | undefined;

  if (futility !== undefined && trackSessionState) {
    futility.beginCall();
  }

  try {
    // Rooting the prelude is not the program. A short eval limit must not fire during that setup.
    let scope = shared?.scope ?? warm?.scope;
    if (scope === undefined) {
      const setupSignal = shared?.signal ?? host.signal;
      const rooted = await execState("", {
        capabilities,
        config,
        ...(setupSignal != null ? { signal: setupSignal } : {}),
      });
      if (shared !== undefined) {
        shared.scope = rooted.scope;
        shared.runCtx = rooted.runCtx;
      } else if (warm !== undefined) {
        warm.scope = rooted.scope;
        warm.runCtx = rooted.runCtx;
      } else {
        ownedRunCtx = rooted.runCtx;
      }
      if (!canApplyProgramResults(host)) return { kind: "park" };
      scope = rooted.scope;
      if (persistentBindings !== undefined && tick == null && persistentBindingCount(persistentBindings) > 0) {
        for (const [, source] of readPersistentEntries(persistentBindings)) {
          try {
            await execState(source, {
              capabilities,
              config,
              scope,
              ...(setupSignal != null ? { signal: setupSignal } : {}),
            });
          } catch {
            /* best-effort preload: ignore stale/incompatible prior binding */
          }
          if (!canApplyProgramResults(host)) return { kind: "park" };
        }
      }
    }
    if (shared == null) {
      timeout = createEvaluationTimeout(host.signal, timeoutMs);
      signal = timeout.signal;
    }
    const origin = tick?.origin ?? 0;
    runtime.beginTick({ signal: signal ?? new AbortController().signal, origin, maxInternalCalls });
    let emission = shared?.emission;
    if (emission === undefined) {
      emission = harnessEmission();
      if (shared !== undefined) shared.emission = emission;
    }
    const epoch = crossingEpoch(chunk, origin);
    armCrossings(emission, origin, epoch, opts.kind !== "source-body");
    if (host.replayOnly === true) markReplaying(emission);
    const started = Date.now();
    const values: PrintedValue[] = [];
    const displaySink = createDisplaySink();
    const failedDefines = new Set<string>();
    let lastRaw: SchemeValue | undefined;
    let failures = 0;
    let failureCode: string | undefined;
    for (let idx = 0; idx < forms.length; idx += 1) {
      const raw = forms[idx]!;
      runtime.clearFailure();
      const remainingMs = timeoutMs == null ? undefined : timeoutMs - (Date.now() - started);
      try {
        const prepared = opts.preparedForms?.[idx] ?? (await stripTopLevelDisplaySource(raw));
        const state = await execState(prepared.code, {
          capabilities,
          config,
          scope,
          signal,
          display: displaySink,
          emission,
          ...(remainingMs == null ? {} : { budgetMs: remainingMs }),
          ...(trace == null ? {} : { tap: trace }),
        });
        if (!canApplyProgramResults(host)) return { kind: "park" };
        if (persistentBindings !== undefined && tick == null && trackSessionState) {
          const pure = extractPureDefine(raw);
          if (pure !== undefined) writePersistentBinding(persistentBindings, pure.name, pure.source);
        }
        if (argsFailures !== undefined && trackSessionState) {
          const head = headSymbolOf(raw);
          if (head !== undefined) argsFailures.recordSuccess(head);
          for (const toolName of tools.keys()) {
            if (raw.includes(toolName)) argsFailures.recordSuccess(toolName);
          }
        }
        const wasTopLevelDisplay = tick == null && prepared.unwrappedTopLevel;
        for (const value of state.values) {
          if (value instanceof AVoid) continue;
          lastRaw = value;
          if (!collectPrintedValues) continue;
          const printed = observationText(value);
          values.push(wasTopLevelDisplay ? withDisplayNote(printed) : printed);
        }
        for (const rec of displaySink.drain()) {
          values.push(`#| ${rec.src}:  ${toSExprString(rec.value)} |#`);
        }
      } catch (error) {
        const stopped = signal == null ? undefined : handleEvaluationStop(chunk, host, signal, timeoutMs, error);
        if (stopped != null) return stopped;
        const defined = definedNameOf(raw);
        if (defined !== undefined) failedDefines.add(defined);
        const rawErr = errorText(error).replace(/^Error:\s*/, "");
        // A failed define leaves its binding missing. Later references to THAT binding are a cascade,
        // not an independent fault — report the skip explicitly rather than silently dropping the form,
        // and never suppress unrelated unbound-variable bugs.
        const attempted = UNBOUND_VARIABLE.exec(rawErr)?.[1];
        if (attempted != null && failedDefines.has(attempted)) {
          values.push(`Skipped: '${attempted}' was not bound because an earlier (define ${attempted} …) failed.`);
          if (stopOnFormError) {
            const remaining = forms.length - idx - 1;
            if (remaining > 0) {
              values.push(
                `Stopped after error in form ${idx + 1}/${forms.length}; ${remaining} remaining form(s) were not evaluated.`,
              );
            }
            break;
          }
          continue;
        }
        let text = rawErr.startsWith("Error:") ? rawErr : `Error: ${rawErr}`;
        if (attempted != null) {
          const door =
            unboundInExprDoor(
              attempted,
              [...tools.keys()],
              tools,
              SCHEME_REPL_NAMING,
              new Map([...tools].map(([name, tool]) => [name, tool.schema])),
            ) ?? importDoor(attempted);
          if (door !== undefined) text = `${text}${host.doors.enrichInline(door, attempted)}`;
        }
        if (trackSessionState && (argsFailures !== undefined || futility !== undefined)) {
          const target = implicatedTool(raw, rawErr, tools.keys(), tools) ?? headSymbolOf(raw) ?? SCHEME_REPL_TOOL_NAME;
          if (argsFailures !== undefined) {
            const level = argsFailures.recordFailure(target, undefined);
            const teaching = formatEscalationTeaching(
              target,
              level,
              tools.has(target) && isToolMisuseError(rawErr),
              tools.get(target)?.schema,
            );
            if (teaching !== undefined) {
              text = `${text}${host.doors.appendArgsTeaching(target, "⊥", level, teaching)}`;
            }
          }
          if (futility !== undefined) {
            futility.record(target, { expr: raw.trim() }, rawErr);
          }
        }
        values.push(text);
        failures += 1;
        failureCode ??= failureCodeOf(error) ?? runtime.failureCode();
        if (stopOnFormError) {
          const remaining = forms.length - idx - 1;
          if (remaining > 0) {
            values.push(
              `Stopped after error in form ${idx + 1}/${forms.length}; ${remaining} remaining form(s) were not evaluated.`,
            );
          }
          break;
        }
      }
    }
    if (futility !== undefined && trackSessionState) {
      for (const { tool, door } of futility.drainPending()) {
        values.push(host.doors.renderNote(door, tool));
      }
    }
    if (failures > 0) return { kind: "fail", values, code: failureCode };
    if (lastRaw === undefined || host.evalProgram !== true) return { kind: "ok", values };
    return { kind: "ok", values, ...structuredJson(lastRaw) };
  } catch (error) {
    const stopped = signal == null ? undefined : handleEvaluationStop(chunk, host, signal, timeoutMs, error);
    if (stopped != null) return stopped;
    return { kind: "fail", values: [errorText(error)] };
  } finally {
    timeout?.dispose();
    if (ownedRunCtx !== undefined) {
      try {
        await disposeRunContext(ownedRunCtx);
      } catch {
        /* best-effort cleanup of Wasm session */
      }
    }
    try {
      if (opts.trace === undefined) trace?.clear();
    } catch {
      /* mid-eval abort — next tick remints */
    }
  }
}

function isSkippableToken(tok: string): boolean {
  return /^\s+$/.test(tok) || tok.startsWith(";") || tok.startsWith("#|");
}

function definedNameOf(form: string): string | undefined {
  const tokens = tokenize(form, true);
  let i = 0;
  const next = (): string | undefined => {
    while (i < tokens.length) {
      const tok = tokens[i++]!.token;
      if (!isSkippableToken(tok)) return tok;
    }
    return undefined;
  };
  if (next() !== "(") return undefined;
  if (next() !== "define") return undefined;
  const target = next();
  if (target === undefined) return undefined;
  if (target === "(") {
    const fnName = next();
    if (fnName === undefined || fnName === "(" || fnName === ")" || fnName === "[" || fnName === "]") return undefined;
    return fnName;
  }
  if (target === ")" || target === "[" || target === "]" || target.startsWith('"')) return undefined;
  return target;
}

function headSymbolOf(form: string): string | undefined {
  const tokens = tokenize(form, true);
  let i = 0;
  const next = (): string | undefined => {
    while (i < tokens.length) {
      const tok = tokens[i++]!.token;
      if (!isSkippableToken(tok)) return tok;
    }
    return undefined;
  };
  if (next() !== "(") return undefined;
  const head = next();
  if (head === undefined || head === "(" || head === ")" || head === "[" || head === "]" || head.startsWith('"')) {
    return undefined;
  }
  return head;
}

function schemaSummary(schema: ToolJsonSchema | undefined): string | undefined {
  if (schema?.properties == null) return undefined;
  const fields = orderedFields(schema);
  if (fields.length === 0) return undefined;
  const listed = fields
    .slice(0, 12)
    .map(({ name, optional }) => `:${name}${optional ? "?" : ""}`)
    .join(", ");
  const suffix = fields.length > 12 ? `, … (+${fields.length - 12} more)` : "";
  return `Expected parameters: ${listed}${suffix}.`;
}

function formatEscalationTeaching(
  target: string,
  level: 1 | 2 | 3,
  misuse: boolean,
  schema: ToolJsonSchema | undefined,
): string | undefined {
  if (level === 1 && !misuse) return undefined;
  const params = schemaSummary(schema);
  if (level === 1) {
    return params !== undefined
      ? `\n  ${params}`
      : `\n  Check the argument names and types for '${target}' before retrying.`;
  }
  if (level === 2) {
    const detail = params !== undefined ? ` ${params}` : "";
    return `\n  Repeated error (#2) on '${target}'.${detail} Adjust the call shape or arguments rather than repeating the same form.`;
  }
  const detail = params !== undefined ? ` ${params}` : "";
  return `\n  Repeated error (#3+, escalated) on '${target}'.${detail} Stop retrying the same failing pattern — inspect the error and change your approach materially.`;
}

function withDisplayNote(value: PrintedValue): PrintedValue {
  if (typeof value === "string") return `${SCHEME_REPL_DISPLAY_NOTE}\n${value}`;
  return { ...value, text: `${SCHEME_REPL_DISPLAY_NOTE}\n${value.text}` };
}

export function printedValues(values: readonly PrintedValue[], kinds: readonly TopLevelSplice[]): PrintedValue[] {
  return [...kinds.map((kind) => SCHEME_REPL_UNWRAP_NOTES[kind]), ...values];
}

export async function guardProgram(
  chunk: ProgrammaticJob,
  host: ProgramHost,
  body: () => Promise<void>,
): Promise<void> {
  if (!canApplyProgramResults(host)) return;
  try {
    await body();
  } catch (error) {
    if (canApplyProgramResults(host) && !chunk.completed && !parked(host) && !cancelled(host)) {
      cancelLiveInvocations(chunk, host, error);
      const base = fail(errorText(error));
      sealChunk(chunk, isTimeoutAbortReason(error) ? formatTimeoutResult(base, chunk) : base);
    }
  } finally {
    if (canApplyProgramResults(host) && !chunk.completed && !parked(host)) {
      const reason = hostAbortReason(host);
      cancelLiveInvocations(chunk, host, reason);
      if (cancelled(host)) chunk.cancelled = true;
      const base = fail(reason == null ? "Error: Scheme REPL call cancelled" : errorText(reason));
      sealChunk(chunk, isTimeoutAbortReason(reason) ? formatTimeoutResult(base, chunk) : base);
    }
  }
}
