/* eslint-disable security/detect-non-literal-fs-filename -- door record and log paths are inside the caller's kernel root */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type DoorRecord = { readonly pid: number; readonly port: number; readonly url: string };

export const DOOR_PROBE_MS = 2000;
export const DOOR_MISSES_TO_LEAVE = 3;

export function doorRecordPath(kernel: string): string {
  return join(kernel, "web.json");
}

export function doorLogPath(kernel: string): string {
  return join(kernel, "web.log");
}

export function webTokenPath(kernel: string): string {
  return join(kernel, "web.token");
}

/**
 * The browser-facing door secret stays stable across door restarts so open tabs keep
 * their session cookie. A per-run token would 401 every room reconnect after a restart,
 * which the client sees as the kernel socket dropping for good. Owner-only file beside
 * the door record, the same trust level as `daemon.token`.
 */
export async function ensureWebToken(kernel: string): Promise<string> {
  const tokenPath = webTokenPath(kernel);
  try {
    const existing = (await readFile(tokenPath, "utf8")).trim();
    if (existing !== "") return existing;
  } catch {
    // First door start on this kernel: mint a token below.
  }
  const token = randomBytes(32).toString("hex");
  await mkdir(kernel, { recursive: true, mode: 0o700 });
  await writeFile(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(tokenPath, 0o600);
  return token;
}

export function parseDoorRecord(text: string): DoorRecord | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return undefined;
    const { pid, port, url } = value as Record<string, unknown>;
    if (typeof pid !== "number" || typeof port !== "number" || typeof url !== "string") return undefined;
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    return { pid, port, url };
  } catch {
    return undefined;
  }
}

export async function readDoorRecord(kernel: string): Promise<DoorRecord | undefined> {
  try {
    return parseDoorRecord(await readFile(doorRecordPath(kernel), "utf8"));
  } catch {
    return undefined;
  }
}

export async function writeDoorRecord(kernel: string, record: DoorRecord): Promise<void> {
  await mkdir(kernel, { recursive: true, mode: 0o700 });
  const recordPath = doorRecordPath(kernel);
  await writeFile(recordPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await chmod(recordPath, 0o600);
}

/** Remove the record only if it is still ours: a newer door may have replaced it. */
export async function clearDoorRecord(kernel: string, pid: number): Promise<void> {
  const current = await readDoorRecord(kernel);
  if (current?.pid === pid) await rm(doorRecordPath(kernel), { force: true });
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type DoorProbe = {
  readonly alive: (pid: number) => boolean;
  readonly answers: (url: string) => Promise<boolean>;
};

export const realProbe: DoorProbe = {
  alive: pidAlive,
  answers: async (url) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  },
};

/** The recorded door when its process is alive and its URL answers; otherwise undefined. */
export async function liveDoor(kernel: string, probe: DoorProbe = realProbe): Promise<DoorRecord | undefined> {
  const record = await readDoorRecord(kernel);
  if (record === undefined || !probe.alive(record.pid)) return undefined;
  return (await probe.answers(record.url)) ? record : undefined;
}

const START_TIMEOUT_MS = 15_000;

/** Strip sensitive query tokens before writing a door URL to logs. */
export function redactDoorUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has("token")) {
      parsed.searchParams.delete("token");
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl.replace(/([?&]token=)[^&\s]+/gi, "$1[REDACTED]");
  }
}

/** Spawn a detached `web-door` process at `entry` and wait until it has recorded itself and answers. */
export async function startDoorProcess(entry: string, kernel: string, port: number): Promise<DoorRecord> {
  mkdirSync(kernel, { recursive: true, mode: 0o700 });
  const log = openSync(doorLogPath(kernel), "a", 0o600);
  try {
    fchmodSync(log, 0o600);
  } catch {
    // Best-effort permission tightening on platforms that do not support fchmod.
  }
  let exited: number | null = null;
  let child;
  try {
    child = spawn(process.execPath, [entry, "web-door", "--kernel", kernel, "--port", String(port)], {
      detached: true,
      stdio: ["ignore", log, log],
    });
  } finally {
    closeSync(log);
  }
  child.once("exit", (code) => {
    exited = code ?? 1;
  });
  child.once("error", () => {
    exited = 1;
  });
  child.unref();
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited !== null) throw new Error(`web door exited ${exited} before it listened (see ${doorLogPath(kernel)})`);
    const record = await readDoorRecord(kernel);
    if (record !== undefined && record.pid === child.pid && (await realProbe.answers(record.url))) return record;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`web door did not come up in time (see ${doorLogPath(kernel)})`);
}
