import { execFileSync } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { join as posixJoin } from "node:path/posix";

import type { WorkspaceEnvPort } from "@inhuman.tools/plugin-sdk";
import { discoverInstructions } from "@inhuman.tools/project-instructions";
import { gitDirOf, isGitShellCommand, runStatusline, watchGit } from "@inhuman.tools/statusline";
import { createLocalFsWorkspaceEnv } from "@inhuman.tools/turn/tool-runtime";

/** Workspace snapshot for genesis / refresh. Host-local — not a client replica. */
export function captureEnv(cwd: string): Record<string, string> {
  const env: Record<string, string> = {
    cwd,
    date: new Date().toISOString().slice(0, 10),
    platform: process.platform,
  };
  const branch = gitBranch(cwd);
  if (branch !== "") env.branch = branch;
  return env;
}

function gitBranch(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/** Base constitution plus a labeled block per discovered instruction file. */
export function withInstructions(base: string, cwd: string): string {
  const sources = discoverInstructions(cwd);
  if (sources.length === 0) return base;
  const blocks = sources.map((source) => `Instructions from ${source.path}:\n${source.text}`);
  return `${base}\n\n${blocks.join("\n\n")}`;
}

/** Jailed module read for Scheme `(require)` / `(load)` within `moduleRoot`. */
export async function readWorkspaceModuleFile(moduleRoot: string, relativePosixKey: string): Promise<string> {
  if (moduleRoot.trim() === "") {
    throw new Error("module loader root is empty");
  }
  const abs = posixJoin(moduleRoot, relativePosixKey);
  const realRoot = await realpath(moduleRoot);
  let real: string;
  try {
    real = await realpath(abs);
  } catch {
    throw new Error(`no such file: ${relativePosixKey}`);
  }
  const prefix = realRoot.endsWith("/") ? realRoot : `${realRoot}/`;
  if (real !== realRoot && !real.startsWith(prefix)) {
    throw new Error(`require path escapes program source root: ${relativePosixKey}`);
  }
  return await readFile(real, "utf8");
}

export function createMachineWorkspaceEnv(workspacePath: string): WorkspaceEnvPort {
  const fsEnv = createLocalFsWorkspaceEnv(workspacePath);
  return {
    logicalRoot: fsEnv.logicalRoot,
    resolveCanonicalPath: (p) => fsEnv.resolveCanonicalPath!(p),
    resolveCanonicalPathSync: (p) => fsEnv.resolveCanonicalPathSync!(p),
    probeWriteTarget: (p) => fsEnv.probeWriteTarget!(p),
    readModuleFile: (moduleRoot, key) => readWorkspaceModuleFile(moduleRoot, key),
    captureEnv: () => captureEnv(workspacePath),
    loadInstructions: () => discoverInstructions(workspacePath),
    runStatusline: (spec) => runStatusline(spec, workspacePath),
    watchStatusline: (onChange) => {
      if (gitDirOf(workspacePath) == null) return undefined;
      return watchGit(workspacePath, onChange);
    },
    isGitShellCommand,
  };
}
