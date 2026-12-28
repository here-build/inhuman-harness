import { randomUUID } from "node:crypto";

import { DisposableClass } from "@inhuman.tools/harness-commons";
import type { AnyContractRouter } from "@orpc/contract";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { implement, ORPCError, os, type Router } from "@orpc/server";

import { flowContract, type FlowAnswer, type FlowResult, type FlowStep } from "./flow.js";
import type { HarnessMeta, RpcClientCapability, RpcContour, RpcPlane } from "./meta.js";

export type { HarnessMeta, RpcClientCapability, RpcContour, RpcPlane } from "./meta.js";

export type PrincipalRole = "client" | "operator";

/** Verified caller identity. Fail-closed: `role` is mandatory on every request. */
export interface RpcPrincipal {
  readonly tenantId: string;
  readonly kernelId: string;
  readonly role: PrincipalRole;
  readonly subjectId?: string;
}

/** Per-request transport & security context passed into every oRPC handler. */
export interface RpcRequestContext {
  readonly requestId: string;
  readonly contour: RpcContour;
  readonly remote: boolean;
  readonly principal: RpcPrincipal;
  /** Optional delegated client capabilities granted by the host kernel policy (fail-closed when omitted). */
  readonly clientCapabilities?: ReadonlySet<RpcClientCapability>;
}

/**
 * Enforce plane, contour, remote-transport, and role invariants fail-closed.
 * Throws `UNAUTHORIZED` or `FORBIDDEN` before any procedure handler executes.
 */
export function authorizeProcedure(
  meta: Partial<HarnessMeta> | undefined,
  context: RpcRequestContext | undefined,
): void {
  if (context?.principal === undefined) {
    throw new ORPCError("UNAUTHORIZED", { message: "Authentication required" });
  }
  const { role } = context.principal;
  if (role !== "client" && role !== "operator") {
    throw new ORPCError("UNAUTHORIZED", { message: "Invalid principal role" });
  }
  if (meta?.plane === undefined || meta.contours === undefined) {
    throw new ORPCError("FORBIDDEN", { message: "Procedure is missing security metadata" });
  }
  if (!meta.contours.includes(context.contour)) {
    throw new ORPCError("FORBIDDEN", {
      message: `Plane "${meta.plane}" is not available on "${context.contour}" contour`,
    });
  }
  if (meta.allowRemote !== true && context.remote) {
    throw new ORPCError("FORBIDDEN", {
      message: `Plane "${meta.plane}" cannot be called over a remote connection`,
    });
  }
  if (meta.audience === "operator" && role !== "operator") {
    const delegated =
      meta.clientCapability !== undefined && context.clientCapabilities?.has(meta.clientCapability) === true;
    if (!delegated) {
      throw new ORPCError("FORBIDDEN", {
        message: `Operator role is required for "${meta.plane}" plane`,
      });
    }
  }
}

/** oRPC server middleware enforcing {@link authorizeProcedure} for typed plane implementers. */
export const planeAuthMiddleware = os.$context<RpcRequestContext>().middleware(({ context, procedure, next }) => {
  const meta = procedure["~orpc"].meta as Partial<HarnessMeta> | undefined;
  authorizeProcedure(meta, context);
  return next();
});

/** Rejected into `prompt(...)` when a multi-step flow is cancelled or expires. */
export class FlowCancelledError extends Error {
  constructor(message = "Flow cancelled") {
    super(message);
    this.name = "FlowCancelledError";
  }
}

export function isFlowCancelled(error: unknown): boolean {
  return (
    error instanceof FlowCancelledError ||
    (error instanceof Error && (error.name === "AbortError" || error.name === "FlowCancelledError"))
  );
}

export type FlowPromptFn = (step: FlowStep) => Promise<FlowAnswer>;

interface FlowOwner {
  readonly tenantId: string;
  readonly kernelId: string;
  readonly subjectId?: string;
  readonly originPlane: RpcPlane;
  readonly allowRemote: boolean;
}

type CycleYield = { readonly kind: "step"; readonly step: FlowStep } | { readonly kind: "cancelled" };

type Outcome<T> = { readonly t: "done"; readonly result: T } | { readonly t: "fail"; readonly error: unknown };

interface FlowEntry {
  readonly flowId: string;
  readonly owner: FlowOwner;
  readonly ttlMs: number;
  readonly abort: AbortController;
  done: Promise<Outcome<unknown>>;
  expiresAtMs: number;
  timer: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  waitingAnswer: {
    readonly resolve: (answer: FlowAnswer) => void;
    readonly reject: (error: Error) => void;
  } | null;
  pendingStep: CycleYield | null;
  notifyStep: ((yielded: CycleYield) => void) | null;
}

const DEFAULT_FLOW_TTL_MS = 10 * 60_000;

export interface FlowStoreOptions {
  readonly defaultTtlMs?: number;
  readonly now?: () => number;
}

