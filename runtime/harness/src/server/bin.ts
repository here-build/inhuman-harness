#!/usr/bin/env node
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { installProcessLog, note } from "@inhuman.tools/harness-commons/diagnostics";
import { daemonPidPath, daemonSocketPath } from "@inhuman.tools/harness-commons/paths";
import type { InhumanPlugin } from "@inhuman.tools/plugin-sdk";

import { HarnessDaemon } from "./daemon/server/HarnessDaemon.js";
import type { ExtraRpcPlanesFactory } from "./rpc/handler.js";
import { openLog } from "./step.js";

const SOCKET_CHECK_MS = 5000;

export type StartDaemonOptions = {
  readonly runtimePlugins?: Readonly<Record<string, InhumanPlugin>>;
  readonly extraRpcPlanes?: ExtraRpcPlanesFactory;
};

function socketIno(path: string): number | undefined {
  try {
    return lstatSync(path).ino;
  } catch {
    return undefined;
  }
}

function unlinkOwnedPidFile(pidPath: string): void {
  try {
    const raw = readFileSync(pidPath, "utf8");
    const parsed = JSON.parse(raw) as { readonly pid?: unknown };
    if (parsed.pid === process.pid) unlinkSync(pidPath);
  } catch {
    /* already removed or replaced */
  }
}

export async function startDaemon(options?: StartDaemonOptions): Promise<void> {
  const log = openLog(process.cwd());
  installProcessLog("daemon");
  note(`log ${log} pid=${process.pid}`);
  note(`daemon listen ${process.cwd()}`);
  let shutdownRef: (why: string) => void = () => undefined;
  const daemon = new HarnessDaemon(process.cwd(), {
    onShutdown: () => shutdownRef("rpc"),
    runtimePlugins: options?.runtimePlugins,
    extraRpcPlanes: options?.extraRpcPlanes,
  });
  await daemon.listen();
  const rootDir = realpathSync(process.cwd());
  const sock = daemonSocketPath(rootDir);
  const pidPath = daemonPidPath(rootDir);
  const bound = socketIno(sock);
  writeFileSync(pidPath, `${JSON.stringify({ pid: process.pid, startedAtMs: Date.now(), sockIno: bound })}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(pidPath, 0o600);
  note(`daemon ready ${sock}`);
  let shuttingDown = false;
  const shutdownDaemon = (why: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(socketCheck);
    note(`daemon ${why} shutdown`);
    void (async () => {
      try {
        await daemon[Symbol.asyncDispose]();
      } finally {
        unlinkOwnedPidFile(pidPath);
      }
      process.exit(0);
    })();
  };
  shutdownRef = shutdownDaemon;
  // Clients find the daemon only through this path. Unlinked (kernel removed)
  // or rebound by another daemon, this process is unreachable and would live forever.
  const socketCheck = setInterval(() => {
    if (socketIno(sock) !== bound) shutdownDaemon("socket lost");
  }, SOCKET_CHECK_MS);
  socketCheck.unref();
  process.on("SIGINT", () => shutdownDaemon("signal"));
  process.on("SIGTERM", () => shutdownDaemon("signal"));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await startDaemon();
}

export { type ExtraRpcPlanesFactory } from "./rpc/handler.js";
