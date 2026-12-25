/**
 * OS-level execution sandbox for the shell tool.
 *
 * - macOS (`darwin`): Seatbelt profile passed to `/usr/bin/sandbox-exec -p`.
 * - Linux (`linux`): Bubblewrap (`bwrap`) mount/network namespace wrapper.
 * - Modes: `"off"` (no sandbox), `"auto"` (use OS sandbox if available, else
 *   fallback), `"strict"` (require OS sandbox, fail if unavailable).
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { ToolError } from "@inhuman.tools/turn/tool-runtime";

export type SandboxMode = "off" | "auto" | "strict";

export type SandboxOptions = {
  readonly workspaceRoot: string;
  readonly tmpDir?: string;
  readonly homeDir?: string;
  readonly extraWriteRoots?: readonly string[];
  readonly denyReadPaths?: readonly string[];
  readonly allowNetwork?: boolean;
  /** Optional path existence checker for deterministic testing. Defaults to `existsSync`. */
  readonly pathExists?: (targetPath: string) => boolean;
};

export type WrapCommandOptions = SandboxOptions & {
  readonly mode: SandboxMode;
  readonly command: string;
  readonly shell?: string;
  readonly platform?: NodeJS.Platform;
  /** Optional override for `/usr/bin/sandbox-exec` availability (for testing). */
  readonly hasSandboxExec?: boolean;
  /** Optional override for `bwrap` binary path or availability (for testing). */
  readonly bwrapPath?: string | null;
};

export type WrappedCommand = {
  readonly file: string;
  readonly args: readonly string[];
  readonly sandboxed: boolean;
  readonly backend: "none" | "seatbelt" | "bwrap";
};

const SENSITIVE_HOME_SUBDIRS = [".ssh", ".aws", ".kube", ".gnupg", ".harness", ".inhuman"] as const;
const SEATBELT_EXEC_PATH = "/usr/bin/sandbox-exec";
const DEFAULT_BWRAP_SEARCH_PATHS = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"] as const;

export function parseSandboxMode(raw: string | undefined): SandboxMode | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "off" || normalized === "auto" || normalized === "strict") {
    return normalized;
  }
  return undefined;
}

/**
 * Escapes a string for inclusion inside a Seatbelt (Scheme-style) string literal.
 * Prevents profile injection from paths containing quotes, backslashes, or control characters.
 */
export function escapeSeatbeltString(value: string): string {
  return value
    .replaceAll("\0", "")
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n");
}

function expandWithRealpath(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const add = (p: string): void => {
    const cleaned = p.replaceAll("\0", "");
    if (cleaned === "" || seen.has(cleaned)) return;
    seen.add(cleaned);
    result.push(cleaned);
  };
  for (const raw of paths) {
    if (raw === "") continue;
    add(raw);
    try {
      const real = realpathSync(raw);
      add(real);
    } catch {
      /* path may not exist on disk (e.g., cross-platform unit tests or future path) */
    }
  }
  return result;
}

function sensitivePathsFor(opts: SandboxOptions): string[] {
  const home = opts.homeDir ?? homedir();
  const base = home === "" ? [] : SENSITIVE_HOME_SUBDIRS.map((sub) => path.join(home, sub));
  const extra = opts.denyReadPaths ?? [];
  return [...base, ...extra];
}

/**
 * Builds a macOS Seatbelt `.sb` profile for `/usr/bin/sandbox-exec`.
 *
 * Strategy:
 * - `(version 1)` and `(allow default)` so normal system binaries/dyld work.
 * - `(deny file-write* (subpath "/"))` then explicit `(allow file-write* ...)`
 *   for `workspaceRoot`, `tmpDir`, `/dev`, and any `extraWriteRoots`.
 * - `(deny file-read* file-write* ...)` placed AFTER write allows so sensitive
 *   credential/harness directories are denied even if nested under an allowed root.
 * - Optional `(deny network*)` when `allowNetwork === false`.
 */
