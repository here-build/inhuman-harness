/**
 * Behavior runtime session backed by `@here.build/arrival` 0.14.6 `RustExecSession`.
 *
 * Replaces the legacy `AsyncLocalStorage` (`behaviorAls`), duplicate crossing
 * marshaller (`crossing.ts`), and eval loader (`eval.ts`). Every invocation runs
 * with its own `Ctx` closed directly into the capability's `symbol.native`
 * bodies — no ambient global or ALS slot exists.
 */
import {
  isSchemeValue,
  jsToScheme,
  parseSync,
  RustExecSession,
  toJS as schemeToJs,
  type EnvCapability,
  type SchemeValue,
} from "@here.build/arrival";
import type { CrossingLifecycleEventLite } from "@here.build/arrival/wasm-host";
import { ADict, APair, AString, ASymbol, nil, schemeFalse, schemeTrue } from "@here.build/arrival/reflect-internals";
import type { ToolContinuation } from "@inhuman.tools/harness-commons";
import type { SlotId } from "@inhuman.tools/harness-contract/schema";

import { PluginSurfaceError } from "./surface-error.js";

const TAG = "%plugin-surface";

export class Sym {
  constructor(readonly name: string) {}
}

export class Dict {
  constructor(readonly entries: Readonly<Record<string, Val>>) {}
}

export class Lambda {
  constructor(
    readonly call: (...args: unknown[]) => Promise<unknown>,
    readonly source = "",
  ) {}
}

export class Proc {
  constructor(
    readonly name: string,
    readonly call: (args: readonly Val[], kw: ReadonlyMap<string, Val>, frame: Frame) => Val,
    /** Host function crossed directly through Arrival's membrane. */
    readonly hostFn?: (...args: unknown[]) => unknown,
  ) {}
}

export class SchemaV {
  constructor(
    /** JSON Schema the model sees for this shape. */
    readonly json: Readonly<Record<string, unknown>>,
    readonly check: (value: Val) => string | null,
    /** An object field under this schema may be absent. */
    readonly optional = false,
  ) {}
}

export class Refusal {
  constructor(readonly message: string) {}
}

export class Marked {
  constructor(
    readonly value: Val,
    readonly marks: readonly string[],
  ) {}
}

export class RetrySignal extends Error {
  constructor() {
    super("guard retry");
    this.name = "RetrySignal";
  }
}

export type Val = boolean | number | string | Sym | Dict | Lambda | Proc | SchemaV | Refusal | Marked | readonly Val[];

/** One admitted read or outbound send. `value` is what replay hands back. */
export type DeliveryRecord = {
  readonly id: string;
  readonly name: string;
  readonly payload: string;
  readonly value: Val;
};

export type NotifyBoundary = "" | "turn-start" | "turn-end" | "round-start" | "round-end";

export type Frame = {
  bindings: Map<string, Val>;
  parent: Frame | null;
  ctx: Ctx;
};

export type Mode = "register" | "run" | "pure" | "closed";

export type Ctx = {
  /** Revoked when the owning daemon abandons this invocation. */
  signal?: AbortSignal;
  mode: Mode;
  agentId: string;
  sourceText: string;
  file: string;
  root: string;
  read: (path: string) => string;
  config: Dict;
  proposals: Val[] | null;
  hostAuthority: boolean;
  lineage: string[];
  notify: ((mode: "ambient" | "activating" | "origin", message: string, boundary: NotifyBoundary) => void) | null;
  onMethod: ((receiver: string, method: string, kw: ReadonlyMap<string, Val>) => Val | Promise<Val>) | null;
  admit: ((id: string) => Val) | null;
  replay: boolean;
  /** Replay answers admits from these records by id. */
  recorded: ReadonlyMap<string, DeliveryRecord>;
  /** Prefix for delivery ids, so equal payloads in two invocations stay distinct. */
  invocationId: string;
  deliveries: DeliveryRecord[];
  originAtoms: string[];
  environment: ReadonlyMap<string, Proc>;
  cancelled: boolean;
  boundary: NotifyBoundary;
  /**
   * True only inside a guard that has not called `invoke` yet. Hooks and
   * guards past `invoke` cannot ask for a retry.
   */
  retryable: boolean;
  registry: Registry;
  /** Synchronous void telemetry hook forwarded to `RustExecSession`. */
  onCrossing?: (event: CrossingLifecycleEventLite) => void;
};

