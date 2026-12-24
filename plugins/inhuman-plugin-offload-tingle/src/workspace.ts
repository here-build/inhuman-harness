/**
 * Canonical workspace identity with Git common-dir resolution (claude-code#28037).
 * Main checkouts and linked `git worktree` checkouts resolve to the same shared
 * Git common directory so they share one canonical `workspaceId` and PGlite store.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

const gitCommonDirCache = new Map<string, string | null>();

export function clearWorkspaceIdentityCache(): void {
  gitCommonDirCache.clear();
}

export function canonicalWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  const base = trimmed === "" ? process.cwd() : trimmed;
  return realpathSync(base);
}

/**
 * Resolves the canonical shared `.git` common directory for `canonicalDir` when
 * inside a Git repository or linked `git worktree`, or `null` outside Git.
 */
export function resolveGitCommonDir(canonicalDir: string): string | null {
  const hasDotGit = existsSync(join(canonicalDir, ".git"));
  const cacheKey = `${canonicalDir}\0${hasDotGit ? "1" : "0"}`;
  if (gitCommonDirCache.has(cacheKey)) {
    return gitCommonDirCache.get(cacheKey) ?? null;
  }

  let isDir = false;
  try {
    isDir = statSync(canonicalDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    gitCommonDirCache.set(cacheKey, null);
    return null;
  }

  let resolvedCommonDir: string | null = null;
  try {
    const res = spawnSync("git", ["-C", canonicalDir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
    });
    if (res.status === 0 && typeof res.stdout === "string") {
      const rawOut = res.stdout.trim();
      if (rawOut !== "") {
        try {
          resolvedCommonDir = realpathSync(rawOut);
        } catch {
          resolvedCommonDir = resolve(canonicalDir, rawOut);
        }
      }
    }
  } catch {
    resolvedCommonDir = null;
  }

  gitCommonDirCache.set(cacheKey, resolvedCommonDir);
  return resolvedCommonDir;
}

export function workspaceId(workspacePath: string): string {
  const trimmed = workspacePath.trim();
  const base = trimmed === "" ? process.cwd() : trimmed;
  let canonical: string;
  let existsOnDisk = true;
  try {
    canonical = canonicalWorkspacePath(base);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    canonical = resolve(base);
    existsOnDisk = false;
  }

  const identityTarget = existsOnDisk ? (resolveGitCommonDir(canonical) ?? canonical) : canonical;
  return createHash("sha256").update(identityTarget).digest("hex");
}

const SQLITE_FILE_EXTS = new Set([".db", ".sqlite", ".sqlite3"]);

/**
 * Maps a caller-supplied path or URI to a PGlite `dataDir` directory path.
 * - `":memory:"` and `"memory://"` and `"idb://..."` pass through unchanged.
 * - Legacy `.db` / `.sqlite` / `.sqlite3` file paths map cleanly to a sibling
 *   directory (`pgdata` when the filename is `memory.*`, otherwise `<stem>.pgdata`).
 * - Directory paths are returned directly.
 */
export function resolveMemoryDataDir(pathOrTarget: string): string {
  const trimmed = pathOrTarget.trim();
  if (trimmed === "" || trimmed === ":memory:" || trimmed === "memory://" || trimmed.startsWith("idb://")) {
    return trimmed === "" ? ":memory:" : trimmed;
  }
  const resolved = resolve(trimmed);
  const ext = extname(resolved).toLowerCase();
  if (SQLITE_FILE_EXTS.has(ext)) {
    const file = basename(resolved, ext);
    const dirName = file.toLowerCase() === "memory" ? "pgdata" : `${file}.pgdata`;
    return join(dirname(resolved), dirName);
  }
  return resolved;
}

/**
 * Returns the persistent PGlite `dataDir` for a workspace, creating parent
 * directories as needed.
 */
export function memoryDataDir(workspacePath: string): string {
  const id = workspaceId(workspacePath);
  const dir = join(homedir(), ".harness", "memory", id.slice(0, 2), id, "pgdata");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * @deprecated Use `memoryDataDir(workspacePath)` for the PGlite storage directory.
 * Returns the same directory path so legacy callers stay consistent.
 */
export function memoryDbPath(workspacePath: string): string {
  return memoryDataDir(workspacePath);
}

export function assertWorkspaceDirectory(workspacePath: string): void {
  const path = canonicalWorkspacePath(workspacePath);
  if (!statSync(path).isDirectory()) {
    throw new Error(`MEMORY_WORKSPACE is not a directory: ${path}`);
  }
}
