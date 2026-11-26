/**
 * Picture bytes for a user turn. Identity syncs on the turn. The file
 * lives beside the session document, under the kernel root.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { DisposableClass } from "@inhuman.tools/harness-commons";
import { SHA256_HEX } from "@inhuman.tools/harness-model";

import { VISUAL_TYPE, type CanonicalVisualMime, type ImageProcessorPort } from "./image-processor.js";
import { defaultSharpImageProcessor } from "./sharp-image-processor.js";
import { blobMimeOf } from "../../blobs/media.js";
import type { BlobStore } from "../../blobs/store.js";

const SAFE_ID = /^[\w-]+$/;
const BLOB_VISUAL_ID = /^([0-9a-f]{64})-[\w-]+$/;
const BASE64 = /^[a-z0-9+/]+={0,2}$/i;

/** Per-kernel picture store abstraction (filesystem under `<root>/visuals` or in-memory). */
export interface VisualStorePort extends Disposable {
  write(sessionId: string, id: string, bytes: Uint8Array, mime?: string): void;
  read(sessionId: string, id: string): Uint8Array | null;
}

/** Filesystem picture store rooted at `<kernelRoot>/visuals`. */
export class FsVisualStore extends DisposableClass implements VisualStorePort {
  constructor(private readonly rootDir: string) {
    super();
  }

  write(sessionId: string, id: string, bytes: Uint8Array, _mime?: string): void {
    const path = visualFilePath(this.rootDir, sessionId, id);
    if (path == null) throw new Error("visual store rejected the picture id");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, bytes, { mode: 0o600 });
    chmodSync(path, 0o600);
  }

  read(sessionId: string, id: string): Uint8Array | null {
    const path = visualFilePath(this.rootDir, sessionId, id);
    if (path == null) return null;
    try {
      return readFileSync(path);
    } catch {
      return null;
    }
  }

  protected override dispose(): void {
    /* files stay on disk */
  }
}

/** Isolated in-memory picture store for server kernels without local filesystem writes. */
export class MemoryVisualStore extends DisposableClass implements VisualStorePort {
  readonly #pictures = new Map<string, Uint8Array>();

  write(sessionId: string, id: string, bytes: Uint8Array, _mime?: string): void {
    if (!SAFE_ID.test(sessionId) || !SAFE_ID.test(id)) {
      throw new Error("visual store rejected the picture id");
    }
    this.#pictures.set(`${sessionId}\0${id}`, Uint8Array.from(bytes));
  }

  read(sessionId: string, id: string): Uint8Array | null {
    if (!SAFE_ID.test(sessionId) || !SAFE_ID.test(id)) return null;
    const stored = this.#pictures.get(`${sessionId}\0${id}`);
    return stored === undefined ? null : Uint8Array.from(stored);
  }

  protected override dispose(): void {
    this.#pictures.clear();
  }
}

export function formatBlobVisualId(sha256: string, suffix: string): string {
  return `${sha256}-${suffix}`;
}

export function extractVisualSha256(id: string): string | null {
  if (SHA256_HEX.test(id)) return id;
  const matched = BLOB_VISUAL_ID.exec(id);
  return matched?.[1] ?? null;
}

/**
 * Blob-backed picture store for server kernels: bytes persist in `BlobStore` (S3/R2/DB)
 * across kernel idle evictions while keeping per-session isolation (#23).
 */
export class BlobBackedVisualStore extends DisposableClass implements VisualStorePort {
  readonly #blobs: BlobStore;
  readonly #recordSessionBlob: ((sessionId: string, sha256: string, byteSize?: number) => void) | undefined;
  readonly #index = new Map<string, string>();

  constructor(options: {
    readonly blobs: BlobStore;
    readonly recordSessionBlob?: (sessionId: string, sha256: string, byteSize?: number) => void;
  }) {
    super();
    this.#blobs = options.blobs;
    this.#recordSessionBlob = options.recordSessionBlob;
  }

