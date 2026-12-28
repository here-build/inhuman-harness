/**
 * The kernel's blob bucket, seated for the daemon. The two places that stamp a file's prior text put through the
 * writer port that turn exposes; providers read through the reader port of harness-provider-sdk; HTTP
 * `/assets/sessions/:sessionId/blobs/:sha256` reads through {@link BlobStore.readSync}.
 */
import { AsyncDisposableClass } from "@inhuman.tools/harness-commons";
import { fail } from "@inhuman.tools/harness-commons/diagnostics";
import { SHA256_HEX } from "@inhuman.tools/harness-model";
import { type BlobWriter } from "@inhuman.tools/turn/tool-runtime";

import { blobKeyOf, type BlobBucketSync } from "./bucket.js";
import { blobMimeOf } from "./media.js";

export type BlobBody = {
  readonly bytes: Uint8Array;
  /** What the bucket recorded for the object, or what the bytes look like when it recorded none. */
  readonly mime: string;
};

/** Instance-owned blob store backing a single KernelDaemon without polluting process-global state. */
export class BlobStore extends AsyncDisposableClass implements Disposable, AsyncDisposable {
  readonly #ownsBucket: boolean;

  constructor(
    readonly bucket: BlobBucketSync,
    options?: { readonly ownsBucket?: boolean },
  ) {
    super();
    this.#ownsBucket = options?.ownsBucket ?? true;
  }

  readonly write: BlobWriter = (bytes, mime) => {
    try {
      return this.bucket.putSync(bytes, mime);
    } catch (error) {
      // The stamping site keeps the text inline; the log says why.
      fail("blob bucket refused a put", error);
      throw error;
    }
  };

  readonly readBytes = (sha256: string): Uint8Array | null => {
    if (!SHA256_HEX.test(sha256)) return null;
    return this.bucket.getSync(blobKeyOf(sha256));
  };

  readSync(sha256: string): BlobBody | null {
    const key = blobKeyOf(sha256);
    const bytes = this.bucket.getSync(key);
    if (bytes === null) return null;
    return { bytes, mime: this.bucket.headSync(key)?.mime ?? blobMimeOf(bytes) };
  }

  async warm(keys: readonly string[]): Promise<void> {
    if (keys.length === 0 || this.closed) return;
    if ("warm" in this.bucket && typeof this.bucket.warm === "function") {
      await (this.bucket as { warm(keys: readonly string[]): Promise<void> }).warm(keys);
    }
  }

  async flush(): Promise<void> {
    if ("flush" in this.bucket && typeof this.bucket.flush === "function") {
      await (this.bucket as { flush(): Promise<void> }).flush();
    }
  }

  [Symbol.dispose](): void {
    if (this._disposed) return;
    this._disposed = true;
    if (this.#ownsBucket && Symbol.dispose in this.bucket && typeof this.bucket[Symbol.dispose] === "function") {
      (this.bucket as Disposable)[Symbol.dispose]();
    }
  }

  protected override async disposeAsync(): Promise<void> {
    if (this.#ownsBucket) {
      if (Symbol.asyncDispose in this.bucket && typeof this.bucket[Symbol.asyncDispose] === "function") {
        await (this.bucket as AsyncDisposable)[Symbol.asyncDispose]();
        return;
      }
      try {
        await this.flush();
      } finally {
        if (Symbol.dispose in this.bucket && typeof this.bucket[Symbol.dispose] === "function") {
          (this.bucket as Disposable)[Symbol.dispose]();
        }
      }
      return;
    }
    await this.flush();
  }
}
