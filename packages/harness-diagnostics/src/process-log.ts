import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { appendFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { isMainThread } from "node:worker_threads";

import { debugEnabled, debugOn } from "./debug-gate.js";

/** Worker and the detached daemon inherit this path; they do not open their own file. */
const LOG_ENV = "HARNESS_LOG";

export const LOG_RETENTION_DAYS = 7;

const DAY_MS = 86_400_000;
const DATED_STEM_RE = /-\d{4}-\d{2}-\d{2}$/;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_LEGACY_APPEND_BYTES = 1_048_576;

let logTag = "harness";
let mutedAt: number | undefined;
let mutedPath: string | undefined;
let processLogInstalled = false;
let crashHook: ((error: unknown) => void | Promise<void>) | undefined;
let crashing = false;

let activeBasePath: string | undefined;
let activeDay: string | undefined;
let activeTargetPath: string | undefined;
let linkSeq = 0;

let pendingPath: string | undefined;
let pendingLines: string[] = [];
let flushScheduled = false;
let flushing: Promise<void> | null = null;
let exitHookInstalled = false;

function logPath(): string | undefined {
  const path = process.env[LOG_ENV];
  if (path === undefined || path === "") return undefined;
  return path;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseUtcDayMs(day: string): number | undefined {
  const match = DAY_RE.exec(day);
  if (match === null) return undefined;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return utcDay(new Date(ms)) === day ? ms : undefined;
}

/** Daily file path (`<stem>-YYYY-MM-DD<ext>`) for a base log path; already-dated paths pass through unchanged. */
export function dailyLogPath(basePath: string, date: Date = new Date()): string {
  const ext = extname(basePath);
  const stem = basename(basePath, ext);
  if (DATED_STEM_RE.test(stem)) return basePath;
  return join(dirname(basePath), `${stem}-${utcDay(date)}${ext}`);
}

function pruneDailyLogs(dir: string, stem: string, ext: string, todayDay: string, retentionDays: number): void {
  const todayMs = parseUtcDayMs(todayDay);
  if (todayMs === undefined) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const prefix = `${stem}-`;
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    if (ext !== "" && !entry.endsWith(ext)) continue;
    const dayPart = ext === "" ? entry.slice(prefix.length) : entry.slice(prefix.length, -ext.length);
    const entryMs = parseUtcDayMs(dayPart);
    if (entryMs === undefined) continue;
    if (todayMs - entryMs >= retentionDays * DAY_MS) {
      try {
        unlinkSync(join(dir, entry));
      } catch {
        /* best-effort */
      }
    }
  }
}

function syncBaseSymlink(basePath: string, targetPath: string, todayDay: string): void {
  const dir = dirname(basePath);
  const ext = extname(basePath);
  const stem = basename(basePath, ext);
  const targetName = basename(targetPath);

  let stat: ReturnType<typeof lstatSync> | undefined;
  try {
    stat = lstatSync(basePath);
  } catch {
    /* missing is normal */
  }

  if (stat !== undefined && stat.isSymbolicLink()) {
    try {
      if (readlinkSync(basePath) === targetName) return;
    } catch {
      /* replace broken link */
    }
  } else if (stat !== undefined && stat.isFile() && stat.size > 0) {
    const fileDay = utcDay(stat.mtime);
    const dest = join(dir, `${stem}-${fileDay}${ext}`);
    try {
      if (!existsSync(dest)) {
        renameSync(basePath, dest);
      } else if (stat.size <= MAX_LEGACY_APPEND_BYTES) {
        appendFileSync(dest, readFileSync(basePath));
      } else {
        const todayMs = parseUtcDayMs(todayDay);
        const fileMs = parseUtcDayMs(fileDay);
        if (todayMs === undefined || fileMs === undefined || todayMs - fileMs < LOG_RETENTION_DAYS * DAY_MS) {
          return;
        }
      }
    } catch {
      return;
    }
  }

  const tmp = join(dir, `.${basename(basePath)}.${process.pid}.${++linkSeq}.tmp`);
  try {
    symlinkSync(targetName, tmp);
    renameSync(tmp, basePath);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      /* best-effort */
    }
  }
}

