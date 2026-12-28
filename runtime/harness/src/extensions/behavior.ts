/**
 * Behavior is an Arrival 0.14.6 capability executed on `RustExecSession`.
 *
 * Every author-facing verb is a `symbol.native` function whose `inputRest`
 * receives evaluated `SchemeValue`s directly (symbols, `AKeywordSymbol`s,
 * dicts, schemas, closures). No `symbol.macro`, no `AsyncLocalStorage`, and
 * no source-text slicing are needed. Each load/call binds its own `Ctx` by
 * closure inside `createBehaviorCapability(ctx, collector)`.
 */
import { ArrivalError, EnvCapability, parse, RustExecSession, type SchemeValue } from "@here.build/arrival";
import { schemaCapability } from "@here.build/arrival/capabilities/schema";
import { APair, ASymbol, nil, schemeFalse, schemeTrue } from "@here.build/arrival/reflect-internals";
import { isOptionalTag, stripOptionalSuffix, tagToJsonSchema } from "@here.build/arrival/schema-tag";
import { SLOT_IDS, type SlotId } from "@inhuman.tools/harness-contract/schema";
import { toolContinuationSchema } from "@inhuman.tools/plugin-sdk";

import {
  asString,
  BehaviorErrorBox,
  behaviorPrelude,
  bindingOf,
  bindLambda,
  configDict,
  Dict,
  emptyRegistry,
  frameOf,
  fromArrival,
  hasForbiddenJsonParse,
  installCapabilityFactory,
  invokePooledSlot,
  Lambda,
  makeCtx,
  plainOf,
  Refusal,
  SchemaV,
  toArrivalPlain,
  toArrivalScheme,
  unwrapBehaviorError,
  type Collector,
  type Ctx,
  type GuardPoint,
  type LoadOptions,
  type MethodDecl,
  type ProgramTemplate,
  type Registry,
  type ToolDecl,
  type Val,
} from "./behavior-session.js";
import { programDigest } from "./consent.js";
import { ExamProgramError, PluginSurfaceError } from "./surface-error.js";

const SLOT_ID_SET = new Set<string>(SLOT_IDS);
const GUARD_POINT_SET = new Set<GuardPoint>(["read", "write", "shell", "edit", "mcp", "agent", "turn", "round"]);

function isKeywordValue(value: unknown): string | null {
  if (value == null || typeof value !== "object") return null;
  const rec = value as { kind?: unknown; __name__?: unknown };
  if (rec.kind !== "symbol" || typeof rec.__name__ !== "string") return null;
  return rec.__name__.startsWith(":") ? rec.__name__.slice(1) : null;
}

function splitKeywords(
  args: readonly unknown[],
  allowed: readonly string[] | "any",
): { positional: unknown[]; kw: Map<string, unknown> } {
  const positional: unknown[] = [];
  const kw = new Map<string, unknown>();
  for (let index = 0; index < args.length; index += 1) {
    const key = isKeywordValue(args[index]);
    if (key == null) {
      positional.push(args[index]);
      continue;
    }
    PluginSurfaceError.invariant(allowed === "any" || allowed.includes(key), `unknown keyword :${key}`);
    const value = args[index + 1];
    PluginSurfaceError.invariant(
      value !== undefined && isKeywordValue(value) == null,
      `keyword :${key} needs a value`,
    );
    PluginSurfaceError.invariant(!kw.has(key), `duplicate keyword :${key}`);
    kw.set(key, value);
    index += 1;
  }
  return { positional, kw };
}

function registerCtx(ctx: Ctx, collector: Collector | null, what: string): boolean {
  if (collector != null && collector.collectOnly && collector.loading) return false;
  PluginSurfaceError.invariant(ctx.mode === "register", `callback-time registration: ${what}`);
  return true;
}

function liveCtx(ctx: Ctx, what: string): Ctx {
  PluginSurfaceError.invariant(ctx.mode !== "closed", `${what} outside a behavior run`);
  ctx.signal?.throwIfAborted();
  return ctx;
}

function recordSlot(
  ctx: Ctx,
  collector: Collector | null,
  template: ProgramTemplate | null,
  value: unknown,
  what: string,
): Lambda {
  const fn = plainOf(value);
  PluginSurfaceError.invariant(typeof fn === "function", `${what} must be a lambda`);
  const callable = fn as (...args: unknown[]) => Promise<unknown>;
  const slot =
    collector != null
      ? (() => {
          collector.rawSlots.push(value as SchemeValue);
          return collector.slots.push(callable) - 1;
        })()
      : -1;
  if (template == null || slot < 0) return new Lambda(callable);
  const defaultCall = async (...args: unknown[]): Promise<unknown> => {
    const active =
      bindingOf(lambda)?.currentCtx ??
      makeCtx({
        mode: "run",
        agentId: ctx.agentId,
        sourceText: ctx.sourceText,
        file: ctx.file,
        root: ctx.root,
        read: ctx.read,
        config: ctx.config,
        registry: ctx.registry,
        environment: ctx.environment,
        onCrossing: ctx.onCrossing,
      });
    return toArrivalPlain(await invokePooledSlot(template, slot, args.map(fromArrival), active));
  };
  const lambda: Lambda = new Lambda(defaultCall);
  bindLambda(lambda, { template, slot, defaultCall, currentCtx: null });
  return lambda;
}