export type GuardPoint = "read" | "write" | "shell" | "edit" | "mcp" | "agent" | "turn" | "round";

export type ToolDecl = {
  readonly name: string;
  readonly expose: "procedure" | "tool" | "both";
  readonly description: string;
  readonly toolClass: string;
  /** Mustache lines the TUI paints. Null when `define/tool` omits the face. */
  readonly question: string | null;
  readonly effect: string | null;
  readonly caption: string | null;
  readonly continuation: ToolContinuation;
  readonly triggersReactLoop: boolean;
  /** Skips the license floor. Default false. */
  readonly isSideChannel: boolean;
  /** Model face. Omitted `define/tool` rows are symbols. */
  readonly representation: "tool" | "symbol" | "both";
  readonly input: SchemaV | null;
  readonly handler: Lambda;
  readonly reentrantDepth: number;
  readonly declarationId: string;
};

export type GuardDecl = {
  readonly point: GuardPoint;
  readonly matchers: readonly string[];
  readonly guardCapability: "narrow" | "replace";
  readonly contract: "" | "redaction" | "summarize";
  readonly handler: Lambda;
  readonly reentrantDepth: number;
  /** Consent hash. Empty when the program registered no guard. */
  readonly hash: string;
  readonly program: string;
  readonly declarationId: string;
  readonly source: string;
};

export type HookDecl = {
  readonly point: GuardPoint;
  readonly matchers: readonly string[];
  readonly pre: Lambda | null;
  readonly post: Lambda | null;
  readonly postFail: Lambda | null;
  readonly reentrantDepth: number;
  readonly declarationId: string;
};

export type ReducerDecl = {
  readonly initial: Lambda;
  readonly reduce: Lambda;
  readonly hostOnly: Lambda | null;
};

export type MethodDecl = {
  readonly name: string;
  readonly kind: "query" | "mutation";
  readonly input: SchemaV;
  readonly output: SchemaV;
  readonly handler: Lambda;
  readonly reentrantDepth: number;
};

export type SubscriberDecl = {
  readonly name: string;
  readonly webhook: string;
};

export type UiSlotDecl = {
  readonly slot: SlotId;
  readonly handler: Lambda;
  readonly declarationId: string;
};

export type Registry = {
  readonly agentId: string;
  readonly revision: string;
  readonly tools: Map<string, ToolDecl>;
  readonly guards: GuardDecl[];
  readonly hooks: HookDecl[];
  reducer: ReducerDecl | null;
  readonly methods: Map<string, MethodDecl>;
  readonly uiSlots: Map<SlotId, UiSlotDecl>;
  readonly subscribers: SubscriberDecl[];
  /** Every module the program read, entry first: path to source text. */
  readonly loaded: Map<string, string>;
  readonly config: Dict;
  readonly environment: Map<string, Proc>;
};

export type LoadOptions = {
  readonly agentId: string;
  readonly source: string;
  readonly filename: string;
  readonly revision: string;
  readonly root: string;
  readonly read: (path: string) => string;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly kind: "behavior" | "state";
  readonly environment?: ReadonlyMap<string, Proc>;
  readonly onCrossing?: (event: CrossingLifecycleEventLite) => void;
};

export function emptyRegistry(agentId: string, revision: string, config: Dict): Registry {
  return {
    agentId,
    revision,
    tools: new Map(),
    guards: [],
    hooks: [],
    reducer: null,
    methods: new Map(),
    uiSlots: new Map(),
    subscribers: [],
    loaded: new Map(),
    config,
    environment: new Map(),
  };
}

export function toJS(value: Val): unknown {
  if (value instanceof Sym) return { symbol: value.name };
  if (value instanceof Dict) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value.entries)) out[key] = toJS(entry);
    return out;
  }
  if (value instanceof Refusal) return { refusal: value.message };
  if (value instanceof Marked) return { value: toJS(value.value), marks: [...value.marks] };
  if (value instanceof Lambda || value instanceof Proc || value instanceof SchemaV) {
    return { form: value.constructor.name };
  }
  if (Array.isArray(value)) return value.map((entry) => toJS(entry));
  return value;
}

export function deepEqual(left: Val, right: Val): boolean {
  return JSON.stringify(toJS(left)) === JSON.stringify(toJS(right));
}

export function dictGet(value: Val, key: string): Val {
  PluginSurfaceError.invariant(value instanceof Dict, `expected dict for :${key}`);
  return value.entries[key] ?? false;
}

