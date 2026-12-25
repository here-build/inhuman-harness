import { useEffect, useState } from "react";
import { EvalTrace, type RegionGraph } from "@here.build/arrival-provenance";
import type { ProgrammaticJob } from "@inhuman.tools/harness-model";
import { replayScheme } from "@inhuman.tools/harness-scheme/replay";

import { useTranscriptHost } from "../context.js";
import { useRegionGraph } from "./use-region-graph.js";
import {
  attachWorkflowProvenance,
  buildWorkflowWireframe,
  evaluateFilterVerdicts,
  WorkflowProvenance,
} from "./wireframe-regions.js";

type Run = { readonly graph: RegionGraph | null; readonly done: boolean };

const HARNESS_MINT_OPS: readonly string[] = [
  "agent/call",
  "agent/ask",
  "agent/continue",
  "agent/log",
  "bot/send",
  "bot/ask",
  "mcp/call",
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "grep",
  "shell",
  "web_search",
  "web_extract",
  "tool/describe",
  "tool/search",
  "context_recall",
  "context_need",
  "update_metadata",
];

function mintOpsFor(program: ProgrammaticJob): string[] {
  const ops = new Set<string>(HARNESS_MINT_OPS);
  for (const name of Object.keys(program.boundTools)) {
    if (name !== "") ops.add(name);
  }
  for (const call of program.toolCalls) {
    if (call.name !== "") ops.add(call.name);
  }
  return [...ops];
}

/**
 * A tracked program is rebuilt here from its children, enriched with the static
 * Arrival 0.14 `WireframeProgram` built from `program.args.expr`. A job from before
 * tracks, and the stories' fabricated runs, still read the daemon's feed.
 */
export function useWorkflowGraph(sessionId: string, program: ProgrammaticJob): Run {
  const host = useTranscriptHost();
  const [fed, setFed] = useState<Run>({ graph: null, done: false });
  const [trace, setTrace] = useState<EvalTrace | null>(null);
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!program.trackMatch) {
      setTrace(null);
      if (host.workflow == null) {
        setFed({ graph: null, done: true });
        return;
      }
      const abort = new AbortController();
      setFed({ graph: null, done: false });
      host.workflow(sessionId, program.uuid, (graph, done) => setFed({ graph, done }), abort.signal);
      return () => abort.abort();
    }
    const next = new EvalTrace();
    next.withAutoBindings();
    const prov = new WorkflowProvenance({ regionId: program.uuid || "replay" });
    attachWorkflowProvenance(next, prov);
    setTrace(next);
    setSettled(false);
    const abort = new AbortController();
    const expr = program.args?.expr;
    const wireframeReady =
      typeof expr === "string" && expr.trim() !== ""
        ? buildWorkflowWireframe(expr, { mintOps: mintOpsFor(program) }).then(
            ({ wireframe, conditions }) => {
              if (!abort.signal.aborted) prov.setWireframe(wireframe, conditions);
              return undefined;
            },
            () => undefined,
          )
        : Promise.resolve();
    const replayed = replayScheme(program, next, abort.signal).then(
      () => undefined,
      () => undefined,
    );
    void (async () => {
      await Promise.all([wireframeReady, replayed]);
      if (abort.signal.aborted) return;
      await evaluateFilterVerdicts(prov, next);
      if (abort.signal.aborted) return;
      prov.markSettled();
      setSettled(true);
    })();
    return () => abort.abort();
  }, [host, program, program.trackMatch, sessionId]);
  const rebuilt = useRegionGraph(trace);
  if (program.trackMatch) return { graph: rebuilt, done: settled };
  return fed;
}
