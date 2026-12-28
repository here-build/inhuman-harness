import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  normalizeAnchorPath,
  type AnchorFreshnessProbe,
  type AnchorVerificationReport,
  type CodeAnchor,
  type CreateNoteInput,
  type FreshnessEvaluation,
  type FreshnessStatus,
  type VerifyAnchorHook,
} from "./types.js";

const gitCommonDirCache = new Map<string, string | null>();
const SQLITE_FILE_EXTS = new Set([".db", ".sqlite", ".sqlite3"]);

export function computeGitBlobSha(content: Uint8Array | string): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return createHash("sha1").update(`blob ${buf.byteLength}\0`).update(buf).digest("hex");
}

function resolveGitCommonDir(canonicalDir: string): string | null {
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
    canonical = realpathSync(base);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    canonical = resolve(base);
    existsOnDisk = false;
  }
  const identityTarget = existsOnDisk ? (resolveGitCommonDir(canonical) ?? canonical) : canonical;
  return createHash("sha256").update(identityTarget).digest("hex");
}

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

export function memoryDataDir(workspacePath: string): string {
  const id = workspaceId(workspacePath);
  const dir = join(homedir(), ".harness", "memory", id.slice(0, 2), id, "pgdata");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveContainedFile(rootDir: string, rawRelPath: string): string | null {
  const normalized = normalizeAnchorPath(rawRelPath);
  if (normalized === "" || isAbsolute(normalized)) return null;
  const candidate = resolve(rootDir, normalized);
  const rel = relative(rootDir, candidate);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null;
  }
  return candidate;
}

interface LocalGitContext {
  readonly canonicalWs: string;
  readonly isGitRepo: boolean;
  readonly repoRoot: string | null;
  readonly headCommit: string | null;
  readonly historicalBlobs: Map<string, string | null>;
}

function resolveLocalGitContext(workspacePath: string): LocalGitContext | null {
  let canonicalWs: string;
  try {
    canonicalWs = realpathSync(workspacePath);
    if (!statSync(canonicalWs).isDirectory()) return null;
  } catch {
    return null;
  }

  let repoRoot: string | null = null;
  let headCommit: string | null = null;
  let isGitRepo = false;

  const topRes = spawnSync("git", ["-C", canonicalWs, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 3_000,
  });
  if (topRes.status === 0 && typeof topRes.stdout === "string" && topRes.stdout.trim() !== "") {
    isGitRepo = true;
    try {
      repoRoot = realpathSync(topRes.stdout.trim());
    } catch {
      repoRoot = resolve(topRes.stdout.trim());
    }
    const headRes = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
    });
    if (headRes.status === 0 && typeof headRes.stdout === "string" && headRes.stdout.trim() !== "") {
      headCommit = headRes.stdout.trim();
    }
  }

  return {
    canonicalWs,
    isGitRepo,
    repoRoot,
    headCommit,
    historicalBlobs: new Map(),
  };
}

