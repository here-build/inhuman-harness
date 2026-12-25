import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Writable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  dailyLogPath,
  debugEnabled,
  dumpSkipped,
  fail,
  flushLog,
  flushLogSync,
  mute,
  note,
  openLog,
  step,
  trace,
} from "../index.js";

const priorDebug = process.env.DEBUG;
const priorLog = process.env.HARNESS_LOG;

afterEach(() => {
  vi.useRealTimers();
  dumpSkipped(
    new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  );
  if (priorDebug === undefined) delete process.env.DEBUG;
  else process.env.DEBUG = priorDebug;
  if (priorLog === undefined) delete process.env.HARNESS_LOG;
  else process.env.HARNESS_LOG = priorLog;
});

function tmpLog(): string {
  return join(mkdtempSync(join(tmpdir(), "harness-log-")), "injected.log");
}

describe("debugEnabled re-export", () => {
  it("follows DEBUG namespaces", () => {
    process.env.DEBUG = "harness:turn";
    expect(debugEnabled("harness:turn")).toBe(true);
    expect(debugEnabled("harness:paint")).toBe(false);
  });
});

describe("injected path", () => {
  it("openLog uses the caller path, not an SDK layout", () => {
    const path = tmpLog();
    delete process.env.HARNESS_LOG;
    expect(openLog(path)).toBe(path);
    expect(process.env.HARNESS_LOG).toBe(path);
    expect(openLog(join(path, "..", "other.log"))).toBe(path);
  });

  it("a log call writes through the injected path and flushes batched lines cleanly", async () => {
    const path = tmpLog();
    delete process.env.HARNESS_LOG;
    process.env.DEBUG = "*";
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    openLog(path);
    step("from-step");
    trace("harness:probe", "from-trace");
    await flushLog();
    note("from-note");
    fail("from-fail");
    step("sync-flushed-step");
    flushLogSync();
    stderr.mockRestore();
    const file = readFileSync(path, "utf8");
    expect(file).toMatch(/from-step/);
    expect(file).toMatch(/from-note/);
    expect(file).toMatch(/FAIL from-fail/);
    expect(file).toMatch(/harness:probe pid=\d+ from-trace/);
    expect(file).toMatch(/sync-flushed-step/);
  });

  it("muted trace and step flush synchronously on dumpSkipped", () => {
    const path = tmpLog();
    delete process.env.HARNESS_LOG;
    process.env.DEBUG = "*";
    openLog(path);
    mute();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    step("muted-step");
    trace("harness:probe", "muted-trace");
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();
    const dumped: string[] = [];
    dumpSkipped(
      new Writable({
        write(chunk, _enc, cb) {
          dumped.push(String(chunk));
          cb();
        },
      }),
    );
    const file = readFileSync(path, "utf8");
    expect(file).toMatch(/muted-step/);
    expect(file).toMatch(/muted-trace/);
    expect(dumped.join("")).toMatch(/muted-step/);
    expect(dumped.join("")).toMatch(/muted-trace/);
  });
});