function makeBehaviorCapability(
  getCtx: () => Ctx,
  collector: Collector | null,
  template: ProgramTemplate | null,
): EnvCapability {
  return EnvCapability.define("behavior", {
    deps: [schemaCapability],
    symbols: (symbol, sz) => ({
      "define/tool": symbol.native`define/tool`(
        { input: [], inputRest: sz.schemeValue, output: [sz.schemeValue] },
        function (...args: unknown[]) {
          const ctx = getCtx();
          const registering = registerCtx(ctx, collector, "define/tool");
          const { positional, kw } = splitKeywords(args, [
            "description",
            "expose",
            "input",
            "handler",
            "class",
            "reentrant-depth",
            "triggers-react-loop",
            "continuation",
            "continuation-note",
            "is-side-channel",
            "representation",
            "question",
            "effect",
            "caption",
          ]);
          PluginSurfaceError.invariant(positional.length === 1, "define/tool needs a name");
          const handler = kw.get("handler");
          PluginSurfaceError.invariant(handler != null, "define/tool requires :handler");
          const lambda = recordSlot(ctx, collector, template, handler, "define/tool handler");
          if (registering) registerTool(ctx, positional[0], kw, lambda);
          return schemeFalse;
        },
      ),
      "define/guard": symbol.native`define/guard`(
        { input: [], inputRest: sz.schemeValue, output: [sz.schemeValue] },
        function (...args: unknown[]) {
          const ctx = getCtx();
          const registering = registerCtx(ctx, collector, "define/guard");
          const { positional, kw } = splitKeywords(args, [
            "point",
            "paths",
            "capability",
            "contract",
            "handler",
            "reentrant-depth",
          ]);
          PluginSurfaceError.invariant(positional.length === 0, "define/guard takes keywords");
          const pointRaw = token(kw.get("point"));
          PluginSurfaceError.invariant(
            pointRaw != null && GUARD_POINT_SET.has(pointRaw as GuardPoint),
            "define/guard :point must be read, write, shell, edit, mcp, agent, turn, or round",
          );
          const point = pointRaw as GuardPoint;
          const pathsRaw = kw.get("paths");
          const matchers = missing(pathsRaw) ? [] : stringList(pathsRaw, ":paths");
          const capRaw = kw.get("capability");
          const guardCapability = missing(capRaw) ? "narrow" : token(capRaw);
          PluginSurfaceError.invariant(
            guardCapability === "narrow" || guardCapability === "replace",
            ":capability must be narrow or replace",
          );
          const contractRaw = kw.get("contract");
          const contract = missing(contractRaw) ? "" : token(contractRaw);
          PluginSurfaceError.invariant(
            contract === "" || contract === "redaction" || contract === "summarize",
            ":contract must be redaction or summarize",
          );
          const handlerRaw = kw.get("handler");
          PluginSurfaceError.invariant(!missing(handlerRaw), "define/guard requires :handler");
          const handler = recordSlot(ctx, collector, template, handlerRaw, "define/guard handler");
          if (registering) {
            ctx.registry.guards.push({
              point,
              matchers,
              guardCapability,
              contract,
              handler,
              reentrantDepth: depthOf(kw.get("reentrant-depth")),
              hash: programDigest(ctx.registry.loaded),
              program: ctx.file,
              declarationId: `guard:${point}:${ctx.registry.guards.length}`,
              source: ctx.sourceText,
            });
          }
          return schemeFalse;
        },
      ),
      "hook/round": symbol.native`hook/round`(
        { input: [], inputRest: sz.schemeValue, output: [sz.schemeValue] },
        function (...args: unknown[]) {
          const ctx = getCtx();
          const registering = registerCtx(ctx, collector, "hook");
          const { positional, kw } = splitKeywords(args, ["pre", "post", "post-fail", "reentrant-depth"]);
          const preRaw = kw.get("pre");
          const postRaw = kw.get("post");
          const failRaw = kw.get("post-fail");
          PluginSurfaceError.invariant(
            !missing(preRaw) || !missing(postRaw) || !missing(failRaw),
            "hook requires a position",
          );
          PluginSurfaceError.invariant(positional.length <= 1, "too many positional arguments");
          const pre = optionalLambda(ctx, collector, template, preRaw, ":pre");
          const post = optionalLambda(ctx, collector, template, postRaw, ":post");
          const postFail = optionalLambda(ctx, collector, template, failRaw, ":post-fail");
          if (registering) {
            ctx.registry.hooks.push({
              point: "round",
              matchers: positional[0] === undefined ? [] : stringList(positional[0], "matchers"),
              pre,
              post,
              postFail,
              reentrantDepth: depthOf(kw.get("reentrant-depth")),
              declarationId: `hook:round:${ctx.registry.hooks.length}`,
            });
          }
          return schemeFalse;
        },
      ),
      "define/reducer": symbol.native`define/reducer`(
        { input: [], inputRest: sz.schemeValue, output: [sz.schemeValue] },
        function (...args: unknown[]) {
          const ctx = getCtx();
          const registering = registerCtx(ctx, collector, "define/reducer");
          const { positional, kw } = splitKeywords(args, ["initial", "reduce", "host-only"]);
          PluginSurfaceError.invariant(positional.length === 0, "define/reducer takes keywords");
          const initialRaw = kw.get("initial");
          const reduceRaw = kw.get("reduce");
          PluginSurfaceError.invariant(
            initialRaw != null && reduceRaw != null,
            "reducer requires :initial and :reduce",
          );
          if (registering) PluginSurfaceError.invariant(ctx.registry.reducer == null, "multiple reducers");
          const initial = recordSlot(ctx, collector, template, initialRaw, ":initial");
          const reduce = recordSlot(ctx, collector, template, reduceRaw, ":reduce");
          const hostOnly = optionalLambda(ctx, collector, template, kw.get("host-only"), ":host-only");
          if (registering) {
            ctx.registry.reducer = { initial, reduce, hostOnly };
          }
          return schemeFalse;
        },
      ),
      "define/method": symbol.native`define/method`(
        { input: [], inputRest: sz.schemeValue, output: [sz.schemeValue] },
        function (...args: unknown[]) {
          const ctx = getCtx();
          const registering = registerCtx(ctx, collector, "define/method");
          const { positional, kw } = splitKeywords(args, ["kind", "input", "output", "handler", "reentrant-depth"]);
          PluginSurfaceError.invariant(positional.length === 1, "define/method needs a name");
          const inputRaw = kw.get("input");
          const outputRaw = kw.get("output");
          const handlerRaw = kw.get("handler");
          PluginSurfaceError.invariant(
            !missing(inputRaw) && !missing(outputRaw) && !missing(handlerRaw),
            "method requires :input, :output, and :handler",
          );
          const handler = recordSlot(ctx, collector, template, handlerRaw, "method handler");
          if (registering) registerMethod(ctx, positional[0], kw, inputRaw, outputRaw, handler);
          return schemeFalse;
        },
      ),
      "define/ui-slot": symbol.native`define/ui-slot`(
        { input: [], inputRest: sz.schemeValue, output: [sz.schemeValue] },
        function (...args: unknown[]) {
          const ctx = getCtx();
          const registering = registerCtx(ctx, collector, "define/ui-slot");
          const { positional, kw } = splitKeywords(args, ["render", "handler"]);
          PluginSurfaceError.invariant(
            positional.length === 1 || positional.length === 2,
            "define/ui-slot needs a slot id and handler",
          );
          const slotRaw = token(positional[0]);
          PluginSurfaceError.invariant(
            slotRaw != null && SLOT_ID_SET.has(slotRaw),
            `unknown ui-slot ${String(slotRaw ?? "")}`,
          );
          const slotId = slotRaw as SlotId;
          const positionalHandler = positional.length === 2 ? positional[1] : undefined;
          const kwRender = kw.get("render");
          const kwHandler = kw.get("handler");
          PluginSurfaceError.invariant(
            !(kwRender !== undefined && kwHandler !== undefined),
            "define/ui-slot accepts :render or :handler, not both",
          );
          const keywordHandler = kwHandler ?? kwRender;
          PluginSurfaceError.invariant(
            !(positionalHandler !== undefined && keywordHandler !== undefined),
            "define/ui-slot accepts a positional handler or keyword handler, not both",
          );
          const handlerRaw = positionalHandler ?? keywordHandler;
          PluginSurfaceError.invariant(handlerRaw != null, "define/ui-slot requires a handler lambda");
          const handler = recordSlot(ctx, collector, template, handlerRaw, "define/ui-slot handler");
          if (registering) {
            PluginSurfaceError.invariant(!ctx.registry.uiSlots.has(slotId), `duplicate ui-slot ${slotId}`);
            ctx.registry.uiSlots.set(slotId, {
              slot: slotId,
              handler,
              declarationId: `ui-slot:${slotId}`,
            });
          }
          return schemeFalse;
        },
      ),
      "behavior/slot": symbol.native`behavior/slot`(
        { input: [sz.schemeValue], output: [sz.schemeValue] },
        function (index: unknown) {
          const slot = plainOf(index);
          PluginSurfaceError.invariant(
            collector != null && typeof slot === "number" && slot >= 0 && slot < collector.rawSlots.length,
            "behavior handler slot missing",
          );
          return collector.rawSlots[slot]!;
        },
      ),
      "behavior/arg": symbol.native`behavior/arg`(
        { input: [sz.schemeValue], output: [sz.schemeValue] },
        function (index: unknown) {
          const i = plainOf(index);
          PluginSurfaceError.invariant(
            collector != null && typeof i === "number" && i >= 0 && i < collector.pendingArgs.length,
            "behavior arg missing",
          );
          return toArrivalScheme(this.runCtx, collector.pendingArgs[i] ?? false);
        },
      ),
      "behavior/proc-call": symbol.native`behavior/proc-call`(
        { input: [sz.schemeValue, sz.schemeValue], output: [sz.schemeValue] },
        async function (index: unknown, args: unknown) {
          const i = plainOf(index);
          PluginSurfaceError.invariant(
            collector != null && typeof i === "number" && i >= 0 && i < collector.pendingProcs.length,
            "behavior proc missing",
          );
          const proc = collector.pendingProcs[i]!;
          const list = fromArrival(args);
          const items = Array.isArray(list) ? list : [];
          if (proc.hostFn != null) {
            return toArrivalScheme(this.runCtx, fromArrival(await proc.hostFn(...items.map(toArrivalPlain))));
          }
          return toArrivalScheme(this.runCtx, await proc.call(items, new Map(), frameOf(getCtx())));
        },
      ),
      "behavior/configuration": symbol.native`behavior/configuration`(
        { input: [], output: [sz.schemeValue] },
        function () {
          return toArrivalScheme(this.runCtx, getCtx().config);
        },
      ),
      "behavior/env-call": symbol.native`behavior/env-call`(
        { input: [sz.schemeValue, sz.schemeValue], output: [sz.schemeValue] },
        function (name: unknown, args: unknown) {
          const active = liveCtx(getCtx(), "environment");
          const key = asString(fromArrival(name), "environment");
          const proc = active.environment.get(key);
          PluginSurfaceError.invariant(proc != null, `unbound ${key}`);
          const list = fromArrival(args);
          return toArrivalScheme(this.runCtx, proc.call(Array.isArray(list) ? list : [], new Map(), frameOf(active)));
        },
      ),
      "behavior/exam-call": symbol.native`behavior/exam-call`(
        { input: [sz.schemeValue, sz.schemeValue], output: [sz.schemeValue] },
        async function (name: unknown, args: unknown) {
          const active = liveCtx(getCtx(), "exam/call");
          const key = typeof name === "string" ? name : asString(fromArrival(name), "exam binding");
          const proc = active.registry.environment.get(key);
          PluginSurfaceError.invariant(proc != null, `exam environment lacks ${key}`);
          const list = fromArrival(args);
          try {
            const result = proc.call(Array.isArray(list) ? list : [], new Map(), frameOf(active)) as Val | Promise<Val>;
            return toArrivalScheme(this.runCtx, await result);
          } catch (error) {
            throw new ExamPortFailure(error);
          }
        },
      ),
      "exam/capture": symbol.native`exam/capture`(
        { input: [sz.schemeValue], output: [sz.schemeValue] },
        async function (program: unknown) {
          const source = asString(fromArrival(program), "exam program");
          try {
            return toArrivalScheme(this.runCtx, await captureExam(source));
          } catch (error) {
            throw new BehaviorErrorBox(error);
          }
        },
      ),
      "exam/require-stamp": symbol.native`exam/require-stamp`(
        { input: [sz.schemeValue], output: [sz.schemeValue] },
        function (program: unknown) {
          const source = asString(fromArrival(program), "exam lambda");
          try {
            requireExamStamp(source);
            return toArrivalScheme(this.runCtx, source);
          } catch (error) {
            throw new BehaviorErrorBox(error);
          }
        },
      ),
      "exam/apply": symbol.native`exam/apply`(
        { input: [sz.schemeValue], output: [sz.schemeValue] },
        async function (source: unknown) {
          const text = asString(fromArrival(source), "exam lambda");
          try {
            const ctx = liveCtx(getCtx(), "exam/apply");
            const parsed = await parse(text, "exam-lambda.scm");
            const form = (Array.isArray(parsed) ? parsed[0] : parsed) as SchemeValue;
            const params = lambdaParams(text, form);
            const unbound = params.filter((name) => !ctx.registry.environment.has(name));
            PluginSurfaceError.invariant(unbound.length === 0, `exam environment lacks ${unbound.join(", ")}`);
            const prelude = params
              .map((name) => `(define (${name} . args) (behavior/exam-call ${JSON.stringify(name)} args))`)
              .join("\n");
            const examCtx: Ctx = { ...ctx, mode: "run" };
            const session = await RustExecSession.create({
              capabilities: [makeBehaviorCapability(() => examCtx, null, null), examJsonCapability],
              signal: ctx.signal,
              onCrossing: ctx.onCrossing,
            });
            let result: Val;
            try {
              await session.exec(prelude);
              const values = await session.exec(`(${text} ${params.join(" ")})`);
              result = fromArrival(values.at(-1));
            } catch (rawError) {
              const portFailure = findExamPortFailure(rawError);
              if (portFailure !== null) {
                throw portFailure.portCause instanceof Error ? portFailure.portCause : new Error(portFailure.message);
              }
              const error = unwrapBehaviorError(rawError);
              if (error instanceof PluginSurfaceError || error instanceof ExamProgramError) throw error;
              if (error instanceof ArrivalError || error instanceof Error) throw new ExamProgramError("apply", error);
              throw new ExamProgramError("apply", new Error(String(error)));
            } finally {
              examCtx.mode = "closed";
              session.dispose();
            }
            return toArrivalScheme(this.runCtx, result);
          } catch (error) {
            throw new BehaviorErrorBox(error);
          }
        },
      ),
      "exam/require-verdict": symbol.native`exam/require-verdict`(
        { input: [sz.schemeValue], output: [sz.schemeValue] },
        function (value: unknown) {
          try {
            return toArrivalScheme(this.runCtx, requireExamVerdict(fromArrival(value)));
          } catch (error) {
            throw new BehaviorErrorBox(error);
          }
        },
      ),
      "state/propose": symbol.native`state/propose`(
        { input: [sz.schemeValue], output: [sz.schemeValue] },
        function (action: unknown) {
          const active = liveCtx(getCtx(), "state/propose");
          PluginSurfaceError.invariant(active.mode !== "pure" && active.proposals != null, "reducer cannot propose");
          active.proposals.push(fromArrival(action));
          return schemeFalse;
        },
      ),
      refuse: symbol.native`refuse`({ input: [sz.schemeValue], output: [sz.schemeValue] }, function (message: unknown) {
        return toArrivalScheme(this.runCtx, new Refusal(asString(fromArrival(message), "refuse")));
      }),
      "call/method": symbol.native`call/method`(
        { input: [], inputRest: sz.schemeValue, output: [sz.schemeValue] },
        async function (...args: unknown[]) {
          const active = liveCtx(getCtx(), "call/method");
          PluginSurfaceError.invariant(active.mode !== "pure" && active.onMethod != null, "no method destination");
          const { positional, kw } = splitKeywords(args, "any");
          PluginSurfaceError.invariant(positional.length === 2, "call/method");
          const kwargs = new Map<string, Val>();
          for (const [key, value] of kw) kwargs.set(key, fromArrival(value));
          return toArrivalScheme(
            this.runCtx,
            await active.onMethod(nameOf(positional[0], "receiver"), nameOf(positional[1], "method"), kwargs),
          );
        },
      ),
      "self/notify": symbol.native`self/notify`(
        { input: [], inputRest: sz.schemeValue, output: [sz.schemeValue] },
        function (...args: unknown[]) {
          notify(liveCtx(getCtx(), "self/notify"), args);
          return schemeFalse;
        },
      ),
      "dict-put": symbol.native`dict-put`(
        { input: [sz.schemeValue, sz.schemeValue, sz.schemeValue], output: [sz.schemeValue] },
        function (base: unknown, key: unknown, value: unknown) {
          const record = fromArrival(base);
          PluginSurfaceError.invariant(record instanceof Dict, "dict-put");
          return toArrivalScheme(
            this.runCtx,
            new Dict({ ...record.entries, [asString(fromArrival(key), "key")]: fromArrival(value) }),
          );
        },
      ),
    }),
  });
}

