import { action, observable } from "mobx";

import { invokeDisposable, type DisposableLike, type Disposer, type HbaDisposable } from "./disposable-bag.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function arraysEqual(a: unknown[], b: unknown[], eq: (x: unknown, y: unknown) => boolean): boolean {
  return a.length === b.length && a.every((item, index) => eq(item, b[index]));
}

function recordsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  eq: (x: unknown, y: unknown) => boolean,
): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && eq(a[key], b[key]));
}

export function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return arraysEqual(a, b, Object.is);
  if (isPlainObject(a) && isPlainObject(b)) return recordsEqual(a, b, Object.is);
  return false;
}

/**
 * Compares primitives, arrays, and plain objects recursively up to `maxDepth`,
 * while comparing class instances strictly by `Object.is` identity.
 */
export function structuralEqual(a: unknown, b: unknown, depth = 0, maxDepth = 8): boolean {
  if (Object.is(a, b)) return true;
  if (depth >= maxDepth) return false;
  const childEq = (x: unknown, y: unknown): boolean => structuralEqual(x, y, depth + 1, maxDepth);
  if (Array.isArray(a) && Array.isArray(b)) return arraysEqual(a, b, childEq);
  if (isPlainObject(a) && isPlainObject(b)) return recordsEqual(a, b, childEq);
  return false;
}

export interface ExternalSignalOptions<T> {
  equals?: (a: T, b: T) => boolean;
}

export type ExternalSubscribe<T> = (emit: (next: T) => void) => DisposableLike;

/**
 * Bridges a push-based external source (watcher, socket, EventEmitter, custom signal)
 * into a MobX observable reference with built-in equality deduplication so no-op
 * events cause zero MobX notifications.
 */
export class ExternalSignal<T> implements HbaDisposable, Disposable {
  @observable.ref accessor current: T;

  readonly #subscribeFn: ExternalSubscribe<T>;
  readonly #getSnapshotFn: () => T;
  readonly #equals: (a: T, b: T) => boolean;
  #subscriptionCleanup: DisposableLike = undefined;

  constructor(subscribe: ExternalSubscribe<T>, getSnapshot: () => T, options: ExternalSignalOptions<T> = {}) {
    this.#subscribeFn = subscribe;
    this.#getSnapshotFn = getSnapshot;
    this.#equals = options.equals ?? Object.is;
    this.current = getSnapshot();
  }

  readonly emit = (next: T): boolean => {
    if (this.#equals(this.current, next)) return false;
    this.#commit(next);
    return true;
  };

  readonly refresh = (): boolean => {
    return this.emit(this.#getSnapshotFn());
  };

  @action
  #commit(next: T): void {
    this.current = next;
  }

  readonly #stopBound: Disposer = () => {
    this.stop();
  };

  start(): Disposer {
    this.stop();
    this.refresh();
    this.#subscriptionCleanup = this.#subscribeFn(this.emit);
    return this.#stopBound;
  }

  stop(): void {
    const cleanup = this.#subscriptionCleanup;
    this.#subscriptionCleanup = undefined;
    if (cleanup == null) return;
    invokeDisposable(cleanup);
  }

  dispose(): void {
    this.stop();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

export function externalSignal<T>(
  subscribe: ExternalSubscribe<T>,
  getSnapshot: () => T,
  options?: ExternalSignalOptions<T>,
): ExternalSignal<T> {
  return new ExternalSignal(subscribe, getSnapshot, options);
}
