import { createHash } from "node:crypto";

import type { BlobRef } from "@inhuman.tools/harness-model";
import { AwsClient } from "aws4fetch";
import { XMLParser } from "fast-xml-parser";

import {
  BLOB_KEY_PREFIX,
  blobKeyOf,
  sha256OfBlobKey,
  type BlobBucket,
  type BlobListOptions,
  type BlobListPage,
  type BlobStat,
} from "./bucket.js";

const DEFAULT_LIST_LIMIT = 1_000;

export type S3BlobBucketOptions = {
  readonly bucket: string;
  readonly endpoint: string;
  readonly region?: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly prefix?: string;
  readonly forcePathStyle?: boolean;
  readonly fetch?: typeof globalThis.fetch;
};

type ParsedListBucketXml = {
  readonly ListBucketResult?: {
    readonly IsTruncated?: boolean | string;
    readonly Contents?: ReadonlyArray<{ readonly Key?: string }>;
  };
};

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function normalizePrefix(prefix: string | undefined): string {
  if (prefix === undefined) return "";
  const trimmed = prefix.replaceAll(/^\/+|\/+$/g, "");
  return trimmed === "" ? "" : `${trimmed}/`;
}

function encodeS3Path(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * S3-compatible (AWS S3, Cloudflare R2, MinIO) asynchronous {@link BlobBucket}
 * backed by `aws4fetch` SigV4 signing and `fast-xml-parser` (`ListObjectsV2`).
 */
export class S3BlobBucket implements BlobBucket {
  readonly #bucket: string;
  readonly #endpoint: URL;
  readonly #prefix: string;
  readonly #forcePathStyle: boolean;
  readonly #aws: AwsClient;
  readonly #fetch: typeof globalThis.fetch;
  readonly #xml = new XMLParser({
    ignoreAttributes: false,
    isArray: (tagName) => tagName === "Contents",
  });

  constructor(options: S3BlobBucketOptions) {
    const bucket = options.bucket.trim();
    if (bucket === "") throw new RangeError("S3BlobBucket: bucket is required");
    this.#bucket = bucket;
    this.#endpoint = new URL(options.endpoint);
    this.#prefix = normalizePrefix(options.prefix);
    this.#forcePathStyle = options.forcePathStyle ?? true;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#aws = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      ...(options.sessionToken !== undefined ? { sessionToken: options.sessionToken } : {}),
      service: "s3",
      region: options.region ?? "auto",
    });
  }

  async put(bytes: Uint8Array, mime: string): Promise<BlobRef> {
    const sha256 = sha256Hex(bytes);
    const key = blobKeyOf(sha256);
    const url = this.#objectUrl(this.#objectKey(key));
    const response = await this.#signedFetch(url, {
      method: "PUT",
      // Omit explicit `content-length`: Fetch sets it automatically from the Uint8Array body,
      // and passing it manually triggers UND_ERR_INVALID_ARG under Node 22 + undici@8 Dispatcher1Wrapper.
      headers: {
        "content-type": mime,
      },
      body: Uint8Array.from(bytes),
    });
    if (!response.ok) {
      throw new Error(`S3 PUT ${key} failed: HTTP ${response.status}`);
    }
    return { sha256, bytes: bytes.byteLength, mime };
  }

  async get(key: string): Promise<Uint8Array | null> {
    const sha256 = sha256OfBlobKey(key);
    if (sha256 === null) return null;
    const response = await this.#signedFetch(this.#objectUrl(this.#objectKey(key)), { method: "GET" });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`S3 GET ${key} failed: HTTP ${response.status}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    return sha256Hex(bytes) === sha256 ? bytes : null;
  }

  async head(key: string): Promise<BlobStat | null> {
    if (sha256OfBlobKey(key) === null) return null;
    const response = await this.#signedFetch(this.#objectUrl(this.#objectKey(key)), { method: "HEAD" });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`S3 HEAD ${key} failed: HTTP ${response.status}`);
    }
    const rawLen = response.headers.get("content-length");
    const parsedLen = rawLen !== null ? Number(rawLen) : Number.NaN;
    const bytes = Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : 0;
    const rawMime = response.headers.get("content-type")?.trim();
    return {
      bytes,
      mime: rawMime !== undefined && rawMime !== "" ? rawMime : null,
    };
  }

  async delete(key: string): Promise<void> {
    if (sha256OfBlobKey(key) === null) {
      throw new RangeError(`not a blob key: ${key}`);
    }
    const response = await this.#signedFetch(this.#objectUrl(this.#objectKey(key)), { method: "DELETE" });
    if (response.status === 404) return;
    if (!response.ok) {
      throw new Error(`S3 DELETE ${key} failed: HTTP ${response.status}`);
    }
  }

  async list(options: BlobListOptions = {}): Promise<BlobListPage> {
    const requested = options.limit ?? DEFAULT_LIST_LIMIT;
    const limit = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : DEFAULT_LIST_LIMIT;
    const listUrl = this.#bucketRootUrl();
    listUrl.searchParams.set("list-type", "2");
    listUrl.searchParams.set("prefix", `${this.#prefix}${BLOB_KEY_PREFIX}`);
    listUrl.searchParams.set("max-keys", String(limit));
    if (options.after !== undefined) {
      listUrl.searchParams.set("start-after", `${this.#prefix}${options.after}`);
    }

    const response = await this.#signedFetch(listUrl, { method: "GET" });
    if (!response.ok) {
      throw new Error(`S3 LIST failed: HTTP ${response.status}`);
    }
    const xml = await response.text();
    const parsed = this.#xml.parse(xml) as ParsedListBucketXml;
    const result = parsed.ListBucketResult;
    const contents = Array.isArray(result?.Contents) ? result.Contents : [];

    const keys: string[] = [];
    for (const item of contents) {
      const rawKey = typeof item?.Key === "string" ? item.Key : "";
      if (rawKey === "" || (this.#prefix !== "" && !rawKey.startsWith(this.#prefix))) continue;
      const stripped = rawKey.slice(this.#prefix.length);
      if (sha256OfBlobKey(stripped) === null) continue;
      if (options.after !== undefined && stripped <= options.after) continue;
      keys.push(stripped);
    }
    keys.sort();
    const truncated = result?.IsTruncated === true || result?.IsTruncated === "true";
    const sliced = keys.slice(0, limit);
    return {
      keys: sliced,
      next: truncated && sliced.length > 0 ? sliced[sliced.length - 1]! : null,
    };
  }

  #objectKey(blobKey: string): string {
    return `${this.#prefix}${blobKey}`;
  }

  #bucketRootUrl(): URL {
    const url = new URL(this.#endpoint.toString());
    const basePath = url.pathname.replaceAll(/\/+$/g, "");
    if (this.#forcePathStyle) {
      url.pathname = `${basePath}/${encodeURIComponent(this.#bucket)}`;
    } else {
      url.hostname = `${this.#bucket}.${url.hostname}`;
      url.pathname = basePath === "" ? "/" : basePath;
    }
    return url;
  }

  #objectUrl(objectKey: string): URL {
    const url = this.#bucketRootUrl();
    const basePath = url.pathname.replaceAll(/\/+$/g, "");
    url.pathname = `${basePath}/${encodeS3Path(objectKey)}`;
    return url;
  }

  async #signedFetch(url: URL, init: RequestInit): Promise<Response> {
    const signed = await this.#aws.sign(url.toString(), init);
    return await this.#fetch(signed);
  }
}
