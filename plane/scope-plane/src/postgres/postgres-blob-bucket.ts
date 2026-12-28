/**
 * Content-addressed PostgreSQL `BlobBucket` over `"<schema>"."harness_blobs"`.
 *
 * Designed to sit behind `AsyncCachedBlobBucket` as the default hermetic server
 * blob store when external S3 object storage is not configured. Executes zero DDL
 * at runtime (`harness_blobs` is provisioned by Drizzle migration `0007`).
 */
import { createHash } from "node:crypto";

import { AsyncDisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";

import { assertPgIdentifier, pgPoolDriver, quotePgIdent, type PgDriverPort, type PgPoolLike } from "./driver.js";

const BLOB_KEY_PREFIX = "sha256/";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DEFAULT_LIST_LIMIT = 1_000;

export type PgBlobRef = {
  readonly sha256: string;
  readonly bytes: number;
  readonly mime: string;
};

export type PgBlobStat = {
  readonly bytes: number;
  readonly mime: string | null;
};

export type PgBlobListOptions = {
  readonly after?: string;
  readonly limit?: number;
};

export type PgBlobListPage = {
  readonly keys: readonly string[];
  readonly next: string | null;
};

export type PostgresBlobBucketOptions = {
  readonly schema?: string;
  readonly table?: string;
  readonly tenantId?: string;
  readonly ownsDriver?: boolean;
};

function isPgDriverPort(value: PgDriverPort | PgPoolLike): value is PgDriverPort {
  return "transaction" in value && typeof value.transaction === "function";
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseBlobKey(key: string): string | null {
  if (!key.startsWith(BLOB_KEY_PREFIX)) return null;
  const hex = key.slice(BLOB_KEY_PREFIX.length);
  return SHA256_HEX_RE.test(hex) ? hex : null;
}

export class PostgresBlobBucket extends AsyncDisposableClass {
  readonly #driver: PgDriverPort;
  readonly #schema: string;
  readonly #table: string;
  readonly #tenantId: string;
  readonly #qualTable: string;
  readonly #ownsDriver: boolean;

  constructor(driver: PgDriverPort | PgPoolLike, options?: PostgresBlobBucketOptions) {
    super();
    this.#driver = isPgDriverPort(driver) ? driver : pgPoolDriver(driver);
    this.#schema = assertPgIdentifier(options?.schema ?? "public", "PostgreSQL schema");
    this.#table = assertPgIdentifier(options?.table ?? "harness_blobs", "PostgreSQL blobs table");
    const tenantId = options?.tenantId?.trim() || "local";
    this.#tenantId = tenantId;
    this.#qualTable = `${quotePgIdent(this.#schema)}.${quotePgIdent(this.#table)}`;
    this.#ownsDriver = options?.ownsDriver === true;
  }

  get schema(): string {
    return this.#schema;
  }

  get tenantId(): string {
    return this.#tenantId;
  }

  @disposableGuard
  async put(bytes: Uint8Array, mime: string): Promise<PgBlobRef> {
    const sha256 = sha256Hex(bytes);
    const cleanMime = mime.trim() || "application/octet-stream";
    await this.#driver.query(
      `INSERT INTO ${this.#qualTable} (tenant_id, sha256, mime, byte_size, bytes, created_at_ms)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, sha256) DO NOTHING`,
      [this.#tenantId, sha256, cleanMime, bytes.byteLength, Buffer.from(bytes), Date.now()],
    );
    return { sha256, bytes: bytes.byteLength, mime: cleanMime };
  }

  @disposableGuard
  async get(key: string): Promise<Uint8Array | null> {
    const sha256 = parseBlobKey(key);
    if (sha256 === null) return null;
    const res = await this.#driver.query<{ readonly bytes: Uint8Array }>(
      `SELECT bytes FROM ${this.#qualTable}
       WHERE tenant_id = $1 AND sha256 = $2
       LIMIT 1`,
      [this.#tenantId, sha256],
    );
    const row = res.rows[0];
    if (row === undefined) return null;
    const copy = new Uint8Array(row.bytes);
    return sha256Hex(copy) === sha256 ? copy : null;
  }

  @disposableGuard
  async head(key: string): Promise<PgBlobStat | null> {
    const sha256 = parseBlobKey(key);
    if (sha256 === null) return null;
    const res = await this.#driver.query<{ readonly byte_size: number | string; readonly mime: string }>(
      `SELECT byte_size, mime FROM ${this.#qualTable}
       WHERE tenant_id = $1 AND sha256 = $2
       LIMIT 1`,
      [this.#tenantId, sha256],
    );
    const row = res.rows[0];
    if (row === undefined) return null;
    return { bytes: Number(row.byte_size), mime: String(row.mime) };
  }

  @disposableGuard
  async delete(key: string): Promise<void> {
    const sha256 = parseBlobKey(key);
    if (sha256 === null) throw new RangeError(`not a blob key: ${key}`);
    await this.#driver.query(`DELETE FROM ${this.#qualTable} WHERE tenant_id = $1 AND sha256 = $2`, [
      this.#tenantId,
      sha256,
    ]);
  }

  @disposableGuard
  async list(options: PgBlobListOptions = {}): Promise<PgBlobListPage> {
    const requested = options.limit ?? DEFAULT_LIST_LIMIT;
    const limit = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : DEFAULT_LIST_LIMIT;
    const afterSha =
      options.after !== undefined && options.after.startsWith(BLOB_KEY_PREFIX)
        ? options.after.slice(BLOB_KEY_PREFIX.length)
        : options.after;
    const res =
      afterSha !== undefined && afterSha !== ""
        ? await this.#driver.query<{ readonly sha256: string }>(
            `SELECT sha256 FROM ${this.#qualTable}
             WHERE tenant_id = $1 AND sha256 > $2
             ORDER BY sha256 ASC
             LIMIT $3`,
            [this.#tenantId, afterSha, limit + 1],
          )
        : await this.#driver.query<{ readonly sha256: string }>(
            `SELECT sha256 FROM ${this.#qualTable}
             WHERE tenant_id = $1
             ORDER BY sha256 ASC
             LIMIT $2`,
            [this.#tenantId, limit + 1],
          );

    const keys = res.rows.map((row) => `${BLOB_KEY_PREFIX}${row.sha256}`);
    if (keys.length > limit) {
      return {
        keys: keys.slice(0, limit),
        next: keys[limit - 1] ?? null,
      };
    }
    return { keys, next: null };
  }

  close(): Promise<void> {
    return this[Symbol.asyncDispose]();
  }

  protected override async disposeAsync(): Promise<void> {
    if (this.#ownsDriver && this.#driver.close !== undefined) {
      await this.#driver.close();
    }
  }
}
