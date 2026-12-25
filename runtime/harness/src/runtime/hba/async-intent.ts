import { action, computed, observable, runInAction } from "mobx";

import { DisposableBag, type DisposableLike, type Disposer, type HbaDisposable } from "./disposable-bag.js";

export type IntentPhase = "idle" | "running" | "success" | "error";

export type AsyncIntentStrategy = "latest" | "drop" | "queue";

export interface AsyncIntentContext {
  readonly signal: AbortSignal;
  readonly runId: number;
  readonly acquire: (resource: DisposableLike) => Disposer;
}

export interface AsyncIntentOptions<TArgs extends unknown[], TResult> {
  strategy?: AsyncIntentStrategy;
  debounceMs?: number;
  resetDataOnRun?: boolean;
  onSuccess?: (result: TResult, args: TArgs) => void;
  onError?: (error: unknown, args: TArgs) => void;
  onSettled?: (args: TArgs) => void;
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

/**
 * Single-flight / cancellable async intent with MobX Stage 3 state projection.
 * Passes an explicit `ctx` (`{ signal, runId, acquire }`) with zero `Proxy`
 * wrapping so ES `#private` fields on owning classes work natively.
 */
export class AsyncIntent<TArgs extends unknown[] = [], TResult = void> implements HbaDisposable, Disposable {
  @observable accessor phase: IntentPhase = "idle";
  @observable.ref accessor data: TResult | undefined = undefined;
  @observable.ref accessor error: unknown = undefined;
  @observable accessor runCount = 0;

  readonly #task: (ctx: AsyncIntentContext, ...args: TArgs) => Promise<TResult>;
  readonly #options: AsyncIntentOptions<TArgs, TResult>;
  readonly #strategy: AsyncIntentStrategy;

  #currentRunId = 0;
  #activeController: AbortController | null = null;
  #activeSessionBag: DisposableBag | null = null;
  #debounceTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  #pendingDebounceResolve: ((value: TResult | undefined) => void) | null = null;
  #queueTail: Promise<unknown> = Promise.resolve();
  #disposed = false;

  constructor(
    task: (ctx: AsyncIntentContext, ...args: TArgs) => Promise<TResult>,
    options: AsyncIntentOptions<TArgs, TResult> = {},
  ) {
    this.#task = task;
    this.#options = options;
    this.#strategy = options.strategy ?? "latest";
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  @computed get isIdle(): boolean {
    return this.phase === "idle";
  }

  @computed get isRunning(): boolean {
    return this.phase === "running";
  }

  @computed get isSuccess(): boolean {
    return this.phase === "success";
  }

  @computed get isError(): boolean {
    return this.phase === "error";
  }

  readonly run = (...args: TArgs): Promise<TResult | undefined> => {
    if (this.#disposed) return Promise.resolve(undefined);

    if (this.#strategy === "drop" && (this.phase === "running" || this.#debounceTimer !== null)) {
      return Promise.resolve(undefined);
    }

    const debounceMs = this.#options.debounceMs ?? 0;
    if (debounceMs > 0) {
      this.#clearPendingDebounce();
      if (this.#strategy === "latest") this.#abortActive();
      return new Promise<TResult | undefined>((resolve) => {
        this.#pendingDebounceResolve = resolve;
        this.#debounceTimer = globalThis.setTimeout(() => {
          this.#debounceTimer = null;
          this.#pendingDebounceResolve = null;
          if (this.#disposed) {
            resolve(undefined);
            return;
          }
          void this.#dispatchRun(args).then(resolve);
        }, debounceMs);
      });
    }

    return this.#dispatchRun(args);
  };

  #dispatchRun(args: TArgs): Promise<TResult | undefined> {
    if (this.#strategy === "queue") {
      const next = this.#queueTail.then(() => this.#executeNow(args));
      this.#queueTail = next.catch(() => undefined);
      return next;
    }

    if (this.#strategy === "latest") this.#abortActive();
    return this.#executeNow(args);
  }

  #disposeActiveSession(): void {
    const bag = this.#activeSessionBag;
    if (bag === null) return;
    this.#activeSessionBag = null;
    bag.dispose();
  }

  @action
  #beginRun(): { runId: number; controller: AbortController; sessionBag: DisposableBag } {
    this.#disposeActiveSession();
    this.#currentRunId += 1;
    this.runCount += 1;
    const controller = new AbortController();
    const sessionBag = new DisposableBag();
    this.#activeController = controller;
    this.#activeSessionBag = sessionBag;
    this.phase = "running";
    this.error = undefined;
    if (this.#options.resetDataOnRun) this.data = undefined;
    return { runId: this.#currentRunId, controller, sessionBag };
  }

  // @invariant HBA-LATEST
  #isStale(runId: number, signal: AbortSignal): boolean {
    return this.#disposed || runId !== this.#currentRunId || signal.aborted;
  }

  async #executeNow(args: TArgs): Promise<TResult | undefined> {
    if (this.#disposed) return undefined;
    const { runId, controller, sessionBag } = this.#beginRun();

    try {
      const result = await this.#task(
        {
          signal: controller.signal,
          runId,
          acquire: (resource) => sessionBag.add(resource),
        },
        ...args,
      );
      if (this.#isStale(runId, controller.signal)) {
        sessionBag.dispose();
        if (this.#activeSessionBag === sessionBag) this.#activeSessionBag = null;
        return undefined;
      }
      runInAction(() => {
        if (this.#activeController === controller) this.#activeController = null;
        this.data = result;
        this.error = undefined;
        this.phase = "success";
        this.#options.onSuccess?.(result, args);
      });
      return result;
    } catch (error) {
      sessionBag.dispose();
      if (this.#activeSessionBag === sessionBag) this.#activeSessionBag = null;
      if (this.#isStale(runId, controller.signal) || isAbortError(error)) return undefined;
      runInAction(() => {
        if (this.#activeController === controller) this.#activeController = null;
        this.error = error;
        this.phase = "error";
        this.#options.onError?.(error, args);
      });
      return undefined;
    } finally {
      if (!this.#isStale(runId, controller.signal)) {
        this.#options.onSettled?.(args);
      }
    }
  }

  #clearPendingDebounce(): void {
    if (this.#debounceTimer !== null) {
      globalThis.clearTimeout(this.#debounceTimer);
      this.#debounceTimer = null;
    }
    if (this.#pendingDebounceResolve !== null) {
      const resolve = this.#pendingDebounceResolve;
      this.#pendingDebounceResolve = null;
      resolve(undefined);
    }
  }

  #abortActive(): void {
    if (this.#activeController === null) return;
    this.#activeController.abort();
    this.#activeController = null;
  }

  /** Cancels pending debounced or in-flight work without bricking the intent. */
  @action.bound
  cancel(): void {
    this.#currentRunId += 1;
    this.#clearPendingDebounce();
    this.#abortActive();
    this.#disposeActiveSession();
    if (this.phase === "running") this.phase = "idle";
  }

  @action.bound
  reset(): void {
    this.cancel();
    this.phase = "idle";
    this.data = undefined;
    this.error = undefined;
  }

  dispose(): void {
    this.#disposed = true;
    this.cancel();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

export function asyncIntent<TArgs extends unknown[] = [], TResult = void>(
  task: (ctx: AsyncIntentContext, ...args: TArgs) => Promise<TResult>,
  options?: AsyncIntentOptions<TArgs, TResult>,
): AsyncIntent<TArgs, TResult> {
  return new AsyncIntent(task, options);
}
