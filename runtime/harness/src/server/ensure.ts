import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { access, chmod, mkdir, realpath, unlink } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { invariant } from "@inhuman.tools/harness-commons";
import { step } from "@inhuman.tools/harness-commons/diagnostics";
import {
  daemonLogPath,
  daemonPidPath,
  daemonSocketPath,
  readDaemonTokenForSocket,
} from "@inhuman.tools/harness-commons/paths";

import { errnoCode } from "./util/errno.js";

const READY_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 300;
export const RPC_SHUTDOWN_TIMEOUT_MS = 5_500;
export const GRACE_MS = 6_500;
const SPAWN_LOCK_STALE_EMPTY_MS = 2_000;
const SPAWN_LOCK_TIMEOUT_MS = READY_TIMEOUT_MS + 5_000;
// Old startup adapter: spawn the in-process daemon bin. Do not import composition.
const entry = fileURLToPath(new URL("boot.js", import.meta.url));

async function socketAnswers(socketPath: string): Promise<boolean> {
  return new Promise((_resolve) => {
    const socket = connect(socketPath);
    const settle = (alive: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      _resolve(alive);
    };
    const timer = setTimeout(() => settle(false), PROBE_TIMEOUT_MS);
    socket.once("connect", () => {
      clearTimeout(timer);
      settle(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      settle(false);
    });
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolveRoot(root?: string): Promise<string> {
  const given = resolve(root ?? join(homedir(), ".harness"));
  await mkdir(given, { recursive: true, mode: 0o700 });
  await chmod(given, 0o700);
  return realpath(given);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}

function canonicalRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

/** Extract the socket inode from `/proc/net/unix` lines matching `canonicalSocketPath`. */
export function parseProcNetUnixInode(procNetUnix: string, canonicalSocketPath: string): string | null {
  const inodes = parseProcNetUnixInodes(procNetUnix, canonicalSocketPath);
  for (const inode of inodes) return inode;
  return null;
}

function parseProcNetUnixInodes(procNetUnix: string, canonicalSocketPath: string): Set<string> {
  const inodes = new Set<string>();
  for (const line of procNetUnix.split(/\r?\n/)) {
    const match = /^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\d+)\s+(.+)$/.exec(line);
    if (match === null) continue;
    const inode = match[1];
    const boundPath = match[2]?.trim();
    if (inode !== undefined && boundPath === canonicalSocketPath) {
      inodes.add(inode);
    }
  }
  return inodes;
}

function linuxSocketPids(socketPath: string): number[] {
  if (process.platform !== "linux" || !existsSync(socketPath)) return [];
  let inodes: Set<string>;
  try {
    inodes = parseProcNetUnixInodes(readFileSync("/proc/net/unix", "utf8"), socketPath);
  } catch {
    return [];
  }
  if (inodes.size === 0) return [];
  const pids = new Set<number>();
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  for (const entryName of entries) {
    if (!/^\d+$/.test(entryName)) continue;
    const pid = Number(entryName);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        const match = /^socket:\[(\d+)\]$/.exec(target);
        if (match?.[1] !== undefined && inodes.has(match[1])) {
          pids.add(pid);
          break;
        }
      } catch {
        /* fd closed or unreadable */
      }
    }
  }
  return [...pids].sort((a, b) => a - b);
}

/** Read and validate `<root>/daemon.pid` against liveness and socket inode. */
export function readDaemonPid(root: string, socketPath: string): number | null {
  const pidPath = daemonPidPath(root);
  let raw: string;
  try {
    raw = readFileSync(pidPath, "utf8").trim();
  } catch {
    return null;
  }
  if (raw === "") return null;
  let pid: unknown;
  let sockIno: unknown;
  if (/^\d+$/.test(raw)) {
    pid = Number(raw);
  } else {
    try {
      const parsed = JSON.parse(raw) as { readonly pid?: unknown; readonly sockIno?: unknown };
      pid = parsed.pid;
      sockIno = parsed.sockIno;
    } catch {
      return null;
    }
  }
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid === process.pid || !pidAlive(pid)) {
    return null;
  }
  if (typeof sockIno === "number" && existsSync(socketPath)) {
    try {
      if (lstatSync(socketPath).ino !== sockIno) return null;
    } catch {
      return null;
    }
  }
  return pid;
}

