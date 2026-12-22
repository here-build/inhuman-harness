/**
 * Zero-LLM Git HEAD & blob freshness verification for code-anchored memory notes.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

import {
  normalizeAnchorPath,
  type AnchorFreshnessProbe,
  type CodeAnchor,
  type FreshnessEvaluation,
  type FreshnessStatus,
} from "./types.js";

export interface GitBlobProbeEntry {
  readonly path: string;
  readonly exists: boolean;
  readonly blobSha: string | null;
}

export interface GitHeadAndBlobReport {
  readonly isGitRepo: boolean;
  readonly repoRoot: string | null;
  readonly headCommit: string | null;
  readonly blobs: Readonly<Record<string, string | null>>;
  readonly files: Readonly<Record<string, GitBlobProbeEntry>>;
}

export function computeGitBlobSha(content: Uint8Array | string): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return createHash("sha1").update(`blob ${buf.byteLength}\0`).update(buf).digest("hex");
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

/**
 * Probes current Git `HEAD` commit and computes working-tree Git blob SHA-1s
 * for `relPaths` without invoking any LLM.
 */
interface GitRepoContext {
  readonly canonicalWs: string;
  readonly isGitRepo: boolean;
  readonly repoRoot: string | null;
  readonly headCommit: string | null;
  readonly fileCache: Map<string, GitBlobProbeEntry & { readonly text?: string }>;
  readonly historicalBlobs: Map<string, string | null>;
}

function resolveGitRepoContext(workspacePath: string): GitRepoContext | null {
  let canonicalWs: string;
  try {
    canonicalWs = realpathSync(workspacePath);
    if (!statSync(canonicalWs).isDirectory()) {
      return null;
    }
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
    fileCache: new Map(),
    historicalBlobs: new Map(),
  };
}

function probeFilesWithContext(
  ctx: GitRepoContext,
  relPaths: readonly string[],
  captureText = false,
): GitHeadAndBlobReport {
  const baseDir = ctx.repoRoot ?? ctx.canonicalWs;
  const blobs: Record<string, string | null> = {};
  const files: Record<string, GitBlobProbeEntry> = {};

  for (const rawPath of relPaths) {
    const key = normalizeAnchorPath(rawPath);
    const cached = ctx.fileCache.get(key);
    if (cached !== undefined && (!captureText || !cached.exists || cached.text !== undefined)) {
      blobs[rawPath] = cached.blobSha;
      blobs[key] = cached.blobSha;
      files[key] = cached;
      continue;
    }
    const absFile = resolveContainedFile(baseDir, key) ?? resolveContainedFile(ctx.canonicalWs, key);
    if (absFile == null || !existsSync(absFile)) {
      const entry: GitBlobProbeEntry = { path: key, exists: false, blobSha: null };
      ctx.fileCache.set(key, entry);
      blobs[rawPath] = null;
      blobs[key] = null;
      files[key] = entry;
      continue;
    }
    try {
      const stat = statSync(absFile);
      if (!stat.isFile()) {
        const entry: GitBlobProbeEntry = { path: key, exists: false, blobSha: null };
        ctx.fileCache.set(key, entry);
        blobs[rawPath] = null;
        blobs[key] = null;
        files[key] = entry;
        continue;
      }
      const bytes = readFileSync(absFile);
      const sha = computeGitBlobSha(bytes);
      const entry: GitBlobProbeEntry & { readonly text?: string } = captureText
        ? { path: key, exists: true, blobSha: sha, text: bytes.toString("utf8") }
        : { path: key, exists: true, blobSha: sha };
      ctx.fileCache.set(key, entry);
      blobs[rawPath] = sha;
      blobs[key] = sha;
      files[key] = entry;
    } catch {
      const entry: GitBlobProbeEntry = { path: key, exists: false, blobSha: null };
      ctx.fileCache.set(key, entry);
      blobs[rawPath] = null;
      blobs[key] = null;
      files[key] = entry;
    }
  }

  return {
    isGitRepo: ctx.isGitRepo,
    repoRoot: ctx.repoRoot,
    headCommit: ctx.headCommit,
    blobs,
    files,
  };
}

export function probeGitHeadAndBlob(workspacePath: string, relPaths: readonly string[]): GitHeadAndBlobReport {
  const ctx = resolveGitRepoContext(workspacePath);
  if (ctx === null) {
    return { isGitRepo: false, repoRoot: null, headCommit: null, blobs: {}, files: {} };
  }
  return probeFilesWithContext(ctx, relPaths);
}

