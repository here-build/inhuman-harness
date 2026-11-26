/**
 * Blob text for a shell. The document names a large body by hash and keeps its
 * head; the daemon serves immutable bytes over HTTP
 * `GET /assets/sessions/{sessionId}/blobs/{sha256}`. A shell paints
 * synchronously, so it `peek`s the cache, paints without the text on a miss,
 * and `want`s it. `onArrive` says the text landed and the shell repaints. A
 * blob's bytes never change, so a text that landed stays valid; only memory
 * bounds the cache.
 */
import { SHA256_HEX, type BlobPeek } from "@inhuman.tools/harness-model";

/** Text held at once, in UTF-16 code units: the unit `BLOB_INLINE_MAX_CHARS` counts in. */
export const BLOB_CACHE_MAX_CHARS = 64 * 1024 * 1024;
/** How long a failed fetch is remembered, so a missing blob does not spin. */
export const BLOB_FAILURE_MS = 30_000;
/** Failures remembered at once; the oldest is forgotten first. */
const FAILURE_MEMORY = 1024;

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type BlobLoader = (sessionId: string, sha256: string) => Promise<Uint8Array | null>;

export type BlobFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type BlobHeaders = NonNullable<RequestInit["headers"]>;

export type BlobAssetPort = {
  /** Base HTTP URL of the daemon (e.g. `http://127.0.0.1:3000` or `/m/<machineId>`). Defaults to `""`. */
  readonly baseUrl?: string;
  /** Session ID owning requested blobs, or a dynamic getter returning the active session ID. */
  readonly sessionId?: string | (() => string | null | undefined);
  /** Custom HTTP-backed loader; overrides `fetch` against `/assets/sessions/{sessionId}/blobs/{sha256}`. */
  readonly loadBlob?: BlobLoader;
  /** Fetch implementation used when `loadBlob` is not supplied (defaults to `globalThis.fetch`). */
  readonly fetch?: BlobFetch;
  /** Optional headers (or dynamic supplier) attached to HTTP asset requests. */
  readonly headers?: BlobHeaders | (() => BlobHeaders | undefined);
};

export type BlobCache = Omit<BlobPeek, "want"> & {
  /** Request an uncached immutable blob, optionally overriding the port's active `sessionId`. */
  readonly want: (sha256: string, sessionId?: string) => void;
  /** True once the daemon answered for this hash, a blob that is not text included. */
  has(sha256: string): boolean;
  /** Blobs held, the ones `peek` answers null for included. */
  readonly size: number;
  /** Drops what is held and what failed. A fetch already on the wire still lands. */
  clear(): void;
};

export type BlobCacheOptions = {
  /** Text to hold before the least recently used goes. Default {@link BLOB_CACHE_MAX_CHARS}. */
  readonly maxChars?: number;
  /** Default {@link BLOB_FAILURE_MS}. */
  readonly failureMs?: number;
  readonly now?: () => number;
};

/** What the cache knows of a blob. No text means binary bytes, or text over the whole budget. */
type Held = { readonly text: string | null; readonly chars: number };

type LoadedBlob = { readonly bytes: Uint8Array; readonly contentType: string | null };

/** Build the canonical immutable HTTP asset URL for a session blob. */
export function sessionBlobAssetUrl(sessionId: string, sha256: string, baseUrl = ""): string {
  const root = baseUrl.replace(/\/+$/, "");
  return `${root}/assets/sessions/${encodeURIComponent(sessionId)}/blobs/${encodeURIComponent(sha256)}`;
}

function isTextContentType(contentType: string | null | undefined): boolean {
  if (contentType === undefined || contentType === null) return true;
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "") return true;
  if (mime.startsWith("text/")) return true;
  return (
    mime === "application/json" ||
    mime.endsWith("+json") ||
    mime === "application/xml" ||
    mime.endsWith("+xml") ||
    mime === "application/javascript" ||
    mime === "application/ecmascript" ||
    mime === "application/typescript" ||
    mime === "application/x-sh" ||
    mime === "application/yaml" ||
    mime === "application/toml"
  );
}

function isUint8ArrayLike(value: unknown): value is Uint8Array {
  return value !== null && typeof value === "object" && Object.prototype.toString.call(value) === "[object Uint8Array]";
}

/**
 * Decode immutable blob bytes as UTF-8 text when valid and free of NUL bytes,
 * or return `null` when binary (including when `contentType` names a non-text media type).
 */