/** Ask a live local daemon to shut down gracefully over UDS using its owner-only token. */
export async function requestDaemonShutdown(socketPath: string): Promise<number | null> {
  const token = readDaemonTokenForSocket(socketPath);
  if (token === undefined) return null;
  return await new Promise<number | null>((_resolve) => {
    let settled = false;
    const finish = (pid: number | null): void => {
      if (settled) return;
      settled = true;
      _resolve(pid);
    };
    const req = httpRequest(
      {
        socketPath,
        path: "/rpc/local/daemon/shutdown",
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": "2",
        },
        timeout: RPC_SHUTDOWN_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            finish(null);
            return;
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { readonly pid?: unknown };
            const pid = body.pid;
            finish(typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid !== process.pid ? pid : null);
          } catch {
            finish(null);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end("{}");
  });
}

function bestEffortLsofPids(socketPath: string): number[] {
  if (process.platform === "linux" || !existsSync(socketPath)) return [];
  try {
    const out = execFileSync("lsof", ["-t", socketPath], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    if (out === "") return [];
    return [
      ...new Set(
        out
          .split("\n")
          .map((line) => Number(line.trim()))
          .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid),
      ),
    ].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

export type EnsureOptions = {
  /** Kill the live owner, then spawn. Dev default; product `ensure()` is still attach. */
  readonly restart?: boolean;
  /** Override the daemon entrypoint script spawned by Node. Defaults to bundled `boot.js`. */
  readonly entry?: string;
};

/** True when the kernel's daemon socket answers right now. Never spawns and never clears a stale socket. */
export async function daemonRunning(root?: string): Promise<boolean> {
  return socketAnswers(daemonSocketPath(await resolveRoot(root)));
}

export function daemonSpawnLockPath(root: string): string {
  return join(root, "daemon.spawn.lock");
}

function readLockPid(lockPath: string): { readonly pid: number | null; readonly empty: boolean } {
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8").trim();
  } catch {
    return { pid: null, empty: false };
  }
  if (raw === "") return { pid: null, empty: true };
  if (/^\d+$/.test(raw)) {
    const pid = Number(raw);
    return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, empty: false };
  }
  try {
    const parsed = JSON.parse(raw) as { readonly pid?: unknown };
    const pid = parsed.pid;
    return { pid: typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null, empty: false };
  } catch {
    return { pid: null, empty: false };
  }
}

export async function acquireSpawnLock(resolvedRoot: string, timeoutMs = SPAWN_LOCK_TIMEOUT_MS): Promise<() => void> {
  const lockPath = daemonSpawnLockPath(resolvedRoot);
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      let lockIno: number | undefined;
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAtMs: Date.now() }));
        lockIno = fstatSync(fd).ino;
      } finally {
        closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          if (lockIno !== undefined && lstatSync(lockPath).ino !== lockIno) return;
          unlinkSync(lockPath);
        } catch {
          /* already removed */
        }
      };
    } catch (error) {
      if (errnoCode(error) !== "EEXIST") throw error;
    }

    const { pid, empty } = readLockPid(lockPath);
    let stale = false;
    if (pid !== null) {
      stale = !pidAlive(pid);
    } else {
      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs;
        stale = empty ? ageMs >= SPAWN_LOCK_STALE_EMPTY_MS : ageMs >= SPAWN_LOCK_STALE_EMPTY_MS;
      } catch {
        // Lockfile disappeared between EEXIST and statSync; retry immediately.
        continue;
      }
    }
    if (stale) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* another waiter may have already removed it */
      }
      continue;
    }

    invariant(Date.now() < deadline, `timed out waiting for daemon spawn lock: ${lockPath}`);
    await new Promise((_resolve) => setTimeout(_resolve, 50));
  }
}