describe("daily log rotation and 7-day retention", () => {
  it("writes to the dated file and symlinks the base path to today's file", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T12:00:00.000Z"));
    const base = tmpLog();
    delete process.env.HARNESS_LOG;

    openLog(base);
    note("daily-entry");

    const dated = dailyLogPath(base, new Date("2026-11-26T12:00:00.000Z"));
    expect(basename(dated)).toBe("injected-2026-11-26.log");
    expect(lstatSync(base).isSymbolicLink()).toBe(true);
    expect(readlinkSync(base)).toBe("injected-2026-11-26.log");
    expect(readFileSync(dated, "utf8")).toMatch(/daily-entry/);
    expect(readFileSync(base, "utf8")).toMatch(/daily-entry/);
  });

  it("rotates at UTC midnight, flushes buffered lines to the old day, and updates the symlink", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T23:59:59.000Z"));
    const base = tmpLog();
    const dir = join(base, "..");
    delete process.env.HARNESS_LOG;
    process.env.DEBUG = "*";

    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    openLog(base);
    step("before-midnight");

    vi.setSystemTime(new Date("2026-11-27T00:00:01.000Z"));
    step("after-midnight");
    await flushLog();
    stderr.mockRestore();

    const day1 = readFileSync(join(dir, "injected-2026-11-26.log"), "utf8");
    const day2 = readFileSync(join(dir, "injected-2026-11-27.log"), "utf8");
    expect(day1).toMatch(/before-midnight/);
    expect(day1).not.toMatch(/after-midnight/);
    expect(day2).toMatch(/after-midnight/);
    expect(day2).not.toMatch(/before-midnight/);
    expect(readlinkSync(base)).toBe("injected-2026-11-27.log");
  });

  it("retains the last 7 days of daily logs and prunes older files without touching unrelated files", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T09:00:00.000Z"));
    const base = tmpLog();
    const dir = join(base, "..");
    delete process.env.HARNESS_LOG;

    for (const day of [
      "2026-11-18",
      "2026-11-19",
      "2026-11-20",
      "2026-11-21",
      "2026-11-22",
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
    ]) {
      writeFileSync(join(dir, `injected-${day}.log`), `${day}\n`);
    }
    writeFileSync(join(dir, "web.log"), "keep-web\n");
    writeFileSync(join(dir, "notes.txt"), "keep-notes\n");

    openLog(base);
    note("today-entry");

    const entries = readdirSync(dir).sort();
    expect(entries).toEqual([
      "injected-2026-11-20.log",
      "injected-2026-11-21.log",
      "injected-2026-11-22.log",
      "injected-2026-11-23.log",
      "injected-2026-11-24.log",
      "injected-2026-11-25.log",
      "injected-2026-11-26.log",
      "injected.log",
      "notes.txt",
      "web.log",
    ]);
  });

  it("migrates an existing non-symlink base file into its mtime day file before linking today", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T10:00:00.000Z"));
    const base = tmpLog();
    const dir = join(base, "..");
    delete process.env.HARNESS_LOG;

    writeFileSync(base, "legacy-line\n");
    const yesterday = new Date("2026-11-25T15:00:00.000Z");
    utimesSync(base, yesterday, yesterday);

    openLog(base);
    note("fresh-line");

    expect(lstatSync(base).isSymbolicLink()).toBe(true);
    expect(readlinkSync(base)).toBe("injected-2026-11-26.log");
    expect(readFileSync(join(dir, "injected-2026-11-25.log"), "utf8")).toBe("legacy-line\n");
    expect(readFileSync(join(dir, "injected-2026-11-26.log"), "utf8")).toMatch(/fresh-line/);
  });

  it("dumps muted lines across a midnight rollover", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T23:59:50.000Z"));
    const base = tmpLog();
    delete process.env.HARNESS_LOG;
    process.env.DEBUG = "*";

    openLog(base);
    mute();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    step("muted-day-1");
    vi.setSystemTime(new Date("2026-11-27T00:00:05.000Z"));
    step("muted-day-2");
    stderr.mockRestore();

    const dumped: string[] = [];
    dumpSkipped(
      new Writable({
        write(chunk, _enc, cb) {
          dumped.push(String(chunk));
          cb();
        },
      }),
    );
    const out = dumped.join("");
    expect(out).toMatch(/muted-day-1/);
    expect(out).toMatch(/muted-day-2/);
  });

  it("does not double-date an already-dated HARNESS_LOG path", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-27T10:00:00.000Z"));
    const dir = mkdtempSync(join(tmpdir(), "harness-log-dated-"));
    const dated = join(dir, "harness-2026-11-26.log");
    delete process.env.HARNESS_LOG;

    expect(openLog(dated)).toBe(dated);
    note("explicit-dated");
    expect(readdirSync(dir)).toEqual(["harness-2026-11-26.log"]);
    expect(readFileSync(dated, "utf8")).toMatch(/explicit-dated/);
  });
});