installCapabilityFactory((getCtx, collector) => makeBehaviorCapability(getCtx, collector, null));

export async function loadProgram(opts: LoadOptions): Promise<Registry> {
  const config = configDict(opts.config);
  const registry = emptyRegistry(opts.agentId, opts.revision, config);
  if (opts.environment != null) {
    for (const [name, proc] of opts.environment) registry.environment.set(name, proc);
  }
  registry.loaded.set(opts.filename, opts.source);
  const ctx = makeCtx({
    mode: "register",
    agentId: opts.agentId,
    sourceText: opts.source,
    file: opts.filename,
    root: opts.root,
    read: opts.read,
    config,
    registry,
    environment: opts.environment,
    onCrossing: opts.onCrossing,
  });
  const template: ProgramTemplate = {
    source: opts.source,
    filename: opts.filename,
    environmentNames: [...registry.environment.keys()],
  };
  const collector: Collector = {
    collectOnly: false,
    loading: true,
    slots: [],
    rawSlots: [],
    pendingArgs: [],
    pendingProcs: [],
  };
  const cap = makeBehaviorCapability(() => ctx, collector, template);
  const session = await RustExecSession.create({
    capabilities: [cap],
    onCrossing: opts.onCrossing,
  });
  try {
    await session.exec(behaviorPrelude(template.environmentNames));
    await session.exec(template.source);
    collector.loading = false;
  } finally {
    ctx.mode = "closed";
    session.dispose();
  }
  PluginSurfaceError.invariant(
    opts.kind !== "state" ||
      (!(registry.tools.size > 0 || registry.guards.length > 0 || registry.hooks.length > 0) &&
        registry.reducer != null),
    () =>
      registry.tools.size > 0 || registry.guards.length > 0 || registry.hooks.length > 0
        ? "state module cannot register tools, guards, or hooks"
        : "state module requires one reducer",
  );
  PluginSurfaceError.invariant(!hasForbiddenJsonParse(opts.source), "JSON.parse is host schema repair, not a plugin");
  return registry;
}

