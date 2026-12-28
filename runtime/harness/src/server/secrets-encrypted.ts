import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { AsyncDisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";
import { fail } from "@inhuman.tools/harness-commons/diagnostics";
import type { AsyncSecretsStoreBackend, EncryptedSecretRecord } from "@inhuman.tools/scope-plane";

import type { ConnectionSecrets, SecretsVaultPort } from "./secrets.js";

const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const AES_256_KEY_BYTES = 32;

export class SecretsAuthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SecretsAuthError";
  }
}

export type SecretsKeyRing = {
  readonly activeKid: string;
  readonly keys: Readonly<Record<string, Uint8Array>>;
};

function copyRecord(record: EncryptedSecretRecord): EncryptedSecretRecord {
  return {
    tenantId: record.tenantId,
    kernelId: record.kernelId,
    connectionId: record.connectionId,
    kid: record.kid,
    iv: new Uint8Array(record.iv),
    authTag: new Uint8Array(record.authTag),
    ciphertext: new Uint8Array(record.ciphertext),
    updatedAtMs: record.updatedAtMs,
  };
}

function backendKey(tenantId: string, kernelId: string, connectionId: string): string {
  return `${tenantId.length}:${tenantId}${kernelId.length}:${kernelId}${connectionId}`;
}

/** Canonical length-prefixed AAD encoding so tuple boundaries between fields are unambiguous. */
export function encodeCanonicalAad(tenantId: string, kernelId: string, connectionId: string): Uint8Array {
  const parts = [Buffer.from(tenantId, "utf8"), Buffer.from(kernelId, "utf8"), Buffer.from(connectionId, "utf8")];
  const totalBytes = parts.reduce((sum, part) => sum + 4 + part.byteLength, 0);
  const out = Buffer.allocUnsafe(totalBytes);
  let offset = 0;
  for (const part of parts) {
    out.writeUInt32BE(part.byteLength, offset);
    offset += 4;
    part.copy(out, offset);
    offset += part.byteLength;
  }
  return out;
}

function cleanSecrets(secrets: ConnectionSecrets): ConnectionSecrets {
  const cleaned: ConnectionSecrets = {};
  for (const [key, value] of Object.entries(secrets)) {
    if (typeof value === "string" && value.length > 0) cleaned[key] = value;
  }
  return cleaned;
}

function validateKeyRing(keyRing: SecretsKeyRing): void {
  if (keyRing.activeKid.trim() === "") {
    throw new SecretsAuthError("SecretsKeyRing activeKid must not be empty");
  }
  for (const [kid, key] of Object.entries(keyRing.keys)) {
    if (key.byteLength !== AES_256_KEY_BYTES) {
      throw new SecretsAuthError(`Key "${kid}" must be ${AES_256_KEY_BYTES} bytes, got ${key.byteLength}`);
    }
  }
  if (!Object.hasOwn(keyRing.keys, keyRing.activeKid)) {
    throw new SecretsAuthError(`SecretsKeyRing activeKid "${keyRing.activeKid}" is missing from keys`);
  }
}

export class MemorySecretsBackend extends AsyncDisposableClass implements AsyncSecretsStoreBackend {
  readonly #records = new Map<string, EncryptedSecretRecord>();

  async getRecord(tenantId: string, kernelId: string, connectionId: string): Promise<EncryptedSecretRecord | undefined> {
    const found = this.#records.get(backendKey(tenantId, kernelId, connectionId));
    return found === undefined ? undefined : copyRecord(found);
  }

  async listRecords(tenantId: string, kernelId: string): Promise<readonly EncryptedSecretRecord[]> {
    const out: EncryptedSecretRecord[] = [];
    for (const record of this.#records.values()) {
      if (record.tenantId === tenantId && record.kernelId === kernelId) {
        out.push(copyRecord(record));
      }
    }
    return out;
  }

  @disposableGuard
  async putRecord(record: EncryptedSecretRecord): Promise<void> {
    this.#records.set(backendKey(record.tenantId, record.kernelId, record.connectionId), copyRecord(record));
  }

  async deleteRecord(tenantId: string, kernelId: string, connectionId: string): Promise<void> {
    if (this.closed) return;
    this.#records.delete(backendKey(tenantId, kernelId, connectionId));
  }

