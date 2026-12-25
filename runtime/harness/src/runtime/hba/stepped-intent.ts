import { action, computed, observable, runInAction } from "mobx";

import type { IntentPhase } from "./async-intent.js";
import { DisposableBag, type DisposableLike, type Disposer, type HbaDisposable } from "./disposable-bag.js";

export type StepStatus = "pending" | "running" | "done" | "error" | "skipped";

export interface StepState<K extends string> {
  readonly key: K;
  readonly status: StepStatus;
  readonly error?: unknown;
  readonly durationMs?: number;
}

export interface SteppedContext<K extends string> {
  readonly signal: AbortSignal;
  readonly acquire: (resource: DisposableLike) => Disposer;
  step<T>(key: K, fn: () => Promise<T> | T): Promise<T>;
  skip(key: K): void;
}

export type SteppedStrategy = "drop" | "latest";

export interface SteppedIntentConfig<K extends string, TArgs extends unknown[] = [], TResult = void> {
  steps: readonly K[];
  strategy?: SteppedStrategy;
  run: (ctx: SteppedContext<K>, ...args: TArgs) => Promise<TResult>;
  onSuccess?: (result: TResult, args: TArgs) => void;
  onError?: (error: unknown, failedStep: K | undefined, args: TArgs) => void;
}

function nowMs(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}

function createInitialSteps<K extends string>(keys: readonly K[]): readonly StepState<K>[] {
  return keys.map((key) => ({ key, status: "pending" as const }));
}

class StepCancelledError extends Error {
  constructor() {
    super("SteppedIntent run cancelled");
    this.name = "AbortError";
  }
}

/**
 * Multi-step async workflow with explicit named steps, reactive progress/step
 * projections, and automatic stale-run cancellation. Passes an explicit `ctx`
 * (`{ signal, acquire, step, skip }`) with zero `Proxy` wrapping so ES `#private`
 * fields work natively.
 */
