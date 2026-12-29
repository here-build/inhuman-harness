import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import {
  AsyncCachedBlobBucket,
  bootstrapHarnessPostgres,
  CommitDiffShapeSource,
  createHttpEndpointAuthenticator,
  createPortableHarnessServer,
  DEFAULT_CONFIG_NOTIFY_CHANNEL,
  DEFAULT_USER_CONFIG_STALE_MS,
  declarativeBotSchema,
  EncryptedSecretsVault,
  HostRuntimePluginCatalog,
  MultiKernelRegistry,
  PostgresBlobBucket,
  providerPolicySchema,
  S3BlobBucket,
  startPostgresConfigInvalidator,
  UsageWebhookReporter,
  UserConfigPuller,
} from "@inhuman.tools/harness/server";
import { CONTAINER_RUNTIME_PLUGIN_NAME, createContainerRuntimePlugin } from "@inhuman.tools/plugin-container-runtime";
import {
  createDocumentAttachmentEnricher,
  createDocumentsPlugin,
  createSessionRootFilesPort,
} from "@inhuman.tools/plugin-documents";
import { createTirithPolicyPlugin } from "@inhuman.tools/plugin-policy-tirith";
import { createSystemBotsPlugin, SYSTEM_BOTS_PLUGIN_NAME } from "@inhuman.tools/plugin-system-bots";
import { pgPoolDriver, PostgresKvStore, PostgresSecretsBackend } from "@inhuman.tools/scope-plane/postgres";
import pg from "pg";
import { z } from "zod";

const { Client: PgClient, Pool } = pg;

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const SAFE_TENANT_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const SAFE_PG_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const DOCUMENTS_PLUGIN_NAME = "@inhuman.tools/plugin-documents";
const TIRITH_PLUGIN_NAME = "policy-tirith";

