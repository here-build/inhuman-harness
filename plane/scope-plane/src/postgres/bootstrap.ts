import { pgPoolDriver, type PgDriverPort, type PgPoolLike } from "./driver.js";
import { PostgresKvStore } from "./postgres-kv-store.js";
import { PostgresSecretsBackend } from "./postgres-secrets-backend.js";

function isPgDriverPort(value: PgDriverPort | PgPoolLike): value is PgDriverPort {
  return "transaction" in value && typeof value.transaction === "function";
}

export type BootstrapHarnessPostgresOptions = {
  readonly driver: PgDriverPort | PgPoolLike;
  readonly secretsDriver?: PgDriverPort | PgPoolLike;
  readonly schema?: string;
  readonly secretsSchema?: string;
  readonly migrationsFolder?: string;
  readonly migrationsSchema?: string;
  readonly migrationsTable?: string;
};

/**
 * Unified idempotent database bootstrap for a Harness PostgreSQL installation.
 * Runs all versioned Drizzle migrations (`KV` + `harness_blobs` + `plugin_kv_entries` + `memory_*`)
 * in `schema` and versioned secrets vault migrations in `secretsSchema`.
 */
export async function bootstrapHarnessPostgres(options: BootstrapHarnessPostgresOptions): Promise<void> {
  const mainDriver = isPgDriverPort(options.driver) ? options.driver : pgPoolDriver(options.driver);
  const secretsDriver =
    options.secretsDriver === undefined
      ? mainDriver
      : isPgDriverPort(options.secretsDriver)
        ? options.secretsDriver
        : pgPoolDriver(options.secretsDriver);

  const kv = new PostgresKvStore(mainDriver, {
    schema: options.schema ?? "public",
    ...(options.migrationsFolder === undefined ? {} : { migrationsFolder: options.migrationsFolder }),
    ...(options.migrationsSchema === undefined ? {} : { migrationsSchema: options.migrationsSchema }),
    ...(options.migrationsTable === undefined ? {} : { migrationsTable: options.migrationsTable }),
  });
  const secrets = new PostgresSecretsBackend(secretsDriver, {
    schema: options.secretsSchema ?? "vault",
  });

  try {
    await kv.bootstrap();
    await secrets.bootstrap();
  } finally {
    await secrets.close();
    await kv.close();
  }
}