function registerTool(ctx: Ctx, name: unknown, kw: ReadonlyMap<string, unknown>, handler: Lambda): void {
  const id = token(name);
  PluginSurfaceError.invariant(id != null, "tool name must be a symbol");
  const exposeRaw = kw.get("expose");
  const exposeName = missing(exposeRaw) ? "procedure" : token(exposeRaw);
  PluginSurfaceError.invariant(
    exposeName === "procedure" || exposeName === "tool" || exposeName === "both",
    ":expose must be procedure, tool, or both",
  );
  const descriptionRaw = kw.get("description");
  const descriptionText = missing(descriptionRaw) ? "" : asString(fromArrival(descriptionRaw), "description");
  const inputRaw = kw.get("input");
  const schema = missing(inputRaw) ? null : schemaOfTag(plainOf(inputRaw), ":input");
  PluginSurfaceError.invariant(
    !((exposeName === "tool" || exposeName === "both") && (descriptionText.trim() === "" || schema == null)),
    "exposed tool requires :description and :input",
  );
  PluginSurfaceError.invariant(!ctx.registry.tools.has(id), `duplicate tool ${id}`);
  const toolClassRaw = kw.get("class");
  const className = missing(toolClassRaw) ? "" : token(toolClassRaw);
  PluginSurfaceError.invariant(className != null, ":class");
  const legacyTrigger = kw.has("triggers-react-loop") ? booleanOf(kw.get("triggers-react-loop")) : true;
  const continuationRaw = kw.get("continuation");
  const noteRaw = kw.get("continuation-note");
  const policy = toolContinuationSchema.safeParse({
    kind: missing(continuationRaw) ? (legacyTrigger ? "observation" : "none") : token(continuationRaw),
    ...(missing(noteRaw) ? {} : { note: plainOf(noteRaw) }),
  });
  PluginSurfaceError.invariant(
    policy.success,
    ":continuation must be observation, auxiliary, or none; only auxiliary accepts :continuation-note",
  );
  const decl: ToolDecl = {
    name: id,
    expose: exposeName,
    description: descriptionText,
    toolClass: className,
    question: faceOf(kw.get("question")),
    effect: faceOf(kw.get("effect")),
    caption: faceOf(kw.get("caption")),
    continuation: policy.data,
    triggersReactLoop: policy.data.kind === "observation",
    isSideChannel: sideChannelOf(kw.get("is-side-channel")),
    representation: representationOf(kw.get("representation")),
    input: schema,
    handler,
    reentrantDepth: depthOf(kw.get("reentrant-depth")),
    declarationId: `tool:${id}`,
  };
  ctx.registry.tools.set(id, decl);
}