/**
 * Owns active multi-step auth/adopt ceremonies with strict tenant/principal scoping,
 * TTL expiry, and explicit `AbortSignal` propagation across stateless HTTP requests.
 */
export class FlowStore extends DisposableClass {
  readonly #flows = new Map<string, FlowEntry>();
  readonly #defaultTtlMs: number;
  readonly #now: () => number;

  constructor(options: FlowStoreOptions = {}) {
    super();
    this.#defaultTtlMs = options.defaultTtlMs ?? DEFAULT_FLOW_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.#flows.size;
  }

  async start<T>(
    context: RpcRequestContext,
    origin: { readonly plane: RpcPlane; readonly allowRemote: boolean },
    runner: (prompt: FlowPromptFn, signal: AbortSignal) => Promise<T>,
    options?: { readonly ttlMs?: number },
  ): Promise<FlowResult<T>> {
    if (this.disposed) {
      throw new ORPCError("BAD_REQUEST", { message: "Flow store is shut down" });
    }
    const flowId = `flow_${randomUUID()}`;
    const ttlMs = options?.ttlMs ?? this.#defaultTtlMs;
    const abort = new AbortController();
    const owner: FlowOwner = {
      tenantId: context.principal.tenantId,
      kernelId: context.principal.kernelId,
      ...(context.principal.subjectId === undefined ? {} : { subjectId: context.principal.subjectId }),
      originPlane: origin.plane,
      allowRemote: origin.allowRemote,
    };

    const pushCycle = (item: CycleYield): void => {
      if (entry.notifyStep !== null) {
        const wake = entry.notifyStep;
        entry.notifyStep = null;
        wake(item);
      } else {
        entry.pendingStep = item;
      }
    };

    const prompt: FlowPromptFn = (step) => {
      if (entry.cancelled || abort.signal.aborted) {
        return Promise.reject(new FlowCancelledError());
      }
      return new Promise<FlowAnswer>((resolve, reject) => {
        entry.waitingAnswer = { resolve, reject };
        pushCycle({ kind: "step", step });
      });
    };

    let runnerPromise!: Promise<Outcome<T>>;
    const entry: FlowEntry = {
      flowId,
      owner,
      ttlMs,
      abort,
      done: Promise.resolve({ t: "done", result: undefined }),
      expiresAtMs: this.#now() + ttlMs,
      timer: setTimeout(() => {
        this.#expire(flowId);
      }, ttlMs),
      cancelled: false,
      waitingAnswer: null,
      pendingStep: null,
      notifyStep: null,
    };
    entry.timer.unref();
    this.#flows.set(flowId, entry);

    runnerPromise = runner(prompt, abort.signal).then(
      (result): Outcome<T> => ({ t: "done", result }),
      (error: unknown): Outcome<T> => ({ t: "fail", error }),
    );
    entry.done = runnerPromise;
    void runnerPromise.finally(() => {
      if (this.#flows.get(flowId) === entry) {
        clearTimeout(entry.timer);
        this.#flows.delete(flowId);
      }
    });

    return (await this.#awaitNextOrDone(entry)) as FlowResult<T>;
  }

  async submit(flowId: string, answer: FlowAnswer, context: RpcRequestContext): Promise<FlowResult<unknown>> {
    const entry = this.#authorizeEntry(flowId, context);
    if (entry.waitingAnswer === null) {
      throw new ORPCError("CONFLICT", { message: `Flow "${flowId}" is not awaiting input` });
    }
    this.#refreshTimer(entry);
    const waiter = entry.waitingAnswer;
    entry.waitingAnswer = null;
    if (answer.kind === "dismiss") {
      this.#terminateEntry(entry);
      waiter.reject(new FlowCancelledError());
      return { status: "cancelled" };
    }
    waiter.resolve(answer);
    return await this.#awaitNextOrDone(entry);
  }

  cancel(flowId: string, context: RpcRequestContext): boolean {
    const entry = this.#flows.get(flowId);
    if (entry === undefined) return false;
    this.#assertOwner(entry, context);
    this.#terminateEntry(entry);
    return true;
  }

  protected override dispose(): void {
    for (const entry of [...this.#flows.values()]) {
      this.#terminateEntry(entry);
    }
    this.#flows.clear();
  }

  #authorizeEntry(flowId: string, context: RpcRequestContext): FlowEntry {
    const entry = this.#flows.get(flowId);
    if (entry === undefined) {
      throw new ORPCError("NOT_FOUND", { message: `Unknown or expired flow "${flowId}"` });
    }
    this.#assertOwner(entry, context);
    return entry;
  }

  #assertOwner(entry: FlowEntry, context: RpcRequestContext): void {
    const { principal, contour, remote } = context;
    if (principal.tenantId !== entry.owner.tenantId || principal.kernelId !== entry.owner.kernelId) {
      throw new ORPCError("FORBIDDEN", { message: "Flow belongs to another tenant or kernel" });
    }
    if (entry.owner.subjectId !== undefined && principal.subjectId !== entry.owner.subjectId) {
      throw new ORPCError("FORBIDDEN", { message: "Flow belongs to another subject" });
    }
    if (entry.owner.originPlane === "local" && contour !== "local") {
      throw new ORPCError("FORBIDDEN", { message: "Local flow cannot be resumed from server contour" });
    }
    if (!entry.owner.allowRemote && remote) {
      throw new ORPCError("FORBIDDEN", { message: "Local flow cannot be resumed over a remote connection" });
    }
    if (principal.role === "client" && entry.owner.originPlane !== "runtime") {
      throw new ORPCError("FORBIDDEN", { message: "Client role cannot resume control or local flows" });
    }
  }