const declarativeConfigSchema = z
  .object({
    includeSeedPackages: z.boolean().optional(),
    systemPrompt: z
      .union([
        z.string(),
        z.object({ file: z.string().trim().min(1) }).strict(),
      ])
      .optional(),
    systemPromptByProvider: z.record(z.string(), z.string()).optional(),
    defaultPlugins: z
      .record(
        z.string(),
        z
          .object({
            enabled: z.boolean().optional(),
            foreground: z.boolean().optional(),
          })
          .strict(),
      )
      .optional(),
    bots: z.array(declarativeBotSchema).optional(),
    providerPolicy: providerPolicySchema.optional(),
    nativeMcpToolConnections: z.array(z.string().trim().min(1)).optional(),
    plugins: z
      .object({
        documents: z.boolean().optional(),
        systemBots: z.boolean().optional(),
        tirith: z
          .union([
            z.boolean(),
            z.object({
              enabled: z.boolean().default(true),
              bin: z.string().trim().min(1).optional(),
              timeoutMs: z.number().int().min(250).max(60_000).optional(),
            }),
          ])
          .optional(),
        containerRuntime: z
          .object({
            enabled: z.boolean().default(true),
            runnerUrl: z.string().url(),
            token: z.string().optional(),
            timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
          })
          .optional(),
      })
      .optional(),
    managedAuthorization: z.record(z.string(), z.unknown()).optional(),
    clientPolicy: z.record(z.string(), z.unknown()).optional(),
    allowedOrigins: z.array(z.string().trim().min(1)).optional(),
    egressAllowlist: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();

function readEnv(env, name) {
  const raw = env[name];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function readIntEnv(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = readEnv(env, name);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}: expected integer in [${min}, ${max}], got "${raw}"`);
  }
  return parsed;
}

function splitCsv(raw) {
  if (raw === undefined || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

export function parseDeclarativeConfig(env = process.env) {
  const filePath = readEnv(env, "HARNESS_CONFIG_FILE");
  const inlineJson = readEnv(env, "HARNESS_CONFIG_JSON");
  if (filePath !== undefined && inlineJson !== undefined) {
    throw new Error("Set at most one of HARNESS_CONFIG_FILE or HARNESS_CONFIG_JSON");
  }
  if (filePath === undefined && inlineJson === undefined) {
    return {};
  }
  const rawText = filePath !== undefined ? readFileSync(filePath, "utf8") : inlineJson;
  let parsedJson;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${filePath !== undefined ? `HARNESS_CONFIG_FILE (${filePath})` : "HARNESS_CONFIG_JSON"}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return declarativeConfigSchema.parse(parsedJson);
}

export function loadConfig(env = process.env) {
  const declarative = parseDeclarativeConfig(env);

  const databaseUrl = readEnv(env, "HARNESS_DATABASE_URL");
  if (databaseUrl === undefined) {
    throw new Error("Missing required environment variable: HARNESS_DATABASE_URL");
  }

  const secretsKeysJson = readEnv(env, "HARNESS_SECRETS_KEYS_JSON");
  const secretsMasterKey = readEnv(env, "HARNESS_SECRETS_MASTER_KEY");
  let secretsKeys = {};
  let secretsActiveKid = readEnv(env, "HARNESS_SECRETS_ACTIVE_KID") ?? "k1";

  if (secretsKeysJson !== undefined) {
    let parsedKeys;
    try {
      parsedKeys = JSON.parse(secretsKeysJson);
    } catch (error) {
      throw new Error(
        `Invalid HARNESS_SECRETS_KEYS_JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (typeof parsedKeys !== "object" || parsedKeys === null || Array.isArray(parsedKeys)) {
      throw new Error("Invalid HARNESS_SECRETS_KEYS_JSON: expected JSON object mapping key IDs to 64-char hex keys");
    }
    const entries = Object.entries(parsedKeys);
    if (entries.length === 0) {
      throw new Error("Invalid HARNESS_SECRETS_KEYS_JSON: must contain at least one key");
    }
    for (const [kid, hex] of entries) {
      if (typeof hex !== "string" || !HEX_64_RE.test(hex.trim())) {
        throw new Error(`Invalid key "${kid}" in HARNESS_SECRETS_KEYS_JSON: expected 64-character hex 32-byte key`);
      }
      secretsKeys[kid] = hex.trim();
    }
    if (readEnv(env, "HARNESS_SECRETS_ACTIVE_KID") === undefined && !(secretsActiveKid in secretsKeys)) {
      secretsActiveKid = entries[0][0];
    }
    if (!(secretsActiveKid in secretsKeys)) {
      throw new Error(
        `Invalid HARNESS_SECRETS_ACTIVE_KID "${secretsActiveKid}": not found in HARNESS_SECRETS_KEYS_JSON`,
      );
    }
  } else {
    if (secretsMasterKey === undefined || !HEX_64_RE.test(secretsMasterKey)) {
      throw new Error(
        "Missing or invalid HARNESS_SECRETS_MASTER_KEY (or HARNESS_SECRETS_KEYS_JSON): must be a 64-character hex-encoded 32-byte AES-256-GCM key",
      );
    }
    secretsKeys = { [secretsActiveKid]: secretsMasterKey };
  }

  const userConfigUrl = readEnv(env, "HARNESS_USER_CONFIG_URL");
  if (userConfigUrl !== undefined) {
    let parsedCfgUrl;
    try {
      parsedCfgUrl = new URL(userConfigUrl);
    } catch {
      throw new Error(`Invalid HARNESS_USER_CONFIG_URL: ${userConfigUrl}`);
    }
    if (parsedCfgUrl.protocol !== "http:" && parsedCfgUrl.protocol !== "https:") {
      throw new Error(
        `Invalid HARNESS_USER_CONFIG_URL protocol "${parsedCfgUrl.protocol}": expected http: or https:`,
      );
    }
  }

  const usageWebhookUrl = readEnv(env, "HARNESS_USAGE_WEBHOOK_URL");
  if (usageWebhookUrl !== undefined) {
    let parsedUsageUrl;
    try {
      parsedUsageUrl = new URL(usageWebhookUrl);
    } catch {
      throw new Error(`Invalid HARNESS_USAGE_WEBHOOK_URL: ${usageWebhookUrl}`);
    }
    if (parsedUsageUrl.protocol !== "http:" && parsedUsageUrl.protocol !== "https:") {
      throw new Error(
        `Invalid HARNESS_USAGE_WEBHOOK_URL protocol "${parsedUsageUrl.protocol}": expected http: or https:`,
      );
    }
  }

  const notifyChannelRaw = readEnv(env, "HARNESS_CONFIG_NOTIFY_CHANNEL");
  const configNotifyChannel =
    notifyChannelRaw === "0" || notifyChannelRaw?.toLowerCase() === "false"
      ? null
      : (notifyChannelRaw ?? DEFAULT_CONFIG_NOTIFY_CHANNEL);

  let defaultSystemPrompt = readEnv(env, "HARNESS_SYSTEM_PROMPT");
  if (defaultSystemPrompt === undefined && declarative.systemPrompt !== undefined) {
    defaultSystemPrompt =
      typeof declarative.systemPrompt === "string"
        ? declarative.systemPrompt
        : readFileSync(declarative.systemPrompt.file, "utf8");
  }

  const nativeMcpSet = new Set([
    ...(declarative.nativeMcpToolConnections ?? []),
    ...splitCsv(readEnv(env, "HARNESS_NATIVE_MCP_CONNECTIONS")),
  ]);

  const s3Endpoint = readEnv(env, "HARNESS_S3_ENDPOINT");
  const s3Bucket = readEnv(env, "HARNESS_S3_BUCKET");
  const s3AccessKeyId = readEnv(env, "HARNESS_S3_ACCESS_KEY_ID");
  const s3SecretAccessKey = readEnv(env, "HARNESS_S3_SECRET_ACCESS_KEY");
  const s3Parts = [s3Endpoint, s3Bucket, s3AccessKeyId, s3SecretAccessKey];
  const anyS3 = s3Parts.some((value) => value !== undefined);
  const allS3 = s3Parts.every((value) => value !== undefined);
  if (anyS3 && !allS3) {
    throw new Error(
      "Incomplete S3 configuration: set all of HARNESS_S3_ENDPOINT, HARNESS_S3_BUCKET, HARNESS_S3_ACCESS_KEY_ID, and HARNESS_S3_SECRET_ACCESS_KEY (or omit all to use default PostgreSQL blob storage)",
    );
  }

  const autoMigrateRaw = readEnv(env, "HARNESS_AUTO_MIGRATE") ?? "1";
  const autoMigrate = autoMigrateRaw !== "0" && autoMigrateRaw.toLowerCase() !== "false";

  const authUrl = readEnv(env, "HARNESS_AUTH_URL");
  if (authUrl !== undefined) {
    let parsedAuthUrl;
    try {
      parsedAuthUrl = new URL(authUrl);
    } catch {
      throw new Error(`Invalid HARNESS_AUTH_URL: ${authUrl}`);
    }
    if (parsedAuthUrl.protocol !== "http:" && parsedAuthUrl.protocol !== "https:") {
      throw new Error(`Invalid HARNESS_AUTH_URL protocol "${parsedAuthUrl.protocol}": expected http: or https:`);
    }
  }

  const electricUrl = readEnv(env, "HARNESS_ELECTRIC_URL");
  if (electricUrl !== undefined) {
    try {
      new URL(electricUrl);
    } catch {
      throw new Error(`Invalid HARNESS_ELECTRIC_URL: ${electricUrl}`);
    }
  }

  const declContainer = declarative.plugins?.containerRuntime;
  const runnerUrl = readEnv(env, "HARNESS_RUNNER_URL") ?? (declContainer?.enabled !== false ? declContainer?.runnerUrl : undefined);
  const rawRuntime = readEnv(env, "HARNESS_RUNTIME")?.toLowerCase();
  const runtime = rawRuntime ?? (runnerUrl !== undefined ? "container" : "none");
  if (runtime === "host") {
    throw new Error(
      "HARNESS_RUNTIME=host is disallowed in harness-server (server DMZ contour); use 'container' or 'none'.",
    );
  }
  if (runtime !== "none" && runtime !== "container") {
    throw new Error(`Invalid HARNESS_RUNTIME="${rawRuntime}": expected "none" or "container".`);
  }
  if (runtime === "container" && runnerUrl === undefined) {
    throw new Error("HARNESS_RUNTIME=container requires HARNESS_RUNNER_URL to be set.");
  }

  const egressSet = new Set([
    ...(declarative.egressAllowlist ?? []),
    ...splitCsv(readEnv(env, "HARNESS_EGRESS_ALLOWLIST")),
  ]);
  if (runtime === "container" && runnerUrl !== undefined) {
    try {
      const host = new URL(runnerUrl).hostname;
      if (host) egressSet.add(host);
    } catch {
      throw new Error(`Invalid HARNESS_RUNNER_URL: ${runnerUrl}`);
    }
  }

  const allowedOriginSet = new Set([
    ...(declarative.allowedOrigins ?? []),
    ...splitCsv(readEnv(env, "HARNESS_ALLOWED_ORIGINS")),
  ]);

  const pluginsCsv = new Set(splitCsv(readEnv(env, "HARNESS_PLUGINS")).map((name) => name.toLowerCase()));
  const documentsEnabled =
    declarative.plugins?.documents ??
    (pluginsCsv.has("no-documents") ? false : true);
  const systemBotsEnabled =
    declarative.plugins?.systemBots ??
    (pluginsCsv.has("no-system-bots") ? false : true);
  const rawTirith = declarative.plugins?.tirith;
  const tirithConfig =
    typeof rawTirith === "object"
      ? rawTirith.enabled
        ? { bin: rawTirith.bin, timeoutMs: rawTirith.timeoutMs }
        : null
      : rawTirith === true || pluginsCsv.has("policy-tirith") || pluginsCsv.has("tirith")
        ? {}
        : null;
  const seedRaw = readEnv(env, "HARNESS_INCLUDE_SEED_PLUGINS");
  const includeSeedPackages =
    seedRaw !== undefined
      ? seedRaw !== "0" && seedRaw.toLowerCase() !== "false"
      : (declarative.includeSeedPackages ?? true);

  return {
    host: readEnv(env, "HOST") ?? "0.0.0.0",
    port: readIntEnv(env, "PORT", 8798, { min: 0, max: 65535 }),
    databaseUrl,
    secretsDatabaseUrl: readEnv(env, "HARNESS_SECRETS_DATABASE_URL") ?? databaseUrl,
    schema: readEnv(env, "HARNESS_SCHEMA") ?? "harness",
    secretsSchema: readEnv(env, "HARNESS_SECRETS_SCHEMA") ?? "vault",
    secretsActiveKid,
    secretsKeys,
    secretsMasterKey: secretsKeys[secretsActiveKid],
    autoMigrate,
    authUrl,
    authEndpointSecret: readEnv(env, "HARNESS_AUTH_ENDPOINT_SECRET"),
    authTimeoutMs: readIntEnv(env, "HARNESS_AUTH_TIMEOUT_MS", 5_000, { min: 250, max: 60_000 }),
    authForwardHeaders: splitCsv(readEnv(env, "HARNESS_AUTH_FORWARD_HEADERS")),
    authToken: readEnv(env, "HARNESS_AUTH_TOKEN"),
    userConfigUrl,
    userConfigSecret: readEnv(env, "HARNESS_USER_CONFIG_SECRET"),
    userConfigTimeoutMs: readIntEnv(env, "HARNESS_USER_CONFIG_TIMEOUT_MS", 5_000, { min: 250, max: 60_000 }),
    userConfigStaleMs: readIntEnv(env, "HARNESS_USER_CONFIG_STALE_MS", DEFAULT_USER_CONFIG_STALE_MS, { min: 0 }),
    usageWebhookUrl,
    usageWebhookSecret: readEnv(env, "HARNESS_USAGE_WEBHOOK_SECRET"),
    usageWebhookTimeoutMs: readIntEnv(env, "HARNESS_USAGE_WEBHOOK_TIMEOUT_MS", 5_000, { min: 250, max: 60_000 }),
    configNotifyChannel,
    electricUrl,
    electricSecret: readEnv(env, "HARNESS_ELECTRIC_SECRET"),
    idleEvictMs: readIntEnv(env, "HARNESS_IDLE_EVICT_MS", 600_000, { min: 0 }),
    maxKernels: readIntEnv(env, "HARNESS_MAX_KERNELS", 0, { min: 0 }),
    poolMax: readIntEnv(env, "HARNESS_PG_POOL_MAX", 16, { min: 1, max: 200 }),
    allowedOrigins: [...allowedOriginSet],
    egressAllowlist: [...egressSet],
    nativeMcpToolConnections: [...nativeMcpSet],
    defaultSystemPrompt,
    systemPromptByProvider: declarative.systemPromptByProvider,
    defaultPlugins: declarative.defaultPlugins,
    bots: declarative.bots,
    providerPolicy: declarative.providerPolicy,
    blobCacheBytes: readIntEnv(env, "HARNESS_BLOB_CACHE_BYTES", 64 * 1024 * 1024, { min: 0 }),
    s3: allS3
      ? {
          endpoint: s3Endpoint,
          bucket: s3Bucket,
          region: readEnv(env, "HARNESS_S3_REGION") ?? "us-east-1",
          accessKeyId: s3AccessKeyId,
          secretAccessKey: s3SecretAccessKey,
        }
      : null,
    runtime,
    runner:
      runtime === "container" && runnerUrl !== undefined
        ? {
            url: runnerUrl,
            token: readEnv(env, "HARNESS_RUNNER_TOKEN") ?? declContainer?.token,
            timeoutMs: readIntEnv(env, "HARNESS_RUNNER_TIMEOUT_MS", declContainer?.timeoutMs ?? 30_000, {
              min: 1_000,
              max: 300_000,
            }),
          }
        : null,
    includeSeedPackages,
    plugins: {
      documents: documentsEnabled,
      systemBots: systemBotsEnabled,
      tirith: tirithConfig,
    },
    managedAuthorization: declarative.managedAuthorization,
    clientPolicy: declarative.clientPolicy,
  };
}

function quotePgIdent(ident) {
  if (!SAFE_PG_IDENT_RE.test(ident)) {
    throw new Error(`Invalid PostgreSQL identifier: "${ident}"`);
  }
  return `"${ident}"`;
}

function attachOperationalRoutes(httpServer, { pool, secretsPool, config, authenticate, registry, userConfigPuller }) {
  const existingListeners = httpServer.listeners("request");
  httpServer.removeAllListeners("request");

  const writeJson = (res, status, body) => {
    if (res.headersSent) return;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  httpServer.on("request", (req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && pathname === "/healthz") {
      void pool
        .query("SELECT 1")
        .then(() => {
          writeJson(res, 200, {
            ok: true,
            db: "ok",
            blobs: config.s3 !== null ? "s3" : "postgres",
            electric: config.electricUrl !== undefined,
            runtime: config.runtime,
            runner: config.runtime === "container",
            userConfig: config.userConfigUrl !== undefined,
          });
        })
        .catch(() => {
          writeJson(res, 503, {
            ok: false,
            db: "error",
            blobs: config.s3 !== null ? "s3" : "postgres",
            electric: config.electricUrl !== undefined,
            runtime: config.runtime,
            runner: config.runtime === "container",
            userConfig: config.userConfigUrl !== undefined,
          });
        });
      return;
    }

    const purgeMatch = req.method === "POST" ? /^\/operator\/tenants\/([^/]+)\/purge$/u.exec(pathname) : null;
    if (purgeMatch !== null) {
      req.resume();
      void (async () => {
        const principal = await authenticate(req);
        if (principal === null) {
          writeJson(res, 401, { error: "unauthorized" });
          return;
        }
        if (principal.role !== "operator") {
          writeJson(res, 403, { error: "operator_role_required" });
          return;
        }
        let tenantId = "";
        try {
          tenantId = decodeURIComponent(purgeMatch[1] ?? "").trim();
        } catch {
          tenantId = "";
        }
        if (!SAFE_TENANT_ID_RE.test(tenantId)) {
          writeJson(res, 400, { error: "invalid_tenant_id" });
          return;
        }

        const activeIds = registry
          .activeKernelIds()
          .filter((id) => id === tenantId || id.startsWith(`${tenantId}:`));
        userConfigPuller.evictTenant(tenantId);
        for (const id of activeIds) {
          await registry.evict(id, { force: true });
        }

        const likePattern = `${tenantId}:%`;
        const schemaIdent = quotePgIdent(config.schema);
        const secretsSchemaIdent = quotePgIdent(config.secretsSchema);
        let deletedSessions = 0;

        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const sessRes = await client.query(
            `DELETE FROM ${schemaIdent}."sessions" WHERE kernel_id = $1 OR kernel_id LIKE $2`,
            [tenantId, likePattern],
          );
          deletedSessions = sessRes.rowCount ?? 0;
          for (const tbl of [
            "kernel_state",
            "projects",
            "connections",
            "grants",
            "scope_nodes",
            "scm_resources",
            "plugin_state_logs",
            "pending_approvals",
            "session_turns",
            "session_nodes",
            "session_effects",
            "session_blobs",
          ]) {
            const exists = await client.query(`SELECT to_regclass($1)::text AS rel`, [`${schemaIdent}."${tbl}"`]);
            if (exists.rows[0]?.rel) {
              await client.query(
                `DELETE FROM ${schemaIdent}."${tbl}" WHERE kernel_id = $1 OR kernel_id LIKE $2`,
                [tenantId, likePattern],
              );
            }
          }
          const blobsExists = await client.query(`SELECT to_regclass($1)::text AS rel`, [
            `${schemaIdent}."harness_blobs"`,
          ]);
          if (blobsExists.rows[0]?.rel) {
            await client.query(`DELETE FROM ${schemaIdent}."harness_blobs" WHERE tenant_id = $1`, [tenantId]);
          }
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        } finally {
          client.release();
        }

        const secClient = await secretsPool.connect();
        try {
          const secExists = await secClient.query(`SELECT to_regclass($1)::text AS rel`, [
            `${secretsSchemaIdent}."harness_connection_secrets"`,
          ]);
          if (secExists.rows[0]?.rel) {
            await secClient.query(
              `DELETE FROM ${secretsSchemaIdent}."harness_connection_secrets" WHERE tenant_id = $1 OR kernel_id = $1 OR kernel_id LIKE $2`,
              [tenantId, likePattern],
            );
          }
        } finally {
          secClient.release();
        }

        writeJson(res, 200, { ok: true, tenantId, evictedKernels: activeIds.length, deletedSessions });
      })().catch((err) => {
        console.error("[harness-server] tenant purge error:", err);
        writeJson(res, 500, { error: "purge_failed" });
      });
      return;
    }

    for (const listener of existingListeners) {
      listener.call(httpServer, req, res);
    }
  });
}