  async listConnectionIds(tenantId: string, kernelId: string): Promise<string[]> {
    const out: string[] = [];
    for (const record of this.#records.values()) {
      if (record.tenantId === tenantId && record.kernelId === kernelId) {
        out.push(record.connectionId);
      }
    }
    return out;
  }

  async close(): Promise<void> {
    await this[Symbol.asyncDispose]();
  }

  protected override async disposeAsync(): Promise<void> {
    this.#records.clear();
  }
}

export type EncryptedSecretsVaultOptions = {
  readonly backend: AsyncSecretsStoreBackend;
  readonly keyRing: SecretsKeyRing;
  readonly tenantId: string;
  readonly kernelId: string;
  readonly ownsBackend?: boolean;
};

export class EncryptedSecretsVault extends AsyncDisposableClass implements SecretsVaultPort {
  readonly #backend: AsyncSecretsStoreBackend;
  readonly #keyRing: SecretsKeyRing;
  readonly #tenantId: string;
  readonly #kernelId: string;
  readonly #ownsBackend: boolean;
  #warmedCache: Map<string, EncryptedSecretRecord> | null = null;
  #writeQueue: Promise<void> = Promise.resolve();
  #pendingWrites = 0;
  #lastWriteError: unknown = undefined;

  constructor(options: EncryptedSecretsVaultOptions) {
    super();
    if (options.tenantId.trim() === "") throw new SecretsAuthError("EncryptedSecretsVault requires tenantId");
    if (options.kernelId.trim() === "") throw new SecretsAuthError("EncryptedSecretsVault requires kernelId");
    validateKeyRing(options.keyRing);
    this.#backend = options.backend;
    this.#keyRing = options.keyRing;
    this.#tenantId = options.tenantId;
    this.#kernelId = options.kernelId;
    this.#ownsBackend = options.ownsBackend ?? false;
  }

  async warm(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    const cache = new Map<string, EncryptedSecretRecord>();
    if (typeof this.#backend.listRecords === "function") {
      const records = await this.#backend.listRecords(this.#tenantId, this.#kernelId);
      for (const rec of records) {
        cache.set(rec.connectionId, copyRecord(rec));
      }
    } else {
      const ids = await this.#backend.listConnectionIds(this.#tenantId, this.#kernelId);
      for (const id of ids) {
        const rec = await this.#backend.getRecord(this.#tenantId, this.#kernelId, id);
        if (rec !== undefined) {
          cache.set(id, copyRecord(rec));
        }
      }
    }
    this.#warmedCache = cache;
  }

  async flush(): Promise<void> {
    await this.#writeQueue;
    if (this.#lastWriteError !== undefined) {
      const error = this.#lastWriteError;
      this.#lastWriteError = undefined;
      throw error;
    }
  }

