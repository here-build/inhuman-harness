/**
 * Canonical effect-lane classifier, conservative POSIX read-only shell check,
 * and in-memory promise-pipelined {@link LaneScheduler}.
 *
 * Shared by both `turn` (`RoundPipeline`) and `harness-scheme` (`scheme_repl`)
 * so top-level tool batches and programmatic scripts obey the exact same rules:
 *
 * - Read on path `P` waits only for active writes whose path prefix overlaps `P`
 *   and active mutating `shell` (root `["local"]` barrier).
 * - Write (`write_file` / `edit_file`) on path `P` claims `["local", ...segments]`
 *   and waits for active reads/writes overlapping `P` and active mutating `shell`,
 *   but runs in parallel with writes to disjoint path `Q` and read-only `shell`.
 * - Mutating `shell`, `scheme_repl`, and unknown local tools claim `["local"]`.
 * - `mcp:<server>` read waits only for earlier `mcp:<server>` write; write waits
 *   for all earlier calls on `mcp:<server>`.
 * - `plugin:<name>` mutations serialize within their plugin.
 *
 * Tainting policy: failure or deny on a mutating/destructive call in lane `L`
 * taints subsequent mutating/destructive calls in lane `L` (`lane_tainted`).
 * Read queries on lane `L` continue executing unaffected.
 *
 * Browser-safe: pure TypeScript with no Node imports.
 */
import type { Job } from "@inhuman.tools/expectations";
import {
  createLaneScheduler,
  isReadOnlyShellCommand,
  planRoundLanes,
  type LaneCall,
  type LaneKey,
  type LanePlanInput,
  type WasmLaneScheduler,
} from "@inhuman.tools/harness-core";

import { clusterOf, fileQuestion } from "./cluster.js";
import { AgentCallbackJob } from "./jobs/AgentCallbackJob.js";
import { AgentMessageJob } from "./jobs/AgentMessageJob.js";
import { AgentNotifyJob } from "./jobs/AgentNotifyJob.js";
import { CallJob } from "./jobs/CallJob.js";
import { MCPToolJob } from "./jobs/MCPToolJob.js";
import { ProgrammaticJob } from "./jobs/ProgrammaticJob.js";
import { SystemToolJob } from "./jobs/SystemToolJob.js";
import { WebExtractToolJob } from "./jobs/WebExtractToolJob.js";
import { WebSearchToolJob } from "./jobs/WebSearchToolJob.js";
import { mcpReadFloorAllows } from "./mcp-name-floor.js";
import { isDeclarativeRoundTool } from "./round-facts.js";

export const LANE_TAINTED_CODE = "lane_tainted";

export type EffectLane = {
  readonly id: string;
  readonly label: string;
};

export type TaintedLane = {
  readonly tool: string;
  readonly label: string;
};

/** Structural subset of catalog metadata needed to classify a tool call's lane. */
export type LaneToolEntry = {
  readonly class?: string;
  readonly source?:
    | { readonly kind: "connection"; readonly connectionKey: string; readonly serverToolName: string }
    | { readonly kind: "pack"; readonly pluginName: string }
    | { readonly kind: string };
};

export type LaneClaim = {
  /** State lane identity used for tainting and diagnostics (`local`, `mcp:<key>`, `plugin:<name>`). */
  readonly lane: EffectLane;
  /** Hierarchical scope key; length 1 (`[lane.id]`) is the root barrier for that lane. */
  readonly scope: readonly string[];
  /** True for reads/queries (never taint and never blocked by taint). */
  readonly readOnly: boolean;
  /** True when a path could not be anchored to an absolute root (relative vs absolute overlaps conservatively). */
  readonly unanchored?: boolean;
};

export type LaneClaimFacts = {
  /** Catalog class of a wire name: `read` | `write` | `effect` | `meta`. Undefined when not in the catalog. */
  readonly entryClass: (wireName: string) => string | undefined;
  /** Optional catalog entry lookup (enables `plugin:<name>` lane separation). */
  readonly entryOf?: (wireName: string) => LaneToolEntry | undefined;
  /** Optional remote-MCP predicate. When provided and false, local stdio MCP claims `["local"]`. */
  readonly remoteMcp?: (connectionKey: string) => boolean;
  /** Optional workspace root used to anchor relative paths when `resolvePath` is omitted. */
  readonly root?: string;
  /** Optional canonical path resolver (e.g. symlink-aware workspace path resolution). */
  readonly resolvePath?: (rawPath: string) => string | null;
};

const LOCAL_LANE: EffectLane = {
  id: "local",
  label: "local workspace (files/shell)",
};

export { isReadOnlyShellCommand };