export async function startHarnessServer(config = loadConfig()) {
  if (config.authUrl === undefined && config.authToken === undefined) {
    console.warn(
      "[harness-server] WARNING: Neither HARNESS_AUTH_URL nor HARNESS_AUTH_TOKEN is set; all authenticated routes will fail closed with 401.",
    );
  }

  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.poolMax,
  });
  const secretsPool =
    config.secretsDatabaseUrl === config.databaseUrl
      ? pool
      : new Pool({
          connectionString: config.secretsDatabaseUrl,
          max: config.poolMax,
        });

  const pgDriver = pgPoolDriver(pool);
  const secretsDriver = secretsPool === pool ? pgDriver : pgPoolDriver(secretsPool);
  const db = new PostgresKvStore(pgDriver, { schema: config.schema });
  const secretsBackend = new PostgresSecretsBackend(secretsDriver, {
    schema: config.secretsSchema,
  });

  try {
    await pool.query("SELECT 1");

    if (config.autoMigrate) {
      await bootstrapHarnessPostgres({
        driver: pgDriver,
        secretsDriver,
        schema: config.schema,
        secretsSchema: config.secretsSchema,
      });
    }

    const keyRing = {
      activeKid: config.secretsActiveKid,
      keys: Object.fromEntries(
        Object.entries(config.secretsKeys).map(([kid, hex]) => [kid, Buffer.from(hex, "hex")]),
      ),
    };

    let registryRef = null;
    const runtimePlugins = {};

    if (config.runtime === "container" && config.runner !== null) {
      runtimePlugins[CONTAINER_RUNTIME_PLUGIN_NAME] = createContainerRuntimePlugin({
        runnerUrl: config.runner.url,
        token: config.runner.token,
        timeoutMs: config.runner.timeoutMs,
      });
    }
    if (config.plugins.systemBots) {
      runtimePlugins[SYSTEM_BOTS_PLUGIN_NAME] = createSystemBotsPlugin();
    }
    if (config.plugins.tirith !== null) {
      runtimePlugins[TIRITH_PLUGIN_NAME] = createTirithPolicyPlugin(config.plugins.tirith);
    }
    if (config.plugins.documents) {
      const filesPort = createSessionRootFilesPort({
        resolveRoot(sessionId) {
          if (registryRef === null) return null;
          for (const kernelId of registryRef.activeKernelIds()) {
            const live = registryRef.peek(kernelId)?.liveSession(sessionId);
            if (live !== undefined) return live.root;
          }
          return null;
        },
        async readBytes(sessionId, file) {
          if (registryRef === null) return null;
          for (const kernelId of registryRef.activeKernelIds()) {
            const kernel = registryRef.peek(kernelId);
            if (kernel === undefined) continue;
            if (kernel.liveSession(sessionId) === undefined && !kernel.hasStoredSession(sessionId)) {
              continue;
            }
            const asset = await kernel.readSessionAttachmentAsset(sessionId, file.id);
            if (asset !== null) return asset.bytes;
          }
          return null;
        },
      });
      runtimePlugins[DOCUMENTS_PLUGIN_NAME] = createDocumentsPlugin({ files: filesPort });
    }

    const catalog = await new HostRuntimePluginCatalog({
      includeSeedPackages: config.includeSeedPackages,
      runtimePlugins,
    }).warm();

    const laneHub = new CommitDiffShapeSource(db);

    const usageReporter =
      config.usageWebhookUrl !== undefined
        ? new UsageWebhookReporter({
            url: config.usageWebhookUrl,
            secret: config.usageWebhookSecret,
            timeoutMs: config.usageWebhookTimeoutMs,
            onError: (error) => {
              console.error("[harness-server] usage webhook error:", error);
            },
          })
        : null;

    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      laneHub,
      ownsLaneHub: true,
      idleEvictMs: config.idleEvictMs,
      ...(config.maxKernels > 0 ? { maxKernels: config.maxKernels } : {}),
      ...(config.egressAllowlist.length > 0 ? { egressAllowlist: config.egressAllowlist } : {}),
      ...(config.nativeMcpToolConnections.length > 0
        ? { nativeMcpToolConnections: config.nativeMcpToolConnections }
        : {}),
      ...(config.defaultSystemPrompt !== undefined ? { defaultSystemPrompt: config.defaultSystemPrompt } : {}),
      ...(config.systemPromptByProvider !== undefined
        ? { systemPromptByProvider: config.systemPromptByProvider }
        : {}),
      ...(config.providerPolicy !== undefined ? { providerPolicy: config.providerPolicy } : {}),
      ...(usageReporter !== null ? { onUsage: (event) => usageReporter.record(event) } : {}),
      ...(config.plugins.documents ? { enrichAttachment: createDocumentAttachmentEnricher() } : {}),
      ...(config.managedAuthorization !== undefined ? { managedAuthorization: config.managedAuthorization } : {}),
      ...(config.clientPolicy !== undefined ? { clientPolicy: config.clientPolicy } : {}),
      ...catalog.kernelOptions(),
      createSecretsVault(kernelId, tenantId) {
        return new EncryptedSecretsVault({
          backend: secretsBackend,
          keyRing,
          tenantId,
          kernelId,
          ownsBackend: false,
        });
      },
      createBlobBucket(_kernelId, tenantId) {
        if (config.s3 !== null) {
          return new AsyncCachedBlobBucket({
            remote: new S3BlobBucket({
              bucket: config.s3.bucket,
              endpoint: config.s3.endpoint,
              region: config.s3.region,
              accessKeyId: config.s3.accessKeyId,
              secretAccessKey: config.s3.secretAccessKey,
              prefix: `tenants/${tenantId}/blobs`,
              forcePathStyle: true,
            }),
            maxCacheBytes: config.blobCacheBytes,
          });
        }
        return new AsyncCachedBlobBucket({
          remote: new PostgresBlobBucket(pgDriver, {
            schema: config.schema,
            tenantId,
          }),
          maxCacheBytes: config.blobCacheBytes,
        });
      },
    });
    registryRef = registry;

    const globalDefaults =
      config.defaultPlugins !== undefined || config.bots !== undefined
        ? {
            ...(config.defaultPlugins !== undefined ? { plugins: config.defaultPlugins } : {}),
            ...(config.bots !== undefined ? { bots: config.bots } : {}),
          }
        : undefined;

    const userConfigPuller = new UserConfigPuller({
      configUrl: config.userConfigUrl,
      endpointSecret: config.userConfigSecret,
      timeoutMs: config.userConfigTimeoutMs,
      staleTtlMs: config.userConfigStaleMs,
      globalDefaults,
      baseProviderPolicy: config.providerPolicy,
      onError: (kernelId, error) => {
        console.error(`[harness-server] user-config refresh failed for ${kernelId}:`, error);
      },
    });

    let configInvalidator = null;
    if (config.userConfigUrl !== undefined && config.configNotifyChannel !== null) {
      configInvalidator = await startPostgresConfigInvalidator({
        createClient: () => new PgClient({ connectionString: config.databaseUrl }),
        channel: config.configNotifyChannel,
        onInvalidate: (target) => {
          userConfigPuller.invalidate(target, registry);
        },
        onError: (error) => {
          console.error("[harness-server] config LISTEN/NOTIFY error:", error);
        },
      });
    }

    const authenticate = createHttpEndpointAuthenticator({
      authUrl: config.authUrl,
      endpointSecret: config.authEndpointSecret,
      timeoutMs: config.authTimeoutMs,
      forwardHeaders: config.authForwardHeaders,
      staticToken: config.authToken,
    });

    const portable = createPortableHarnessServer({
      registry,
      ownsRegistry: true,
      ...(config.allowedOrigins.length > 0 ? { allowedOrigins: config.allowedOrigins } : {}),
      ...(config.egressAllowlist.length > 0 ? { egressAllowlist: config.egressAllowlist } : {}),
      ...(config.electricUrl !== undefined
        ? {
            electric: {
              url: config.electricUrl,
              schema: config.schema,
              ...(config.electricSecret !== undefined ? { secret: config.electricSecret } : {}),
            },
          }
        : {}),
      authenticate,
      prepareRequest: async ({ principal, kernel }) => {
        await userConfigPuller.ensureApplied(principal, kernel);
      },
    });

    attachOperationalRoutes(portable.server, {
      pool,
      secretsPool,
      config,
      authenticate,
      registry,
      userConfigPuller,
    });

    const address = await portable.listen(config.port, config.host);

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await configInvalidator?.close().catch(() => {});
      await portable[Symbol.asyncDispose]();
      await usageReporter?.close().catch(() => {});
      await secretsBackend.close();
      await db.close();
      if (secretsPool !== pool) {
        await secretsPool.end();
      }
      await pool.end();
    };

    return {
      address,
      server: portable,
      registry,
      catalog,
      db,
      secretsBackend,
      pool,
      secretsPool,
      userConfigPuller,
      close,
    };
  } catch (error) {
    await secretsBackend.close().catch(() => {});
    await db.close().catch(() => {});
    if (secretsPool !== pool) {
      await secretsPool.end().catch(() => {});
    }
    await pool.end().catch(() => {});
    throw error;
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const started = await startHarnessServer();
  console.log(
    `[harness-server] listening on ${started.address.url} (ws: ${started.address.wsUrl}) — /healthz, /rpc/*, /uhp/v1/*, /electric/v1/shape`,
  );

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[harness-server] received ${signal}, draining kernels...`);
    void started
      .close()
      .then(() => process.exit(0))
      .catch((error) => {
        console.error("[harness-server] shutdown error:", error);
        process.exit(1);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}