export function asString(value: Val, what: string): string {
  PluginSurfaceError.invariant(typeof value === "string", `${what} must be a string`);
  return value;
}

export function unwrap(value: Val): {
  readonly value: Val;
  readonly marks: readonly string[];
} {
  if (value instanceof Marked) return { value: value.value, marks: value.marks };
  return { value, marks: [] };
}

export function plainOf(value: unknown): unknown {
  return isSchemeValue(value) ? schemeToJs(value as SchemeValue) : value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const EMPTY_FRAME: Frame = { bindings: new Map(), parent: null, ctx: null as never };

/** Convert an Arrival value (boxed `SchemeValue` or plain JS) to a behavior `Val`. */
export function fromArrival(value: unknown): Val {
  if (isSchemeValue(value)) return fromArrival(schemeToJs(value as SchemeValue));
  if (value == null) return false;
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "function") {
    const fn = value as (...args: unknown[]) => unknown;
    return new Proc(
      "crossed",
      (args) => {
        const out = fn(...args.map((arg) => toJS(arg)));
        PluginSurfaceError.invariant(!(out instanceof Promise), "crossed procedure is pending");
        return fromArrival(out);
      },
      fn,
    );
  }
  if (Array.isArray(value)) return value.map((entry) => fromArrival(entry));
  if (isPlainObject(value)) {
    const tag = value[TAG];
    if (tag === "refusal" && typeof value.message === "string") return new Refusal(value.message);
    if (tag === "marked" && Array.isArray(value.marks)) {
      return new Marked(fromArrival(value.value), value.marks.map(String));
    }
    const entries: Record<string, Val> = {};
    for (const [key, entry] of Object.entries(value)) entries[key] = fromArrival(entry);
    return new Dict(entries);
  }
  PluginSurfaceError.invariant(false, "value did not cross");
}

/** Convert a behavior `Val` to a plain JS value suitable for `RustExecSession` callable arguments. */
export function toArrivalPlain(value: Val): unknown {
  if (value === false || value === true || typeof value === "number" || typeof value === "string") return value;
  if (value instanceof Sym) return value.name;
  if (value instanceof Refusal) return { [TAG]: "refusal", message: value.message };
  if (value instanceof Marked) {
    return { [TAG]: "marked", value: toArrivalPlain(value.value), marks: [...value.marks] };
  }
  if (value instanceof Dict) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value.entries)) out[key] = toArrivalPlain(entry);
    return out;
  }
  if (value instanceof Proc) {
    if (value.hostFn != null) return value.hostFn;
    return (...args: unknown[]) => toArrivalPlain(value.call(args.map(fromArrival), new Map(), EMPTY_FRAME));
  }
  if (Array.isArray(value)) return value.map(toArrivalPlain);
  PluginSurfaceError.invariant(false, "value did not cross");
}

/** Convert a behavior data `Val` into a boxed `SchemeValue` (`APair` lists so `list?`/`append` hold). */
export function toArrivalScheme(runCtx: Parameters<typeof jsToScheme>[0], value: Val): SchemeValue {
  if (value === false) return schemeFalse;
  if (value === true) return schemeTrue;
  if (typeof value === "number") return jsToScheme(runCtx, value) as SchemeValue;
  if (typeof value === "string") return new AString(value);
  if (value instanceof Sym) return new ASymbol(value.name);
  if (value instanceof Refusal) {
    return dictScheme(runCtx, { [TAG]: "refusal", message: value.message });
  }
  if (value instanceof Marked) {
    return dictScheme(runCtx, { [TAG]: "marked", value: value.value, marks: [...value.marks] });
  }
  if (value instanceof Dict) return dictScheme(runCtx, value.entries);
  if (Array.isArray(value)) {
    let tail: SchemeValue = nil;
    for (let index = value.length - 1; index >= 0; index -= 1) {
      tail = new APair(toArrivalScheme(runCtx, value[index] ?? false), tail);
    }
    return tail;
  }
  PluginSurfaceError.invariant(false, "procedure is not data");
}

function dictScheme(runCtx: Parameters<typeof jsToScheme>[0], entries: Readonly<Record<string, Val>>): ADict {
  const pairs: Array<readonly [AString, SchemeValue]> = [];
  for (const [key, entry] of Object.entries(entries)) {
    pairs.push([new AString(key), toArrivalScheme(runCtx, entry)]);
  }
  return new ADict(pairs);
}

