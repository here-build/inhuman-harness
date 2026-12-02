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

export async function downloadHuggingFaceModel(options: {
  readonly repoId: string;
  readonly modelsRoot: string;
  readonly runtimeNeededBytes?: number;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
  readonly availableBytesOverride?: number;
  readonly onProgress?: (event: DownloadProgressEvent) => void;
  readonly signal?: AbortSignal;
}): Promise<{ readonly modelDir: string; readonly downloadedBytes: number }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const destDir = resolveManagedModelDir(options.modelsRoot, options.repoId);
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

  for (let i = 0; i < manifest.length; i += 1) {
    const file = manifest[i]!;
    const targetFile = join(destDir, file.rfilename);
    if (existsSync(targetFile) && file.size > 0) {
      const st = statSync(targetFile);
      if (st.isFile() && st.size === file.size) {
        completedBytes += file.size;
        options.onProgress?.({
          repoId: options.repoId,
          currentFile: file.rfilename,
          completedBytes,
          totalBytes,
          fileIndex: i + 1,
          totalFiles: manifest.length,
        });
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

    const res = await fetchFn(`https://huggingface.co/${encodedRepo}/resolve/main/${encodedPath}`, {
      headers,
      redirect: "follow",
      signal: options.signal,
    });
    if (!res.ok || res.body == null) {
      throw new Error(`Failed downloading ${options.repoId}/${file.rfilename}: HTTP ${res.status}`);
    }

    try {
      const nodeStream = Readable.fromWeb(res.body as unknown as WebReadableStream);
      const out = createWriteStream(partFile);
      await pipeline(nodeStream, out, { signal: options.signal });
      if (file.sha256 !== undefined) {
        const actualSha = await sha256File(partFile);
        if (actualSha !== file.sha256) {
          throw new Error(`SHA256 mismatch for ${file.rfilename}: expected ${file.sha256}, got ${actualSha}`);
        }
      }
      renameSync(partFile, targetFile);
      const writtenSize = statSync(targetFile).size;
      downloadedBytes += writtenSize;
      completedBytes += file.size > 0 ? file.size : writtenSize;
      options.onProgress?.({
        repoId: options.repoId,
        currentFile: file.rfilename,
        completedBytes,
        totalBytes,
        fileIndex: i + 1,
        totalFiles: manifest.length,
      });
    } catch (error) {
      rmSync(partFile, { force: true });
      throw error;
    }
  }

  return { modelDir: destDir, downloadedBytes };
}
