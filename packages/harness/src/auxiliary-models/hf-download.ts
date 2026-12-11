/**
 * Resumable HuggingFace `safetensors` repository downloader & local directory validator,
 * guarded by the mandatory 4 GiB post-install free disk space floor.
 */
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import { findDecisionCatalogModel, findEmbeddingCatalogModel } from "./catalog.js";
import {
  assertDiskHeadroom,
  checkDiskHeadroom,
  ESTIMATED_ML_RUNTIME_BYTES,
  fetchHuggingFaceRepoManifest,
  missingBytesForManifest,
  type DiskSpaceCheckResult,
} from "./disk-guard.js";

export type DownloadProgressEvent = {
  readonly repoId: string;
  readonly currentFile: string;
  readonly completedBytes: number;
  readonly totalBytes: number;
  readonly fileIndex: number;
  readonly totalFiles: number;
};

export function modelSlugFromRepoId(repoId: string): string {
  return repoId
    .trim()
    .replaceAll(/[^\w.-]+/g, "--")
    .replaceAll(/^-{2,}|-{2,}$/g, "");
}

export function resolveManagedModelDir(modelsRoot: string, repoId: string): string {
  return join(resolve(modelsRoot), modelSlugFromRepoId(repoId));
}

export function hasSafetensorsCheckpoint(dir: string): boolean {
  if (!existsSync(dir)) return false;
  try {
    if (!statSync(dir).isDirectory()) return false;
    if (!existsSync(join(dir, "config.json"))) return false;
    const entries = readdirSync(dir);
    if (entries.some((name) => name.endsWith(".safetensors") || name === "model.safetensors.index.json")) {
      return true;
    }
    const weightsSubdir = join(dir, "weights");
    if (existsSync(weightsSubdir) && statSync(weightsSubdir).isDirectory()) {
      return readdirSync(weightsSubdir).some((name) => name.endsWith(".safetensors"));
    }
    return false;
  } catch {
    return false;
  }
}

export function validateLocalModelPath(
  rawPath: string,
): { readonly ok: true; readonly resolvedPath: string } | { readonly ok: false; readonly message: string } {
  const trimmed = rawPath.trim();
  if (trimmed === "") {
    return {
      ok: false,
      message: "Model directory path is empty. Provide a directory containing config.json and .safetensors weights.",
    };
  }
  const resolvedPath = resolve(trimmed);
  if (!existsSync(resolvedPath)) {
    return { ok: false, message: `Model directory does not exist on disk: ${resolvedPath}` };
  }
  if (!hasSafetensorsCheckpoint(resolvedPath)) {
    return {
      ok: false,
      message: `Directory ${resolvedPath} does not contain a HuggingFace checkpoint (expected config.json and *.safetensors weights).`,
    };
  }
  return { ok: true, resolvedPath };
}

export function fallbackBytesForRepo(repoId: string): number {
  return (
    findEmbeddingCatalogModel(repoId)?.estimatedDownloadBytes ??
    findDecisionCatalogModel(repoId)?.estimatedDownloadBytes ??
    4 * 1024 * 1024 * 1024
  );
}

export async function preflightLocalModelInstall(options: {
  readonly modelsRoot: string;
  readonly runtimeRoot: string;
  readonly repoIds: readonly string[];
  readonly allowDisableVectors?: boolean;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
  readonly availableBytesOverride?: number;
  readonly signal?: AbortSignal;
}): Promise<DiskSpaceCheckResult & { readonly runtimeNeededBytes: number; readonly modelMissingBytes: number }> {
  const runtimeReady = existsSync(join(options.runtimeRoot, ".ready"));
  const runtimeNeededBytes = runtimeReady ? 0 : ESTIMATED_ML_RUNTIME_BYTES;

  const uniqueRepos = [...new Set(options.repoIds.map((r) => r.trim()).filter((r) => r !== ""))];
  let modelMissingBytes = 0;

  for (const repoId of uniqueRepos) {
    const destDir = resolveManagedModelDir(options.modelsRoot, repoId);
    try {
      const manifest = await fetchHuggingFaceRepoManifest({
        repoId,
        token: options.token,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
      });
      modelMissingBytes += missingBytesForManifest(destDir, manifest);
    } catch {
      if (!hasSafetensorsCheckpoint(destDir)) {
        modelMissingBytes += fallbackBytesForRepo(repoId);
      }
    }
  }

  const check = checkDiskHeadroom({
    targetPath: options.modelsRoot,
    requiredBytes: runtimeNeededBytes + modelMissingBytes,
    label: uniqueRepos.length > 0 ? uniqueRepos.join(" + ") : "local ML runtime",
    allowDisableVectors: options.allowDisableVectors,
    availableBytesOverride: options.availableBytesOverride,
  });

  return {
    ...check,
    runtimeNeededBytes,
    modelMissingBytes,
  };
}

