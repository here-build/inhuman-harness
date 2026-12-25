/**
 * wireframe-regions — Arrival 0.14 prospective + runtime provenance projection into `RegionGraph`.
 *
 * Arrival 0.14 runs exclusively on the Rust/Wasm engine, so deprecated JS-evaluator `EvalTrace`
 * control-flow and `argProv` taps no longer fire. This module joins:
 *   - static `WireframeProgram` topology (`source`, `sink`, `fan`, `binder`, `mux`, `guard`,
 *     `recur`, `field`, `port`, and `Wire.paramRefs` dataflow edges) built via `buildWireframe`,
 *   - AST-derived `mux` selector expressions from the same parsed forms,
 *   - live/settled `SigmaStore` / `RunEmission.onCrossing` lifecycle events (with `ordinalPath`
 *     parallel branch coordinates), paired synchronously 1:1 with `EvalTrace` crossing `inv.id`
 *     and `inv.metadata` (so `cells.get(leaf.id)` and `WorkflowLeafMeta` stay exact),
 *   - real `filter` predicate verdicts evaluated via Arrival's `hermeticApply` over the closed
 *     wire lambda emitted by `buildWireframe`.
 *
 * When a `ProgrammaticJob` replays through `scheme-program` (which only supplies `EvalTrace`, not
 * `onCrossing`), the same projector reads crossing `Invocation`s from `snapshotTrace(trace)` and
 * uses `map`/`apply` parent chains for iteration coordinates.
 */
import { execState, toJS, type EnvCapability, type SchemeValue } from "@here.build/arrival";
import {
  type ClosureSite,
  type CrossingLifecycleEvent,
  type EvalTrace,
  type OrdinalPath,
  type RecordCoordinate,
  type RegionId,
  type RunEmission,
  SigmaStore,
  type SourceParsedProgram,
  type Wire,
  type WireframeGraph,
  type WireframeNode,
  type WireframeProgram,
  buildWireframe,
  chain,
  defaultWireframeBuildOptions,
  execWireApplication,
  isPair,
  isSymbol,
  parseProgram,
  scopeId,
  snapshotTrace,
  symName,
  writeForm,
} from "@here.build/arrival/provenance";
import type { Region, RegionEdge, RegionGraph } from "@here.build/arrival-provenance";

import { observeTrace } from "./observe-trace.js";