function registerMethod(
  ctx: Ctx,
  name: unknown,
  kw: ReadonlyMap<string, unknown>,
  inputRaw: unknown,
  outputRaw: unknown,
  handler: Lambda,
): void {
  const id = token(name);
  PluginSurfaceError.invariant(id != null, "method name");
  const kindName = token(kw.get("kind"));
  PluginSurfaceError.invariant(
    kindName === "query" || kindName === "mutation" || kindName === "command",
    "method :kind must be query or mutation",
  );
  PluginSurfaceError.invariant(!ctx.registry.methods.has(id), `duplicate method ${id}`);
  const decl: MethodDecl = {
    name: id,
    kind: kindName === "command" ? "mutation" : kindName,
    input: schemaOfTag(plainOf(inputRaw), ":input"),
    output: schemaOfTag(plainOf(outputRaw), ":output"),
    handler,
    reentrantDepth: depthOf(kw.get("reentrant-depth")),
  };
  ctx.registry.methods.set(id, decl);
}

function optionalLambda(
  ctx: Ctx,
  collector: Collector | null,
  template: ProgramTemplate | null,
  value: unknown,
  what: string,
): Lambda | null {
  if (missing(value)) return null;
  return recordSlot(ctx, collector, template, value, what);
}

function notify(ctx: Ctx, args: readonly unknown[]): void {
  PluginSurfaceError.invariant(args.length === 1 || args.length === 2, "self/notify");
  if (args.length === 1) {
    const message = fromArrival(args[0]);
    PluginSurfaceError.invariant(typeof message === "string", "self/notify message must be a string");
    ctx.originAtoms.push(message);
    ctx.notify?.("origin", message, ctx.boundary);
    return;
  }
  const mode = token(args[0]);
  const message = fromArrival(args[1]);
  PluginSurfaceError.invariant(mode === "ambient" || mode === "activating", "self/notify mode");
  PluginSurfaceError.invariant(ctx.notify != null, "no notification destination");
  PluginSurfaceError.invariant(mode !== "activating" || ctx.boundary !== "turn-end", "activating at turn end");
  PluginSurfaceError.invariant(
    mode !== "activating" || (typeof message === "string" && message.trim() !== ""),
    "activating requires a message",
  );
  PluginSurfaceError.invariant(mode !== "activating" || !ctx.cancelled, "canceled work is not reactivated");
  ctx.notify(mode, typeof message === "string" ? message : "", ctx.boundary);
}