export class SteppedIntent<K extends string, TArgs extends unknown[] = [], TResult = void>
  implements HbaDisposable, Disposable
{
  @observable accessor phase: IntentPhase = "idle";
  @observable accessor currentStep: K | undefined = undefined;
  @observable.ref accessor steps: readonly StepState<K>[];
  @observable.ref accessor data: TResult | undefined = undefined;
  @observable.ref accessor error: unknown = undefined;

  readonly #stepKeys: readonly K[];
  readonly #keySet: ReadonlySet<K>;
  readonly #strategy: SteppedStrategy;
  readonly #config: SteppedIntentConfig<K, TArgs, TResult>;

  #currentRunId = 0;
  #activeController: AbortController | null = null;
  #activeSessionBag: DisposableBag | null = null;
  #disposed = false;

  constructor(config: SteppedIntentConfig<K, TArgs, TResult>) {
    this.#config = config;
    this.#stepKeys = config.steps;
    this.#keySet = new Set(config.steps);
    this.#strategy = config.strategy ?? "drop";
    this.steps = createInitialSteps(config.steps);
  }

  get disposed(): boolean {
    return this.#disposed;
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

  @computed get completedCount(): number {
    let count = 0;
    for (const entry of this.steps) {
      if (entry.status === "done" || entry.status === "skipped") count += 1;
    }
    return count;
  }

  @computed get progress(): number {
    if (this.#stepKeys.length === 0) return this.isSuccess ? 1 : 0;
    return this.completedCount / this.#stepKeys.length;
  }

  stepState(key: K): StepState<K> {
    const found = this.steps.find((entry) => entry.key === key);
    if (found === undefined) {
      throw new Error(`[HBA steppedIntent] Unknown step "${key}". Registered steps are: ${this.#stepKeys.join(", ")}.`);
    }
    return found;
  }

  #assertKnownStep(key: K): void {
    if (!this.#keySet.has(key)) {
      throw new Error(
        `[HBA steppedIntent] Cannot run unknown step "${key}". Registered steps: ${this.#stepKeys.join(", ")}.`,
      );
    }
  }

  // @invariant HBA-LATEST
  #isStale(runId: number, signal: AbortSignal): boolean {
    return this.#disposed || runId !== this.#currentRunId || signal.aborted;
  }

  @action
  #patchStep(key: K, status: StepStatus, extra?: { error?: unknown; durationMs?: number }): void {
    this.steps = this.steps.map((entry) =>
      entry.key === key
        ? {
            key,
            status,
            error: extra?.error,
            durationMs: extra?.durationMs,
          }
        : entry,
    );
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
    const controller = new AbortController();
    const sessionBag = new DisposableBag();
    this.#activeController = controller;
    this.#activeSessionBag = sessionBag;
    this.phase = "running";
    this.currentStep = undefined;
    this.error = undefined;
    this.steps = createInitialSteps(this.#stepKeys);
    return { runId: this.#currentRunId, controller, sessionBag };
  }

  readonly run = async (...args: TArgs): Promise<TResult | undefined> => {
    if (this.#disposed) return undefined;
    if (this.#strategy === "drop" && this.phase === "running") return undefined;
    if (this.#strategy === "latest" && this.#activeController !== null) {
      this.#activeController.abort();
      this.#activeController = null;
    }

    const { runId, controller, sessionBag } = this.#beginRun();
    let activeStepKey: K | undefined;

    const assertActive = (): void => {
      if (this.#isStale(runId, controller.signal)) throw new StepCancelledError();
    };

    const ctx: SteppedContext<K> = {
      signal: controller.signal,
      acquire: (resource) => sessionBag.add(resource),
      step: async <T>(key: K, fn: () => Promise<T> | T): Promise<T> => {
        this.#assertKnownStep(key);
        assertActive();
        activeStepKey = key;
        const startedAt = nowMs();
        runInAction(() => {
          this.currentStep = key;
          this.#patchStep(key, "running");
        });
        try {
          const value = await fn();
          assertActive();
          const durationMs = nowMs() - startedAt;
          runInAction(() => {
            this.#patchStep(key, "done", { durationMs });
          });
          return value;
        } catch (error) {
          if (error instanceof StepCancelledError) throw error;
          if (!this.#disposed && runId === this.#currentRunId) {
            const durationMs = nowMs() - startedAt;
            runInAction(() => {
              this.#patchStep(key, "error", { error, durationMs });
            });
          }
          throw error;
        }
      },
      skip: (key: K): void => {
        this.#assertKnownStep(key);
        if (this.#disposed || runId !== this.#currentRunId) return;
        runInAction(() => {
          this.#patchStep(key, "skipped");
        });
      },
    };

    try {
      const result = await this.#config.run(ctx, ...args);
      assertActive();
      runInAction(() => {
        if (this.#activeController === controller) this.#activeController = null;
        this.currentStep = undefined;
        this.data = result;
        this.error = undefined;
        this.phase = "success";
      });
      this.#config.onSuccess?.(result, args);
      return result;
    } catch (error) {
      sessionBag.dispose();
      if (this.#activeSessionBag === sessionBag) this.#activeSessionBag = null;
      if (error instanceof StepCancelledError || this.#isStale(runId, controller.signal)) return undefined;
      runInAction(() => {
        if (this.#activeController === controller) this.#activeController = null;
        this.error = error;
        this.phase = "error";
      });
      this.#config.onError?.(error, activeStepKey, args);
      return undefined;
    }
  };

  @action.bound
  cancel(): void {
    this.#currentRunId += 1;
    if (this.#activeController !== null) {
      this.#activeController.abort();
      this.#activeController = null;
    }
    this.#disposeActiveSession();
    this.currentStep = undefined;
    if (this.phase === "running") this.phase = "idle";
  }

  @action.bound
  reset(): void {
    this.cancel();
    this.phase = "idle";
    this.data = undefined;
    this.error = undefined;
    this.steps = createInitialSteps(this.#stepKeys);
  }

  dispose(): void {
    this.#disposed = true;
    this.cancel();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

export function steppedIntent<const K extends string, TArgs extends unknown[] = [], TResult = void>(
  config: SteppedIntentConfig<K, TArgs, TResult>,
): SteppedIntent<K, TArgs, TResult> {
  return new SteppedIntent(config);
}