function readHistoricalBlobSha(
  repoRoot: string,
  commit: string,
  relPath: string,
  cache?: Map<string, string | null>,
): string | null {
  if (!/^[0-9a-f]{4,64}$/i.test(commit)) return null;
  const cacheKey = `${commit}:${relPath}`;
  if (cache !== undefined && cache.has(cacheKey)) {
    return cache.get(cacheKey) ?? null;
  }
  const res = spawnSync("git", ["-C", repoRoot, "rev-parse", cacheKey], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 3_000,
  });
  let result: string | null = null;
  if (res.status === 0 && typeof res.stdout === "string") {
    const out = res.stdout.trim();
    if (out !== "") result = out;
  }
  cache?.set(cacheKey, result);
  return result;
}

function verifyCodeAnchorsWithContext(ctx: GitRepoContext | null, anchors: readonly CodeAnchor[]): FreshnessEvaluation {
  if (anchors.length === 0 || ctx === null) {
    return { freshness: "unverified", driftedPaths: [] };
  }
  const needsText = anchors.some((a) => a.symbol != null && a.symbol.trim() !== "");
  const probe = probeFilesWithContext(
    ctx,
    anchors.map((a) => a.path),
    needsText,
  );
  const baseDir = probe.repoRoot ?? ctx.canonicalWs;

  let hasMissing = false;
  let hasDrifted = false;
  let hasVerified = false;
  const driftedSet = new Set<string>();

  for (const anchor of anchors) {
    const normPath = normalizeAnchorPath(anchor.path);
    const entry = ctx.fileCache.get(normPath);
    if (entry == null || !entry.exists || entry.blobSha == null) {
      hasMissing = true;
      driftedSet.add(normPath);
      continue;
    }

    let anchorDrifted = false;
    let anchorVerified = false;

    if (anchor.blobSha != null && anchor.blobSha !== "") {
      if (anchor.blobSha !== entry.blobSha) {
        anchorDrifted = true;
      } else {
        anchorVerified = true;
      }
    } else if (anchor.commit != null && anchor.commit !== "") {
      if (probe.isGitRepo && probe.repoRoot != null) {
        const historicalBlob = readHistoricalBlobSha(probe.repoRoot, anchor.commit, normPath, ctx.historicalBlobs);
        if (historicalBlob != null) {
          if (historicalBlob !== entry.blobSha) {
            anchorDrifted = true;
          } else {
            anchorVerified = true;
          }
        } else if (probe.headCommit === anchor.commit) {
          anchorVerified = true;
        } else {
          anchorDrifted = true;
        }
      }
    } else {
      anchorVerified = true;
    }

    if (!anchorDrifted && anchor.symbol != null && anchor.symbol.trim() !== "") {
      let text = entry.text;
      if (text === undefined) {
        const absFile = resolveContainedFile(baseDir, normPath);
        if (absFile != null) {
          try {
            text = readFileSync(absFile, "utf8");
          } catch {
            anchorDrifted = true;
            anchorVerified = false;
          }
        }
      }
      if (text !== undefined) {
        if (!text.includes(anchor.symbol.trim())) {
          anchorDrifted = true;
          anchorVerified = false;
        } else {
          anchorVerified = true;
        }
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
  if (hasMissing) {
    freshness = "missing_anchor";
  } else if (hasDrifted) {
    freshness = "drifted";
  } else if (hasVerified) {
    freshness = "verified";
  }

  return {
    freshness,
    driftedPaths: [...driftedSet],
  };
}

export function verifyCodeAnchors(workspacePath: string, anchors: readonly CodeAnchor[]): FreshnessEvaluation {
  if (anchors.length === 0) {
    return { freshness: "unverified", driftedPaths: [] };
  }
  return verifyCodeAnchorsWithContext(resolveGitRepoContext(workspacePath), anchors);
}

export function createGitFreshnessProbe(workspacePath: string): AnchorFreshnessProbe {
  const memo = new Map<string, FreshnessEvaluation>();
  let repoCtx: GitRepoContext | null | undefined;
  return (anchors: readonly CodeAnchor[]): FreshnessEvaluation => {
    if (anchors.length === 0) return { freshness: "unverified", driftedPaths: [] };
    const key = JSON.stringify(anchors);
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (repoCtx === undefined) {
      repoCtx = resolveGitRepoContext(workspacePath);
    }
    const evaluation = verifyCodeAnchorsWithContext(repoCtx, anchors);
    memo.set(key, evaluation);
    return evaluation;
  };
}