/** Names the exam calls but does not close over. Validate binds them at apply. */
const STAMP_PORT = "tasks/write-completion-verdict";
const WORLD_PORTS = new Set([
  "read_file",
  "grep",
  "glob",
  "list_dir",
  "fff_search",
  "shell",
  "agent/ask",
  "tool/call",
  "mcp/call",
]);
const EXAM_PORTS = new Set([...WORLD_PORTS, STAMP_PORT]);

type WireBuilder = typeof import("@here.build/arrival/provenance").buildWireframe;

async function captureExam(source: string): Promise<string> {
  const { buildWireframe } = await import("@here.build/arrival/provenance");
  const parsed = await parse(source, "exam.scm").catch((error: unknown) => {
    if (error instanceof Error && (error.name === "ParseError" || error.name === "Unterminated")) {
      throw new ExamProgramError("capture", error);
    }
    throw error;
  });
  const forms = flattenExamForms((Array.isArray(parsed) ? parsed : [parsed]) as SchemeValue[]);
  if (forms.length === 0) throw new ExamProgramError("capture", new Error("the program is empty"));
  if (forms.some(isDefineForm)) return closedForm(buildWireframe, desugarExamDefines(forms));
  if (forms.length === 1) return closedForm(buildWireframe, forms[0]!);
  const params: string[] = [];
  const seen = new Set<string>();
  const bodies: string[] = [];
  for (const form of forms) {
    const part = splitLambda(closedForm(buildWireframe, form));
    for (const name of part.params) {
      if (seen.has(name)) continue;
      seen.add(name);
      params.push(name);
    }
    bodies.push(part.body);
  }
  return `(lambda (${params.join(" ")}) ${bodies.join(" ")})`;
}

function closedForm(buildWireframe: WireBuilder, form: SchemeValue): string {
  const wire = buildWireframe([form], {
    classifier: { metaOf: () => undefined },
    isBaseName: (name: string) => !EXAM_PORTS.has(name),
  });
  const out = wire.main.egress;
  if (out == null) {
    throw new ExamProgramError(
      "capture",
      new Error(
        'validationProgram produces no value — finish with an expression such as (tasks/write-completion-verdict ok "evidence")',
      ),
    );
  }
  const feeding = wire.main.wires.find((edge) => edge.consumer.node === out);
  PluginSurfaceError.invariant(feeding != null, "exam program has no lambda");
  return feeding.source;
}

function isDefineForm(form: SchemeValue): boolean {
  return form instanceof APair && form.car instanceof ASymbol && form.car.__name__ === "define";
}

function makeExamList(items: readonly SchemeValue[]): SchemeValue {
  let tail: SchemeValue = nil;
  for (let i = items.length - 1; i >= 0; i -= 1) tail = new APair(items[i]!, tail);
  return tail;
}