/**
 * Classify a tool call into its mutating effect lane, or `null` when read-only.
 */
export function effectLaneOf(
  name: string,
  entry: LaneToolEntry | undefined,
  args: Readonly<Record<string, unknown>>,
): EffectLane | null {
  const cluster = clusterOf(name);
  if (cluster === "read") return null;
  if (name === "web_search" || name === "web_extract") return null;

  if (cluster === "write") return LOCAL_LANE;
  if (cluster === "bash") {
    const command = typeof args.command === "string" ? args.command : "";
    return isReadOnlyShellCommand(command) ? null : LOCAL_LANE;
  }

  if (entry?.source?.kind === "connection") {
    const conn = entry.source as { readonly connectionKey: string; readonly serverToolName: string };
    if (entry.class === "read" && mcpReadFloorAllows(conn.serverToolName)) return null;
    return { id: `mcp:${conn.connectionKey}`, label: `MCP server '${conn.connectionKey}'` };
  }

  if (entry?.class === "read" || entry?.class === "meta") return null;

  if (entry?.source?.kind === "pack") {
    const pack = entry.source as { readonly pluginName: string };
    return { id: `plugin:${pack.pluginName}`, label: `plugin '${pack.pluginName}'` };
  }

  return LOCAL_LANE;
}

export function laneTaintedError(name: string, prior: TaintedLane): Error {
  return new Error(
    `${name} was not executed: an earlier call on the ${prior.label} lane (${prior.tool}) failed, so subsequent mutations on this lane are skipped to avoid unpredictable state.`,
  );
}

function normalizeSegments(value: string): string[] {
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else parts.push(part);
  }
  return parts;
}

function pathScope(
  laneId: string,
  rawPath: string | null,
  facts: LaneClaimFacts,
): { readonly scope: readonly string[]; readonly unanchored: boolean } {
  if (rawPath == null || rawPath.trim() === "" || rawPath.startsWith("~")) {
    return { scope: [laneId], unanchored: false };
  }
  const candidate =
    facts.resolvePath?.(rawPath) ??
    (rawPath.startsWith("/")
      ? rawPath
      : facts.root != null && facts.root.trim() !== ""
        ? `${facts.root}/${rawPath}`
        : rawPath);
  if (candidate.trim() === "") return { scope: [laneId], unanchored: false };
  const parts = normalizeSegments(candidate);
  if (parts.length === 0) return { scope: [laneId], unanchored: false };
  return { scope: [laneId, ...parts], unanchored: !candidate.startsWith("/") };
}

/**
 * Compute the scheduling & tainting claim for a job, or `null` when it runs
 * freely without lane coordination (completed, cancelled, comms, web, side
 * channels, declarative round tools, read-only shell, read/meta plugins).
 */
export function laneClaimOf(job: Job, facts: LaneClaimFacts): LaneClaim | null {
  if (job.completed || job.cancelled) return null;
  if (job instanceof MCPToolJob) {
    const key = job.connectionKey.trim();
    if (key === "" || (facts.remoteMcp !== undefined && !facts.remoteMcp(key))) {
      return { lane: LOCAL_LANE, scope: [LOCAL_LANE.id], readOnly: false };
    }
    const readOnly = facts.entryClass(job.name) === "read" && mcpReadFloorAllows(job.serverToolName);
    const lane: EffectLane = { id: `mcp:${key}`, label: `MCP server '${key}'` };
    return { lane, scope: [lane.id], readOnly };
  }
  if (job instanceof ProgrammaticJob) {
    return { lane: LOCAL_LANE, scope: [LOCAL_LANE.id], readOnly: false };
  }
  if (
    job instanceof CallJob ||
    job instanceof AgentCallbackJob ||
    job instanceof AgentMessageJob ||
    job instanceof AgentNotifyJob ||
    job instanceof WebSearchToolJob ||
    job instanceof WebExtractToolJob
  ) {
    return null;
  }
  if (job instanceof SystemToolJob) {
    if (job.isSideChannel || isDeclarativeRoundTool(job.name)) return null;
    const cluster = clusterOf(job.name);
    if (cluster === "read") {
      const { scope, unanchored } = pathScope(LOCAL_LANE.id, fileQuestion(job.name, job.args), facts);
      return { lane: LOCAL_LANE, scope, readOnly: true, ...(unanchored ? { unanchored: true } : {}) };
    }
    if (cluster === "write") {
      const { scope, unanchored } = pathScope(LOCAL_LANE.id, fileQuestion(job.name, job.args), facts);
      return { lane: LOCAL_LANE, scope, readOnly: false, ...(unanchored ? { unanchored: true } : {}) };
    }
    if (cluster === "bash") {
      const command = typeof job.args?.command === "string" ? job.args.command : "";
      return isReadOnlyShellCommand(command) ? null : { lane: LOCAL_LANE, scope: [LOCAL_LANE.id], readOnly: false };
    }
    const entry = facts.entryOf?.(job.name);
    const cls = entry?.class ?? facts.entryClass(job.name);
    if (cls === "read" || cls === "meta") return null;
    if (entry?.source?.kind === "pack") {
      const pack = entry.source as { readonly pluginName: string };
      const lane: EffectLane = { id: `plugin:${pack.pluginName}`, label: `plugin '${pack.pluginName}'` };
      return { lane, scope: [lane.id], readOnly: false };
    }
    return { lane: LOCAL_LANE, scope: [LOCAL_LANE.id], readOnly: false };
  }
  return { lane: LOCAL_LANE, scope: [LOCAL_LANE.id], readOnly: false };
}