function prepareDailyLog(basePath: string, now: Date): string {
  const day = utcDay(now);
  if (activeBasePath === basePath && activeDay === day && activeTargetPath !== undefined) {
    return activeTargetPath;
  }
  const targetPath = dailyLogPath(basePath, now);
  try {
    mkdirSync(dirname(basePath), { recursive: true });
  } catch {
    /* best-effort */
  }
  if (targetPath !== basePath) {
    syncBaseSymlink(basePath, targetPath, day);
    pruneDailyLogs(
      dirname(basePath),
      basename(basePath, extname(basePath)),
      extname(basePath),
      day,
      LOG_RETENTION_DAYS,
    );
  }
  activeBasePath = basePath;
  activeDay = day;
  activeTargetPath = targetPath;
  return targetPath;
}

function formatError(error: unknown): string {
  if (error === undefined || error === null) return "";
  if (error instanceof Error) {
    const text = error.stack ?? error.message;
    return ` ${text.replaceAll(/\s+/g, " ").trim()}`;
  }
  return ` ${String(error)}`;
}

function formatLine(prefix: string, body: string, now: Date): string {
  return `${now.toISOString()} ${prefix} pid=${process.pid} ${body}\n`;
}

/** Flush any buffered trace/step log lines synchronously (used on crash/mute/dumpSkipped/exit). */
export function flushLogSync(): void {
  flushScheduled = false;
  if (pendingPath === undefined || pendingLines.length === 0) {
    pendingPath = undefined;
    pendingLines = [];
    return;
  }
  const target = pendingPath;
  const batch = pendingLines.join("");
  pendingPath = undefined;
  pendingLines = [];
  try {
    appendFileSync(target, batch);
  } catch {
    /* best-effort */
  }
}

async function drainBufferedAsync(): Promise<void> {
  flushScheduled = false;
  while (flushing !== null || pendingLines.length > 0) {
    if (flushing !== null) {
      await flushing;
      continue;
    }
    const target = pendingPath;
    if (target === undefined || pendingLines.length === 0) {
      pendingPath = undefined;
      pendingLines = [];
      break;
    }
    const batch = pendingLines.splice(0).join("");
    pendingPath = undefined;
    const current = appendFile(target, batch).catch(() => undefined);
    flushing = current;
    try {
      await current;
    } finally {
      if (flushing === current) flushing = null;
    }
  }
}

/** Flush buffered log lines asynchronously and wait for any in-flight file append to settle. */
export async function flushLog(): Promise<void> {
  await drainBufferedAsync();
}

function enqueueLine(path: string, line: string): void {
  if (pendingPath !== undefined && pendingPath !== path && pendingLines.length > 0) {
    flushLogSync();
  }
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", flushLogSync);
  }
  pendingPath = path;
  pendingLines.push(line);
  if (!flushScheduled) {
    flushScheduled = true;
    const timer = setImmediate(() => {
      void drainBufferedAsync();
    });
    timer.unref?.();
  }
}

/** Y.Doc identity for shadow vs lens/main vs client replica. */
export function docTag(doc: { guid?: string; clientID?: number } | null | undefined): string {
  if (doc == null) return "none";
  return `guid=${doc.guid ?? "?"} client=${doc.clientID ?? "?"}`;
}

/** File whenever a path exists. stderr: enabled chatter, or always-lines when unmuted. */
function writeLine(prefix: string, body: string, toStderr: boolean, sync = false): void {
  const now = new Date();
  const line = formatLine(prefix, body, now);
  const base = logPath();
  if (base !== undefined) {
    const path = prepareDailyLog(base, now);
    if (sync) {
      flushLogSync();
      try {
        appendFileSync(path, line);
      } catch {
        /* best-effort */
      }
    } else {
      enqueueLine(path, line);
    }
  }
  if (toStderr && isMainThread && mutedAt === undefined) process.stderr.write(line);
}