function desugarExamDefines(forms: readonly SchemeValue[]): SchemeValue {
  const last = forms[forms.length - 1]!;
  if (isDefineForm(last)) {
    throw new ExamProgramError(
      "capture",
      new Error(
        'validationProgram ends with (define ...) and returns no verdict — finish with (tasks/write-completion-verdict ok "evidence")',
      ),
    );
  }
  const bindings: SchemeValue[] = [];
  const stepSymbols: ASymbol[] = [];
  for (let i = 0; i < forms.length - 1; i += 1) {
    const form = forms[i]!;
    if (form instanceof APair && isDefineForm(form)) {
      const rest = form.cdr;
      if (!(rest instanceof APair)) {
        throw new ExamProgramError("capture", new Error("malformed (define ...) in validationProgram"));
      }
      const target = rest.car;
      const bodyTail = rest.cdr;
      if (target instanceof ASymbol) {
        if (!(bodyTail instanceof APair) || bodyTail.cdr !== nil) {
          throw new ExamProgramError(
            "capture",
            new Error(`(define ${String(target.__name__)} ...) expects a single value expression`),
          );
        }
        bindings.push(makeExamList([target, bodyTail.car as SchemeValue]));
      } else if (target instanceof APair && target.car instanceof ASymbol) {
        if (!(bodyTail instanceof APair)) {
          throw new ExamProgramError(
            "capture",
            new Error(`(define (${String(target.car.__name__)} ...) ...) requires a body`),
          );
        }
        bindings.push(
          makeExamList([target.car, new APair(new ASymbol("lambda"), new APair(target.cdr as SchemeValue, bodyTail))]),
        );
      } else {
        throw new ExamProgramError("capture", new Error("unsupported (define ...) target in validationProgram"));
      }
    } else {
      const stepSym = new ASymbol(`__exam_step_${stepSymbols.length}`);
      stepSymbols.push(stepSym);
      bindings.push(makeExamList([stepSym, form]));
    }
  }
  const body =
    stepSymbols.length === 0
      ? last
      : makeExamList([
          new ASymbol("if"),
          makeExamList([
            new ASymbol("and"),
            ...stepSymbols.map((sym) => makeExamList([new ASymbol("or"), sym, schemeTrue])),
          ]),
          last,
          schemeFalse,
        ]);
  return makeExamList([new ASymbol("letrec*"), makeExamList(bindings), body]);
}

function flattenExamForms(forms: readonly SchemeValue[]): SchemeValue[] {
  const out: SchemeValue[] = [];
  const walk = (form: SchemeValue): void => {
    if (!(form instanceof APair) || !(form.car instanceof ASymbol) || form.car.__name__ !== "begin") {
      out.push(form);
      return;
    }
    let cursor: unknown = form.cdr;
    while (cursor instanceof APair) {
      walk(cursor.car as SchemeValue);
      cursor = cursor.cdr;
    }
    PluginSurfaceError.invariant(cursor === nil, "improper list");
  };
  for (const form of forms) walk(form);
  return out;
}

function splitLambda(source: string): { params: string[]; body: string } {
  const matched = /^\(lambda \(([^)]*)\) ([\s\S]*)\)$/u.exec(source);
  PluginSurfaceError.invariant(matched != null, "exam program has no lambda");
  const raw = matched[1]!;
  return { params: raw === "" ? [] : raw.split(" "), body: matched[2]! };
}

function itemsOf(value: unknown): unknown[] {
  const items: unknown[] = [];
  let cursor: unknown = value;
  while (cursor instanceof APair) {
    items.push(cursor.car);
    cursor = cursor.cdr;
  }
  PluginSurfaceError.invariant(cursor === nil, "improper list");
  return items;
}

function lambdaParams(source: string, form: SchemeValue): string[] {
  const items = itemsOf(form);
  const head = items[0];
  PluginSurfaceError.invariant(head instanceof ASymbol && head.__name__ === "lambda", "exam lambda is not a lambda");
  return itemsOf(items[1]).map((item) => {
    PluginSurfaceError.invariant(
      item instanceof ASymbol && typeof item.__name__ === "string",
      `exam lambda parameter in ${source}`,
    );
    return item.__name__;
  });
}

class ExamPortFailure extends Error {
  readonly portCause: unknown;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "ExamPortFailure";
    this.portCause = cause;
  }
}

function findExamPortFailure(error: unknown): ExamPortFailure | null {
  let cursor: unknown = error;
  for (let depth = 0; depth < 8 && cursor != null; depth += 1) {
    if (cursor instanceof ExamPortFailure) return cursor;
    cursor = typeof cursor === "object" && "cause" in cursor ? (cursor as { cause?: unknown }).cause : null;
  }
  return null;
}

function requireExamStamp(source: string): void {
  if (!splitLambda(source).params.includes(STAMP_PORT)) {
    throw new ExamProgramError(
      "capture",
      new Error(
        `validationProgram does not call (${STAMP_PORT} ok "evidence") — returning a boolean or value alone does not record a verdict`,
      ),
    );
  }
}

function requireExamVerdict(value: Val): Val {
  if (Array.isArray(value) && value.length === 2 && typeof value[0] === "boolean" && typeof value[1] === "string") {
    return value;
  }
  throw new ExamProgramError(
    "apply",
    new Error(
      `validationProgram returned a non-verdict value instead of calling (${STAMP_PORT} ok "evidence") on every branch`,
    ),
  );
}

