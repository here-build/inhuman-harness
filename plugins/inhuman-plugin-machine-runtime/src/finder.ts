/**
 * Scoped FileFinder pool per workspace root. Observe tools (glob, fff_search, grep)
 * share this index — not a second JS walker — and release native `@ff-labs/fff-node`
 * handles when a project or kernel disposes.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";

import { FileFinder } from "@ff-labs/fff-node";
import { invariant } from "@inhuman.tools/error-with-invariant";
import { DisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";

import { errnoCode } from "./errno.js";

async function rootKey(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      throw new Error(`no such project root: ${root}`);
    }
    throw error;
  }
}

function canonicalKeyOrRaw(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

/** Per-kernel pool of native `@ff-labs/fff-node` FileFinder instances. */
export class FileFinderPool extends DisposableClass {
  readonly #finders = new Map<string, FileFinder>();
  readonly #booting = new Map<string, Promise<FileFinder>>();
  readonly #releasedKeys = new Set<string>();

  get size(): number {
    return this.#finders.size;
  }

  @disposableGuard
  async acquire(root: string, signal?: AbortSignal): Promise<FileFinder> {
    invariant(FileFinder.isAvailable(), "fff native binary is not available on this platform");
    const key = await rootKey(root);
    if (this.disposed) throw new Error("acquire: disposed");
    const live = this.#finders.get(key);
    if (live !== undefined && !live.isDestroyed) return live;

    let pending = this.#booting.get(key);
    if (pending === undefined) {
      this.#releasedKeys.delete(key);
      pending = this.#boot(key, signal);
      this.#booting.set(key, pending);
    }
    try {
      return await pending;
    } finally {
      if (this.#booting.get(key) === pending) {
        this.#booting.delete(key);
      }
    }
  }

  release(root: string): void {
    const key = canonicalKeyOrRaw(root);
    this.#releasedKeys.add(key);
    const live = this.#finders.get(key);
    if (live !== undefined) {
      this.#finders.delete(key);
      if (!live.isDestroyed) live.destroy();
    }
  }

  async #boot(key: string, signal?: AbortSignal): Promise<FileFinder> {
    const created = FileFinder.create({
      basePath: key,
      aiMode: true,
    });
    if (!created.ok) throw new Error(`fff: ${created.error}`);
    const finder = created.value;
    try {
      if (signal?.aborted) throw new Error("fff scan aborted");
      const scanned = await finder.waitForScan(15_000);
      if (signal?.aborted) throw new Error("fff scan aborted");
      if (!scanned.ok) throw new Error(`fff scan: ${scanned.error}`);
      if (this.disposed || this.#releasedKeys.has(key)) {
        throw new Error("fff finder disposed");
      }
      this.#finders.set(key, finder);
      return finder;
    } catch (error) {
      if (!finder.isDestroyed) finder.destroy();
      throw error;
    }
  }

  protected override dispose(): void {
    for (const finder of this.#finders.values()) {
      if (!finder.isDestroyed) finder.destroy();
    }
    this.#finders.clear();
    this.#releasedKeys.clear();
  }
}

const defaultFinderPool = new FileFinderPool();
const finderPoolAls = new AsyncLocalStorage<FileFinderPool>();

export function runWithFileFinderPool<T>(pool: FileFinderPool, fn: () => T): T {
  return finderPoolAls.run(pool, fn);
}

export function releaseDefaultFinder(root: string): void {
  defaultFinderPool.release(root);
}

export function disposeDefaultFinders(): void {
  defaultFinderPool[Symbol.dispose]();
}

/** Finder for `root` from the active ALS pool or the standalone CLI/test default pool. */
export async function finderFor(root: string, signal?: AbortSignal): Promise<FileFinder> {
  return (finderPoolAls.getStore() ?? defaultFinderPool).acquire(root, signal);
}