/** Open `path` when `HARNESS_LOG` is unset. Callers inject the layout. */
export function openLog(path: string): string {
  const resolved = logPath() ?? path;
  if (process.env[LOG_ENV] !== resolved) {
    process.env[LOG_ENV] = resolved;
  }
  prepareDailyLog(resolved, new Date());
  return resolved;
}

export function mute(): void {
  flushLogSync();
  const base = logPath();
  if (base === undefined) {
    mutedPath = undefined;
    mutedAt = 0;
    return;
  }
  const path = prepareDailyLog(base, new Date());
  mutedPath = path;
  try {
    mutedAt = statSync(path).size;
  } catch {
    mutedAt = 0;
  }
}

/**
 * Un-namespaced chatter. Same gate as `DEBUG` set to anything — `DEBUG=*` and
 * `DEBUG=harness:judge` both print these. Prefer {@link trace} for new lines.
 */
export function step(message: string): void {
  writeLine(logTag, message, debugOn());
}

/**
 * Namespace line. `DEBUG=*` or a matching prefix. File when `HARNESS_LOG` is
 * set; stderr on the main thread unless {@link mute} is holding the glass.
 * Returns before formatting when the namespace is off.
 */
export function trace(name: string, message: string): void {
  if (!debugEnabled(name)) return;
  writeLine(name, message, true);
}

/** Lifecycle that must survive mute: exit reason, shutdown, worker code. */
export function note(message: string): void {
  writeLine(logTag, message, true, true);
}

/** Exit reasons and crashes — file even without DEBUG; dumped after TTY restore. */
export function fail(message: string, error?: unknown): void {
  writeLine(logTag, `FAIL ${message}${formatError(error)}`, true, true);
}

function readTailUtf8(path: string, offset: number): string {
  try {
    return readFileSync(path).subarray(offset).toString("utf8");
  } catch {
    return "";
  }
}

export function dumpSkipped(out: NodeJS.WritableStream = process.stderr): void {
  flushLogSync();
  const from = mutedAt;
  const startPath = mutedPath;
  mutedAt = undefined;
  mutedPath = undefined;
  if (from === undefined) return;
  const base = logPath();
  if (base === undefined) return;
  const currentPath = prepareDailyLog(base, new Date());
  const rest =
    startPath !== undefined && startPath !== currentPath
      ? `${readTailUtf8(startPath, from)}${readTailUtf8(currentPath, 0)}`
      : readTailUtf8(startPath ?? currentPath, from);
  if (rest === "") return;
  out.write(rest.endsWith("\n") ? rest : `${rest}\n`);
}

/**
 * Record why this isolate died. Uncaught handlers must restore the TTY first
 * (`onCrash`) — Node will not run `run()`'s finally if we `process.exit` here.
 * A hook that returns a promise is the wait: exit runs when it settles, so a
 * child can finish its own destructor before this process dies.
 */
export function installProcessLog(tag: string, onCrash?: (error: unknown) => void | Promise<void>): void {
  logTag = tag;
  if (onCrash !== undefined) crashHook = onCrash;
  if (processLogInstalled) return;
  processLogInstalled = true;
  const crash = (kind: string, error: unknown): void => {
    if (crashing) return;
    crashing = true;
    fail(`${tag} ${kind}`, error);
    let result: void | Promise<void>;
    try {
      result = crashHook?.(error);
    } catch {
      process.exit(1);
      return;
    }
    if (result instanceof Promise) {
      void result.then(
        () => process.exit(1),
        () => process.exit(1),
      );
      return;
    }
    process.exit(1);
  };
  process.on("uncaughtException", (error) => {
    crash("uncaughtException", error);
  });
  process.on("unhandledRejection", (reason) => {
    crash("unhandledRejection", reason);
  });
  process.on("beforeExit", (code) => {
    note(`${tag} beforeExit ${code}`);
  });
  process.on("exit", (code) => {
    note(`${tag} process exit ${code}`);
  });
}