const examJsonCapability = EnvCapability.define("harness/exam-json", {
  symbols: (symbol, sz) => ({
    "json/parse": symbol.rosetta`json/parse: parse a JSON string into Arrival data (dicts, lists, primitives)`(
      {
        input: [sz.string],
        output: [sz.pipe(sz.dynamic)],
        effectful: false,
        cacheClass: "pure",
      },
      function (raw: string): unknown {
        try {
          return JSON.parse(raw) as unknown;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`json/parse: invalid JSON (${detail})`);
        }
      },
    ),
    "json/stringify": symbol.rosetta`json/stringify: serialize an Arrival value to a JSON string`(
      {
        input: [sz.dynamic],
        output: [sz.pipe(sz.string)],
        effectful: false,
        cacheClass: "pure",
      },
      function (value): string {
        return JSON.stringify(plainOf(value));
      },
    ),
  }),
});

function schemaOfTag(tag: unknown, what: string): SchemaV {
  if (isOptionalTag(tag)) {
    const inner = schemaOfTag(stripOptionalSuffix(tag), what);
    return new SchemaV(inner.json, inner.check, true);
  }
  if (typeof tag === "string") return scalarSchema(tag, what);
  PluginSurfaceError.invariant(Array.isArray(tag) && typeof tag[0] === "string", `${what} must be a schema`);
  const [kind, ...rest] = tag;
  if (kind === "object") {
    const fields: Record<string, SchemaV> = {};
    for (const field of rest) {
      PluginSurfaceError.invariant(
        Array.isArray(field) && (field.length === 2 || field.length === 3) && typeof field[0] === "string",
        `${what} must be a schema`,
      );
      fields[field[0]] = schemaOfTag(field[1], what);
    }
    return new SchemaV(tagToJsonSchema(tag), objectCheck(fields));
  }
  if (kind === "array") {
    const element = rest[0];
    PluginSurfaceError.invariant(element !== undefined, `${what} must be a schema`);
    const item = schemaOfTag(element, what);
    return new SchemaV(tagToJsonSchema(tag), (value) => {
      if (!Array.isArray(value)) return "expected array";
      for (const entry of value) {
        const issue = item.check(entry);
        if (issue != null) return issue;
      }
      return null;
    });
  }
  if (kind === "enum") {
    return new SchemaV(tagToJsonSchema(tag), (value) => (rest.includes(value) ? null : "expected enum"));
  }
  PluginSurfaceError.invariant(false, `${what} must be a schema`);
}

function scalarSchema(tag: string, what: string): SchemaV {
  if (tag === "string") {
    return new SchemaV({ type: "string" }, (value) => (typeof value === "string" ? null : "expected string"));
  }
  if (tag === "number") {
    return new SchemaV({ type: "number" }, (value) => (typeof value === "number" ? null : "expected number"));
  }
  if (tag === "integer") {
    return new SchemaV({ type: "integer" }, (value) =>
      typeof value === "number" && Number.isInteger(value) ? null : "expected integer",
    );
  }
  if (tag === "boolean") {
    return new SchemaV({ type: "boolean" }, (value) => (typeof value === "boolean" ? null : "expected boolean"));
  }
  PluginSurfaceError.invariant(false, `${what} must be a schema`);
}

function objectCheck(fields: Readonly<Record<string, SchemaV>>): (value: Val) => string | null {
  return (value) => {
    if (!(value instanceof Dict)) return "expected object";
    for (const [key, schemaValue] of Object.entries(fields)) {
      if (!(key in value.entries)) {
        if (schemaValue.optional) continue;
        return `missing ${key}`;
      }
      const issue = schemaValue.check(value.entries[key] ?? false);
      if (issue != null) return issue;
    }
    for (const key of Object.keys(value.entries)) {
      if (!(key in fields)) return `unknown field ${key}`;
    }
    return null;
  };
}

function missing(value: unknown): boolean {
  return value === undefined || value === schemeFalse || plainOf(value) === false;
}

function token(value: unknown): string | null {
  if (value instanceof ASymbol && typeof value.__name__ === "string") return value.__name__;
  const crossed = plainOf(value);
  return typeof crossed === "string" ? crossed : null;
}

function nameOf(value: unknown, what: string): string {
  return token(value) ?? asString(fromArrival(value), what);
}

function depthOf(value: unknown): number {
  if (missing(value)) return 0;
  const number = plainOf(value);
  PluginSurfaceError.invariant(
    typeof number === "number" && Number.isInteger(number) && number >= 0,
    ":reentrant-depth must be a finite nonnegative integer",
  );
  return number;
}

function faceOf(value: unknown): string | null {
  if (missing(value)) return null;
  const text = asString(fromArrival(value), "tape face").trim();
  PluginSurfaceError.invariant(text !== "", "tape face must be a non-empty string");
  return text;
}

function representationOf(value: unknown): "tool" | "symbol" | "both" {
  if (missing(value)) return "symbol";
  const name = token(value);
  if (name === "tool" || name === "symbol" || name === "both") return name;
  throw new PluginSurfaceError(":representation must be tool, symbol, or both");
}

function sideChannelOf(value: unknown): boolean {
  if (missing(value)) return false;
  PluginSurfaceError.invariant(plainOf(value) === true, ":is-side-channel must be #t or #f");
  return true;
}

function booleanOf(value: unknown): boolean {
  const flag = plainOf(value);
  PluginSurfaceError.invariant(typeof flag === "boolean", ":triggers-react-loop must be #t or #f");
  return flag;
}

function stringList(value: unknown, what: string): string[] {
  const list = fromArrival(value);
  PluginSurfaceError.invariant(Array.isArray(list), `${what} must be a list of strings`);
  return list.map((item) => asString(item, what));
}
