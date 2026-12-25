export type Disposer = () => void;

export interface HbaDisposable {
  dispose(): void;
}

export type DisposableLike = Disposer | HbaDisposable | Disposable | null | undefined;

function hasSymbolDispose(value: object): value is Disposable {
  return Symbol.dispose in value && typeof value[Symbol.dispose] === "function";
}

function hasDisposeMethod(value: object): value is HbaDisposable {
  return "dispose" in value && typeof value.dispose === "function";
}

/**
 * Converts a function, Node `Disposable`, or `HbaDisposable` into a plain disposer.
 * Prefers `[Symbol.dispose]()` over `dispose()` so `DisposableClass` subclasses
 * execute their idempotent public hook rather than a prototype `protected dispose()`.
 */
export function toDisposer(target: Disposer | HbaDisposable | Disposable): Disposer {
  if (typeof target === "function") return target;
  if (hasSymbolDispose(target)) {
    return () => {
      target[Symbol.dispose]();
    };
  }
  return () => {
    target.dispose();
  };
}

/**
 * Disposes any value that implements `[Symbol.dispose]()` or `dispose()`, or is a function.
 * No-op for primitives, `null`, `undefined`, or non-disposable objects.
 */
export function invokeDisposable(value: unknown): void {
  if (typeof value === "function") {
    (value as () => void)();
    return;
  }
  if (typeof value !== "object" || value === null) return;
  if (hasSymbolDispose(value)) {
    value[Symbol.dispose]();
    return;
  }
  if (hasDisposeMethod(value)) {
    value.dispose();
  }
}

const noop: Disposer = () => {};

/**
 * Deterministic LIFO cleanup container for Node daemons.
 * Disposing twice is a no-op, adding to an already-disposed bag immediately
 * disposes the added resource, and `[Symbol.dispose]()` delegates to `dispose()`
 * for native interoperability with `DisposableClass` and `using`.
 */
export class DisposableBag implements HbaDisposable, Disposable {
  readonly #entries: Array<() => void> = [];
  #disposed = false;

  get disposed(): boolean {
    return this.#disposed;
  }

  get size(): number {
    return this.#entries.length;
  }

  add(target: DisposableLike): Disposer {
    if (target == null) return noop;
    const disposeEntry = toDisposer(target);
    if (this.#disposed) {
      disposeEntry();
      return noop;
    }

    let removed = false;
    const entry = (): void => {
      if (removed) return;
      removed = true;
      const idx = this.#entries.indexOf(entry);
      if (idx !== -1) this.#entries.splice(idx, 1);
      disposeEntry();
    };

    this.#entries.push(entry);
    return entry;
  }

  setTimeout(callback: () => void, ms: number, options?: { readonly unref?: boolean }): Disposer {
    if (this.#disposed) return noop;
    let remove: Disposer = noop;
    const id = globalThis.setTimeout(() => {
      remove();
      callback();
    }, ms);
    if (options?.unref) id.unref?.();
    remove = this.add(() => {
      globalThis.clearTimeout(id);
    });
    return remove;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const errors: unknown[] = [];
    while (this.#entries.length > 0) {
      const entry = this.#entries.pop();
      if (entry === undefined) continue;
      try {
        entry();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, "[HBA DisposableBag] Multiple errors occurred during dispose().");
    }
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}
