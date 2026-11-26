/**
 * [Symbol.dispose] marks the instance disposed once, then calls `dispose`.
 * Subclasses implement `dispose` and leave `[Symbol.dispose]` alone.
 * A subclass `#dispose` is a different method; this class cannot call it.
 *
 * `@disposableGuard` throws once `disposed` is set. An override of a guarded
 * method has to carry the decorator again.
 */
export abstract class DisposableClass implements Disposable {
  protected _disposed = false;

  get disposed(): boolean {
    return this._disposed;
  }

  [Symbol.dispose](): void {
    if (this._disposed) return;
    this._disposed = true;
    this.dispose();
  }

  protected abstract dispose(): void;
}

export function disposableGuard<
  This extends { readonly disposed: boolean; readonly disposing?: boolean },
  Fn extends (this: This, ...args: any[]) => any,
>(method: Fn, context: ClassMethodDecoratorContext<This, Fn>): Fn {
  const name = String(context.name);
  const isAsync = method.constructor.name === "AsyncFunction";
  return function (this: This, ...args: unknown[]): unknown {
    if (this.disposed || this.disposing === true) {
      const error = new Error(`${name}: disposed`);
      if (isAsync) return Promise.reject(error);
      throw error;
    }
    return method.apply(this, args);
  } as unknown as Fn;
}

/**
 * [Symbol.asyncDispose] marks the instance disposed once, coalesces concurrent callers
 * onto a single in-flight teardown promise, and calls `disposeAsync`.
 */
export abstract class AsyncDisposableClass implements AsyncDisposable {
  protected _disposed = false;
  protected _disposing: Promise<void> | null = null;

  get disposed(): boolean {
    return this._disposed;
  }

  get disposing(): boolean {
    return this._disposing !== null && !this._disposed;
  }

  get closed(): boolean {
    return this._disposed || this._disposing !== null;
  }

  [Symbol.asyncDispose](): Promise<void> {
    if (this._disposed) return Promise.resolve();
    if (this._disposing !== null) return this._disposing;
    let settle!: () => void;
    let fail!: (error: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    this._disposing = promise;
    void (async () => {
      try {
        await this.disposeAsync();
        this._disposed = true;
        this._disposing = null;
        settle();
      } catch (error) {
        this._disposed = true;
        this._disposing = null;
        fail(error);
      }
    })();
    return promise;
  }

  protected abstract disposeAsync(): Promise<void>;
}
