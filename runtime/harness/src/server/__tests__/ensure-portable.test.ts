/* eslint-disable security/detect-non-literal-fs-filename -- temp dirs */
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { daemonPidPath, daemonSocketPath } from "@inhuman.tools/harness-commons/paths";
import { afterEach, describe, expect, it } from "vitest";

import { createTestExtraRpcPlanes } from "./rpc-test-helper.js";
import { HarnessDaemon } from "../daemon/server/HarnessDaemon.js";
import {
  acquireSpawnLock,
  daemonSpawnLockPath,
  ensure,
  GRACE_MS,
  parseProcNetUnixInodes,
  readDaemonPid,
  requestDaemonShutdown,
  RPC_SHUTDOWN_TIMEOUT_MS,
  stop,
} from "../ensure.js";

describe("portable ensure (#27)", () => {
  const dirs: string[] = [];

  function tempRoot(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-ensure-unit-")));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses Linux /proc/net/unix socket inodes and validates daemon.pid liveness & inode", () => {
    const table = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "0000000000000000: 00000002 00000000 00010000 0001 01 12345 /tmp/other/daemon.sock",
      "0000000000000000: 00000002 00000000 00010000 0001 01 987654",
      "0000000000000000: 00000002 00000000 00010000 0001 01 554433 /var/run/harness/daemon.sock",
    ].join("\n");

    const root = tempRoot();
    const sock = daemonSocketPath(root);
    const pidFile = daemonPidPath(root);
    writeFileSync(sock, "");
    const ino = lstatSync(sock).ino;
    const foreignAlivePid = process.ppid > 1 && process.ppid !== process.pid ? process.ppid : 1;

    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAtMs: 1, sockIno: ino }));
    const ownPid = readDaemonPid(root, sock);
    writeFileSync(pidFile, JSON.stringify({ pid: 999_999_999, startedAtMs: 1, sockIno: ino }));
    const deadPid = readDaemonPid(root, sock);
    writeFileSync(pidFile, JSON.stringify({ pid: foreignAlivePid, startedAtMs: 1, sockIno: ino }));
    const alivePid = readDaemonPid(root, sock);
    writeFileSync(pidFile, JSON.stringify({ pid: foreignAlivePid, startedAtMs: 1, sockIno: ino + 999 }));
    const staleInode = readDaemonPid(root, sock);

    expect({
      procFound: [...parseProcNetUnixInodes(table, "/var/run/harness/daemon.sock")],
      procMissing: [...parseProcNetUnixInodes(table, "/var/run/harness/missing.sock")],
      ownPid,
      deadPid,
      alivePid,
      staleInode,
    }).toEqual({
      procFound: ["554433"],
      procMissing: [],
      ownPid: null,
      deadPid: null,
      alivePid: foreignAlivePid,
      staleInode: null,
    });
  });

  it("stops local HTTPServer gracefully via POST /rpc/local/daemon/shutdown and rejects remote/missing bearer tokens", async () => {
    const root = tempRoot();
    let shutdownRequested = 0;
    const onShutdown = (): void => {
      shutdownRequested += 1;
    };
    const daemon = new HarnessDaemon(root, {
      onShutdown,
      extraRpcPlanes: createTestExtraRpcPlanes({ onShutdown }),
    });
    await daemon.listen();
    const sock = daemon.server.endpoint()!;
    const postShutdown = (bearer?: string): Promise<number> =>
      new Promise<number>((resolve, reject) => {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "content-length": "2",
          ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
        };
        const req = httpRequest(
          { socketPath: sock, path: "/rpc/local/daemon/shutdown", method: "POST", headers },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end("{}");
      });

    try {
      const noTokenStatus = await postShutdown();
      const remoteTokenStatus = await postShutdown(daemon.server.remoteToken);
      const countBeforeValid = shutdownRequested;
      const rpcPid = await requestDaemonShutdown(sock);
      const countAfterHelper = shutdownRequested;
      const directStatus = await postShutdown(daemon.server.localToken);
      const countAfterDirect = shutdownRequested;

      expect({
        noTokenStatus,
        remoteTokenStatus,
        countBeforeValid,
        rpcPid,
        countAfterHelper,
        directStatus,
        countAfterDirect,
      }).toEqual({
        noTokenStatus: 401,
        remoteTokenStatus: 403,
        countBeforeValid: 0,
        rpcPid: null,
        countAfterHelper: 1,
        directStatus: 200,
        countAfterDirect: 2,
      });
    } finally {
      await daemon[Symbol.asyncDispose]();
    }
  });

  it("ensure({ restart: true }) throws loudly when the existing socket refuses to stop", async () => {
    const root = tempRoot();
    const sock = daemonSocketPath(root);
    const stubborn = createServer((conn) => conn.end());
    await new Promise<void>((resolve) => stubborn.listen(sock, resolve));
    try {
      await expect(ensure(root, { restart: true })).rejects.toThrow(/did not stop during restart/);
      await stop(root);
    } finally {
      await new Promise<void>((resolve) => stubborn.close(() => resolve()));
    }
  }, 25_000);

  it("uses shutdown grace timeouts strictly exceeding KernelDaemon SHUTDOWN_DEADLINE_MS (5000ms)", () => {
    expect(RPC_SHUTDOWN_TIMEOUT_MS).toBe(5_500);
    expect(GRACE_MS).toBe(6_500);
    expect(GRACE_MS).toBeGreaterThan(5_000);
    expect(RPC_SHUTDOWN_TIMEOUT_MS).toBeGreaterThan(5_000);
  });

  it("serializes concurrent callers via daemon.spawn.lock and recovers stale dead-PID locks", async () => {
    const root = tempRoot();
    const lockPath = daemonSpawnLockPath(root);

    // 1. Stale dead-PID lock is recovered automatically.
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, startedAtMs: 1 }), { mode: 0o600 });
    const releaseFirst = await acquireSpawnLock(root, 2_000);
    expect(existsSync(lockPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    }

    // 2. Concurrent waiter blocks until first holder releases.
    const events: string[] = [];
    const secondPromise = acquireSpawnLock(root, 2_000).then((releaseSecond) => {
      events.push("second-acquired");
      releaseSecond();
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(events).toEqual([]);

    events.push("first-releasing");
    releaseFirst();
    await secondPromise;
    expect(events).toEqual(["first-releasing", "second-acquired"]);
    expect(existsSync(lockPath)).toBe(false);
  });
});
