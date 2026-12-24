/**
 * Process-local connection secrets. Never a model field, never config.json.
 * Owner-only file next to the kernel root.
 */
import { chmodSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

import { DisposableClass } from "@inhuman.tools/harness-commons";
import fs from "fs-extra";

import { asRecord } from "./util/read-field.js";

export {
  EncryptedSecretsVault,
  MemorySecretsBackend,
  PostgresSecretsBackend,
  SecretsAuthError,
  encodeCanonicalAad,
  type AsyncSecretsStoreBackend,
  type EncryptedSecretRecord,
  type EncryptedSecretsVaultOptions,
  type SecretsKeyRing,
  type SecretsStoreBackend,
} from "./secrets-encrypted.js";

export type ConnectionSecrets = Record<string, string>;

/** Per-kernel secrets vault abstraction (FS-backed locally, DB/memory-backed on server). */
export interface SecretsVaultPort extends Disposable {
  readConnectionSecrets(id: string): ConnectionSecrets;
  writeConnectionSecrets(id: string, secrets: ConnectionSecrets): void;
  deleteConnectionSecrets(id: string): void;
  warm?(): Promise<void>;
  flush?(): Promise<void>;
  [Symbol.asyncDispose]?(): Promise<void>;
}

/** Local contour filesystem secrets store (`<kernelRoot>/secrets.json`). */
export class FsSecretsVault extends DisposableClass implements SecretsVaultPort {
  constructor(private readonly root: string) {
    super();
  }

  readConnectionSecrets(id: string): ConnectionSecrets {
    return readConnectionSecrets(this.root, id);
  }

  writeConnectionSecrets(id: string, secrets: ConnectionSecrets): void {
    writeConnectionSecrets(this.root, id, secrets);
  }

  deleteConnectionSecrets(id: string): void {
    deleteConnectionSecrets(this.root, id);
  }

  protected override dispose(): void {
    /* stateless handle over root file */
  }
}

/** In-memory isolated secrets vault for multi-tenant server kernels or tests. */
export class MemorySecretsVault extends DisposableClass implements SecretsVaultPort {
  readonly #connections = new Map<string, ConnectionSecrets>();

  readConnectionSecrets(id: string): ConnectionSecrets {
    const bag = this.#connections.get(id);
    return bag === undefined ? {} : { ...bag };
  }

  writeConnectionSecrets(id: string, secrets: ConnectionSecrets): void {
    const cleaned: ConnectionSecrets = {};
    for (const [key, value] of Object.entries(secrets)) {
      if (typeof value === "string" && value.length > 0) cleaned[key] = value;
    }
    if (Object.keys(cleaned).length === 0) {
      this.#connections.delete(id);
    } else {
      this.#connections.set(id, cleaned);
    }
  }

  deleteConnectionSecrets(id: string): void {
    this.#connections.delete(id);
  }

  protected override dispose(): void {
    this.#connections.clear();
  }
}

/** Keeps private plugin MCP secrets (`__prv_*`) ephemeral in memory while persisting user connection secrets to the inner vault. */
export class PrivateOverlaySecretsVault extends DisposableClass implements SecretsVaultPort {
  readonly #inner: SecretsVaultPort;
  readonly #ephemeral = new Map<string, ConnectionSecrets>();
  readonly warm?: () => Promise<void>;
  readonly flush?: () => Promise<void>;
  readonly [Symbol.asyncDispose]?: () => Promise<void>;

  constructor(inner: SecretsVaultPort) {
    super();
    this.#inner = inner;
    if (inner.warm !== undefined) {
      const warmInner = inner.warm.bind(inner);
      this.warm = () => warmInner();
    }
    if (inner.flush !== undefined) {
      const flushInner = inner.flush.bind(inner);
      this.flush = () => flushInner();
    }
    const asyncDispose = inner[Symbol.asyncDispose];
    if (asyncDispose !== undefined) {
      this[Symbol.asyncDispose] = async () => {
        if (this._disposed) return;
        this._disposed = true;
        this.#ephemeral.clear();
        await asyncDispose.call(this.#inner);
      };
    }
  }

  static #isPrivateId(id: string): boolean {
    return id.startsWith("__prv_");
  }

  readConnectionSecrets(id: string): ConnectionSecrets {
    if (PrivateOverlaySecretsVault.#isPrivateId(id)) {
      const bag = this.#ephemeral.get(id);
      return bag === undefined ? {} : { ...bag };
    }
    return this.#inner.readConnectionSecrets(id);
  }

  writeConnectionSecrets(id: string, secrets: ConnectionSecrets): void {
    if (PrivateOverlaySecretsVault.#isPrivateId(id)) {
      const cleaned: ConnectionSecrets = {};
      for (const [key, value] of Object.entries(secrets)) {
        if (typeof value === "string" && value.length > 0) cleaned[key] = value;
      }
      if (Object.keys(cleaned).length === 0) {
        this.#ephemeral.delete(id);
      } else {
        this.#ephemeral.set(id, cleaned);
      }
      return;
    }
    this.#inner.writeConnectionSecrets(id, secrets);
  }

  deleteConnectionSecrets(id: string): void {
    if (PrivateOverlaySecretsVault.#isPrivateId(id)) {
      this.#ephemeral.delete(id);
      return;
    }
    this.#inner.deleteConnectionSecrets(id);
  }

  clearEphemeral(): void {
    this.#ephemeral.clear();
  }

  protected override dispose(): void {
    this.#ephemeral.clear();
    this.#inner[Symbol.dispose]();
  }
}

type SecretsFile = {
  connections: Record<string, ConnectionSecrets>;
};

export function secretsPath(root: string): string {
  return join(root, "secrets.json");
}

export function readConnectionSecrets(root: string, id: string): ConnectionSecrets {
  return readSecretsFile(root).connections[id] ?? {};
}

export function writeConnectionSecrets(root: string, id: string, secrets: ConnectionSecrets): void {
  const file = readSecretsFile(root);
  if (Object.keys(secrets).length === 0) {
    delete file.connections[id];
  } else {
    file.connections[id] = secrets;
  }
  persistSecretsFile(root, file);
}

export function deleteConnectionSecrets(root: string, id: string): void {
  const file = readSecretsFile(root);
  if (!(id in file.connections)) return;
  delete file.connections[id];
  persistSecretsFile(root, file);
}

type CachedSecrets = {
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
  readonly file: SecretsFile;
};
const secretsFileCache = new Map<string, CachedSecrets>();

function readSecretsFile(root: string): SecretsFile {
  const path = secretsPath(root);
  let st: { readonly mtimeMs: number; readonly size: number; readonly ino: number };
  try {
    st = statSync(path);
  } catch {
    secretsFileCache.delete(path);
    return { connections: {} };
  }
  const cached = secretsFileCache.get(path);
  if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) {
    return cached.file;
  }
  try {
    const raw: unknown = fs.readJsonSync(path);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { connections: {} };
    const rec = asRecord(raw);
    if (rec == null) return { connections: {} };
    const listed = asRecord(rec.connections);
    if (listed == null) return { connections: {} };
    const connections: Record<string, ConnectionSecrets> = {};
    for (const [id, value] of Object.entries(listed)) {
      const fields = asRecord(value);
      if (fields == null) continue;
      const bag: ConnectionSecrets = {};
      for (const [key, field] of Object.entries(fields)) {
        if (typeof field === "string" && field.length > 0) bag[key] = field;
      }
      if (Object.keys(bag).length > 0) connections[id] = bag;
    }
    const file: SecretsFile = { connections };
    secretsFileCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, file });
    return file;
  } catch {
    secretsFileCache.delete(path);
    return { connections: {} };
  }
}

function persistSecretsFile(root: string, file: SecretsFile): void {
  const path = secretsPath(root);
  secretsFileCache.delete(path);
  if (Object.keys(file.connections).length === 0) {
    if (existsSync(path)) fs.removeSync(path);
    return;
  }
  fs.writeJsonSync(path, file, { spaces: 2 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best-effort on platforms without chmod */
  }
}