export function decodeBlobText(bytes: Uint8Array, contentType?: string | null): string | null {
  if (!isTextContentType(contentType)) return null;
  if (bytes.includes(0)) return null;
  try {
    return utf8FatalDecoder.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Create a synchronous LRU text cache backed by immutable HTTP session blob assets.
 * `onArrive` runs after each blob lands so a shell can repaint what painted without it.
 */
export function createBlobCache(
  port: BlobAssetPort,
  onArrive: (sha256: string) => void,
  options: BlobCacheOptions = {},
): BlobCache {
  const maxChars = options.maxChars ?? BLOB_CACHE_MAX_CHARS;
  const failureMs = options.failureMs ?? BLOB_FAILURE_MS;
  const now = options.now ?? Date.now;
  // Least recently used first. A Map iterates in insertion order and a touch re-inserts.
  const held = new Map<string, Held>();
  const inflight = new Set<string>();
  const failed = new Map<string, number>();
  let chars = 0;

  const touch = (sha256: string, entry: Held): void => {
    held.delete(sha256);
    held.set(sha256, entry);
  };

  const keep = (sha256: string, entry: Held): void => {
    const previous = held.get(sha256);
    if (previous !== undefined) chars -= previous.chars;
    held.delete(sha256);
    held.set(sha256, entry);
    chars += entry.chars;
    for (const [oldest, old] of held) {
      if (chars <= maxChars || oldest === sha256) break;
      held.delete(oldest);
      chars -= old.chars;
    }
  };

  const fail = (sha256: string): void => {
    failed.delete(sha256);
    failed.set(sha256, now());
    if (failed.size > FAILURE_MEMORY) {
      const oldest = failed.keys().next();
      if (oldest.done !== true) failed.delete(oldest.value);
    }
  };

  const resolveSessionId = (explicit?: string): string | null => {
    const raw = explicit ?? (typeof port.sessionId === "function" ? port.sessionId() : port.sessionId);
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  };

  const fetchBytes = async (sessionId: string, sha256: string): Promise<LoadedBlob | null> => {
    if (port.loadBlob !== undefined) {
      const bytes = await port.loadBlob(sessionId, sha256);
      if (!isUint8ArrayLike(bytes)) return null;
      return { bytes, contentType: null };
    }

    const fetchImpl = port.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new TypeError("BlobCache: fetch is unavailable and no loadBlob loader was provided");
    }
    const headers = typeof port.headers === "function" ? port.headers() : port.headers;
    const url = sessionBlobAssetUrl(sessionId, sha256, port.baseUrl);
    const response = await fetchImpl(url, headers === undefined ? { method: "GET" } : { method: "GET", headers });
    if (!response.ok) return null;
    const contentType = response.headers.get("content-type");
    const buffer = await response.arrayBuffer();
    return { bytes: new Uint8Array(buffer), contentType };
  };

  const land = (sha256: string, loaded: LoadedBlob | null): void => {
    if (loaded === null) {
      fail(sha256);
      return;
    }
    const text = decodeBlobText(loaded.bytes, loaded.contentType);
    failed.delete(sha256);
    keep(sha256, text === null || text.length > maxChars ? { text: null, chars: 0 } : { text, chars: text.length });
    try {
      onArrive(sha256);
    } catch {
      // A repaint hook that throws must not poison the cache; the text has landed.
    }
  };

  return {
    peek(sha256) {
      const entry = held.get(sha256);
      if (entry === undefined) return null;
      touch(sha256, entry);
      return entry.text;
    },
    want(sha256, explicitSessionId) {
      if (!SHA256_HEX.test(sha256)) return;
      const entry = held.get(sha256);
      if (entry !== undefined) {
        touch(sha256, entry);
        return;
      }
      if (inflight.has(sha256)) return;
      const failedAt = failed.get(sha256);
      if (failedAt !== undefined) {
        if (now() - failedAt < failureMs) return;
        failed.delete(sha256);
      }
      let sessionId: string | null;
      try {
        sessionId = resolveSessionId(explicitSessionId);
      } catch {
        return;
      }
      if (sessionId === null) return;

      inflight.add(sha256);
      // The HTTP fetch goes out now; any synchronous or async throw reads as a failure.
      void (async () => {
        let loaded: LoadedBlob | null;
        try {
          loaded = await fetchBytes(sessionId, sha256);
        } catch {
          inflight.delete(sha256);
          fail(sha256);
          return;
        }
        inflight.delete(sha256);
        land(sha256, loaded);
      })();
    },
    has: (sha256) => held.has(sha256),
    get size() {
      return held.size;
    },
    clear() {
      held.clear();
      failed.clear();
      chars = 0;
    },
  };
}