const PARALLEL_BRANCH_MARKER = -1;
const OUTPUT_REGION_ID = -1;
const SPAN_WITH_SOURCE_RE = /^([^@]+)@.+:(\d+:\d+(?:#.*)?)$/;

type FanNode = Extract<WireframeNode, { readonly kind: "fan" }>;
type BinderNode = Extract<WireframeNode, { readonly kind: "binder" }>;
type MuxNode = Extract<WireframeNode, { readonly kind: "mux" }>;
type GuardNode = Extract<WireframeNode, { readonly kind: "guard" }>;
type LeafNode = Extract<WireframeNode, { readonly kind: "source" | "sink" | "opaque" }>;
type PlainInv = ReturnType<typeof snapshotTrace>["invocations"][number];

type InvocationLike = {
  readonly id: number;
  readonly metadata: unknown;
  readonly state: "running" | "resolved" | "rejected";
  readonly error: unknown;
  readonly value: unknown;
  readonly cached: boolean | undefined;
  isProvenancePoint: boolean;
  readonly parent: InvocationLike | null;
};

export interface WorkflowCrossing {
  readonly key: string;
  invId: number;
  readonly ordinalPath?: readonly number[];
  readonly seq: number;
  readonly op: string;
  readonly site?: string;
  readonly rootSite?: string;
  state: "running" | "resolved" | "rejected";
  readonly args?: readonly unknown[];
  value?: unknown;
  error?: string;
  cached?: boolean;
  inv?: InvocationLike;
}

interface FilterSpec {
  readonly span: string;
  readonly nodeIdx: number;
  readonly graph: WireframeGraph;
  readonly node: FanNode;
  readonly predWire: Wire;
  readonly elementParam: string;
  readonly upstreamFanSpan: string;
  readonly upstreamLeafSpans: ReadonlySet<string>;
}

interface FilterVerdictKey {
  readonly filterSpan: string;
  readonly elementIdx: number;
}

const stripSourcePrefix = (span: string): string => {
  const match = SPAN_WITH_SOURCE_RE.exec(span);
  return match ? `${match[1]}@${match[2]}` : span;
};

const ordinalKeyOf = (path: readonly number[]): string => path.join(".");

const errorTextOf = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
};

/** Extract P18 parallel branch indices `[..., forkOrd, -1, branchIdx, ...]` in nesting order. */
function extractBranchIndices(ordinalPath: readonly number[], rootCoordLen: number): number[] {
  const rel = ordinalPath.slice(rootCoordLen, Math.max(rootCoordLen, ordinalPath.length - 1));
  const indices: number[] = [];
  for (let i = 0; i + 2 < rel.length; i++) {
    if (rel[i + 1] === PARALLEL_BRANCH_MARKER) {
      const idx = rel[i + 2];
      if (idx !== undefined) indices.push(idx);
      i += 2;
    }
  }
  return indices;
}

function unboxScalar(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const obj = value as { kind?: unknown; __string__?: unknown; __name__?: unknown; num?: unknown; denom?: unknown };
  if (obj.kind === "string" && typeof obj.__string__ === "string") return obj.__string__;
  if (obj.kind === "symbol" && typeof obj.__name__ === "string") return obj.__name__;
  if (obj.kind === "number" && typeof obj.num === "number" && typeof obj.denom === "number" && obj.denom !== 0) {
    return obj.num / obj.denom;
  }
  return value;
}

/** Collect AST-derived test expressions keyed by `scopeId(muxForm)` for `if`/`when`/`unless`. */
export function extractMuxConditions(forms: readonly SchemeValue[]): ReadonlyMap<string, string> {
  const conditions = new Map<string, string>();
  const walk = (value: unknown): void => {
    if (!isPair(value)) return;
    const elems = chain(value);
    const head = elems[0];
    if (head !== undefined && isSymbol(head)) {
      const name = symName(head);
      if ((name === "if" || name === "when" || name === "unless") && elems.length >= 2) {
        try {
          const span = scopeId(value);
          conditions.set(span, writeForm(elems[1] as SchemeValue));
        } catch {
          // Leave unlabelled when an exotic macro form cannot be rendered back to source.
        }
      }
    }
    for (const elem of elems) walk(elem);
  };
  for (const form of forms) walk(form);
  return conditions;
}

function collectLeafSpans(graph: WireframeGraph, out: Set<string> = new Set()): Set<string> {
  for (const node of graph.nodes) {
    if (node.kind === "source" || node.kind === "sink" || node.kind === "opaque") {
      out.add(node.span);
    } else if (node.kind === "fan" && node.template !== undefined) {
      collectLeafSpans(node.template, out);
    } else if (node.kind === "binder") {
      collectLeafSpans(node.interior, out);
    } else if (node.kind === "closure" && node.template !== undefined) {
      collectLeafSpans(node.template, out);
    }
  }
  return out;
}

/** Resolve the single upstream `fan` node feeding `nodeIdx`'s `source` wire, if any. */
function upstreamFanOf(graph: WireframeGraph, nodeIdx: number): FanNode | undefined {
  const wire = graph.wires.find((w) => w.consumer.node === nodeIdx && w.consumer.slot === "source");
  if (wire === undefined) return undefined;
  const visited = new Set<number>();
  const resolve = (idx: number): FanNode | undefined => {
    if (visited.has(idx)) return undefined;
    visited.add(idx);
    const target = graph.nodes[idx];
    if (target === undefined) return undefined;
    if (target.kind === "fan") return target;
    if (target.kind === "field" || target.kind === "mux" || target.kind === "guard") {
      for (const w of graph.wires) {
        if (w.consumer.node !== idx || w.consumer.slot === "selector" || w.consumer.slot.startsWith("selector")) {
          continue;
        }
        for (const ref of w.paramRefs) {
          if (ref.kind === "node") {
            const found = resolve(ref.node);
            if (found !== undefined) return found;
          }
        }
      }
    }
    return undefined;
  };
  for (const ref of wire.paramRefs) {
    if (ref.kind === "node") {
      const found = resolve(ref.node);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** Locate pure `filter` nodes whose predicate wire depends solely on their element formal. */
function discoverFilters(graph: WireframeGraph, out: FilterSpec[] = []): FilterSpec[] {
  for (let nodeIdx = 0; nodeIdx < graph.nodes.length; nodeIdx++) {
    const node = graph.nodes[nodeIdx]!;
    if (node.kind === "fan" && node.op === "filter" && node.template !== undefined) {
      const elementParam = node.elementParams?.[0];
      const egressIdx = node.template.egress;
      const predWire =
        egressIdx === null
          ? undefined
          : node.template.wires.find((w) => w.consumer.node === egressIdx && w.consumer.slot === "out");
      const hasNodes = node.template.nodes.some((n) => n.kind !== "port");
      const pureElementPred =
        elementParam !== undefined &&
        predWire !== undefined &&
        !hasNodes &&
        predWire.paramRefs.every((ref) => ref.kind === "slot" && ref.name === elementParam);
      if (pureElementPred) {
        const upstreamFan = upstreamFanOf(graph, nodeIdx);
        if (upstreamFan?.template !== undefined && upstreamFan.lengthPreserving) {
          out.push({
            span: node.span,
            nodeIdx,
            graph,
            node,
            predWire,
            elementParam,
            upstreamFanSpan: upstreamFan.span,
            upstreamLeafSpans: collectLeafSpans(upstreamFan.template),
          });
        }
      }
    }
    if (node.kind === "fan" && node.template !== undefined) discoverFilters(node.template, out);
    if (node.kind === "binder") discoverFilters(node.interior, out);
    if (node.kind === "closure" && node.template !== undefined) discoverFilters(node.template, out);
  }
  return out;
}

export interface WorkflowProvenanceOptions {
  readonly regionId?: RegionId;
  readonly rootCoord?: OrdinalPath;
  readonly templateHash?: string;
  readonly regionEpoch?: string;
}

/**
 * Per-run Arrival 0.14 provenance handle bridging `WireframeProgram`, `SigmaStore` /
 * `RunEmission.onCrossing`, optional `EvalTrace` invocation pairing, and `filter` verdict cache.
 */
export class WorkflowProvenance {
  readonly sigma: SigmaStore;
  readonly regionId: RegionId;
  readonly rootCoord: OrdinalPath;
  readonly coordinate: RecordCoordinate;

  wireframe: WireframeProgram | undefined;
  conditions: ReadonlyMap<string, string> = new Map();
  filters: readonly FilterSpec[] = [];
  hasEmission = false;
  hasFinalValue = false;
  finalValue: unknown = undefined;
  finalState: "running" | "resolved" | "rejected" = "running";
  settled = false;
  revision = 0;

  readonly #crossingsByKey = new Map<string, WorkflowCrossing>();
  readonly #crossingsByInvId = new Map<number, WorkflowCrossing>();
  readonly #pendingStarts: WorkflowCrossing[] = [];
  readonly #filterVerdicts = new Map<string, boolean>();
  readonly #inFlightVerdicts = new Map<string, Promise<void>>();
  readonly #listeners = new Set<() => void>();
  #seqCounter = 0;

  constructor(opts: WorkflowProvenanceOptions = {}) {
    this.sigma = new SigmaStore();
    this.regionId = opts.regionId ?? "workflow";
    this.rootCoord = opts.rootCoord ?? [0];
    this.coordinate = {
      templateHash: opts.templateHash ?? "workflow",
      ordinalPath: this.rootCoord,
      regionEpoch: opts.regionEpoch ?? "run",
    };
  }

  setWireframe(wireframe: WireframeProgram, conditions: ReadonlyMap<string, string>): void {
    this.wireframe = wireframe;
    this.conditions = conditions;
    this.filters = discoverFilters(wireframe.main);
    this.bump();
  }

  setFinal(value: unknown, state: "running" | "resolved" | "rejected"): void {
    this.hasFinalValue = true;
    this.finalValue = value;
    this.finalState = state;
    this.bump();
  }

  markSettled(): void {
    this.settled = true;
    this.bump();
  }

  emission(closureSites?: ReadonlyMap<object, ClosureSite>): RunEmission {
    this.hasEmission = true;
    return this.sigma.emissionFor(this.regionId, this.coordinate, {
      ...(closureSites === undefined ? {} : { closureSites }),
      onCrossing: this.#onCrossing,
    });
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  bump(): void {
    this.revision += 1;
    for (const listener of [...this.#listeners]) listener();
  }

  crossings(): readonly WorkflowCrossing[] {
    return [...this.#crossingsByKey.values()].toSorted((a, b) => a.seq - b.seq);
  }

  verdictFor(filterSpan: string, elementIdx: number): boolean | undefined {
    return this.#filterVerdicts.get(`${filterSpan}\0${elementIdx}`);
  }

  setVerdict(filterSpan: string, elementIdx: number, kept: boolean): void {
    const key = `${filterSpan}\0${elementIdx}`;
    if (this.#filterVerdicts.get(key) === kept) return;
    this.#filterVerdicts.set(key, kept);
    this.bump();
  }

  trackVerdictTask(key: string, task: Promise<void>): void {
    this.#inFlightVerdicts.set(key, task);
    void task.finally(() => {
      if (this.#inFlightVerdicts.get(key) === task) this.#inFlightVerdicts.delete(key);
    });
  }

  hasInFlightVerdict(key: string): boolean {
    return this.#inFlightVerdicts.has(key);
  }

  async drainVerdicts(): Promise<void> {
    while (this.#inFlightVerdicts.size > 0) {
      await Promise.all(this.#inFlightVerdicts.values());
    }
  }

  /** Synchronously pair an `EvalTrace.enter` crossing with the immediately preceding `onCrossing("start")`. */
  pairTraceEnter(inv: InvocationLike, op: string | null, site: string | undefined): void {
    if (this.#pendingStarts.length === 0) return;
    const normSite = site === undefined ? undefined : stripSourcePrefix(site);
    const matchIdx = this.#pendingStarts.findIndex((entry) => {
      if (op !== null && entry.op !== op) return false;
      if (entry.site === undefined || normSite === undefined) return true;
      return stripSourcePrefix(entry.site) === normSite;
    });
    if (matchIdx === -1) return;
    const [entry] = this.#pendingStarts.splice(matchIdx, 1);
    if (entry === undefined) return;
    entry.invId = inv.id;
    entry.inv = inv;
    this.#crossingsByInvId.set(inv.id, entry);
  }

  readonly #onCrossing = (event: CrossingLifecycleEvent): void => {
    const key = ordinalKeyOf(event.id.ordinalPath);
    const existing = this.#crossingsByKey.get(key);
    switch (event.phase) {
      case "start": {
        const entry: WorkflowCrossing = {
          key,
          invId: existing?.invId ?? -1,
          ordinalPath: event.id.ordinalPath,
          seq: existing?.seq ?? ++this.#seqCounter,
          op: event.op,
          ...(event.site === undefined ? {} : { site: event.site }),
          ...(event.rootSite === undefined ? {} : { rootSite: event.rootSite }),
          state: "running",
          args: event.args,
        };
        this.#crossingsByKey.set(key, entry);
        this.#pendingStarts.push(entry);
        break;
      }
      case "resolve": {
        const entry: WorkflowCrossing = existing ?? {
          key,
          invId: -1,
          ordinalPath: event.id.ordinalPath,
          seq: ++this.#seqCounter,
          op: event.op,
          ...(event.site === undefined ? {} : { site: event.site }),
          ...(event.rootSite === undefined ? {} : { rootSite: event.rootSite }),
          state: "resolved",
        };
        entry.state = "resolved";
        entry.value = event.value;
        if (event.cached === true) entry.cached = true;
        this.#crossingsByKey.set(key, entry);
        break;
      }
      case "reject": {
        const entry: WorkflowCrossing = existing ?? {
          key,
          invId: -1,
          ordinalPath: event.id.ordinalPath,
          seq: ++this.#seqCounter,
          op: event.op,
          ...(event.site === undefined ? {} : { site: event.site }),
          ...(event.rootSite === undefined ? {} : { rootSite: event.rootSite }),
          state: "rejected",
        };
        entry.state = "rejected";
        entry.error = errorTextOf(event.error);
        this.#crossingsByKey.set(key, entry);
        break;
      }
    }
    this.bump();
  };

  /** Sync any metadata written asynchronously onto `Invocation` via `inv.setMetadata(...)`. */
  crossingByInvId(invId: number): WorkflowCrossing | undefined {
    return this.#crossingsByInvId.get(invId);
  }
}

const traceProvenance = new WeakMap<EvalTrace, WorkflowProvenance>();
const hookedTraces = new WeakSet<EvalTrace>();

/** Attach a `WorkflowProvenance` to an `EvalTrace` and hook `enter`/`exit` for exact crossing pairing. */
export function attachWorkflowProvenance(trace: EvalTrace, prov: WorkflowProvenance): void {
  traceProvenance.set(trace, prov);
  if (hookedTraces.has(trace)) return;
  hookedTraces.add(trace);
  const origEnter = trace.enter;
  const origExit = trace.exit;
  trace.enter = (...args: Parameters<EvalTrace["enter"]>): ReturnType<EvalTrace["enter"]> => {
    const inv = origEnter(...args);
    if (prov.hasEmission) {
      const node = args[0];
      const elems = isPair(node) ? chain(node) : [];
      const head = elems[0];
      const op = head !== undefined && isSymbol(head) ? symName(head) : null;
      let site: string | undefined;
      try {
        site = scopeId(node);
      } catch {
        site = undefined;
      }
      prov.pairTraceEnter(inv, op, site);
    }
    prov.bump();
    return inv;
  };
  trace.exit = (...args: Parameters<EvalTrace["exit"]>): ReturnType<EvalTrace["exit"]> => {
    const stamped = origExit(...args);
    prov.bump();
    return stamped;
  };
}

export function getWorkflowProvenance(trace: EvalTrace): WorkflowProvenance | undefined {
  return traceProvenance.get(trace);
}

/** Build a `WireframeProgram` and extracted `mux` conditions from Scheme source text. */
export async function buildWorkflowWireframe(
  source: string,
  opts: { readonly basePacks?: readonly EnvCapability[]; readonly mintOps?: readonly string[] } = {},
): Promise<{
  readonly parsed: SourceParsedProgram;
  readonly wireframe: WireframeProgram;
  readonly conditions: ReadonlyMap<string, string>;
}> {
  const parsed: SourceParsedProgram = await parseProgram(source);
  const wfOpts = await defaultWireframeBuildOptions({
    ...(opts.basePacks === undefined ? {} : { basePacks: opts.basePacks }),
    ...(opts.mintOps === undefined ? {} : { mintOps: opts.mintOps }),
  });
  const wireframe = buildWireframe(parsed.forms, wfOpts);
  const conditions = extractMuxConditions(parsed.forms);
  return { parsed, wireframe, conditions };
}

/** Subscribe to both `WorkflowProvenance` crossing/verdict updates and `EvalTrace` activity. */
export function observeWorkflow(trace: EvalTrace, onUpdate: () => void): () => void {
  const prov = traceProvenance.get(trace);
  if (prov === undefined) return observeTrace(trace, onUpdate);
  const unsubProv = prov.subscribe(onUpdate);
  if (hookedTraces.has(trace)) {
    onUpdate();
    return unsubProv;
  }
  const unsubTrace = observeTrace(trace, onUpdate);
  return () => {
    unsubProv();
    unsubTrace();
  };
}

/* ── Filter predicate evaluation via Arrival's hermeticApply ── */

function filterInputsFrom(prov: WorkflowProvenance, trace: EvalTrace, spec: FilterSpec): FilterVerdictKey[] {
  const targets: { readonly key: FilterVerdictKey; readonly value: unknown }[] = [];
  const crossings = crossingsForProjection(trace, prov);
  const upstreamByBranch = new Map<number, WorkflowCrossing>();
  for (const c of crossings) {
    if (c.state !== "resolved" || c.site === undefined) continue;
    const norm = stripSourcePrefix(c.site);
    if (!spec.upstreamLeafSpans.has(c.site) && !spec.upstreamLeafSpans.has(norm)) continue;
    const branches = c.ordinalPath === undefined ? [] : extractBranchIndices(c.ordinalPath, prov.rootCoord.length);
    const branchIdx = branches.at(-1) ?? upstreamByBranch.size;
    upstreamByBranch.set(branchIdx, c);
  }
  for (const [elementIdx, crossing] of [...upstreamByBranch.entries()].toSorted(([a], [b]) => a - b)) {
    targets.push({ key: { filterSpan: spec.span, elementIdx }, value: crossing.value });
  }
  for (const { key, value } of targets) {
    const cacheKey = `${key.filterSpan}\0${key.elementIdx}`;
    if (prov.verdictFor(key.filterSpan, key.elementIdx) !== undefined || prov.hasInFlightVerdict(cacheKey)) continue;
    const prelude = prov.wireframe?.prelude.source ?? "";
    const task = (
      prelude.trim() === ""
        ? execWireApplication(spec.predWire.source, spec.predWire.params, [value])
        : execState(prelude).then((state) =>
            execWireApplication(spec.predWire.source, spec.predWire.params, [value], {
              scope: state.scope,
              runCtx: state.runCtx,
            }),
          )
    ).then(
      (raw) => {
        const result = toJS(raw);
        prov.setVerdict(key.filterSpan, key.elementIdx, result !== false && result !== undefined);
        return undefined;
      },
      () => undefined,
    );
    prov.trackVerdictTask(cacheKey, task);
  }
  return targets.map((t) => t.key);
}

/** Evaluate all pending pure `filter` predicate wires over resolved upstream crossings. */
export async function evaluateFilterVerdicts(prov: WorkflowProvenance, trace: EvalTrace): Promise<void> {
  for (const spec of prov.filters) filterInputsFrom(prov, trace, spec);
  await prov.drainVerdicts();
}

/* ── Wireframe indexing ── */

type AncestorStep =
  | { readonly kind: "fan"; readonly graph: WireframeGraph; readonly nodeIdx: number; readonly node: FanNode }
  | { readonly kind: "binder"; readonly graph: WireframeGraph; readonly nodeIdx: number; readonly node: BinderNode }
  | {
      readonly kind: "mux";
      readonly graph: WireframeGraph;
      readonly nodeIdx: number;
      readonly node: MuxNode;
      readonly armIdx?: number;
    }
  | {
      readonly kind: "guard";
      readonly graph: WireframeGraph;
      readonly nodeIdx: number;
      readonly node: GuardNode;
      readonly role: "body" | "arm";
    };

interface IndexedLeaf {
  readonly graph: WireframeGraph;
  readonly nodeIdx: number;
  readonly node: LeafNode;
  readonly ancestors: readonly AncestorStep[];
}

interface WireframeIndex {
  readonly bySpan: Map<string, IndexedLeaf[]>;
  readonly byNormSpan: Map<string, IndexedLeaf[]>;
  readonly bySiteId: Map<string, IndexedLeaf[]>;
  readonly byOpAndRoot: Map<string, IndexedLeaf[]>;
  readonly filtersBySpan: Map<string, FilterSpec>;
}

const pushTo = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
};

/** Direct child node indices referenced by a wire (stopping at transparent wrappers for arm attribution). */
function directRefsOfWire(wire: Wire): number[] {
  const out: number[] = [];
  for (const ref of wire.paramRefs) {
    if (ref.kind === "node") out.push(ref.node);
  }
  return out;
}

/** Trace upstream nodes feeding `slot` of `nodeIdx` inside `graph`, descending through `field`/`mux`/`guard`. */
function coneOfNode(graph: WireframeGraph, startIdx: number, visited = new Set<number>()): Set<number> {
  if (visited.has(startIdx)) return visited;
  visited.add(startIdx);
  const node = graph.nodes[startIdx];
  if (node === undefined) return visited;
  if (node.kind === "field" || node.kind === "mux" || node.kind === "guard") {
    for (const w of graph.wires) {
      if (w.consumer.node !== startIdx) continue;
      if (w.consumer.slot === "selector" || w.consumer.slot.startsWith("selector")) continue;
      for (const ref of w.paramRefs) {
        if (ref.kind === "node") coneOfNode(graph, ref.node, visited);
      }
    }
  }
  return visited;
}

function indexWireframe(program: WireframeProgram): WireframeIndex {
  const bySpan = new Map<string, IndexedLeaf[]>();
  const byNormSpan = new Map<string, IndexedLeaf[]>();
  const bySiteId = new Map<string, IndexedLeaf[]>();
  const byOpAndRoot = new Map<string, IndexedLeaf[]>();
  const filtersBySpan = new Map<string, FilterSpec>();
  for (const spec of discoverFilters(program.main)) filtersBySpan.set(spec.span, spec);

  const walk = (graph: WireframeGraph, ancestors: readonly AncestorStep[]): void => {
    // Map each node index to its owning mux/guard arm within this graph so `if` decisions wrap their arm leaves.
    const armOwner = new Map<number, AncestorStep>();
    for (let i = 0; i < graph.nodes.length; i++) {
      const n = graph.nodes[i]!;
      if (n.kind === "mux") {
        for (const w of graph.wires) {
          if (w.consumer.node !== i || !w.consumer.slot.startsWith("arm")) continue;
          const armIdx = Number(w.consumer.slot.slice(3));
          for (const ref of directRefsOfWire(w)) {
            for (const member of coneOfNode(graph, ref)) {
              if (member !== i && !armOwner.has(member)) {
                armOwner.set(member, { kind: "mux", graph, nodeIdx: i, node: n, armIdx });
              }
            }
          }
        }
      } else if (n.kind === "guard") {
        for (const w of graph.wires) {
          if (w.consumer.node !== i) continue;
          const role = w.consumer.slot === "body" ? "body" : w.consumer.slot.startsWith("arm") ? "arm" : undefined;
          if (role === undefined) continue;
          for (const ref of directRefsOfWire(w)) {
            for (const member of coneOfNode(graph, ref)) {
              if (member !== i && !armOwner.has(member)) {
                armOwner.set(member, { kind: "guard", graph, nodeIdx: i, node: n, role });
              }
            }
          }
        }
      }
    }

    const withOwner = (idx: number, base: readonly AncestorStep[]): readonly AncestorStep[] => {
      const owner = armOwner.get(idx);
      return owner === undefined ? base : [...base, owner];
    };

    for (let i = 0; i < graph.nodes.length; i++) {
      const node = graph.nodes[i]!;
      const stepAncestors = withOwner(i, ancestors);
      if (node.kind === "source" || node.kind === "sink" || node.kind === "opaque") {
        const entry: IndexedLeaf = { graph, nodeIdx: i, node, ancestors: stepAncestors };
        pushTo(bySpan, node.span, entry);
        pushTo(byNormSpan, stripSourcePrefix(node.span), entry);
        if (node.siteId !== undefined) pushTo(bySiteId, node.siteId, entry);
        const rootSpan =
          stepAncestors[0]?.kind === "fan" || stepAncestors[0]?.kind === "binder"
            ? stepAncestors[0].node.span
            : node.span;
        pushTo(byOpAndRoot, `${node.op}\0${stripSourcePrefix(rootSpan)}`, entry);
      } else if (node.kind === "fan" && node.template !== undefined) {
        walk(node.template, [...stepAncestors, { kind: "fan", graph, nodeIdx: i, node }]);
      } else if (node.kind === "binder") {
        walk(node.interior, [...stepAncestors, { kind: "binder", graph, nodeIdx: i, node }]);
      } else if (node.kind === "closure" && node.template !== undefined) {
        walk(node.template, stepAncestors);
      }
    }
  };

  walk(program.main, []);
  return { bySpan, byNormSpan, bySiteId, byOpAndRoot, filtersBySpan };
}

/* ── Crossing extraction (Sigma primary, EvalTrace fallback for replayScheme) ── */

function leafMetaOf(crossing: WorkflowCrossing): unknown {
  const inv = crossing.inv;
  if (inv !== undefined && inv.metadata !== undefined) return inv.metadata;
  return undefined;
}

function crossingsForProjection(trace: EvalTrace, prov: WorkflowProvenance | undefined): WorkflowCrossing[] {
  if (prov !== undefined && prov.hasEmission) {
    // Pair any late-bound `inv.metadata` or `inv.error` directly from the live `Invocation`.
    return prov.crossings().map((c) => {
      const inv = c.inv;
      if (inv === undefined) return c;
      const error =
        c.error ?? (inv.state === "rejected" && inv.error !== undefined ? errorTextOf(inv.error) : undefined);
      const cached = c.cached ?? inv.cached;
      return {
        ...c,
        ...(error === undefined ? {} : { error }),
        ...(cached === true ? { cached: true } : {}),
      };
    });
  }
  const snap = snapshotTrace(trace);
  const byId = new Map<number, PlainInv>();
  for (const inv of snap.invocations) byId.set(inv.id, inv);
  const result: WorkflowCrossing[] = [];
  let seq = 0;
  for (const inv of snap.invocations) {
    if (!inv.isProvenancePoint) continue;
    const site = inv.scope;
    const at = site.indexOf("@");
    const op = at === -1 ? site : site.slice(0, at);
    result.push({
      key: `trace:${inv.id}`,
      invId: inv.id,
      seq: ++seq,
      op,
      site,
      state: inv.state,
      value: inv.value,
      ...(inv.error === undefined ? {} : { error: inv.error }),
      ...(inv.cached === true ? { cached: true } : {}),
      inv: {
        id: inv.id,
        metadata: inv.metadata,
        state: inv.state,
        error: inv.error,
        value: inv.value,
        cached: inv.cached,
        isProvenancePoint: inv.isProvenancePoint,
        parent: null,
      },
    });
  }
  // Attach parent chain lookup map only for fallback iteration inference.
  if (!prov?.hasEmission) {
    fallbackParentMap.set(result, byId);
  }
  return result;
}

const fallbackParentMap = new WeakMap<WorkflowCrossing[], Map<number, PlainInv>>();

function fallbackIterKeyOf(
  crossing: WorkflowCrossing,
  parentMap: Map<number, PlainInv> | undefined,
): string | undefined {
  let cur = parentMap?.get(crossing.invId);
  while (cur !== undefined && cur !== null) {
    const parent = cur.parent;
    if (parent !== null && parent.scope === "map") return `apply:${cur.id}`;
    cur = parent ?? undefined;
  }
  return undefined;
}

/* ── Mutable region container builder ── */

interface ContainerNode {
  readonly kind: "root" | "fanout";
  readonly id: number;
  readonly key: string;
  readonly scope: string;
  readonly graph: WireframeGraph;
  readonly nodeIdx?: number;
  readonly stageLabel?: string;
  readonly loop?: boolean;
  readonly iterations: Map<string, IterationBucket>;
  readonly iterOrder: Map<string, number>;
  readonly loopStepCounts: Map<string, number>;
  loopHeadSpan?: string;
  loopHeadCount: number;
  nextIterOrd: number;
}

interface PlacedLeaf {
  readonly kind: "leaf";
  readonly region: Extract<Region, { kind: "leaf" }>;
  readonly orderSeq: number;
  readonly crossing: WorkflowCrossing;
  readonly indexed: IndexedLeaf | undefined;
  readonly scopeKey: string;
  readonly iterIdx: number;
  readonly container: ContainerNode;
}

interface PlacedDecision {
  readonly kind: "decision";
  readonly region: Extract<Region, { kind: "decision" }>;
  readonly orderSeq: number;
  readonly mux?: { readonly graph: WireframeGraph; readonly nodeIdx: number; readonly node: MuxNode };
  readonly filter?: FilterSpec;
}

interface PlacedContainer {
  readonly kind: "fanout";
  readonly container: ContainerNode;
  readonly orderSeq: number;
}

type BucketItem = PlacedLeaf | PlacedDecision | PlacedContainer;

interface IterationBucket {
  readonly key: string;
  readonly iterIdx: number;
  readonly items: BucketItem[];
  readonly leavesByNodeIdx: Map<number, PlacedLeaf[]>;
  readonly decisionsBySpan: Map<string, PlacedDecision>;
  readonly childContainers: Map<string, ContainerNode>;
}

function makeBucket(key: string, iterIdx: number): IterationBucket {
  return {
    key,
    iterIdx,
    items: [],
    leavesByNodeIdx: new Map(),
    decisionsBySpan: new Map(),
    childContainers: new Map(),
  };
}

function minSeqOfContainer(c: ContainerNode): number {
  let min = Number.POSITIVE_INFINITY;
  for (const bucket of c.iterations.values()) {
    for (const item of bucket.items) {
      const seq = item.kind === "fanout" ? minSeqOfContainer(item.container) : item.orderSeq;
      if (seq < min) min = seq;
    }
  }
  return min;
}

/** Collect every leaf that produces a node's egress value inside one container instance. */
function egressLeavesOfNode(
  bucket: IterationBucket,
  graph: WireframeGraph,
  nodeIdx: number,
  filterSurvivors: ReadonlyMap<string, readonly PlacedLeaf[]>,
  containersByNode: ReadonlyMap<string, ContainerNode>,
  visited = new Set<number>(),
): PlacedLeaf[] {
  if (visited.has(nodeIdx)) return [];
  visited.add(nodeIdx);
  const node = graph.nodes[nodeIdx];
  if (node === undefined) return [];
  if (node.kind === "source" || node.kind === "sink" || node.kind === "opaque") {
    return bucket.leavesByNodeIdx.get(nodeIdx) ?? [];
  }
  if (node.kind === "fan") {
    if (node.op === "filter") {
      return [...(filterSurvivors.get(`${bucket.key}\0${node.span}`) ?? [])];
    }
    const child = containersByNode.get(`${bucket.key}\0${node.span}`);
    if (child === undefined) return [];
    const out: PlacedLeaf[] = [];
    const egressIdx = node.template?.egress;
    const egressWire =
      egressIdx === null || egressIdx === undefined || node.template === undefined
        ? undefined
        : node.template.wires.find((w) => w.consumer.node === egressIdx && w.consumer.slot === "out");
    for (const iter of sortedBuckets(child)) {
      if (egressWire !== undefined && node.template !== undefined) {
        for (const ref of egressWire.paramRefs) {
          if (ref.kind === "node") {
            out.push(
              ...egressLeavesOfNode(iter, node.template, ref.node, filterSurvivors, containersByNode, new Set()),
            );
          }
        }
      } else {
        for (const list of iter.leavesByNodeIdx.values()) out.push(...list);
      }
    }
    return out;
  }
  if (node.kind === "binder") {
    const child = containersByNode.get(`${bucket.key}\0${node.span}`);
    if (child === undefined) return [];
    const iters = sortedBuckets(child);
    const last = iters.at(-1);
    if (last === undefined) return [];
    const egressIdx = node.interior.egress;
    const egressWire =
      egressIdx === null
        ? undefined
        : node.interior.wires.find((w) => w.consumer.node === egressIdx && w.consumer.slot === "out");
    if (egressWire === undefined) return [];
    const out: PlacedLeaf[] = [];
    for (const ref of egressWire.paramRefs) {
      if (ref.kind === "node") {
        out.push(...egressLeavesOfNode(last, node.interior, ref.node, filterSurvivors, containersByNode, new Set()));
      } else if (ref.kind === "slot") {
        const paramIdx = node.params.indexOf(ref.name);
        if (paramIdx !== -1 && iters.length >= 2) {
          const prev = iters.at(-2)!;
          const recurIdx = node.interior.nodes.findIndex((n) => n.kind === "recur");
          if (recurIdx !== -1) {
            const recurWire = node.interior.wires.find(
              (w) => w.consumer.node === recurIdx && w.consumer.slot === `arg${paramIdx}`,
            );
            if (recurWire !== undefined) {
              for (const rref of recurWire.paramRefs) {
                if (rref.kind === "node") {
                  out.push(
                    ...egressLeavesOfNode(prev, node.interior, rref.node, filterSurvivors, containersByNode, new Set()),
                  );
                }
              }
            }
          }
        }
      }
    }
    return out;
  }
  if (node.kind === "mux") {
    const out: PlacedLeaf[] = [];
    for (const w of graph.wires) {
      if (w.consumer.node !== nodeIdx || !w.consumer.slot.startsWith("arm")) continue;
      for (const ref of w.paramRefs) {
        if (ref.kind === "node") {
          out.push(...egressLeavesOfNode(bucket, graph, ref.node, filterSurvivors, containersByNode, visited));
        }
      }
    }
    return out;
  }
  if (node.kind === "guard") {
    const out: PlacedLeaf[] = [];
    const armLeaves: PlacedLeaf[] = [];
    for (const w of graph.wires) {
      if (w.consumer.node !== nodeIdx || !w.consumer.slot.startsWith("arm")) continue;
      for (const ref of w.paramRefs) {
        if (ref.kind === "node") {
          armLeaves.push(...egressLeavesOfNode(bucket, graph, ref.node, filterSurvivors, containersByNode, visited));
        }
      }
    }
    const bodyWire = graph.wires.find((w) => w.consumer.node === nodeIdx && w.consumer.slot === "body");
    if (bodyWire !== undefined) {
      for (const ref of bodyWire.paramRefs) {
        if (ref.kind === "node") {
          const bodyLeaves = egressLeavesOfNode(bucket, graph, ref.node, filterSurvivors, containersByNode, visited);
          // A caught rejection routed out via the handler arm instead of the rejected body leaf.
          const resolved = bodyLeaves.filter((leaf) => leaf.region.state !== "rejected");
          out.push(...resolved);
          if (resolved.length < bodyLeaves.length) out.push(...armLeaves);
        }
      }
    }
    return out;
  }
  if (node.kind === "field") {
    const out: PlacedLeaf[] = [];
    for (const w of graph.wires) {
      if (w.consumer.node !== nodeIdx) continue;
      for (const ref of w.paramRefs) {
        if (ref.kind === "node") {
          out.push(...egressLeavesOfNode(bucket, graph, ref.node, filterSurvivors, containersByNode, visited));
        }
      }
    }
    return out;
  }
  return [];
}

function sortedBuckets(container: ContainerNode): IterationBucket[] {
  return [...container.iterations.values()].toSorted(
    (a, b) => (container.iterOrder.get(a.key) ?? 0) - (container.iterOrder.get(b.key) ?? 0),
  );
}

function matchCrossing(index: WireframeIndex, crossing: WorkflowCrossing): IndexedLeaf | undefined {
  if (crossing.site !== undefined) {
    const exact = index.bySpan.get(crossing.site);
    if (exact !== undefined && exact.length > 0) return exact[0];
    const norm = index.byNormSpan.get(stripSourcePrefix(crossing.site));
    if (norm !== undefined && norm.length > 0) return norm[0];
  }
  if (crossing.rootSite !== undefined) {
    const byRoot = index.byOpAndRoot.get(`${crossing.op}\0${stripSourcePrefix(crossing.rootSite)}`);
    if (byRoot !== undefined && byRoot.length > 0) return byRoot[0];
  }
  return undefined;
}

function materializeContainer(container: ContainerNode): Region[] {
  const bucket = container.iterations.get("root");
  if (bucket === undefined) return [];
  return materializeItems(bucket.items);
}

function materializeItems(items: readonly BucketItem[]): Region[] {
  const ordered = [...items].toSorted((a, b) => {
    const sa = a.kind === "fanout" ? minSeqOfContainer(a.container) : a.orderSeq;
    const sb = b.kind === "fanout" ? minSeqOfContainer(b.container) : b.orderSeq;
    return sa - sb;
  });
  return ordered.map((item): Region => {
    if (item.kind === "leaf") return item.region;
    if (item.kind === "decision") return item.region;
    const c = item.container;
    const iterations = sortedBuckets(c)
      .map((b) => materializeItems(b.items))
      .filter((body) => body.length > 0);
    return {
      kind: "fanout",
      id: c.id,
      scope: c.scope,
      stages: [{ label: c.stageLabel ?? c.scope, id: c.id }],
      iterations,
      incoming: Math.max(iterations.length, c.iterations.size),
      ...(c.loop === true ? { loop: true } : {}),
      inputs: [],
      outputs: [],
    };
  });
}

function derivePorts(roots: readonly Region[], edges: readonly RegionEdge[]): void {
  const frames = new Map<number, readonly number[]>();
  const scopes = new Map<number, string>();
  const fanouts: Extract<Region, { kind: "fanout" }>[] = [];
  const walk = (regions: readonly Region[], around: readonly number[]): void => {
    for (const region of regions) {
      frames.set(region.id, around);
      if (region.kind === "leaf") scopes.set(region.id, region.scope);
      if (region.kind === "fanout") {
        fanouts.push(region);
        for (const body of region.iterations) walk(body, [...around, region.id]);
      }
    }
  };
  walk(roots, []);

  const ports = new Map<string, Map<string, { producer: string; field?: string }>>();
  const add = (side: "in" | "out", frame: number, producer: string, field: string | undefined): void => {
    const tableKey = `${side}${frame}`;
    let table = ports.get(tableKey);
    if (table === undefined) ports.set(tableKey, (table = new Map()));
    table.set(`${producer}|${field ?? ""}`, field === undefined ? { producer } : { producer, field });
  };
  for (const e of edges) {
    if (e.kind !== "data") continue;
    const producer = scopes.get(e.from);
    if (producer === undefined) continue;
    const from = new Set(frames.get(e.from));
    const to = new Set(frames.get(e.to));
    for (const frame of to) if (!from.has(frame)) add("in", frame, producer, e.field);
    for (const frame of from) if (!to.has(frame)) add("out", frame, producer, e.field);
  }
  const sorted = (table: Map<string, { producer: string; field?: string }> | undefined) =>
    [...(table?.values() ?? [])].toSorted((a, b) =>
      a.producer === b.producer ? (a.field ?? "").localeCompare(b.field ?? "") : a.producer.localeCompare(b.producer),
    );
  for (const fanout of fanouts) {
    fanout.inputs = sorted(ports.get(`in${fanout.id}`));
    fanout.outputs = sorted(ports.get(`out${fanout.id}`));
  }
}

interface ScopeContext {
  readonly parent: ScopeContext | undefined;
  readonly container: ContainerNode;
  readonly bucket: IterationBucket;
  readonly graph: WireframeGraph;
  readonly nodeIdx: number | undefined;
  readonly node: FanNode | BinderNode | undefined;
  readonly iterIdx: number;
}

/** Project `(WireframeProgram, crossings)` into a canonical `RegionGraph`. */
function projectRegionGraph(trace: EvalTrace, prov: WorkflowProvenance | undefined): RegionGraph {
  const wf = prov?.wireframe;
  const crossings = crossingsForProjection(trace, prov);
  const parentMap = fallbackParentMap.get(crossings);
  const index = wf === undefined ? undefined : indexWireframe(wf);
  let nextSyntheticId = -2;
  const syntheticIdByKey = new Map<string, number>();
  const idFor = (key: string): number => {
    const existing = syntheticIdByKey.get(key);
    if (existing !== undefined) return existing;
    const id = nextSyntheticId--;
    syntheticIdByKey.set(key, id);
    return id;
  };

  const rootContainer: ContainerNode = {
    kind: "root",
    id: 0,
    key: "root",
    scope: "root",
    graph: wf?.main ?? { nodes: [], wires: [], egress: null },
    iterations: new Map([["root", makeBucket("root", 0)]]),
    iterOrder: new Map([["root", 0]]),
    loopStepCounts: new Map(),
    loopHeadCount: 0,
    nextIterOrd: 1,
  };
  const rootBucket = rootContainer.iterations.get("root")!;
  const containersByNode = new Map<string, ContainerNode>();
  const scopeCtxByBucket = new Map<string, ScopeContext>([
    [
      rootBucket.key,
      {
        parent: undefined,
        container: rootContainer,
        bucket: rootBucket,
        graph: rootContainer.graph,
        nodeIdx: undefined,
        node: undefined,
        iterIdx: 0,
      },
    ],
  ]);

  const placedLeaves: PlacedLeaf[] = [];
  const edges: RegionEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (from: number, to: number, kind: "data" | "control"): void => {
    if (from === to) return;
    const key = `${from}>${to}:${kind}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from, to, kind });
  };

  for (const crossing of crossings) {
    const indexed = index === undefined ? undefined : matchCrossing(index, crossing);
    const frameAncestors = (indexed?.ancestors ?? []).filter(
      (a): a is Extract<AncestorStep, { kind: "fan" | "binder" }> => a.kind === "fan" || a.kind === "binder",
    );
    const branchIndices =
      prov !== undefined && prov.hasEmission && crossing.ordinalPath !== undefined
        ? extractBranchIndices(crossing.ordinalPath, prov.rootCoord.length)
        : [];
    const fanCount = frameAncestors.filter((a) => a.kind === "fan").length;
    const alignedBranches =
      fanCount > 0 && branchIndices.length > fanCount ? branchIndices.slice(-fanCount) : branchIndices;
    let branchCursor = 0;

    let currentContainer = rootContainer;
    let currentBucket = rootBucket;
    let currentCtx = scopeCtxByBucket.get(rootBucket.key)!;

    for (const anc of frameAncestors) {
      const containerKey = `${currentBucket.key}\0${anc.node.span}`;
      let child = currentBucket.childContainers.get(anc.node.span);
      if (child === undefined) {
        child = {
          kind: "fanout",
          id: idFor(`fan:${containerKey}`),
          key: containerKey,
          scope: anc.node.span,
          graph: anc.kind === "fan" ? (anc.node.template ?? anc.graph) : anc.node.interior,
          nodeIdx: anc.nodeIdx,
          stageLabel: anc.kind === "binder" ? "loop" : anc.node.op,
          ...(anc.kind === "binder" ? { loop: true } : {}),
          iterations: new Map(),
          iterOrder: new Map(),
          loopStepCounts: new Map(),
          loopHeadCount: 0,
          nextIterOrd: 0,
        };
        currentBucket.childContainers.set(anc.node.span, child);
        containersByNode.set(containerKey, child);
        currentBucket.items.push({ kind: "fanout", container: child, orderSeq: crossing.seq });
      }

      let iterKey: string;
      let iterOrd: number;
      if (anc.kind === "fan") {
        const rawBranch = alignedBranches[branchCursor++];
        if (rawBranch !== undefined) {
          iterKey = `${child.key}#b:${rawBranch}`;
          iterOrd = rawBranch;
        } else {
          const fallbackKey = fallbackIterKeyOf(crossing, parentMap);
          if (fallbackKey !== undefined) {
            iterKey = `${child.key}#${fallbackKey}`;
            iterOrd = child.iterOrder.get(iterKey) ?? child.nextIterOrd++;
          } else {
            iterKey = `${child.key}#o:${child.nextIterOrd}`;
            iterOrd = child.nextIterOrd++;
          }
        }
      } else {
        const leafSpan = indexed?.node.span ?? crossing.site ?? crossing.op;
        const stepCount = child.loopStepCounts.get(leafSpan) ?? 0;
        if (child.loopHeadSpan === undefined) child.loopHeadSpan = leafSpan;
        if (leafSpan === child.loopHeadSpan) child.loopHeadCount = stepCount + 1;
        const iterIdx = Math.max(stepCount, Math.max(0, child.loopHeadCount - 1));
        child.loopStepCounts.set(leafSpan, stepCount + 1);
        iterKey = `${child.key}#i:${iterIdx}`;
        iterOrd = iterIdx;
      }

      let nextBucket = child.iterations.get(iterKey);
      if (nextBucket === undefined) {
        nextBucket = makeBucket(iterKey, iterOrd);
        child.iterations.set(iterKey, nextBucket);
        child.iterOrder.set(iterKey, iterOrd);
        scopeCtxByBucket.set(iterKey, {
          parent: currentCtx,
          container: child,
          bucket: nextBucket,
          graph: anc.kind === "fan" ? (anc.node.template ?? anc.graph) : anc.node.interior,
          nodeIdx: anc.nodeIdx,
          node: anc.node,
          iterIdx: iterOrd,
        });
      }
      currentContainer = child;
      currentBucket = nextBucket;
      currentCtx = scopeCtxByBucket.get(iterKey)!;
    }

    const meta = leafMetaOf(crossing);
    const region: Extract<Region, { kind: "leaf" }> = {
      kind: "leaf",
      id: crossing.invId,
      label: crossing.op,
      scope: crossing.site ?? crossing.op,
      nodeKind: "prompt",
      ...(meta === undefined ? {} : { meta }),
      ...(crossing.state === "resolved" && crossing.value !== undefined ? { value: crossing.value } : {}),
      state: crossing.state,
      ...(crossing.state === "rejected" && crossing.error !== undefined ? { error: crossing.error } : {}),
      ...(crossing.cached === true ? { cached: true } : {}),
    };
    const placed: PlacedLeaf = {
      kind: "leaf",
      region,
      orderSeq: crossing.seq,
      crossing,
      indexed,
      scopeKey: currentBucket.key,
      iterIdx: currentBucket.iterIdx,
      container: currentContainer,
    };
    placedLeaves.push(placed);
    currentBucket.items.push(placed);
    if (indexed !== undefined) {
      pushTo(currentBucket.leavesByNodeIdx, indexed.nodeIdx, placed);
    }
  }

  /* ── Discover filter decisions and positional survivor maps ── */
  const filterSurvivors = new Map<string, PlacedLeaf[]>();
  if (wf !== undefined && index !== undefined && prov !== undefined) {
    const visitBucketForFilters = (bucket: IterationBucket, graph: WireframeGraph): void => {
      for (const spec of discoverFilters(graph)) {
        if (spec.graph !== graph) continue;
        const upstreamContainer = containersByNode.get(`${bucket.key}\0${spec.upstreamFanSpan}`);
        if (upstreamContainer === undefined) continue;
        const upstreamBuckets = sortedBuckets(upstreamContainer);
        if (upstreamBuckets.length === 0) continue;
        const upstreamLeaves: PlacedLeaf[] = [];
        const verdicts: { kept: boolean; origins: number[] }[] = [];
        const survivors: PlacedLeaf[] = [];
        let maxSeq = 0;
        let complete = true;
        for (const [idx, upBucket] of upstreamBuckets.entries()) {
          const leaf = [...upBucket.leavesByNodeIdx.values()].flat()[0];
          if (leaf === undefined || leaf.region.state !== "resolved") {
            complete = false;
            break;
          }
          const kept = prov.verdictFor(spec.span, idx);
          if (kept === undefined) {
            complete = false;
            break;
          }
          upstreamLeaves.push(leaf);
          verdicts.push({ kept, origins: [leaf.region.id] });
          if (kept) survivors.push(leaf);
          if (leaf.orderSeq > maxSeq) maxSeq = leaf.orderSeq;
        }
        if (!complete || upstreamLeaves.length === 0) continue;
        const keptCount = verdicts.filter((v) => v.kept).length;
        const decisionId = idFor(`filter:${bucket.key}\0${spec.span}`);
        const decision: PlacedDecision = {
          kind: "decision",
          orderSeq: maxSeq + 0.5,
          filter: spec,
          region: {
            kind: "decision",
            id: decisionId,
            label: "filter",
            scope: spec.span,
            condition: `kept ${keptCount} of ${verdicts.length}`,
            verdicts,
          },
        };
        bucket.items.push(decision);
        bucket.decisionsBySpan.set(spec.span, decision);
        filterSurvivors.set(`${bucket.key}\0${spec.span}`, survivors);
        for (const upLeaf of upstreamLeaves) addEdge(upLeaf.region.id, decisionId, "data");
      }
      for (const child of bucket.childContainers.values()) {
        for (const iter of sortedBuckets(child)) visitBucketForFilters(iter, child.graph);
      }
    };
    visitBucketForFilters(rootBucket, wf.main);
  }

  /* ── Place mux decisions inside the bucket where their selector ran ── */
  const resolveSlotProducers = (ctx: ScopeContext, slotName: string): PlacedLeaf[] => {
    const node = ctx.node;
    if (node === undefined || ctx.parent === undefined || ctx.nodeIdx === undefined) return [];
    if (node.kind === "binder") {
      const paramIdx = node.params.indexOf(slotName);
      if (paramIdx !== -1) {
        if (ctx.iterIdx === 0) {
          const argWire = ctx.parent.graph.wires.find(
            (w) => w.consumer.node === ctx.nodeIdx && w.consumer.slot === `arg${paramIdx}`,
          );
          if (argWire === undefined) return [];
          return resolveWireProducers(ctx.parent, argWire);
        }
        const prevBucket = sortedBuckets(ctx.container)[ctx.iterIdx - 1];
        const recurIdx = ctx.graph.nodes.findIndex((n) => n.kind === "recur");
        if (prevBucket === undefined || recurIdx === -1) return [];
        const recurWire = ctx.graph.wires.find(
          (w) => w.consumer.node === recurIdx && w.consumer.slot === `arg${paramIdx}`,
        );
        const prevCtx = scopeCtxByBucket.get(prevBucket.key);
        if (recurWire === undefined || prevCtx === undefined) return [];
        return resolveWireProducers(prevCtx, recurWire);
      }
    }
    if (node.kind === "fan" && (node.elementParams?.includes(slotName) ?? false)) {
      const srcWire = ctx.parent.graph.wires.find(
        (w) => w.consumer.node === ctx.nodeIdx && w.consumer.slot === "source",
      );
      if (srcWire === undefined) return [];
      const out: PlacedLeaf[] = [];
      for (const ref of srcWire.paramRefs) {
        if (ref.kind !== "node") continue;
        const srcNode = ctx.parent.graph.nodes[ref.node];
        if (srcNode === undefined) continue;
        if (srcNode.kind === "fan" && srcNode.op === "filter") {
          const survivors = filterSurvivors.get(`${ctx.parent.bucket.key}\0${srcNode.span}`);
          const match = survivors?.[ctx.iterIdx];
          if (match !== undefined) out.push(match);
        } else if (srcNode.kind === "fan" && srcNode.lengthPreserving) {
          const upstreamContainer = containersByNode.get(`${ctx.parent.bucket.key}\0${srcNode.span}`);
          const upstreamIter =
            upstreamContainer === undefined ? undefined : sortedBuckets(upstreamContainer)[ctx.iterIdx];
          if (upstreamIter !== undefined) {
            for (const list of upstreamIter.leavesByNodeIdx.values()) out.push(...list);
          }
        } else {
          out.push(
            ...egressLeavesOfNode(
              ctx.parent.bucket,
              ctx.parent.graph,
              ref.node,
              filterSurvivors,
              containersByNode,
              new Set(),
            ),
          );
        }
      }
      return out;
    }
    if (node.captures.includes(slotName)) {
      const capWire = ctx.parent.graph.wires.find(
        (w) => w.consumer.node === ctx.nodeIdx && w.consumer.slot === `capture:${slotName}`,
      );
      if (capWire !== undefined) return resolveWireProducers(ctx.parent, capWire);
    }
    return [];
  };

  const resolveWireProducers = (ctx: ScopeContext, wire: Wire): PlacedLeaf[] => {
    const out: PlacedLeaf[] = [];
    for (const ref of wire.paramRefs) {
      if (ref.kind === "node") {
        out.push(...egressLeavesOfNode(ctx.bucket, ctx.graph, ref.node, filterSurvivors, containersByNode, new Set()));
      } else {
        out.push(...resolveSlotProducers(ctx, ref.name));
      }
    }
    return out;
  };

  if (wf !== undefined && prov !== undefined) {
    const visitBucketForMuxes = (bucket: IterationBucket, ctx: ScopeContext): void => {
      for (let i = 0; i < ctx.graph.nodes.length; i++) {
        const node = ctx.graph.nodes[i]!;
        if (node.kind !== "mux") continue;
        const selectorWires = ctx.graph.wires.filter(
          (w) => w.consumer.node === i && (w.consumer.slot === "selector" || w.consumer.slot.startsWith("selector")),
        );
        const selectorLeaves = selectorWires.flatMap((w) => resolveWireProducers(ctx, w));
        if (selectorLeaves.length === 0) continue;
        const maxSelectorSeq = Math.max(...selectorLeaves.map((l) => l.orderSeq));
        const decisionId = idFor(`mux:${bucket.key}\0${node.span}`);
        const condition = prov.conditions.get(node.span);
        const decision: PlacedDecision = {
          kind: "decision",
          orderSeq: maxSelectorSeq + 0.5,
          mux: { graph: ctx.graph, nodeIdx: i, node },
          region: {
            kind: "decision",
            id: decisionId,
            label: node.op,
            scope: node.span,
            ...(condition === undefined ? {} : { condition }),
          },
        };
        bucket.items.push(decision);
        bucket.decisionsBySpan.set(node.span, decision);
        for (const selLeaf of selectorLeaves) addEdge(selLeaf.region.id, decisionId, "data");
        // Connect decision control edges to any arm leaf that executed inside this iteration.
        for (const w of ctx.graph.wires) {
          if (w.consumer.node !== i || !w.consumer.slot.startsWith("arm")) continue;
          for (const ref of directRefsOfWire(w)) {
            for (const memberIdx of coneOfNode(ctx.graph, ref)) {
              for (const armLeaf of bucket.leavesByNodeIdx.get(memberIdx) ?? []) {
                addEdge(decisionId, armLeaf.region.id, "control");
              }
            }
          }
        }
      }
      for (const child of bucket.childContainers.values()) {
        for (const iter of sortedBuckets(child)) {
          const childCtx = scopeCtxByBucket.get(iter.key);
          if (childCtx !== undefined) visitBucketForMuxes(iter, childCtx);
        }
      }
    };
    visitBucketForMuxes(rootBucket, scopeCtxByBucket.get(rootBucket.key)!);
  }

  /* ── Dataflow edges between leaves from static wireframe wires ── */
  if (wf !== undefined) {
    for (const leaf of placedLeaves) {
      if (leaf.indexed === undefined) continue;
      const ctx = scopeCtxByBucket.get(leaf.scopeKey);
      if (ctx === undefined) continue;
      for (const wire of leaf.indexed.graph.wires) {
        if (wire.consumer.node !== leaf.indexed.nodeIdx) continue;
        for (const producer of resolveWireProducers(ctx, wire)) {
          addEdge(producer.region.id, leaf.region.id, "data");
        }
      }
    }
  }

  const roots = materializeContainer(rootContainer);

  /* ── Terminal statement output region ── */
  if (
    wf !== undefined &&
    prov !== undefined &&
    prov.settled &&
    prov.hasFinalValue &&
    prov.finalValue !== undefined &&
    wf.main.egress !== null
  ) {
    const outputValue = unboxScalar(prov.finalValue);
    const outRegion: Extract<Region, { kind: "output" }> = {
      kind: "output",
      id: OUTPUT_REGION_ID,
      value: outputValue,
      state: prov.finalState,
    };
    roots.push(outRegion);
    const egressWire = wf.main.wires.find((w) => w.consumer.node === wf.main.egress && w.consumer.slot === "out");
    if (egressWire !== undefined) {
      const rootCtx = scopeCtxByBucket.get(rootBucket.key)!;
      for (const producer of resolveWireProducers(rootCtx, egressWire)) {
        addEdge(producer.region.id, OUTPUT_REGION_ID, "data");
      }
    }
  }

  derivePorts(roots, edges);
  return { roots, edges, warnings: [] };
}

/** Project a run's `EvalTrace` (+ attached Arrival 0.14 `WorkflowProvenance`) into a `RegionGraph`. */
export function workflowToRegions(trace: EvalTrace): RegionGraph {
  return projectRegionGraph(trace, traceProvenance.get(trace));
}

/**
 * Incremental fold twin of `workflowToRegions`: absorbs crossing/trace revisions across ticks
 * and returns a `RegionGraph` strictly `toEqual` to `workflowToRegions(trace)`.
 */
export class WorkflowRegionFold {
  readonly #trace: EvalTrace;
  #seenRevision = -1;
  #seenSnapshotLen = -1;
  #cached: RegionGraph | undefined;

  constructor(trace: EvalTrace) {
    this.#trace = trace;
  }

  static fromTrace(trace: EvalTrace): RegionGraph {
    const fold = new WorkflowRegionFold(trace);
    fold.applyDelta();
    return fold.current();
  }

  applyDelta(): number {
    const prov = traceProvenance.get(this.#trace);
    if (prov !== undefined && prov.hasEmission) {
      const nextRev = prov.revision;
      const delta = this.#seenRevision === -1 ? nextRev : Math.max(0, nextRev - this.#seenRevision);
      if (delta > 0 || this.#cached === undefined) {
        this.#seenRevision = nextRev;
        this.#cached = undefined;
      }
      return delta;
    }
    const len = snapshotTrace(this.#trace).invocations.length;
    const rev = prov?.revision ?? 0;
    const delta =
      this.#seenSnapshotLen === -1
        ? len + rev
        : Math.max(0, len - this.#seenSnapshotLen) + Math.max(0, rev - this.#seenRevision);
    if (delta > 0 || this.#cached === undefined) {
      this.#seenSnapshotLen = len;
      this.#seenRevision = rev;
      this.#cached = undefined;
    }
    return delta;
  }

  current(): RegionGraph {
    if (this.#cached === undefined) {
      this.#cached = projectRegionGraph(this.#trace, traceProvenance.get(this.#trace));
    }
    return this.#cached;
  }
}