export function buildMacOsSeatbeltProfile(opts: SandboxOptions): string {
  const effectiveTmp = opts.tmpDir ?? tmpdir();
  const writeRoots = expandWithRealpath([opts.workspaceRoot, effectiveTmp, "/dev", ...(opts.extraWriteRoots ?? [])]);
  const deniedPaths = expandWithRealpath(sensitivePathsFor(opts));

  const lines: string[] = ["(version 1)", "(allow default)", '(deny file-write* (subpath "/"))'];

  if (writeRoots.length > 0) {
    const subpaths = writeRoots.map((root) => `  (subpath "${escapeSeatbeltString(root)}")`).join("\n");
    lines.push(`(allow file-write*\n${subpaths})`);
  }

  if (deniedPaths.length > 0) {
    const subpaths = deniedPaths.map((p) => `  (subpath "${escapeSeatbeltString(p)}")`).join("\n");
    lines.push(`(deny file-read* file-write*\n${subpaths})`);
  }

  if (opts.allowNetwork === false) {
    lines.push("(deny network*)");
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Builds Linux `bwrap` (bubblewrap) argv options (everything before `-- <cmd>`).
 *
 * Mounts `/` read-only, provides `/dev` and `/proc`, bind-mounts `workspaceRoot`,
 * `tmpDir`, and `extraWriteRoots` read-write, masks existing sensitive directories
 * with empty `--tmpfs` mounts, and adds `--unshare-net` when `allowNetwork === false`.
 */
export function buildLinuxBwrapArgs(opts: SandboxOptions): string[] {
  const effectiveTmp = opts.tmpDir ?? tmpdir();
  const checkExists = opts.pathExists ?? existsSync;

  const args: string[] = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];

  const bound = new Set<string>();
  const addBind = (dir: string): void => {
    if (dir === "" || bound.has(dir)) return;
    bound.add(dir);
    args.push("--bind", dir, dir);
  };

  addBind(opts.workspaceRoot);
  addBind(effectiveTmp);
  for (const extra of opts.extraWriteRoots ?? []) {
    addBind(extra);
  }

  const masked = new Set<string>();
  for (const secretDir of sensitivePathsFor(opts)) {
    if (secretDir === "" || masked.has(secretDir)) continue;
    if (checkExists(secretDir)) {
      masked.add(secretDir);
      args.push("--tmpfs", secretDir);
    }
  }

  if (opts.allowNetwork === false) {
    args.push("--unshare-net");
  }

  return args;
}

function detectBwrapPath(): string | null {
  for (const candidate of DEFAULT_BWRAP_SEARCH_PATHS) {
    if (existsSync(candidate)) return candidate;
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, "bwrap");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Wraps a shell command with the OS-level sandbox according to `mode` and `platform`.
 */
export function wrapCommandWithSandbox(opts: WrapCommandOptions): WrappedCommand {
  const shell = opts.shell ?? "/bin/sh";
  const platform = opts.platform ?? process.platform;
  const unsandboxed: WrappedCommand = {
    file: shell,
    args: ["-c", opts.command],
    sandboxed: false,
    backend: "none",
  };

  if (opts.mode === "off") {
    return unsandboxed;
  }

  if (platform === "darwin") {
    const available = opts.hasSandboxExec ?? existsSync(SEATBELT_EXEC_PATH);
    if (available) {
      const profile = buildMacOsSeatbeltProfile(opts);
      return {
        file: SEATBELT_EXEC_PATH,
        args: ["-p", profile, shell, "-c", opts.command],
        sandboxed: true,
        backend: "seatbelt",
      };
    }
    if (opts.mode === "strict") {
      throw new ToolError(
        `shell sandbox mode is "strict", but macOS Seatbelt (${SEATBELT_EXEC_PATH}) is not available`,
      );
    }
    return unsandboxed;
  }

  if (platform === "linux") {
    const bwrap = opts.bwrapPath !== undefined ? opts.bwrapPath : detectBwrapPath();
    if (bwrap !== null && bwrap !== "") {
      const bwrapArgs = buildLinuxBwrapArgs(opts);
      return {
        file: bwrap,
        args: [...bwrapArgs, "--", shell, "-c", opts.command],
        sandboxed: true,
        backend: "bwrap",
      };
    }
    if (opts.mode === "strict") {
      throw new ToolError(
        'shell sandbox mode is "strict", but bubblewrap (`bwrap`) is not installed on this Linux host',
      );
    }
    return unsandboxed;
  }

  if (opts.mode === "strict") {
    throw new ToolError(`shell sandbox mode is "strict", but OS sandboxing is not supported on platform "${platform}"`);
  }
  return unsandboxed;
}