function toCoreLaneKey(claim: LaneClaim): LaneKey {
  if (claim.lane.id.startsWith("mcp:")) return { kind: "mcp", value: claim.lane.id.slice(4) };
  if (claim.lane.id.startsWith("plugin:")) return { kind: "plugin", value: claim.lane.id.slice(7) };
  if (claim.scope.length <= 1) return { kind: "local_root" };
  const segments = claim.scope.slice(1);
  return { kind: "local_path", value: claim.unanchored ? segments : ["/", ...segments] };
}

function toCoreLaneCall(claim: LaneClaim, tool = ""): LaneCall {
  return {
    tool,
    lane: toCoreLaneKey(claim),
    access: claim.readOnly ? "read" : "mutate",
  };
}

function toCoreLaneInput(claim: LaneClaim, tool = ""): LanePlanInput {
  return toCoreLaneCall(claim, tool);
}

/** Whether two lane claims conflict and must serialize. */
export function lanesOverlap(a: LaneClaim, b: LaneClaim): boolean {
  const planned = planRoundLanes([toCoreLaneInput(a), toCoreLaneInput(b)]);
  const second = planned[1];
  return second?.decision === "run" && second.deps.length > 0;
}

/**
 * In-memory promise-pipelined dependency & taint tracker for one round batch.
 * Never persists DAG edges onto the document graph.
 */
export class LaneScheduler {
  readonly #wasm: WasmLaneScheduler = createLaneScheduler();
  readonly #activeSettled = new Map<number, Promise<void>>();
  readonly #tainted = new Map<string, TaintedLane>();
  readonly #taintListeners = new Map<string, Set<(prior: TaintedLane) => void>>();

  /** Register `claim` and return promises of earlier active overlapping calls. */
  acquire(claim: LaneClaim | null, settled: Promise<void>): Promise<void>[] {
    if (claim === null) return [];
    const result = this.#wasm.acquire(toCoreLaneCall(claim));
    const deps: Promise<void>[] = [];
    if (result.decision === "run") {
      for (const index of result.deps) {
        const prior = this.#activeSettled.get(index);
        if (prior !== undefined) deps.push(prior);
      }
    }
    this.#activeSettled.set(result.index, settled);
    void settled.finally(() => {
      this.#activeSettled.delete(result.index);
    });
    return deps;
  }

  /** Non-null if `claim` is mutating and its lane is tainted. Reads never return tainted. */
  taintOf(claim: LaneClaim | null): TaintedLane | null {
    if (claim === null || claim.readOnly) return null;
    return this.#tainted.get(claim.lane.id) ?? null;
  }

  /** Record the first failure/deny on a mutating lane and notify waiting mutators. */
  markTainted(claim: LaneClaim | null, toolName: string): void {
    if (claim === null || claim.readOnly) return;
    const laneId = claim.lane.id;
    if (this.#tainted.has(laneId)) return;
    const prior: TaintedLane = { tool: toolName, label: claim.lane.label };
    this.#tainted.set(laneId, prior);
    const listeners = this.#taintListeners.get(laneId);
    if (listeners === undefined) return;
    this.#taintListeners.delete(laneId);
    for (const listener of listeners) listener(prior);
  }

  /** Subscribe to tainting of a mutating claim's lane. No-op for free/read claims. */
  onTaint(claim: LaneClaim | null, listener: (prior: TaintedLane) => void): () => void {
    if (claim === null || claim.readOnly) return () => {};
    const laneId = claim.lane.id;
    const existing = this.#tainted.get(laneId);
    if (existing !== undefined) {
      listener(existing);
      return () => {};
    }
    let set = this.#taintListeners.get(laneId);
    if (set === undefined) {
      set = new Set();
      this.#taintListeners.set(laneId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.#taintListeners.delete(laneId);
    };
  }
}