async function sha256File(filePath: string): Promise<string> {
  const { createReadStream } = await import("node:fs");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

export type DownloadHuggingFaceModelOptions = {
  readonly repoId: string;
  readonly modelsRoot: string;
  readonly runtimeNeededBytes?: number;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
  readonly availableBytesOverride?: number;
  readonly onProgress?: (event: DownloadProgressEvent) => void;
  readonly signal?: AbortSignal;
};

/**
 * One download per model directory across the whole process: concurrent callers
 * (second onboarding submit, boot warm + first embed) share the first caller's
 * promise instead of racing two write streams into the same `.part` file.
 */
const inflightDownloads = new Map<string, Promise<{ readonly modelDir: string; readonly downloadedBytes: number }>>();

export async function downloadHuggingFaceModel(
  options: DownloadHuggingFaceModelOptions,
): Promise<{ readonly modelDir: string; readonly downloadedBytes: number }> {
  const destDir = resolveManagedModelDir(options.modelsRoot, options.repoId);
  const existing = inflightDownloads.get(destDir);
  if (existing !== undefined) return existing;
  const task = downloadRepoFiles(options, destDir).finally(() => {
    inflightDownloads.delete(destDir);
  });
  inflightDownloads.set(destDir, task);
  return task;
}

/** Progress events fire at most once per this interval while a shard streams. */
const PROGRESS_THROTTLE_MS = 500;

async function downloadRepoFiles(
  options: DownloadHuggingFaceModelOptions,
  destDir: string,
): Promise<{ readonly modelDir: string; readonly downloadedBytes: number }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const manifest = await fetchHuggingFaceRepoManifest({
    repoId: options.repoId,
    token: options.token,
    fetchImpl: fetchFn,
    signal: options.signal,
  });

  const missingTotal = missingBytesForManifest(destDir, manifest);
  assertDiskHeadroom({
    targetPath: destDir,
    requiredBytes: missingTotal + (options.runtimeNeededBytes ?? 0),
    label: options.repoId,
    availableBytesOverride: options.availableBytesOverride,
  });

  mkdirSync(destDir, { recursive: true });
  const encodedRepo = options.repoId
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");

  let completedBytes = 0;
  let downloadedBytes = 0;
  const totalBytes = manifest.reduce((acc, item) => acc + item.size, 0);
  let lastProgressAtMs = 0;
  const emitProgress = (fileIndex: number, currentFile: string, partBytes: number, force: boolean): void => {
    if (options.onProgress === undefined) return;
    const now = Date.now();
    if (!force && now - lastProgressAtMs < PROGRESS_THROTTLE_MS) return;
    lastProgressAtMs = now;
    options.onProgress({
      repoId: options.repoId,
      currentFile,
      completedBytes: completedBytes + partBytes,
      totalBytes,
      fileIndex,
      totalFiles: manifest.length,
    });
  };

  for (let i = 0; i < manifest.length; i += 1) {
    const file = manifest[i]!;
    const targetFile = join(destDir, file.rfilename);
    if (existsSync(targetFile) && file.size > 0) {
      const st = statSync(targetFile);
      if (st.isFile() && st.size === file.size) {
        completedBytes += file.size;
        emitProgress(i + 1, file.rfilename, 0, true);
        continue;
      }
    }

    // Re-assert 4 GiB headroom before writing each file so concurrent disk usage cannot dip under floor.
    assertDiskHeadroom({
      targetPath: destDir,
      requiredBytes: file.size,
      label: `${options.repoId}/${file.rfilename}`,
      availableBytesOverride:
        options.availableBytesOverride === undefined ? undefined : options.availableBytesOverride - downloadedBytes,
    });

    mkdirSync(dirname(targetFile), { recursive: true });
    const partFile = `${targetFile}.part`;
    const encodedPath = file.rfilename
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const headers: Record<string, string> = {};
    if (options.token !== undefined && options.token.trim() !== "") {
      headers.Authorization = `Bearer ${options.token.trim()}`;
    }

    // Resume: a `.part` left by an interrupted attempt continues via Range.
    let partSize = 0;
    if (file.size > 0) {
      try {
        const st = statSync(partFile);
        if (st.isFile() && st.size > 0 && st.size < file.size) partSize = st.size;
      } catch {
        // No part yet.
      }
    }
    const fileUrl = `https://huggingface.co/${encodedRepo}/resolve/main/${encodedPath}`;
    let res = await fetchFn(fileUrl, {
      headers: partSize > 0 ? { ...headers, Range: `bytes=${partSize}-` } : headers,
      redirect: "follow",
      signal: options.signal,
    });
    if (res.status === 416 && partSize > 0) {
      // Part already covers the file server-side; start clean instead of appending past the end.
      rmSync(partFile, { force: true });
      partSize = 0;
      res = await fetchFn(fileUrl, { headers, redirect: "follow", signal: options.signal });
    }
    if (!res.ok || res.body == null) {
      throw new Error(`Failed downloading ${options.repoId}/${file.rfilename}: HTTP ${res.status}`);
    }
    const append = res.status === 206 && partSize > 0;
    const baseBytes = append ? partSize : 0;

    // Interrupted transfers keep the `.part` so the next attempt resumes; only
    // corruption (size/SHA mismatch below) deletes it.
    const nodeStream = Readable.fromWeb(res.body as unknown as WebReadableStream);
    let streamed = 0;
    nodeStream.on("data", (chunk: Buffer) => {
      streamed += chunk.length;
      emitProgress(i + 1, file.rfilename, baseBytes + streamed, false);
    });
    const out = createWriteStream(partFile, { flags: append ? "a" : "w" });
    await pipeline(nodeStream, out, { signal: options.signal });
    const finalSize = statSync(partFile).size;
    if (file.size > 0 && finalSize !== file.size) {
      rmSync(partFile, { force: true });
      throw new Error(`Size mismatch for ${file.rfilename}: expected ${file.size}, got ${finalSize}`);
    }
    if (file.sha256 !== undefined) {
      const actualSha = await sha256File(partFile);
      if (actualSha !== file.sha256) {
        rmSync(partFile, { force: true });
        throw new Error(`SHA256 mismatch for ${file.rfilename}: expected ${file.sha256}, got ${actualSha}`);
      }
    }
    renameSync(partFile, targetFile);
    downloadedBytes += finalSize - baseBytes;
    completedBytes += file.size > 0 ? file.size : finalSize;
    emitProgress(i + 1, file.rfilename, 0, true);
  }

  return { modelDir: destDir, downloadedBytes };
}