function readHistoricalBlobSha(
  repoRoot: string,
  commit: string,
  relPath: string,
  cache: Map<string, string | null>,
): string | null {
  if (!/^[0-9a-f]{4,64}$/i.test(commit)) return null;
  const cacheKey = `${commit}:${relPath}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;
  const res = spawnSync("git", ["-C", repoRoot, "rev-parse", cacheKey], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 3_000,
  });
  const out = res.status === 0 && typeof res.stdout === "string" ? res.stdout.trim() : "";
  const result = out !== "" ? out : null;
  cache.set(cacheKey, result);
  return result;
}

export function enrichGitAnchors(
  workspacePath: string,
  anchors: readonly NonNullable<CreateNoteInput["anchors"]>[number][],
): CreateNoteInput["anchors"] {
  if (anchors.length === 0) return anchors;
  const ctx = resolveLocalGitContext(workspacePath);
  if (ctx === null) return anchors;
  const baseDir = ctx.repoRoot ?? ctx.canonicalWs;
  return anchors.map((anchor) => {
    const normPath = normalizeAnchorPath(anchor.path);
    const absFile = resolveContainedFile(baseDir, normPath) ?? resolveContainedFile(ctx.canonicalWs, normPath);
    if (absFile === null || !existsSync(absFile)) return anchor;
    try {
      if (!statSync(absFile).isFile()) return anchor;
      const bytes = readFileSync(absFile);
      const blobSha = anchor.blobSha ?? computeGitBlobSha(bytes);
      const commit = anchor.commit ?? ctx.headCommit;
      return {
        ...anchor,
        path: normPath,
        ...(blobSha === null ? {} : { blobSha }),
        ...(commit === null ? {} : { commit }),
      };
    } catch {
      return anchor;
    }
  });
}

export function createGitFreshnessProbe(workspacePath: string): AnchorFreshnessProbe {
  const memo = new Map<string, FreshnessEvaluation>();
  let ctx: LocalGitContext | null | undefined;
  return (anchors: readonly CodeAnchor[]): FreshnessEvaluation => {
    if (anchors.length === 0) return { freshness: "unverified", driftedPaths: [] };
    const key = JSON.stringify(anchors);
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (ctx === undefined) {
      ctx = resolveLocalGitContext(workspacePath);
    }
    if (ctx === null) {
      const unverified: FreshnessEvaluation = { freshness: "unverified", driftedPaths: [] };
      memo.set(key, unverified);
      return unverified;
    }

    const baseDir = ctx.repoRoot ?? ctx.canonicalWs;
    let hasMissing = false;
    let hasDrifted = false;
    let hasVerified = false;
    const driftedSet = new Set<string>();

    for (const anchor of anchors) {
      const normPath = normalizeAnchorPath(anchor.path);
      const absFile = resolveContainedFile(baseDir, normPath) ?? resolveContainedFile(ctx.canonicalWs, normPath);
      if (absFile === null || !existsSync(absFile)) {
        hasMissing = true;
        driftedSet.add(normPath);
        continue;
      }
      let bytes: Buffer;
      try {
        if (!statSync(absFile).isFile()) {
          hasMissing = true;
          driftedSet.add(normPath);
          continue;
        }
        bytes = readFileSync(absFile);
      } catch {
        hasMissing = true;
        driftedSet.add(normPath);
        continue;
      }

      const blobSha = computeGitBlobSha(bytes);
      let anchorDrifted = false;
      let anchorVerified = false;

      if (anchor.blobSha !== undefined && anchor.blobSha !== null && anchor.blobSha !== "") {
        if (anchor.blobSha !== blobSha) {
          anchorDrifted = true;
        } else {
          anchorVerified = true;
        }
      } else if (anchor.commit !== undefined && anchor.commit !== null && anchor.commit !== "") {
        if (ctx.isGitRepo && ctx.repoRoot !== null) {
          const hist = readHistoricalBlobSha(ctx.repoRoot, anchor.commit, normPath, ctx.historicalBlobs);
          if (hist !== null) {
            if (hist !== blobSha) anchorDrifted = true;
            else anchorVerified = true;
          } else if (ctx.headCommit === anchor.commit) {
            anchorVerified = true;
          } else {
            anchorDrifted = true;
          }
        }
      } else {
        anchorVerified = true;
      }

      if (!anchorDrifted && anchor.symbol !== undefined && anchor.symbol !== null && anchor.symbol.trim() !== "") {
        const text = bytes.toString("utf8");
        if (!text.includes(anchor.symbol.trim())) {
          anchorDrifted = true;
          anchorVerified = false;
        } else {
          anchorVerified = true;
        }
      }

      if (anchorDrifted) {
        hasDrifted = true;
        driftedSet.add(normPath);
      } else if (anchorVerified) {
        hasVerified = true;
      }
    }

    let freshness: FreshnessStatus = "unverified";
    if (hasMissing) freshness = "missing_anchor";
    else if (hasDrifted) freshness = "drifted";
    else if (hasVerified) freshness = "verified";

    const evaluation: FreshnessEvaluation = { freshness, driftedPaths: [...driftedSet] };
    memo.set(key, evaluation);
    return evaluation;
  };
}

export function createGitVerifyAnchorHook(workspacePath: string): VerifyAnchorHook {
  return (relPath: string, symbol?: string): AnchorVerificationReport => {
    const ctx = resolveLocalGitContext(workspacePath);
    if (ctx === null) {
      return { exists: false, freshness: "unverified", headCommit: null, blobSha: null, snippet: "" };
    }
    const baseDir = ctx.repoRoot ?? ctx.canonicalWs;
    const normPath = normalizeAnchorPath(relPath);
    const absFile = resolveContainedFile(baseDir, normPath) ?? resolveContainedFile(ctx.canonicalWs, normPath);
    if (absFile === null || !existsSync(absFile)) {
      return {
        exists: false,
        freshness: "missing_anchor",
        headCommit: ctx.headCommit,
        blobSha: null,
        snippet: "",
      };
    }
    try {
      if (!statSync(absFile).isFile()) {
        return {
          exists: false,
          freshness: "missing_anchor",
          headCommit: ctx.headCommit,
          blobSha: null,
          snippet: "",
        };
      }
      const bytes = readFileSync(absFile);
      const blobSha = computeGitBlobSha(bytes);
      const text = bytes.toString("utf8");
      const trimmedSym = symbol?.trim() ?? "";
      if (trimmedSym !== "") {
        const lines = text.split(/\r?\n/);
        const idx = lines.findIndex((line) => line.includes(trimmedSym));
        if (idx === -1) {
          return {
            exists: true,
            freshness: "drifted",
            headCommit: ctx.headCommit,
            blobSha,
            snippet: lines.slice(0, 25).join("\n"),
          };
        }
        const start = Math.max(0, idx - 5);
        const end = Math.min(lines.length, idx + 15);
        return {
          exists: true,
          freshness: "verified",
          headCommit: ctx.headCommit,
          blobSha,
          snippet: lines.slice(start, end).join("\n"),
        };
      }
      return {
        exists: true,
        freshness: "verified",
        headCommit: ctx.headCommit,
        blobSha,
        snippet: text.split(/\r?\n/).slice(0, 30).join("\n"),
      };
    } catch {
      return {
        exists: false,
        freshness: "missing_anchor",
        headCommit: ctx.headCommit,
        blobSha: null,
        snippet: "",
      };
    }
  };
}