  #enqueueAsyncWrite(op: () => Promise<void> | void): void {
    const run = async (): Promise<void> => {
      await op();
    };
    const next = this.#pendingWrites === 0 ? run() : this.#writeQueue.then(run);
    this.#pendingWrites += 1;
    const tracked = next
      .then(
        () => undefined,
        (error: unknown) => {
          fail("encrypted secrets vault write", error);
          this.#lastWriteError ??= error;
        },
      )
      .finally(() => {
        this.#pendingWrites -= 1;
      });
    this.#writeQueue = tracked;
  }

  #getRecordSync(id: string): EncryptedSecretRecord | undefined {
    if (this.#warmedCache === null) {
      throw new SecretsAuthError(`EncryptedSecretsVault must be warmed via warm() before reading "${id}"`);
    }
    return this.#warmedCache.get(id);
  }

  #decryptRecord(id: string, record: EncryptedSecretRecord): ConnectionSecrets {
    if (record.tenantId !== this.#tenantId || record.kernelId !== this.#kernelId || record.connectionId !== id) {
      throw new SecretsAuthError(`Secret identity mismatch for connection "${id}"`);
    }
    if (record.iv.byteLength !== AES_GCM_IV_BYTES || record.authTag.byteLength !== AES_GCM_TAG_BYTES) {
      throw new SecretsAuthError(`Malformed encrypted secret envelope for connection "${id}"`);
    }
    const key = Object.hasOwn(this.#keyRing.keys, record.kid) ? this.#keyRing.keys[record.kid] : undefined;
    if (key === undefined) {
      throw new SecretsAuthError(`Unknown encryption key id "${record.kid}"`);
    }

    try {
      const decipher = createDecipheriv("aes-256-gcm", key, record.iv);
      decipher.setAAD(encodeCanonicalAad(this.#tenantId, this.#kernelId, id));
      decipher.setAuthTag(record.authTag);
      const plaintext = Buffer.concat([decipher.update(record.ciphertext), decipher.final()]).toString("utf8");
      const parsed: unknown = JSON.parse(plaintext);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new SecretsAuthError(`Decrypted payload for "${id}" is not an object`);
      }
      const result: ConnectionSecrets = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string" && v.length > 0) result[k] = v;
      }
      return result;
    } catch (error) {
      if (error instanceof SecretsAuthError) throw error;
      throw new SecretsAuthError(`Failed to authenticate/decrypt secret for "${id}"`, { cause: error });
    }
  }

  @disposableGuard
  readConnectionSecrets(id: string): ConnectionSecrets {
    const record = this.#getRecordSync(id);
    if (record === undefined) return {};
    return this.#decryptRecord(id, record);
  }

  @disposableGuard
  writeConnectionSecrets(id: string, secrets: ConnectionSecrets): void {
    const cleaned = cleanSecrets(secrets);
    if (Object.keys(cleaned).length === 0) {
      this.deleteConnectionSecrets(id);
      return;
    }
    validateKeyRing(this.#keyRing);
    const activeKid = this.#keyRing.activeKid;
    const key = this.#keyRing.keys[activeKid];
    if (key === undefined) {
      throw new SecretsAuthError(`Unknown active key id "${activeKid}"`);
    }
    const iv = randomBytes(AES_GCM_IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(encodeCanonicalAad(this.#tenantId, this.#kernelId, id));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(cleaned), "utf8")), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const record: EncryptedSecretRecord = {
      tenantId: this.#tenantId,
      kernelId: this.#kernelId,
      connectionId: id,
      kid: activeKid,
      iv,
      authTag,
      ciphertext,
      updatedAtMs: Date.now(),
    };

    if (this.#warmedCache !== null) {
      this.#warmedCache.set(id, copyRecord(record));
    }

    this.#enqueueAsyncWrite(() => this.#backend.putRecord(record));
  }

  deleteConnectionSecrets(id: string): void {
    if (this.closed) return;
    this.#warmedCache?.delete(id);
    this.#enqueueAsyncWrite(() => this.#backend.deleteRecord(this.#tenantId, this.#kernelId, id));
  }

  @disposableGuard
  rewrapConnectionSecrets(id: string): boolean {
    const existing = this.#getRecordSync(id);
    if (existing === undefined) return false;
    const secrets = this.#decryptRecord(id, existing);
    this.writeConnectionSecrets(id, secrets);
    return true;
  }

  @disposableGuard
  rewrapAll(): number {
    if (this.#warmedCache === null) {
      throw new SecretsAuthError("EncryptedSecretsVault: warm() must run before synchronous rewrapAll()");
    }
    let count = 0;
    for (const id of [...this.#warmedCache.keys()]) {
      if (this.rewrapConnectionSecrets(id)) count += 1;
    }
    return count;
  }

  @disposableGuard
  async rewrapAllAsync(): Promise<number> {
    if (this.#warmedCache === null) {
      await this.warm();
    }
    const count = this.rewrapAll();
    await this.flush();
    return count;
  }

  [Symbol.dispose](): void {
    if (this._disposed) return;
    this._disposed = true;
    this.#warmedCache?.clear();
    this.#warmedCache = null;
    if (!this.#ownsBackend) return;
    void Promise.resolve(this.#backend.close?.() ?? this.#backend[Symbol.asyncDispose]?.()).catch(() => undefined);
  }

  override [Symbol.asyncDispose](): Promise<void> {
    if (this._disposed) return this.flush();
    return super[Symbol.asyncDispose]();
  }

  protected override async disposeAsync(): Promise<void> {
    try {
      await this.flush();
    } finally {
      this.#warmedCache?.clear();
      this.#warmedCache = null;
      if (this.#ownsBackend) {
        await this.#backend[Symbol.asyncDispose]();
      }
    }
  }
}

export { PostgresSecretsBackend } from "@inhuman.tools/scope-plane/postgres";

export { type AsyncSecretsStoreBackend, type EncryptedSecretRecord } from "@inhuman.tools/scope-plane";