export async function ensure(root?: string, options?: EnsureOptions): Promise<void> {
  const resolved = await resolveRoot(root);
  const sock = daemonSocketPath(resolved);
  if (options?.restart !== true) {
    step(`ensure probe ${sock}`);
    if (await socketAnswers(sock)) {
      step("ensure already live");
      return;
    }
  }

  const releaseLock = await acquireSpawnLock(resolved);
  try {
    if (options?.restart === true) {
      step("ensure restart");
      await stop(resolved);
      if (await socketAnswers(sock)) {
        throw new Error(`harness daemon at ${sock} did not stop during restart`);
      }
    }
    step(`ensure probe ${sock}`);
    if (await socketAnswers(sock)) {
      step("ensure already live");
      return;
    }
    if (await exists(sock)) {
      try {
        await unlink(sock);
      } catch {
        /* another ensure() may have already cleared it */
      }
    }

    const spawnEntry = options?.entry ?? entry;
    step(`ensure spawn ${spawnEntry}`);
    const log = process.env.HARNESS_LOG || daemonLogPath(resolved);
    step(`ensure log ${log}`);
    // Daemon identity is cwd. No argv, no stdout handshake. Log path is explicit
    // so a live daemon writes the kernel file even if the parent cwd differs.
    // stdio stays ignore: the daemon outlives this parent. boot.js records an
    // import failure in that log, then exits.
    const childExit: { code: number | null } = { code: null };
    const child = spawn(process.execPath, [spawnEntry], {
      cwd: resolved,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, HARNESS_LOG: log },
    });
    child.once("exit", (code, signal) => {
      childExit.code = code ?? (signal == null ? 0 : 1);
    });
    step(`ensure pid ${child.pid ?? "none"}`);
    child.unref();

    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (!(await socketAnswers(sock))) {
      if (childExit.code !== null) {
        step(`ensure child exit ${childExit.code}`);
        invariant(false, `harness daemon exited ${childExit.code} before listen: ${sock} (see ${log})`);
      }
      invariant(Date.now() < deadline, `harness daemon sock is dead: ${sock}`);
      await new Promise((_resolve) => setTimeout(_resolve, 50));
    }
    step("ensure child ready");
  } finally {
    releaseLock();
  }
}

async function waitForShutdown(pids: ReadonlySet<number>, sock: string, deadline: number): Promise<void> {
  while (Date.now() < deadline) {
    const anyPidAlive = [...pids].some(pidAlive);
    const liveSock = existsSync(sock) && (await socketAnswers(sock));
    if (!anyPidAlive && !liveSock) break;
    await new Promise((_resolve) => setTimeout(_resolve, 50));
  }
}

export async function stop(root: string): Promise<void> {
  const resolvedRoot = canonicalRoot(root);
  const sock = daemonSocketPath(resolvedRoot);
  const pidFile = daemonPidPath(resolvedRoot);
  const pids = new Set<number>();

  const pidFromFile = readDaemonPid(resolvedRoot, sock);
  if (pidFromFile !== null) pids.add(pidFromFile);

  if (existsSync(sock) && (await socketAnswers(sock))) {
    const rpcPid = await requestDaemonShutdown(sock);
    if (rpcPid !== null) {
      pids.add(rpcPid);
      await waitForShutdown(pids, sock, Date.now() + GRACE_MS);
    }
  }

  const stillAlive = [...pids].some(pidAlive);
  const sockStillAlive = existsSync(sock) && (await socketAnswers(sock));
  if (stillAlive || sockStillAlive) {
    for (const pid of linuxSocketPids(sock)) pids.add(pid);
    if (pids.size === 0) {
      for (const pid of bestEffortLsofPids(sock)) pids.add(pid);
    }
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    await waitForShutdown(pids, sock, Date.now() + GRACE_MS);
    let killedAny = false;
    for (const pid of pids) {
      if (pidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
          killedAny = true;
        } catch {}
      }
    }
    if (killedAny) {
      await waitForShutdown(pids, sock, Date.now() + 250);
    }
  }

  if (existsSync(sock) && !(await socketAnswers(sock))) {
    try {
      unlinkSync(sock);
    } catch {}
  }
  if (existsSync(pidFile) && readDaemonPid(resolvedRoot, sock) === null) {
    try {
      unlinkSync(pidFile);
    } catch {}
  }
}
