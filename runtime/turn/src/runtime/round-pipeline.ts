/**
 * Linear admit-after-start promise-pipelined round runner.
 *
 * Replaces reactive `Orchestrator.registerExecutor` autoruns and persistent
 * `Job.after` DAG edges with one explicit in-memory {@link LaneScheduler}:
 *
 * 1. For each call `i`, register its {@link LaneClaim} on `LaneScheduler` and
 *    obtain `deps` (promises of earlier active overlapping claims).
 * 2. Launch `call_i`'s async pipeline immediately and advance to `call_{i+1}`
 *    without awaiting `call_i`'s body.
 * 3. Inside `call_i`, the host may start speculative read-only policy
 *    classification while `deps` settle, then strictly:
 *    - `await settleDeps(ctx.deps, signal)`
 *    - check lane tainting (`ctx.isTainted()`); if mutating and tainted, settle
 *      immediately as `lane_tainted` (no approval prompt, no intent, no body)
 *    - refresh `writeFileAdmitSnap` + canonical path check for file mutations
 *    - guard / human approval (serialized by `SequenceJob.approvalHead`)
 *    - persist durable pre-dispatch `intent`
 *    - execute body -> finish -> seal
 * 4. After launching every call in the batch, await all release handles
 *    (background jobs release once started/delivered).
 */
import {
  laneClaimOf,
  LaneScheduler,
  ProgrammaticJob,
  ToolCallJob,
  type LaneClaim,
  type LaneClaimFacts,
  type LaneToolEntry,
  type SessionRoot,
  type TaintedLane,
} from "@inhuman.tools/harness-model/session";

export type WorkExecutionContext = {
  /** Promises of earlier active overlapping claims that must settle before write-snap, intent, and body. */
  readonly deps: readonly Promise<void>[];
  /** Claim assigned to this call, or `null` when free (read-only shell, web, comms, side channel). */
  readonly claim: LaneClaim | null;
  /** Non-null if this claim is mutating and its lane has been tainted by an earlier failure or deny. */
  readonly isTainted: () => TaintedLane | null;
  /** Subscribe to tainting of this mutating claim's lane. Returns an unsubscribe callback. */
  readonly onTainted: (listener: (prior: TaintedLane) => void) => () => void;
  /** Mark this mutating claim's lane as tainted (reads are ignored; first failure wins). */
  readonly markTainted: (toolName: string) => void;
  /**
   * Release downstream dependents and `runRoundPipeline`'s await early (used when
   * a background job has started/delivered while its body continues running).
   */
  readonly onReleased: () => void;
};

export interface RoundPipelineHost {
  readonly session: SessionRoot;
  readonly entryClass: (wireName: string) => string | undefined;
  readonly entryOf?: (wireName: string) => LaneToolEntry | undefined;
  readonly remoteMcp?: (connectionKey: string) => boolean;
  readonly resolvePath?: (rawPath: string) => string | null;
  readonly work: (
    job: ToolCallJob | ProgrammaticJob,
    signal: AbortSignal,
    ctx?: WorkExecutionContext,
  ) => Promise<"settled" | "aborted">;
}

/** Await every predecessor promise, waking early with `"aborted"` if `signal` fires. */
export async function settleDeps(
  deps: readonly Promise<void>[],
  signal: AbortSignal,
): Promise<"settled" | "aborted"> {
  if (signal.aborted) return "aborted";
  if (deps.length === 0) return "settled";
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      Promise.allSettled(deps).then(() => (signal.aborted ? ("aborted" as const) : ("settled" as const))),
      aborted,
    ]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

function isMutatingFailure(job: ToolCallJob | ProgrammaticJob): boolean {
  if (job.cancelled) return false;
  if (job instanceof ToolCallJob && job.licenseDecision === false) return true;
  if (job.orchestrationResult === false) return true;
  const snap = job.outcomeSnap;
  return snap !== undefined && !snap.ok;
}

function jobLabel(job: ToolCallJob | ProgrammaticJob): string {
  return job instanceof ToolCallJob ? job.name : job.toolName;
}

/**
 * Admit-after-start promise-pipelined execution of one contiguous batch of
 * tool/program jobs. Does not touch `Job.after`.
 */
export async function runRoundPipeline(
  jobs: readonly (ToolCallJob | ProgrammaticJob)[],
  host: RoundPipelineHost,
  signal: AbortSignal,
): Promise<"settled" | "aborted"> {
  if (jobs.length === 0) return "settled";
  const scheduler = new LaneScheduler();
  const facts: LaneClaimFacts = {
    entryClass: host.entryClass,
    ...(host.entryOf === undefined ? {} : { entryOf: host.entryOf }),
    ...(host.remoteMcp === undefined ? {} : { remoteMcp: host.remoteMcp }),
    ...(host.session.path.trim() === "" ? {} : { root: host.session.path }),
    ...(host.resolvePath === undefined ? {} : { resolvePath: host.resolvePath }),
  };

  const handles: Promise<"settled" | "aborted">[] = [];
  for (const job of jobs) {
    if (signal.aborted) return "aborted";
    if (job.completed || job.cancelled) continue;
    const claim = laneClaimOf(job, facts);
    let resolveReleased!: () => void;
    const released = new Promise<void>((resolve) => {
      resolveReleased = resolve;
    });
    const deps = scheduler.acquire(claim, released);
    let didRelease = false;
    const release = (): void => {
      if (didRelease) return;
      didRelease = true;
      resolveReleased();
    };
    const ctx: WorkExecutionContext = {
      deps,
      claim,
      isTainted: () => scheduler.taintOf(claim),
      onTainted: (listener) => scheduler.onTaint(claim, listener),
      markTainted: (toolName) => scheduler.markTainted(claim, toolName),
      onReleased: release,
    };
    // Start `job`'s async pipeline immediately and advance to `i + 1` without awaiting its body.
    const handle = (async (): Promise<"settled" | "aborted"> => {
      try {
        const status = await host.work(job, signal, ctx);
        if (status === "aborted") return "aborted";
        if (claim !== null && !claim.readOnly && isMutatingFailure(job)) {
          scheduler.markTainted(claim, jobLabel(job));
        }
        return "settled";
      } finally {
        release();
      }
    })();
    handles.push(
      Promise.race([
        handle,
        released.then(() => (signal.aborted ? ("aborted" as const) : ("settled" as const))),
      ]),
    );
  }

  const results = await Promise.all(handles);
  return results.includes("aborted") || signal.aborted ? "aborted" : "settled";
}
