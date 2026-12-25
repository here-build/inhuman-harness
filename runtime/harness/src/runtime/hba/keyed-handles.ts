import { invokeDisposable, type HbaDisposable } from "./disposable-bag.js";

/**
 * Memoizes stable per-key handles and automatically disposes evicted entries
 * on `delete()`, `retain()`, `clear()`, and `dispose()` / `[Symbol.dispose]()`.
 */
export class KeyedHandles<K, V extends object = object> implements HbaDisposable, Disposable {
  readonly #map = new Map<K, V>();
  readonly #factory: (key: K) => V;

  constructor(factory: (key: K) => V) {
    this.#factory = factory;
  }

  get size(): number {
    return this.#map.size;
  }

  get(key: K): V {
    const existing = this.#map.get(key);
    if (existing !== undefined) return existing;
    const created = this.#factory(key);
    this.#map.set(key, created);
    return created;
  }

  has(key: K): boolean {
    return this.#map.has(key);
  }

  set(key: K, value: V): V {
    const existing = this.#map.get(key);
    if (existing !== undefined && existing !== value) {
      invokeDisposable(existing);
    }
    this.#map.set(key, value);
    return value;
  }

  delete(key: K): boolean {
    const existing = this.#map.get(key);
    if (existing === undefined) return false;
    this.#map.delete(key);
    invokeDisposable(existing);
    return true;
  }

  retain(activeKeys: Iterable<K>): void {
    const keep = new Set(activeKeys);
    for (const [key, handle] of this.#map) {
      if (keep.has(key)) continue;
      this.#map.delete(key);
      invokeDisposable(handle);
    }
  }

  clear(): void {
    for (const handle of this.#map.values()) {
      invokeDisposable(handle);
    }
    this.#map.clear();
  }

  dispose(): void {
    this.clear();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

export function keyedHandles<K, V extends object = object>(factory: (key: K) => V): KeyedHandles<K, V> {
  return new KeyedHandles(factory);
}