/** JSON data as a behavior value. `null` is `#f`. */
export function jsonToVal(raw: unknown): Val {
  if (raw == null) return false;
  if (typeof raw === "boolean" || typeof raw === "number" || typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw.map((entry) => jsonToVal(entry));
  PluginSurfaceError.invariant(typeof raw === "object", "value must be JSON data");
  const entries: Record<string, Val> = {};
  for (const [key, value] of Object.entries(raw)) entries[key] = jsonToVal(value);
  return new Dict(entries);
}

export function configDict(raw: Readonly<Record<string, unknown>> | undefined): Dict {
  const value = jsonToVal(raw ?? {});
  return value instanceof Dict ? value : new Dict({});
}

export function makeCtx(opts: {
  readonly mode: Mode;
  readonly agentId: string;
  readonly sourceText: string;
  readonly file: string;
  readonly root: string;
  readonly read: (path: string) => string;
  readonly config: Dict;
  readonly registry: Registry;
  readonly environment?: ReadonlyMap<string, Proc>;
  readonly onCrossing?: (event: CrossingLifecycleEventLite) => void;
}): Ctx {
  return {
    mode: opts.mode,
    agentId: opts.agentId,
    sourceText: opts.sourceText,
    file: opts.file,
    root: opts.root,
    read: opts.read,
    config: opts.config,
    proposals: null,
    hostAuthority: false,
    lineage: [],
    notify: null,
    onMethod: null,
    admit: null,
    replay: false,
    recorded: new Map(),
    invocationId: "",
    deliveries: [],
    originAtoms: [],
    environment: opts.environment ?? new Map(),
    cancelled: false,
    boundary: "",
    retryable: true,
    registry: opts.registry,
    onCrossing: opts.onCrossing,
  };
}

export function frameOf(ctx: Ctx): Frame {
  return { bindings: new Map(), parent: null, ctx };
}

export type Collector = {
  readonly collectOnly: boolean;
  loading: boolean;
  readonly slots: ((...args: unknown[]) => Promise<unknown>)[];
  readonly rawSlots: SchemeValue[];
  pendingArgs: readonly Val[];
  pendingProcs: Proc[];
};

export class BehaviorErrorBox extends Error {
  constructor(readonly original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "BehaviorErrorBox";
  }
}

export function unwrapBehaviorError(error: unknown): unknown {
  let cursor: unknown = error;
  for (let depth = 0; depth < 8 && cursor != null; depth += 1) {
    if (cursor instanceof BehaviorErrorBox) return cursor.original;
    cursor = typeof cursor === "object" && "cause" in cursor ? (cursor as { cause?: unknown }).cause : null;
  }
  return error;
}

export type SessionHandle = {
  readonly session: RustExecSession;
  readonly collector: Collector;
  callSlot(slot: number, args: readonly Val[], callCtx?: Ctx): Promise<Val>;
  clearCtx(): void;
  dispose(): void;
};

export type ProgramTemplate = {
  readonly source: string;
  readonly filename: string;
  readonly environmentNames: readonly string[];
};

export type LambdaBinding = {
  readonly template: ProgramTemplate;
  readonly slot: number;
  readonly defaultCall: (...args: unknown[]) => Promise<unknown>;
  currentCtx: Ctx | null;
};

const lambdaBindings = new WeakMap<Lambda, LambdaBinding>();

export function bindLambda(lambda: Lambda, binding: LambdaBinding): void {
  lambdaBindings.set(lambda, binding);
}

export function bindingOf(lambda: Lambda): LambdaBinding | undefined {
  return lambdaBindings.get(lambda);
}

export type CapabilityFactory = (getCtx: () => Ctx, collector: Collector | null) => EnvCapability;

let capabilityFactory: CapabilityFactory | null = null;

export function installCapabilityFactory(factory: CapabilityFactory): void {
  capabilityFactory = factory;
}

export function behaviorPrelude(names: readonly string[]): string {
  const lines = ["(define configuration (behavior/configuration))"];
  for (const name of names) {
    PluginSurfaceError.invariant(/^[\w!$%&*+./:<=>?^~-]+$/u.test(name), `unbound ${name}`);
    lines.push(`(define (${name} . args) (behavior/env-call ${JSON.stringify(name)} args))`);
  }
  return lines.join("\n");
}

export async function openBehaviorSession(
  template: ProgramTemplate,
  ctx: Ctx,
  collecting: boolean,
): Promise<SessionHandle> {
  PluginSurfaceError.invariant(capabilityFactory != null, "behavior capability not initialized");
  const collector: Collector = {
    collectOnly: collecting,
    loading: true,
    slots: [],
    rawSlots: [],
    pendingArgs: [],
    pendingProcs: [],
  };
  let currentCtx: Ctx | null = ctx;
  const getCtx = (): Ctx => {
    PluginSurfaceError.invariant(currentCtx != null, "behavior session has no active context");
    return currentCtx;
  };
  const cap = capabilityFactory(getCtx, collector);
  const session = await RustExecSession.create({
    capabilities: [cap],
  });
  try {
    await session.exec(behaviorPrelude(template.environmentNames), {
      signal: ctx.signal,
      onCrossing: ctx.onCrossing,
    });
    await session.exec(template.source, {
      signal: ctx.signal,
      onCrossing: ctx.onCrossing,
    });
    collector.loading = false;
    currentCtx = null;
    const clearCtx = (): void => {
      currentCtx = null;
      collector.pendingArgs = [];
      collector.pendingProcs = [];
    };
    const callSlot = async (slot: number, args: readonly Val[], callCtx?: Ctx): Promise<Val> => {
      PluginSurfaceError.invariant(slot >= 0 && slot < collector.rawSlots.length, "behavior handler slot missing");
      const active = callCtx ?? ctx;
      currentCtx = active;
      collector.pendingArgs = args;
      collector.pendingProcs = [];
      try {
        const argExprs = args.map((arg, index) => {
          if (arg instanceof Proc) {
            const procId = collector.pendingProcs.push(arg) - 1;
            return `(lambda __bargs (behavior/proc-call ${procId} __bargs))`;
          }
          return `(behavior/arg ${index})`;
        });
        const values = await session.exec(`((behavior/slot ${slot}) ${argExprs.join(" ")})`, {
          signal: active.signal,
          onCrossing: active.onCrossing,
        });
        return fromArrival(values.at(-1));
      } finally {
        clearCtx();
      }
    };
    return {
      session,
      collector,
      callSlot,
      clearCtx,
      dispose: () => {
        clearCtx();
        session.dispose();
      },
    };
  } catch (error) {
    currentCtx = null;
    session.dispose();
    throw unwrapBehaviorError(error);
  }
}

const MAX_POOLED_SESSIONS = 64;

type PooledEntry = {
  readonly key: string;
  readonly handle: SessionHandle;
};

const idleByKey = new Map<string, PooledEntry[]>();
const idleLru = new Set<PooledEntry>();
let poolGeneration = 0;

function behaviorPoolKey(template: ProgramTemplate, config: Dict): string {
  return JSON.stringify([template.filename, template.source, template.environmentNames, toJS(config)]);
}

async function checkoutBehaviorSession(
  template: ProgramTemplate,
  ctx: Ctx,
): Promise<{ readonly key: string; readonly handle: SessionHandle; readonly generation: number }> {
  const key = behaviorPoolKey(template, ctx.config);
  const bucket = idleByKey.get(key);
  if (bucket != null && bucket.length > 0) {
    const entry = bucket.pop()!;
    idleLru.delete(entry);
    if (bucket.length === 0) idleByKey.delete(key);
    return { key, handle: entry.handle, generation: poolGeneration };
  }
  const generation = poolGeneration;
  const handle = await openBehaviorSession(template, ctx, true);
  return { key, handle, generation };
}

function returnBehaviorSession(
  checked: { readonly key: string; readonly handle: SessionHandle; readonly generation: number },
  discard: boolean,
): void {
  checked.handle.clearCtx();
  if (discard || checked.generation !== poolGeneration) {
    checked.handle.dispose();
    return;
  }
  const entry: PooledEntry = { key: checked.key, handle: checked.handle };
  let bucket = idleByKey.get(checked.key);
  if (bucket == null) {
    bucket = [];
    idleByKey.set(checked.key, bucket);
  }
  bucket.push(entry);
  idleLru.add(entry);
  while (idleLru.size > MAX_POOLED_SESSIONS) {
    const oldest = idleLru.values().next().value;
    if (oldest == null) break;
    idleLru.delete(oldest);
    const oldBucket = idleByKey.get(oldest.key);
    if (oldBucket != null) {
      const idx = oldBucket.indexOf(oldest);
      if (idx >= 0) oldBucket.splice(idx, 1);
      if (oldBucket.length === 0) idleByKey.delete(oldest.key);
    }
    oldest.handle.dispose();
  }
}

/** Dispose all warm pooled `RustExecSession` instances and clear the pool. */
export function clearBehaviorSessionPool(): void {
  poolGeneration += 1;
  for (const entry of idleLru) {
    entry.handle.dispose();
  }
  idleLru.clear();
  idleByKey.clear();
}

if (typeof process !== "undefined" && typeof process.once === "function") {
  process.once("exit", clearBehaviorSessionPool);
}

/** Invoke a single slot on a warm pooled `RustExecSession`. */
export async function invokePooledSlot(
  template: ProgramTemplate,
  slot: number,
  args: readonly Val[],
  ctx: Ctx,
): Promise<Val> {
  ctx.signal?.throwIfAborted();
  const checked = await checkoutBehaviorSession(template, ctx);
  let discard = false;
  try {
    const result = await checked.handle.callSlot(slot, args, ctx);
    ctx.signal?.throwIfAborted();
    return result;
  } catch (error) {
    if (ctx.signal?.aborted) discard = true;
    throw unwrapBehaviorError(error);
  } finally {
    returnBehaviorSession(checked, discard);
  }
}

export function hasForbiddenJsonParse(source: string): boolean {
  const seen = new WeakSet<object>();
  const walk = (node: unknown): boolean => {
    if (node == null || typeof node !== "object") return false;
    if (seen.has(node)) return false;
    seen.add(node);
    const rec = node as { kind?: unknown; __name__?: unknown; literalForms?: unknown; byKey?: unknown };
    if (rec.kind === "symbol" && rec.__name__ === "JSON.parse") return true;
    if (node instanceof APair) return walk(node.car) || walk(node.cdr);
    if (Array.isArray(node)) return node.some(walk);
    if (Array.isArray(rec.literalForms) && rec.literalForms.some(walk)) return true;
    if (rec.byKey instanceof Map) {
      for (const entry of rec.byKey.values()) {
        if (walk(entry)) return true;
      }
    }
    return false;
  };
  return walk(parseSync(source));
}

export async function applyLambda(lambda: Lambda, args: readonly Val[], ctx: Ctx): Promise<Val> {
  ctx.signal?.throwIfAborted();
  const binding = bindingOf(lambda);
  if (binding == null || lambda.call !== binding.defaultCall) {
    let promise: Promise<unknown>;
    if (binding != null) {
      const prev = binding.currentCtx;
      binding.currentCtx = ctx;
      try {
        promise = lambda.call(...args.map(toArrivalPlain));
      } finally {
        binding.currentCtx = prev;
      }
    } else {
      promise = lambda.call(...args.map(toArrivalPlain));
    }
    try {
      const result = await promise;
      ctx.signal?.throwIfAborted();
      return fromArrival(result);
    } catch (error) {
      throw unwrapBehaviorError(error);
    }
  }
  return invokePooledSlot(binding.template, binding.slot, args, ctx);
}

/** Run multiple invocations of lambdas from the same template on one warm pooled `RustExecSession`. */
export async function withProgramSession<T>(
  lambda: Lambda,
  ctx: Ctx,
  body: (call: (target: Lambda, args: readonly Val[]) => Promise<Val>) => Promise<T>,
): Promise<T> {
  const binding = bindingOf(lambda);
  if (binding == null) {
    return body((target, args) => applyLambda(target, args, ctx));
  }
  const checked = await checkoutBehaviorSession(binding.template, ctx);
  let discard = false;
  try {
    return await body(async (target, args) => {
      ctx.signal?.throwIfAborted();
      const targetBinding = bindingOf(target);
      if (targetBinding == null || targetBinding.template !== binding.template || target.call !== targetBinding.defaultCall) {
        return applyLambda(target, args, ctx);
      }
      try {
        const result = await checked.handle.callSlot(targetBinding.slot, args, ctx);
        ctx.signal?.throwIfAborted();
        return result;
      } catch (error) {
        if (ctx.signal?.aborted) discard = true;
        throw unwrapBehaviorError(error);
      }
    });
  } catch (error) {
    if (ctx.signal?.aborted) discard = true;
    throw error;
  } finally {
    returnBehaviorSession(checked, discard);
  }
}
