import { z } from "zod";

const hexKeySchema = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, "Must be a 64-character hex-encoded 32-byte AES-256 key");

function splitCsv(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

const harnessEnvSchema = z.object({
  HARNESS_HOST: z.string().min(1).default("127.0.0.1"),
  HARNESS_PORT: z.coerce.number().int().min(0).max(65535).default(8799),
  AGENT_DATABASE_URL: z.string().url(),
  AGENT_SECRETS_DATABASE_URL: z.string().url().optional(),
  AGENT_SCHEMA: z.string().min(1).default("harness"),
  AGENT_SECRETS_SCHEMA: z.string().min(1).default("vault"),
  AGENT_PG_POOL_MAX: z.coerce.number().int().min(1).max(200).default(16),
  AGENT_SECRETS_ACTIVE_KID: z.string().min(1).default("k1"),
  AGENT_SECRETS_KEY_K1_HEX: hexKeySchema,
  AGENT_BLOB_BUCKET: z.string().min(1),
  AGENT_S3_ENDPOINT: z.string().url(),
  AGENT_S3_REGION: z.string().min(1).default("us-east-1"),
  AGENT_S3_ACCESS_KEY_ID: z.string().min(1),
  AGENT_S3_SECRET_ACCESS_KEY: z.string().min(1),
  AGENT_BLOB_CACHE_BYTES: z.coerce.number().int().min(0).default(64 * 1024 * 1024),
  IDLE_EVICT_MS: z.coerce.number().int().min(0).default(600_000),
  EGRESS_ALLOWLIST: z.string().optional(),
  ALLOWED_ORIGINS: z.string().optional(),
  AGENT_GATEWAY_SECRET: z.string().min(16),
});

const gatewayEnvSchema = z.object({
  GATEWAY_HOST: z.string().min(1).default("127.0.0.1"),
  GATEWAY_PORT: z.coerce.number().int().min(0).max(65535).default(8788),
  HARNESS_ORIGIN: z.string().url(),
  ELECTRIC_URL: z.string().url(),
  AGENT_SCHEMA: z.string().min(1).default("harness"),
  AGENT_GATEWAY_SECRET: z.string().min(16),
  PUBLIC_ORIGIN: z.string().optional(),
  DEV_AUTH_TOKENS: z.string().optional(),
});

export interface HarnessConfig {
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: string;
  readonly secretsDatabaseUrl: string;
  readonly schema: string;
  readonly secretsSchema: string;
  readonly poolMax: number;
  readonly secretsActiveKid: string;
  readonly secretsKeyHex: string;
  readonly s3: {
    readonly bucket: string;
    readonly endpoint: string;
    readonly region: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
  };
  readonly blobCacheBytes: number;
  readonly idleEvictMs: number;
  readonly egressAllowlist: readonly string[];
  readonly allowedOrigins: readonly string[];
  readonly gatewaySecret: string;
}

export interface GatewayConfig {
  readonly host: string;
  readonly port: number;
  readonly harnessOrigin: string;
  readonly electricUrl: string;
  readonly schema: string;
  readonly gatewaySecret: string;
  readonly publicOrigin: string | undefined;
}

export function loadHarnessConfig(env: NodeJS.ProcessEnv = process.env): HarnessConfig {
  const parsed = harnessEnvSchema.parse(env);
  return {
    host: parsed.HARNESS_HOST,
    port: parsed.HARNESS_PORT,
    databaseUrl: parsed.AGENT_DATABASE_URL,
    secretsDatabaseUrl: parsed.AGENT_SECRETS_DATABASE_URL ?? parsed.AGENT_DATABASE_URL,
    schema: parsed.AGENT_SCHEMA,
    secretsSchema: parsed.AGENT_SECRETS_SCHEMA,
    poolMax: parsed.AGENT_PG_POOL_MAX,
    secretsActiveKid: parsed.AGENT_SECRETS_ACTIVE_KID,
    secretsKeyHex: parsed.AGENT_SECRETS_KEY_K1_HEX,
    s3: {
      bucket: parsed.AGENT_BLOB_BUCKET,
      endpoint: parsed.AGENT_S3_ENDPOINT,
      region: parsed.AGENT_S3_REGION,
      accessKeyId: parsed.AGENT_S3_ACCESS_KEY_ID,
      secretAccessKey: parsed.AGENT_S3_SECRET_ACCESS_KEY,
    },
    blobCacheBytes: parsed.AGENT_BLOB_CACHE_BYTES,
    idleEvictMs: parsed.IDLE_EVICT_MS,
    egressAllowlist: splitCsv(parsed.EGRESS_ALLOWLIST),
    allowedOrigins: splitCsv(parsed.ALLOWED_ORIGINS),
    gatewaySecret: parsed.AGENT_GATEWAY_SECRET,
  };
}

export function loadGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const parsed = gatewayEnvSchema.parse(env);
  const publicOrigin = parsed.PUBLIC_ORIGIN?.trim();
  return {
    host: parsed.GATEWAY_HOST,
    port: parsed.GATEWAY_PORT,
    harnessOrigin: parsed.HARNESS_ORIGIN.replace(/\/+$/, ""),
    electricUrl: parsed.ELECTRIC_URL.replace(/\/+$/, ""),
    schema: parsed.AGENT_SCHEMA,
    gatewaySecret: parsed.AGENT_GATEWAY_SECRET,
    publicOrigin: publicOrigin === undefined || publicOrigin === "" ? undefined : publicOrigin,
  };
}