  #refreshTimer(entry: FlowEntry): void {
    clearTimeout(entry.timer);
    entry.expiresAtMs = this.#now() + entry.ttlMs;
    entry.timer = setTimeout(() => {
      this.#expire(entry.flowId);
    }, entry.ttlMs);
    entry.timer.unref();
  }

  #expire(flowId: string): void {
    const entry = this.#flows.get(flowId);
    if (entry === undefined) return;
    this.#terminateEntry(entry);
  }

  #terminateEntry(entry: FlowEntry): void {
    if (entry.cancelled) return;
    entry.cancelled = true;
    clearTimeout(entry.timer);
    this.#flows.delete(entry.flowId);
    entry.abort.abort(new FlowCancelledError());
    const waiter = entry.waitingAnswer;
    entry.waitingAnswer = null;
    if (waiter !== null) {
      waiter.reject(new FlowCancelledError());
    }
    if (entry.notifyStep !== null) {
      const wake = entry.notifyStep;
      entry.notifyStep = null;
      wake({ kind: "cancelled" });
    }
  }

  async #awaitNextOrDone(entry: FlowEntry): Promise<FlowResult<unknown>> {
    const nextStep = new Promise<CycleYield>((resolve) => {
      if (entry.pendingStep !== null) {
        const queued = entry.pendingStep;
        entry.pendingStep = null;
        resolve(queued);
        return;
      }
      entry.notifyStep = resolve;
    });

    const raceResult = await Promise.race([
      entry.done.then((outcome) => ({ kind: "finished" as const, outcome })),
      nextStep.then((yielded) => ({ kind: "yielded" as const, yielded })),
    ]);

    if (raceResult.kind === "yielded") {
      if (raceResult.yielded.kind === "cancelled") {
        return { status: "cancelled" };
      }
      return {
        status: "needs_input",
        flowId: entry.flowId,
        expiresAtMs: entry.expiresAtMs,
        step: raceResult.yielded.step,
      };
    }

    clearTimeout(entry.timer);
    this.#flows.delete(entry.flowId);
    if (raceResult.outcome.t === "done") {
      return { status: "done", result: raceResult.outcome.result };
    }
    if (entry.cancelled || isFlowCancelled(raceResult.outcome.error)) {
      return { status: "cancelled" };
    }
    throw raceResult.outcome.error;
  }
}

/** Build an oRPC server router implementing `flow.{submit, cancel}` backed by {@link FlowStore}. */
export function createFlowRouter(flowStore: FlowStore) {
  const osFlow = implement(flowContract).$context<RpcRequestContext>().use(planeAuthMiddleware);
  return osFlow.router({
    submit: osFlow.submit.handler(async ({ input, context }) => {
      return await flowStore.submit(input.flowId, input.answer, context);
    }),
    cancel: osFlow.cancel.handler(({ input, context }) => {
      return { cancelled: flowStore.cancel(input.flowId, context) };
    }),
  });
}

export interface HarnessRpcHandlerOptions {
  /** URL path prefix stripped by `OpenAPIHandler`. Defaults to `"/rpc"`. */
  readonly prefix?: `/${string}`;
}

/**
 * Create a cached HTTP `OpenAPIHandler` mounting the supplied plane routers.
 * Enforces {@link authorizeProcedure} via `clientInterceptors` in addition to per-router middleware.
 */
export function createHarnessRpcHandler(
  router: Router<AnyContractRouter, RpcRequestContext>,
  options: HarnessRpcHandlerOptions = {},
): {
  readonly prefix: `/${string}`;
  handle(request: Request, context: RpcRequestContext): Promise<Response | undefined>;
} {
  const prefix = options.prefix ?? "/rpc";
  const handler = new OpenAPIHandler<RpcRequestContext>(router, {
    clientInterceptors: [
      async (interceptorOptions) => {
        const meta = interceptorOptions.procedure["~orpc"].meta as Partial<HarnessMeta> | undefined;
        authorizeProcedure(meta, interceptorOptions.context);
        return interceptorOptions.next();
      },
    ],
  });
  return {
    prefix,
    async handle(request: Request, context: RpcRequestContext): Promise<Response | undefined> {
      const result = await handler.handle(request, { prefix, context });
      return result.matched ? result.response : undefined;
    },
  };
}
