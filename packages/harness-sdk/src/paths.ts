import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const HARNESS_DIR = ".harness";

export function daemonSocketPath(systemRoot: string): string {
  return join(systemRoot, "daemon.sock");
}

export function daemonPidPath(systemRoot: string): string {
  return join(systemRoot, "daemon.pid");
}

export function daemonTokenPath(systemRoot: string): string {
  return join(systemRoot, "daemon.token");
}

export function termContinuePath(systemRoot: string): string {
  return join(systemRoot, "term-continue.json");
}

/** Read the owner-only daemon bearer token stored beside `<root>/daemon.sock`, or undefined if absent. */
export function readDaemonTokenForSocket(socketPath: string): string | undefined {
  try {
    const token = readFileSync(join(dirname(socketPath), "daemon.token"), "utf8").trim();
    return token === "" ? undefined : token;
  } catch {
    return undefined;
  }
}

/** One append-only log for host, worker, and daemon. */
export function daemonLogPath(systemRoot: string): string {
  return join(systemRoot, "harness.log");
}

export function projectHarnessDir(workspacePath: string): string {
  return join(workspacePath, HARNESS_DIR);
}

export function projectSessionsDir(workspacePath: string): string {
  return join(projectHarnessDir(workspacePath), "sessions");
}
