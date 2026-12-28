import { AsyncDisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";
import type { AsyncSecretsStoreBackend, EncryptedSecretRecord } from "../index.js";

import { assertPgIdentifier, quotePgIdent, type PgDriverPort } from "./driver.js";

type PgSecretRow = {
  readonly tenant_id: string;
  readonly kernel_id: string;
  readonly connection_id: string;
  readonly kid: string;
  readonly iv: Uint8Array;
  readonly auth_tag: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly updated_at_ms: string | number;
};

export type PostgresSecretsBackendOptions = {
  /** PostgreSQL schema containing the secrets table (default `"public"`). */
  readonly schema?: string;
  /** Secrets table name within the schema (default `"harness_connection_secrets"`). */
  readonly table?: string;
  /** Migration tracking table name within the schema (default `"__harness_secrets_migrations"`). */
  readonly migrationsTable?: string;
  /** Call `driver.close()` when `backend.close()` runs (default `false`). */
  readonly ownsDriver?: boolean;
};

function rowToRecord(row: PgSecretRow): EncryptedSecretRecord {
  return {
    tenantId: String(row.tenant_id),
    kernelId: String(row.kernel_id),
    connectionId: String(row.connection_id),
    kid: String(row.kid),
    iv: new Uint8Array(row.iv),
    authTag: new Uint8Array(row.auth_tag),
    ciphertext: new Uint8Array(row.ciphertext),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export class PostgresSecretsBackend extends AsyncDisposableClass implements AsyncSecretsStoreBackend {
  readonly #driver: PgDriverPort;
  readonly #schema: string;
  readonly #table: string;
  readonly #migrationsTable: string;
  readonly #schemaIdent: string;
  readonly #qualTable: string;
  readonly #qualMigrationsTable: string;
  readonly #ownsDriver: boolean;

  constructor(driver: PgDriverPort, options?: PostgresSecretsBackendOptions) {
    super();
    this.#driver = driver;
    this.#schema = assertPgIdentifier(options?.schema ?? "public", "PostgreSQL schema");
    this.#table = assertPgIdentifier(options?.table ?? "harness_connection_secrets", "PostgreSQL secrets table");
    this.#migrationsTable = assertPgIdentifier(
      options?.migrationsTable ?? "__harness_secrets_migrations",
      "PostgreSQL secrets migrations table",
    );
    this.#schemaIdent = quotePgIdent(this.#schema);
    this.#qualTable = `${this.#schemaIdent}.${quotePgIdent(this.#table)}`;
    this.#qualMigrationsTable = `${this.#schemaIdent}.${quotePgIdent(this.#migrationsTable)}`;
    this.#ownsDriver = options?.ownsDriver === true;
  }

  get schema(): string {
    return this.#schema;
  }

  get table(): string {
    return this.#table;
  }

  @disposableGuard
  async bootstrap(): Promise<void> {
    await this.#driver.transaction(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('harness_pg_secrets_bootstrap'), hashtext($1))`, [
        this.#schema,
      ]);
      if (this.#schema !== "public") {
        await tx.query(`CREATE SCHEMA IF NOT EXISTS ${this.#schemaIdent}`);
      }
      await tx.query(`
        CREATE TABLE IF NOT EXISTS ${this.#qualMigrationsTable} (
          version INTEGER PRIMARY KEY,
          tag TEXT NOT NULL,
          applied_at_ms BIGINT NOT NULL
        );
      `);
      const appliedRes = await tx.query<{ readonly version: number | string }>(
        `SELECT version FROM ${this.#qualMigrationsTable}`,
      );
      const applied = new Set(appliedRes.rows.map((r) => Number(r.version)));

      if (!applied.has(1)) {
        await tx.query(`
          CREATE TABLE IF NOT EXISTS ${this.#qualTable} (
            tenant_id TEXT NOT NULL,
            kernel_id TEXT NOT NULL,
            connection_id TEXT NOT NULL,
            kid TEXT NOT NULL,
            iv BYTEA NOT NULL,
            auth_tag BYTEA NOT NULL,
            ciphertext BYTEA NOT NULL,
            updated_at_ms BIGINT NOT NULL,
            PRIMARY KEY (tenant_id, kernel_id, connection_id)
          );
        `);
        await tx.query(
          `INSERT INTO ${this.#qualMigrationsTable} (version, tag, applied_at_ms)
           VALUES ($1, $2, $3)
           ON CONFLICT (version) DO NOTHING`,
          [1, "0001_initial_connection_secrets", Date.now()],
        );
      }
    });
  }

  @disposableGuard
  async getRecord(
    tenantId: string,
    kernelId: string,
    connectionId: string,
  ): Promise<EncryptedSecretRecord | undefined> {
    const res = await this.#driver.query<PgSecretRow>(
      `SELECT tenant_id, kernel_id, connection_id, kid, iv, auth_tag, ciphertext, updated_at_ms
       FROM ${this.#qualTable}
       WHERE tenant_id = $1 AND kernel_id = $2 AND connection_id = $3
       LIMIT 1`,
      [tenantId, kernelId, connectionId],
    );
    const row = res.rows[0];
    return row !== undefined ? rowToRecord(row) : undefined;
  }

  @disposableGuard
  async listRecords(tenantId: string, kernelId: string): Promise<readonly EncryptedSecretRecord[]> {
    const res = await this.#driver.query<PgSecretRow>(
      `SELECT tenant_id, kernel_id, connection_id, kid, iv, auth_tag, ciphertext, updated_at_ms
       FROM ${this.#qualTable}
       WHERE tenant_id = $1 AND kernel_id = $2
       ORDER BY connection_id ASC`,
      [tenantId, kernelId],
    );
    return res.rows.map(rowToRecord);
  }

  @disposableGuard
  async putRecord(record: EncryptedSecretRecord): Promise<void> {
    await this.#driver.query(
      `INSERT INTO ${this.#qualTable}
         (tenant_id, kernel_id, connection_id, kid, iv, auth_tag, ciphertext, updated_at_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, kernel_id, connection_id) DO UPDATE SET
         kid = EXCLUDED.kid,
         iv = EXCLUDED.iv,
         auth_tag = EXCLUDED.auth_tag,
         ciphertext = EXCLUDED.ciphertext,
         updated_at_ms = EXCLUDED.updated_at_ms`,
      [
        record.tenantId,
        record.kernelId,
        record.connectionId,
        record.kid,
        Buffer.from(record.iv),
        Buffer.from(record.authTag),
        Buffer.from(record.ciphertext),
        Math.trunc(record.updatedAtMs),
      ],
    );
  }

  @disposableGuard
  async deleteRecord(tenantId: string, kernelId: string, connectionId: string): Promise<void> {
    await this.#driver.query(
      `DELETE FROM ${this.#qualTable} WHERE tenant_id = $1 AND kernel_id = $2 AND connection_id = $3`,
      [tenantId, kernelId, connectionId],
    );
  }

  @disposableGuard
  async listConnectionIds(tenantId: string, kernelId: string): Promise<string[]> {
    const res = await this.#driver.query<{ readonly connection_id: string }>(
      `SELECT connection_id FROM ${this.#qualTable}
       WHERE tenant_id = $1 AND kernel_id = $2
       ORDER BY connection_id ASC`,
      [tenantId, kernelId],
    );
    return res.rows.map((row) => String(row.connection_id));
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
