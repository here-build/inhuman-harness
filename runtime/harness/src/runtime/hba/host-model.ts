import { action, observable, reaction } from "mobx";

import {
  DisposableBag,
  invokeDisposable,
  type DisposableLike,
  type Disposer,
  type HbaDisposable,
} from "./disposable-bag.js";

export interface CancellableDisposable extends HbaDisposable {
  cancel(): void;
}

export type PhaseCleanup = DisposableLike | void;

export type PhaseEffect = () => PhaseCleanup;

export interface OnSignalOptions<T> {
  fireImmediately?: boolean;
  equals?: (a: T, b: T) => boolean;
  debounceMs?: number;
  onError?: (error: unknown) => void;
}

const noop: Disposer = () => {};

function cancelOnCleanup(resource: CancellableDisposable): PhaseEffect {
  return () => () => {
    resource.cancel();
  };
}

/**
 * Attaches a reactive MobX reaction to a `DisposableBag`. Cleans up the previous
 * effect cleanup before re-running, cancels pending debounced invocations, and
 * tears down cleanly when the bag disposes.
 */
export function onSignal<T>(
  bag: DisposableBag,
  expr: () => T,
  effect: (value: T, prev: T | undefined) => PhaseCleanup,
  opts: OnSignalOptions<T> = {},
): Disposer {
  if (bag.disposed) return noop;

  let activeCleanup: PhaseCleanup = undefined;
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let stopped = false;

  const isInactive = (): boolean => stopped || bag.disposed;

  const clearTimer = (): void => {
    if (timer === null) return;
    globalThis.clearTimeout(timer);
    timer = null;
  };

  const runEffect = (value: T, prev: T | undefined): void => {
    if (isInactive()) return;
    const prevCleanup = activeCleanup;
    activeCleanup = undefined;
    invokeDisposable(prevCleanup);
    try {
      activeCleanup = effect(value, prev);
      if (isInactive()) {
        const orphan = activeCleanup;
        activeCleanup = undefined;
        invokeDisposable(orphan);
      }
    } catch (error) {
      opts.onError?.(error);
      if (opts.onError === undefined) throw error;
    }
  };

  const stopReaction = reaction(
    expr,
    (value, prev) => {
      if (isInactive()) return;
      const debounceMs = opts.debounceMs ?? 0;
      if (debounceMs > 0) {
        clearTimer();
        timer = globalThis.setTimeout(() => {
          timer = null;
          runEffect(value, prev);
        }, debounceMs);
      } else {
        runEffect(value, prev);
      }
    },
    {
      fireImmediately: opts.fireImmediately ?? false,
      equals: opts.equals,
      onError: opts.onError,
    },
  );

  return bag.add(() => {
    if (stopped) return;
    stopped = true;
    clearTimer();
    stopReaction();
    const pendingCleanup = activeCleanup;
    activeCleanup = undefined;
    invokeDisposable(pendingCleanup);
  });
}

/**
 * Repeatable-mount reactive host model for Node daemons.
 * `unmount()` tears down active phase effects, MobX reactions, and cancels owned
 * intents without bricking declared intents or phases so `mount()` can re-enter
 * cleanly. `dispose()` / `[Symbol.dispose]()` performs permanent destruction.
 */
export abstract class HostModel implements HbaDisposable, Disposable {
  @observable accessor isMounted = false;

  protected readonly permanentBag = new DisposableBag();
  #mountBag: DisposableBag | null = null;
  readonly #phaseFactories: PhaseEffect[] = [];
  #inOnMount = false;
  #disposed = false;

  get disposed(): boolean {
    return this.#disposed;
  }

  protected acquire(resource: DisposableLike): Disposer {
    if (this.#mountBag === null || this.#mountBag.disposed) {
      throw new Error("[HBA HostModel] Cannot call acquire() while unmounted. Call it inside onMount() or onPhase().");
    }
    return this.#mountBag.add(resource);
  }

  protected onPhase(effect: PhaseEffect): this {
    if (!this.#inOnMount) {
      this.#phaseFactories.push(effect);
    }
    if (this.#mountBag !== null && !this.#mountBag.disposed) {
      const cleanup = effect();
      if (cleanup !== undefined) this.#mountBag.add(cleanup);
    }
    return this;
  }

  protected onSignal<T>(
    expr: () => T,
    effect: (value: T, prev: T | undefined) => PhaseCleanup,
    opts?: OnSignalOptions<T>,
  ): this {
    return this.onPhase(() => {
      if (this.#mountBag === null) return undefined;
      return onSignal(this.#mountBag, expr, effect, opts);
    });
  }

  readonly #unmountBound: Disposer = () => {
    this.unmount();
  };

  /** Owns a cancellable resource: cancels on unmount, disposes permanently on dispose(). */
  protected ownIntent<T extends CancellableDisposable>(resource: T): T {
    this.permanentBag.add(resource);
    this.onPhase(cancelOnCleanup(resource));
    return resource;
  }

  /** Owns a permanent disposable destroyed when `dispose()` is called. */
  protected own<T extends DisposableLike>(resource: T): T {
    this.permanentBag.add(resource);
    return resource;
  }

  protected onMount(): void {}

  protected onUnmount(): void {}

  @action
  mount(): Disposer {
    if (this.#disposed) return noop;
    if (this.#mountBag !== null) return this.#unmountBound;

    const bag = new DisposableBag();
    this.#mountBag = bag;
    this.isMounted = true;

    this.#inOnMount = true;
    try {
      this.onMount();
    } finally {
      this.#inOnMount = false;
    }
    for (const effect of this.#phaseFactories) {
      if (bag.disposed) break;
      const cleanup = effect();
      if (cleanup !== undefined) bag.add(cleanup);
    }

    return this.#unmountBound;
  }

  @action
  unmount(): void {
    const bag = this.#mountBag;
    if (bag === null) return;
    this.#mountBag = null;
    this.isMounted = false;
    try {
      this.onUnmount();
    } finally {
      bag.dispose();
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    try {
      this.unmount();
    } finally {
      this.#phaseFactories.length = 0;
      this.permanentBag.dispose();
    }
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}
