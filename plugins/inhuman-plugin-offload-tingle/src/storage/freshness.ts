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
export function probeGitHeadAndBlob(workspacePath: string, relPaths: readonly string[]): GitHeadAndBlobReport {
  let canonicalWs: string;
  try {
    canonicalWs = realpathSync(workspacePath);
    if (!statSync(canonicalWs).isDirectory()) {
      return { isGitRepo: false, repoRoot: null, headCommit: null, blobs: {}, files: {} };
    }
  } catch {
    return { isGitRepo: false, repoRoot: null, headCommit: null, blobs: {}, files: {} };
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

  const baseDir = repoRoot ?? canonicalWs;
  const blobs: Record<string, string | null> = {};
  const files: Record<string, GitBlobProbeEntry> = {};

  for (const rawPath of relPaths) {
    const key = normalizeAnchorPath(rawPath);
    if (key in files) continue;
    const absFile = resolveContainedFile(baseDir, key) ?? resolveContainedFile(canonicalWs, key);
    if (absFile == null || !existsSync(absFile)) {
      blobs[rawPath] = null;
      blobs[key] = null;
      files[key] = { path: key, exists: false, blobSha: null };
      continue;
    }
    try {
      const stat = statSync(absFile);
      if (!stat.isFile()) {
        blobs[rawPath] = null;
        blobs[key] = null;
        files[key] = { path: key, exists: false, blobSha: null };
        continue;
      }
      const bytes = readFileSync(absFile);
      const sha = computeGitBlobSha(bytes);
      blobs[rawPath] = sha;
      blobs[key] = sha;
      files[key] = { path: key, exists: true, blobSha: sha };
    } catch {
      blobs[rawPath] = null;
      blobs[key] = null;
      files[key] = { path: key, exists: false, blobSha: null };
    }
  }

  return {
    isGitRepo,
    repoRoot,
    headCommit,
    blobs,
    files,
  };
}

function readHistoricalBlobSha(repoRoot: string, commit: string, relPath: string): string | null {
  if (!/^[0-9a-f]{4,64}$/i.test(commit)) return null;
  const res = spawnSync("git", ["-C", repoRoot, "rev-parse", `${commit}:${relPath}`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 3_000,
  });
  if (res.status === 0 && typeof res.stdout === "string") {
    const out = res.stdout.trim();
    return out === "" ? null : out;
  }
  return null;
}

export function verifyCodeAnchors(workspacePath: string, anchors: readonly CodeAnchor[]): FreshnessEvaluation {
  if (anchors.length === 0) {
    return { freshness: "unverified", driftedPaths: [] };
  }
  let wsExists = false;
  try {
    wsExists = statSync(workspacePath).isDirectory();
  } catch {
    wsExists = false;
  }
  if (!wsExists) {
    return { freshness: "unverified", driftedPaths: [] };
  }

  const probe = probeGitHeadAndBlob(
    workspacePath,
    anchors.map((a) => a.path),
  );
  const baseDir = probe.repoRoot ?? realpathSync(workspacePath);

  let hasMissing = false;
  let hasDrifted = false;
  let hasVerified = false;
  const driftedSet = new Set<string>();

  for (const anchor of anchors) {
    const normPath = normalizeAnchorPath(anchor.path);
    const entry = probe.files[normPath];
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
        const historicalBlob = readHistoricalBlobSha(probe.repoRoot, anchor.commit, normPath);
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
      const absFile = resolveContainedFile(baseDir, normPath);
      if (absFile != null) {
        try {
          const text = readFileSync(absFile, "utf8");
          if (!text.includes(anchor.symbol.trim())) {
            anchorDrifted = true;
            anchorVerified = false;
          } else {
            anchorVerified = true;
          }
        } catch {
          anchorDrifted = true;
          anchorVerified = false;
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

export function createGitFreshnessProbe(workspacePath: string): AnchorFreshnessProbe {
  const memo = new Map<string, FreshnessEvaluation>();
  return (anchors: readonly CodeAnchor[]): FreshnessEvaluation => {
    if (anchors.length === 0) return { freshness: "unverified", driftedPaths: [] };
    const key = JSON.stringify(anchors);
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const evaluation = verifyCodeAnchors(workspacePath, anchors);
    memo.set(key, evaluation);
    return evaluation;
  };
}