  write(sessionId: string, id: string, bytes: Uint8Array, mime?: string): void {
    if (!SAFE_ID.test(sessionId) || !SAFE_ID.test(id)) {
      throw new Error("visual store rejected the picture id");
    }
    const ref = this.#blobs.write(bytes, mime ?? blobMimeOf(bytes));
    this.#recordSessionBlob?.(sessionId, ref.sha256, bytes.byteLength);
    this.#index.set(`${sessionId}\0${id}`, ref.sha256);
  }

  read(sessionId: string, id: string): Uint8Array | null {
    if (!SAFE_ID.test(sessionId) || !SAFE_ID.test(id)) return null;
    const sha256 = this.#index.get(`${sessionId}\0${id}`) ?? extractVisualSha256(id);
    if (sha256 === null) return null;
    return this.#blobs.readBytes(sha256);
  }

  protected override dispose(): void {
    // Clearing only the in-memory index leaves blobs intact in the backing store across eviction.
    this.#index.clear();
  }
}

/** Only explicit metadata rejects images; unknown support is adjudicated by the provider. */
export function modelSeesImages(modelId: string, modelCapabilities: unknown): boolean {
  const id = modelId.trim();
  if (id === "") return false;
  if (typeof modelCapabilities !== "object" || modelCapabilities === null) return true;
  if (!Object.hasOwn(modelCapabilities, id)) return true;
  const capabilities = (modelCapabilities as Record<string, unknown>)[id];
  if (typeof capabilities !== "object" || capabilities === null) return true;
  const { inputModalities, supportsVision } = capabilities as { inputModalities?: unknown; supportsVision?: unknown };
  if (supportsVision === false) return false;
  if (
    Array.isArray(inputModalities) &&
    inputModalities.length > 0 &&
    inputModalities.every((item) => typeof item === "string" && item !== "")
  ) {
    return inputModalities.includes("image");
  }
  return true;
}

export type FittedVisual = {
  readonly mime: string;
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly resizedFrom: { readonly width: number; readonly height: number } | null;
  readonly sourcePath: string | null;
};

export type FitVisualResult = ({ readonly ok: true } & FittedVisual) | { readonly ok: false; readonly reason: string };

export function decodeVisualBytes(text: string): Uint8Array | null {
  const compact = text.replaceAll(/\s/g, "");
  if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64.test(compact)) return null;
  const decoded = Buffer.from(compact, "base64");
  if (decoded.length === 0) return null;
  return decoded;
}

export async function fitVisual(
  input: {
    readonly mime: string;
    readonly bytes: Uint8Array;
    readonly sourcePath?: string;
  },
  processor: ImageProcessorPort = defaultSharpImageProcessor,
): Promise<FitVisualResult> {
  const mime = canonicalMime(input.mime);
  const sourcePath = cleanPath(input.sourcePath);
  if (mime == null) return { ok: false, reason: VISUAL_TYPE };
  const fitted = await processor.fit({ mime, bytes: input.bytes });
  if (!fitted.ok) return fitted;
  return {
    ok: true,
    mime: fitted.mime,
    bytes: fitted.bytes,
    width: fitted.width,
    height: fitted.height,
    resizedFrom: fitted.resizedFrom,
    sourcePath,
  };
}

function visualFilePath(rootDir: string, sessionId: string, id: string): string | null {
  if (!SAFE_ID.test(sessionId) || !SAFE_ID.test(id)) return null;
  return join(rootDir, "visuals", sessionId, id);
}

function canonicalMime(mime: string): CanonicalVisualMime | null {
  const name = mime.trim().toLowerCase();
  if (name === "image/jpg" || name === "image/pjpeg") return "image/jpeg";
  if (name === "image/png" || name === "image/jpeg" || name === "image/gif" || name === "image/webp") return name;
  return null;
}

function cleanPath(path: string | undefined): string | null {
  if (path == null) return null;
  const trimmed = path.trim();
  return trimmed === "" ? null : trimmed;
}

export { VISUAL_TYPE, VISUAL_TOO_LARGE, VISUAL_UNREADABLE } from "./image-processor.js";
