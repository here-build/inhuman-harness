/**
 * Disk headroom guardrail for local ML runtime & HuggingFace `safetensors` downloads.
 *
 * Product law: installing runtime environments and model weights must leave at least
 * `MIN_FREE_DISK_BYTES` (4 GiB) of free disk space after completion; otherwise installation
 * is refused before writing bytes.
 */
import { existsSync, statfsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { GIB } from "./catalog.js";

export const MIN_FREE_DISK_BYTES = 4 * GIB;
export const ESTIMATED_ML_RUNTIME_BYTES = Math.round(2.4 * GIB);

export type DiskShortfallAction =
  | { readonly action: "pick-smaller-model"; readonly description: string }
  | { readonly action: "use-local-path"; readonly description: string }
  | { readonly action: "connect-api"; readonly description: string }
  | { readonly action: "disable-vectors"; readonly description: string };

export type DiskSpaceCheckResult =
  | {
      readonly ok: true;
      readonly targetPath: string;
      readonly availableBytes: number;
      readonly requiredBytes: number;
      readonly minimumRemainingBytes: number;
      readonly projectedFreeBytes: number;
    }
  | {
      readonly ok: false;
      readonly code: "disk/insufficient-headroom";
      readonly owner: "local-ml-installer";
      readonly targetPath: string;
      readonly availableBytes: number;
      readonly requiredBytes: number;
      readonly minimumRemainingBytes: number;
      readonly projectedFreeBytes: number;
      readonly shortfallBytes: number;
      readonly message: string;
      readonly actions: readonly DiskShortfallAction[];
    };

export function formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(2)} GB`;
}

function nearestExistingAncestor(rawPath: string): string {
  let cursor = resolve(rawPath);
  for (;;) {
    if (existsSync(cursor)) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return cursor;
    cursor = parent;
  }
}

export function queryAvailableDiskBytes(targetPath: string, statfsFn: typeof statfsSync = statfsSync): number {
  const existing = nearestExistingAncestor(targetPath);
  const stats = statfsFn(existing);
  const freeBlocks = BigInt(stats.bavail);
  const blockSize = BigInt(stats.bsize);
  const bytes = freeBlocks * blockSize;
  return bytes > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(bytes);
}

export function checkDiskHeadroom(options: {
  readonly targetPath: string;
  readonly requiredBytes: number;
  readonly label?: string;
  readonly allowDisableVectors?: boolean;
  readonly minimumRemainingBytes?: number;
  readonly availableBytesOverride?: number;
  readonly statfsFn?: typeof statfsSync;
}): DiskSpaceCheckResult {
  const minimumRemainingBytes = options.minimumRemainingBytes ?? MIN_FREE_DISK_BYTES;
  const requiredBytes = Math.max(0, Math.ceil(options.requiredBytes));
  const availableBytes =
    options.availableBytesOverride !== undefined
      ? options.availableBytesOverride
      : queryAvailableDiskBytes(options.targetPath, options.statfsFn);
  const projectedFreeBytes = availableBytes - requiredBytes;

  if (projectedFreeBytes >= minimumRemainingBytes) {
    return {
      ok: true,
      targetPath: resolve(options.targetPath),
      availableBytes,
      requiredBytes,
      minimumRemainingBytes,
      projectedFreeBytes,
    };
  }

  const shortfallBytes = minimumRemainingBytes - projectedFreeBytes;
  const subject = options.label?.trim() ? options.label.trim() : "selected local model and ML runtime";
  const actions: DiskShortfallAction[] = [
    {
      action: "pick-smaller-model",
      description: "Select a smaller model tier (<2B for embeddings or FRIDA-Decisions-V2-1.8B for decisions).",
    },
    {
      action: "use-local-path",
      description: "Point to existing model weights stored on an external or larger disk volume.",
    },
    {
      action: "connect-api",
      description:
        "Connect to a remote inference endpoint (vLLM / OpenAI-compatible API) instead of downloading weights.",
    },
  ];
  if (options.allowDisableVectors === true) {
    actions.push({
      action: "disable-vectors",
      description: "Keep memory vector embeddings off and use zero-disk FTS lexical search.",
    });
  }

  const message =
    `Not enough disk space to install ${subject}: ${formatGiB(availableBytes)} available, ` +
    `${formatGiB(requiredBytes)} needed, which would leave ${formatGiB(Math.max(0, projectedFreeBytes))} free ` +
    `(at least ${formatGiB(minimumRemainingBytes)} must remain free; short by ${formatGiB(shortfallBytes)}). ` +
    `Free up disk space, pick a smaller model, point to weights on another volume, or connect via API.`;

  return {
    ok: false,
    code: "disk/insufficient-headroom",
    owner: "local-ml-installer",
    targetPath: resolve(options.targetPath),
    availableBytes,
    requiredBytes,
    minimumRemainingBytes,
    projectedFreeBytes,
    shortfallBytes,
    message,
    actions,
  };
}

export class InsufficientDiskSpaceError extends Error {
  readonly check: Extract<DiskSpaceCheckResult, { readonly ok: false }>;

  constructor(check: Extract<DiskSpaceCheckResult, { readonly ok: false }>) {
    super(check.message);
    this.name = "InsufficientDiskSpaceError";
    this.check = check;
  }
}

export function assertDiskHeadroom(options: Parameters<typeof checkDiskHeadroom>[0]): void {
  const check = checkDiskHeadroom(options);
  if (!check.ok) throw new InsufficientDiskSpaceError(check);
}

const ALLOWED_HF_ARTIFACT_RE = /\.(?:safetensors|json|py|jinja|txt|model|tiktoken|spm|msgpack)$/i;

export function shouldDownloadHfSibling(rfilename: string): boolean {
  if (
    rfilename.startsWith(".") ||
    rfilename.includes("/.") ||
    rfilename.startsWith("figures/") ||
    rfilename.startsWith("assets/")
  ) {
    return false;
  }
  if (
    rfilename.endsWith(".onnx") ||
    rfilename.endsWith(".onnx_data") ||
    rfilename.endsWith(".gguf") ||
    rfilename.endsWith(".bin")
  ) {
    return false;
  }
  return ALLOWED_HF_ARTIFACT_RE.test(rfilename);
}

export type HfSiblingFile = {
  readonly rfilename: string;
  readonly size: number;
  readonly sha256?: string;
};

export async function fetchHuggingFaceRepoManifest(options: {
  readonly repoId: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<readonly HfSiblingFile[]> {
  const fetchFn = options.fetchImpl ?? fetch;
  const encodedRepo = options.repoId
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.token !== undefined && options.token.trim() !== "") {
    headers.Authorization = `Bearer ${options.token.trim()}`;
  }
  const res = await fetchFn(`https://huggingface.co/api/models/${encodedRepo}?blobs=true`, {
    headers,
    signal: options.signal,
  });
  if (!res.ok) {
    throw new Error(`HuggingFace metadata lookup failed for ${options.repoId}: HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    siblings?: Array<{
      rfilename?: unknown;
      size?: unknown;
      lfs?: { size?: unknown; oid?: unknown };
    }>;
  };
  const files: HfSiblingFile[] = [];
  for (const raw of body.siblings ?? []) {
    if (typeof raw.rfilename !== "string" || !shouldDownloadHfSibling(raw.rfilename)) continue;
    const size = typeof raw.lfs?.size === "number" ? raw.lfs.size : typeof raw.size === "number" ? raw.size : 0;
    const sha256 = typeof raw.lfs?.oid === "string" && raw.lfs.oid.length === 64 ? raw.lfs.oid : undefined;
    files.push({ rfilename: raw.rfilename, size, ...(sha256 === undefined ? {} : { sha256 }) });
  }
  return files;
}

export function missingBytesForManifest(destDir: string, files: readonly HfSiblingFile[]): number {
  let missing = 0;
  for (const file of files) {
    const localFile = join(destDir, file.rfilename);
    if (existsSync(localFile) && file.size > 0) {
      try {
        const st = statSync(localFile);
        if (st.isFile() && st.size === file.size) continue;
      } catch {
        // Count full file if stat fails.
      }
    }
    missing += file.size;
  }
  return missing;
}
