/* eslint-disable security/detect-non-literal-fs-filename -- temp dirs */
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { daemonPidPath, daemonSocketPath } from "@inhuman.tools/harness-sdk/paths";
import { afterEach, describe, expect, it } from "vitest";

import { createTestExtraRpcPlanes } from "./rpc-test-helper.js";
import { HarnessDaemon } from "../daemon/server/HarnessDaemon.js";
import { ensure, parseProcNetUnixInode, readDaemonPid, requestDaemonShutdown, stop } from "../ensure.js";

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

  it("parses Linux /proc/net/unix socket inode for an exact socket path", () => {
    const table = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "0000000000000000: 00000002 00000000 00010000 0001 01 12345 /tmp/other/daemon.sock",
      "0000000000000000: 00000002 00000000 00010000 0001 01 987654",
      "0000000000000000: 00000002 00000000 00010000 0001 01 554433 /var/run/harness/daemon.sock",
    ].join("\n");

    expect(parseProcNetUnixInode(table, "/var/run/harness/daemon.sock")).toBe("554433");
    expect(parseProcNetUnixInode(table, "/var/run/harness/missing.sock")).toBeNull();
  });

  it("validates daemon.pid against PID liveness and socket inode", () => {
    const root = tempRoot();
    const sock = daemonSocketPath(root);
    const pidFile = daemonPidPath(root);
    writeFileSync(sock, "");
    const ino = lstatSync(sock).ino;

    // Own PID is never treated as the foreign daemon owner.
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAtMs: 1, sockIno: ino }));
    expect(readDaemonPid(root, sock)).toBeNull();

    // Non-existent PID is rejected.
    writeFileSync(pidFile, JSON.stringify({ pid: 999_999_999, startedAtMs: 1, sockIno: ino }));
    expect(readDaemonPid(root, sock)).toBeNull();

    // Spawn a real live PID only? Easier: use parent pid if alive & !== process.pid & > 1.
    const foreignAlivePid = process.ppid > 1 && process.ppid !== process.pid ? process.ppid : 1;
    writeFileSync(pidFile, JSON.stringify({ pid: foreignAlivePid, startedAtMs: 1, sockIno: ino }));
    expect(readDaemonPid(root, sock)).toBe(foreignAlivePid);

    // Mismatched socket inode invalidates stale pidfile.
    writeFileSync(pidFile, JSON.stringify({ pid: foreignAlivePid, startedAtMs: 1, sockIno: ino + 999 }));
    expect(readDaemonPid(root, sock)).toBeNull();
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
          {
            socketPath: sock,
            path: "/rpc/local/daemon/shutdown",
            method: "POST",
            headers,
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end("{}");
      });

    try {
      // Missing bearer token must be rejected with 401.
      expect(await postShutdown()).toBe(401);
      expect(shutdownRequested).toBe(0);

      // Remote token over UDS HTTP must be rejected for local-only plane (403).
      expect(await postShutdown(daemon.server.remoteToken)).toBe(403);
      expect(shutdownRequested).toBe(0);

      // Valid local token triggers onShutdown via requestDaemonShutdown.
      const rpcPid = await requestDaemonShutdown(sock);
      // requestDaemonShutdown skips self-pid (which equals process.pid in same-process test), so verify callback fired!
      expect(rpcPid).toBeNull();
      expect(shutdownRequested).toBe(1);

      // Direct POST with local token returns 200 and invokes shutdown again.
      expect(await postShutdown(daemon.server.localToken)).toBe(200);
      expect(shutdownRequested).toBe(2);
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
  }, 15_000);
});
