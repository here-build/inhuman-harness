/**
 * Tiny `fs.watch` wrapper for a fixed, small set of files and flat directories.
 *
 * Replaces chokidar here. chokidar 5 dropped its fsevents path, so on macOS it
 * emulates recursion in userspace and opens one fd per directory — a recursive
 * watch of this repo cost 19 897 fds and hit EMFILE. Every watch target in the
 * daemon is a named file or a shallow directory, so a flat watcher is all we
 * need, and it can never blow up like that.
 *
 * Not a general-purpose watcher: no globs, no recursion, no symlink chasing.
 */
import { lstatSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";

import { DisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";

export interface WatchOptions {
  /** Ignore entry paths that change; the callback fires once per settled burst. */
  readonly debounceMs?: number;
  /** Interval for the shared stamp sweep that catches absent files and macOS FSEvents/kqueue arming races. */
  readonly pollIntervalMs?: number;
  /** Best-effort: keep working (and retry) when a path cannot be watched yet. */
  readonly ignorePermissionErrors?: boolean;
}

const DEFAULT_DEBOUNCE_MS = 120;
const DEFAULT_POLL_MS = 1_000;
const WATCHED_RECONCILE_EVERY = 5;

/**
 * Flat watcher over an explicit path list. Emits a single debounced `onChange`
 * for any change on any target; the set can be swapped at runtime via `set`.
 *
 * Non-existent paths (and directory/atomic-rename edges missed while macOS
 * kqueue/FSEvents is arming) are picked up by a single shared `.unref()`'d sweep.
 */
export class FileSetWatcher extends DisposableClass {
  readonly #paths: string[] = [];
  readonly #onChange: () => void;
  readonly #debounceMs: number;
  readonly #pollIntervalMs: number;
  readonly #explicitPoll: boolean;
  readonly #ignorePermissionErrors: boolean;
  readonly #watchers = new Map<string, FSWatcher>();
  /** kqueue reports atime bumps as `change`; a reader of the file would loop on itself. */
  readonly #stamps = new Map<string, string>();
  #sweepTimer: ReturnType<typeof setInterval> | undefined;
  #sweepTick = 0;
  #debounce: ReturnType<typeof setTimeout> | undefined;

  constructor(paths: readonly string[], onChange: () => void, options: WatchOptions = {}) {
    super();
    this.#onChange = onChange;
    this.#debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.#explicitPoll = options.pollIntervalMs !== undefined;
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.#ignorePermissionErrors = options.ignorePermissionErrors ?? false;
    this.set(paths);
  }

  /** Swap the watched set. Unchanged paths keep their watchers. */
  @disposableGuard
  set(paths: readonly string[]): void {
    const next = new Set(paths);
    for (const path of this.#watchers.keys()) {
      if (!next.has(path)) this.#stopWatcher(path);
    }
    this.#paths.length = 0;
    this.#paths.push(...next);
    for (const path of next) this.#ensure(path);
    this.#syncSweepTimer();
  }

  #syncSweepTimer(): void {
    if (this.disposed || this.#paths.length === 0) {
      if (this.#sweepTimer !== undefined) {
        clearInterval(this.#sweepTimer);
        this.#sweepTimer = undefined;
      }
      return;
    }
    if (this.#sweepTimer === undefined) {
      this.#sweepTimer = setInterval(() => this.#sweep(), this.#pollIntervalMs);
      this.#sweepTimer.unref();
    }
  }

  #ensure(path: string): void {
    if (this.disposed) return;
    if (this.#watchers.has(path)) return;
    // Node's fs.watch throws ENOENT on a still-absent path; sweep picks it up when it lands.
    if (!exists(path)) return;
    this.#stamps.set(path, stamp(path));
    let watcher: FSWatcher;
    try {
      watcher = watch(path, { persistent: false }, (event) => {
        if (this.disposed) return;
        if (event === "rename") {
          const prev = this.#stamps.get(path);
          this.#stopWatcher(path);
          if (!exists(path)) {
            this.#schedule();
            return;
          }
          // Atomic replace (`rename` over existing path) swaps the inode underneath us:
          // close the dead kqueue/inotify fd handle and re-arm on the replacement inode.
          this.#ensure(path);
          if (this.#stamps.get(path) !== prev) this.#schedule();
          return;
        }
        const next = stamp(path);
        if (next !== "" && next === this.#stamps.get(path)) return;
        this.#stamps.set(path, next);
        this.#schedule();
      });
    } catch (error) {
      // EACCES/EMFILE: retry on the shared sweep rather than failing the kernel.
      if (!this.#ignorePermissionErrors && !isTransient(error)) throw error;
      this.#stamps.delete(path);
      return;
    }
    watcher.on("error", () => {
      this.#stopWatcher(path);
    });
    this.#watchers.set(path, watcher);
  }

  #sweep(): void {
    if (this.disposed) return;
    this.#sweepTick += 1;
    const checkWatched = this.#explicitPoll || this.#sweepTick % WATCHED_RECONCILE_EVERY === 0;
    let changed = false;
    for (const path of this.#paths) {
      const watching = this.#watchers.has(path);
      if (watching && !checkWatched) continue;
      const next = stamp(path);
      if (!watching) {
        if (next === "") continue;
        this.#ensure(path);
        changed = true;
        continue;
      }
      if (next === "") {
        this.#stopWatcher(path);
        changed = true;
        continue;
      }
      const prev = this.#stamps.get(path);
      if (next !== prev) {
        if (inodeOf(next) !== inodeOf(prev)) {
          this.#stopWatcher(path);
          this.#ensure(path);
        } else {
          this.#stamps.set(path, next);
        }
        changed = true;
      }
    }
    if (changed) this.#schedule();
  }

  #schedule(): void {
    if (this.disposed) return;
    if (this.#debounce !== undefined) clearTimeout(this.#debounce);
    this.#debounce = setTimeout(() => {
      this.#debounce = undefined;
      if (!this.disposed) this.#onChange();
    }, this.#debounceMs);
    this.#debounce.unref();
  }

  #stopWatcher(path: string): void {
    const handle = this.#watchers.get(path);
    this.#watchers.delete(path);
    this.#stamps.delete(path);
    if (handle !== undefined) handle.close();
  }

  protected dispose(): void {
    if (this.#debounce !== undefined) clearTimeout(this.#debounce);
    if (this.#sweepTimer !== undefined) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
    for (const path of this.#watchers.keys()) this.#stopWatcher(path);
    this.#paths.length = 0;
  }
}

function exists(path: string): boolean {
  try {
    // lstat so a dangling symlink still reads as absent.
    return lstatSync(path).size >= 0;
  } catch {
    return false;
  }
}

function inodeOf(value: string | undefined): string {
  if (value === undefined || value === "") return "";
  const firstColon = value.indexOf(":");
  const secondColon = firstColon === -1 ? -1 : value.indexOf(":", firstColon + 1);
  return secondColon === -1 ? "" : value.slice(firstColon + 1, secondColon);
}

/** Content identity of a file or shallow 1-level directory listing (never bumps atime). */
function stamp(path: string): string {
  try {
    const st = lstatSync(path);
    if (!st.isDirectory()) {
      return `f:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    }
    const entries = readdirSync(path).sort();
    const parts = entries.map((entry) => {
      try {
        const child = lstatSync(join(path, entry));
        return `${entry}=${child.ino}:${child.size}:${child.mtimeMs}:${child.ctimeMs}`;
      } catch {
        return `${entry}=?`;
      }
    });
    return `d:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${parts.join("|")}`;
  } catch {
    return "";
  }
}

function isTransient(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "EMFILE" || code === "ENFILE";
}
