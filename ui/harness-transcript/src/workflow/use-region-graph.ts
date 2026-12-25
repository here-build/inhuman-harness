import { useEffect, useState } from "react";
import type { EvalTrace, RegionGraph } from "@here.build/arrival-provenance";

import { observeWorkflow, WorkflowRegionFold } from "./wireframe-regions.js";

/**
 * The live RegionGraph of an `EvalTrace` (+ optional Arrival 0.14 `WorkflowProvenance`),
 * kept current by `WorkflowRegionFold`. It lives OUTSIDE the reactive render:
 * `observeWorkflow` watches crossing lifecycle and `trace.enter`/`trace.exit` updates
 * and schedules a rebuild.
 *
 * The ADAPTIVE THROTTLE: each rebuild times itself and schedules the next no sooner than its
 * own cost, so the cadence collapses toward one frame while Δ is small. The observer fires
 * on every tick, so the trailing edge always lands the final graph once the run settles.
 * Region `id`s are stable across ticks, so per-id view state (tabs, collapse) survives.
 *
 * Returns `null` until the first build lands (or `trace` is null).
 */
export function useRegionGraph(trace: EvalTrace | null): RegionGraph | null {
  const [graph, setGraph] = useState<RegionGraph | null>(null);
  useEffect(() => {
    if (!trace) {
      setGraph(null);
      return;
    }
    const fold = new WorkflowRegionFold(trace);
    let timer = 0;
    let lastBuildMs = 0;
    let disposed = false;
    const rebuild = (): void => {
      timer = 0; // cleared first so ticks arriving DURING the build reschedule
      const t0 = performance.now();
      fold.applyDelta();
      const g = fold.current();
      lastBuildMs = performance.now() - t0;
      if (!disposed) setGraph(g);
    };
    const schedule = (): void => {
      if (timer !== 0) return; // a build is already pending; it'll read the latest
      const delay = Math.min(2000, Math.max(16, Math.round(lastBuildMs)));
      timer = window.setTimeout(rebuild, delay);
    };
    const dispose = observeWorkflow(trace, schedule);
    return () => {
      disposed = true;
      dispose();
      if (timer !== 0) clearTimeout(timer);
    };
  }, [trace]);
  return graph;
}
