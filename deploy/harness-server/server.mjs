import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  AsyncCachedBlobBucket,
  CommitDiffShapeSource,
  createPortableHarnessServer,
  EncryptedSecretsVault,
  HostRuntimePluginCatalog,
  MultiKernelRegistry,
  S3BlobBucket,
  sha256OfBlobKey,
} from "@inhuman.tools/harness/server";
import { CONTAINER_RUNTIME_PLUGIN_NAME, createContainerRuntimePlugin } from "@inhuman.tools/plugin-container-runtime";
import { pgPoolDriver, PostgresKvStore, PostgresSecretsBackend } from "@inhuman.tools/scope-plane-postgres";
import { Pool } from "pg";

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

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

function safeEqualString(candidate, expected) {
  if (typeof candidate !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function readHeader(req, ...names) {
  for (const name of names) {
    const value = req.headers[name];
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }
  return undefined;
}

function extractBearerToken(req) {
  const authHeader = readHeader(req, "authorization");
  if (authHeader !== undefined) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (match?.[1]) return match[1].trim();
  }
  return readHeader(req, "x-harness-token");
}

function sanitizeTenantDir(tenantId) {
  return tenantId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128) || "default";
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Minimal content-addressed local volume blob bucket (`/data/blobs/<tenant>/sha256/<aa>/<sha256>`).
 * Used automatically when S3/R2/RustFS environment variables are not configured.
 */
class LocalVolumeBlobBucket {
  #base;
  #ensuredDirs = new Set();

  constructor(rootDir) {
    this.#base = rootDir;
  }

  #objectPath(sha256) {
    return join(this.#base, "sha256", sha256.slice(0, 2), sha256);
  }

  #tmpPath() {
    return join(this.#base, "tmp", randomUUID());
  }

  #ensureDirSync(dir) {
    if (this.#ensuredDirs.has(dir)) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.#ensuredDirs.add(dir);
  }

  putSync(bytes, mime) {
    const sha256 = sha256Hex(bytes);
    const target = this.#objectPath(sha256);
    try {
      const info = statSync(target);
      if (info.isFile() && info.size === bytes.byteLength) {
        return { sha256, bytes: bytes.byteLength, mime };
      }
    } catch {
      // Write below.
    }
    const tmp = this.#tmpPath();
    this.#ensureDirSync(dirname(tmp));
    this.#ensureDirSync(dirname(target));
    writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, target);
    return { sha256, bytes: bytes.byteLength, mime };
  }

  getSync(key) {
    const sha256 = sha256OfBlobKey(key);
    if (sha256 === null) return null;
    try {
      const bytes = readFileSync(this.#objectPath(sha256));
      return sha256Hex(bytes) === sha256 ? bytes : null;
    } catch {
      return null;
    }
  }

  headSync(key) {
    const sha256 = sha256OfBlobKey(key);
    if (sha256 === null) return null;
    try {
      const info = statSync(this.#objectPath(sha256));
      return info.isFile() ? { bytes: info.size, mime: null } : null;
    } catch {
      return null;
    }
  }

  async put(bytes, mime) {
    const sha256 = sha256Hex(bytes);
    const target = this.#objectPath(sha256);
    try {
      const info = await stat(target);
      if (info.isFile() && info.size === bytes.byteLength) {
        return { sha256, bytes: bytes.byteLength, mime };
      }
    } catch {
      // Write below.
    }
    const tmp = this.#tmpPath();
    await mkdir(dirname(tmp), { recursive: true, mode: 0o700 });
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(tmp, bytes, { mode: 0o600 });
    await rename(tmp, target);
    return { sha256, bytes: bytes.byteLength, mime };
  }

  async get(key) {
    const sha256 = sha256OfBlobKey(key);
    if (sha256 === null) return null;
    try {
      const bytes = await readFile(this.#objectPath(sha256));
      return sha256Hex(bytes) === sha256 ? bytes : null;
    } catch {
      return null;
    }
  }

  async head(key) {
    const sha256 = sha256OfBlobKey(key);
    if (sha256 === null) return null;
    try {
      const info = await stat(this.#objectPath(sha256));
      return info.isFile() ? { bytes: info.size, mime: null } : null;
    } catch {
      return null;
    }
  }

  async delete(key) {
    const sha256 = sha256OfBlobKey(key);
    if (sha256 === null) return;
    await rm(this.#objectPath(sha256), { force: true });
  }

  async list() {
    return { keys: [], next: null };
  }
}

export function loadConfig(env = process.env) {
  const databaseUrl = readEnv(env, "HARNESS_DATABASE_URL");
  if (databaseUrl === undefined) {
    throw new Error("Missing required environment variable: HARNESS_DATABASE_URL");
  }

  const secretsMasterKey = readEnv(env, "HARNESS_SECRETS_MASTER_KEY");
  if (secretsMasterKey === undefined || !HEX_64_RE.test(secretsMasterKey)) {
    throw new Error(
      "Missing or invalid HARNESS_SECRETS_MASTER_KEY: must be a 64-character hex-encoded 32-byte AES-256-GCM key",
    );
  }

  const s3Endpoint = readEnv(env, "HARNESS_S3_ENDPOINT");
  const s3Bucket = readEnv(env, "HARNESS_S3_BUCKET");
  const s3AccessKeyId = readEnv(env, "HARNESS_S3_ACCESS_KEY_ID");
  const s3SecretAccessKey = readEnv(env, "HARNESS_S3_SECRET_ACCESS_KEY");
  const s3Parts = [s3Endpoint, s3Bucket, s3AccessKeyId, s3SecretAccessKey];
  const anyS3 = s3Parts.some((value) => value !== undefined);
  const allS3 = s3Parts.every((value) => value !== undefined);
  if (anyS3 && !allS3) {
    throw new Error(
      "Incomplete S3 configuration: set all of HARNESS_S3_ENDPOINT, HARNESS_S3_BUCKET, HARNESS_S3_ACCESS_KEY_ID, and HARNESS_S3_SECRET_ACCESS_KEY (or omit all to use local volume blobs)",
    );
  }

  const autoMigrateRaw = readEnv(env, "HARNESS_AUTO_MIGRATE") ?? "1";
  const autoMigrate = autoMigrateRaw !== "0" && autoMigrateRaw.toLowerCase() !== "false";

  const runnerUrl = readEnv(env, "HARNESS_RUNNER_URL");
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

  const egressAllowlist = splitCsv(readEnv(env, "HARNESS_EGRESS_ALLOWLIST"));
  if (runtime === "container" && runnerUrl !== undefined) {
    try {
      const host = new URL(runnerUrl).hostname;
      if (host && !egressAllowlist.includes(host)) {
        egressAllowlist.push(host);
      }
    } catch {
      throw new Error(`Invalid HARNESS_RUNNER_URL: ${runnerUrl}`);
    }
  }

  return {
    host: readEnv(env, "HOST") ?? "0.0.0.0",
    port: readIntEnv(env, "PORT", 8798, { min: 0, max: 65535 }),
    databaseUrl,
    secretsDatabaseUrl: readEnv(env, "HARNESS_SECRETS_DATABASE_URL") ?? databaseUrl,
    schema: readEnv(env, "HARNESS_SCHEMA") ?? "harness",
    secretsSchema: readEnv(env, "HARNESS_SECRETS_SCHEMA") ?? "vault",
    secretsActiveKid: readEnv(env, "HARNESS_SECRETS_ACTIVE_KID") ?? "k1",
    secretsMasterKey,
    autoMigrate,
    authToken: readEnv(env, "HARNESS_AUTH_TOKEN"),
    idleEvictMs: readIntEnv(env, "HARNESS_IDLE_EVICT_MS", 600_000, { min: 0 }),
    poolMax: readIntEnv(env, "HARNESS_PG_POOL_MAX", 16, { min: 1, max: 200 }),
    allowedOrigins: splitCsv(readEnv(env, "HARNESS_ALLOWED_ORIGINS")),
    egressAllowlist,
    blobsDir: readEnv(env, "HARNESS_BLOBS_DIR") ?? "/data/blobs",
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
            token: readEnv(env, "HARNESS_RUNNER_TOKEN"),
            timeoutMs: readIntEnv(env, "HARNESS_RUNNER_TIMEOUT_MS", 30_000, { min: 1000, max: 300_000 }),
          }
        : null,
  };
}

function attachPostgresHealthcheck(httpServer, pool, runtime) {
  const existingListeners = httpServer.listeners("request");
  httpServer.removeAllListeners("request");

  httpServer.on("request", (req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && pathname === "/healthz") {
      void pool
        .query("SELECT 1")
        .then(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, db: "ok", runtime, runner: runtime === "container" }));
        })
        .catch(() => {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, db: "error", runtime, runner: runtime === "container" }));
        });
      return;
    }

    for (const listener of existingListeners) {
      listener.call(httpServer, req, res);
    }
  });
}

export async function startHarnessServer(config = loadConfig()) {
  if (config.authToken === undefined) {
    console.warn(
      "[harness-server] WARNING: HARNESS_AUTH_TOKEN is unset; all authenticated routes will fail closed with 401.",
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

  const db = new PostgresKvStore(pgPoolDriver(pool), { schema: config.schema });
  const secretsBackend = new PostgresSecretsBackend(pgPoolDriver(secretsPool), {
    schema: config.secretsSchema,
  });

  try {
    // Verify Postgres connectivity up front so misconfigured DATABASE_URL fails fast.
    await pool.query("SELECT 1");

    if (config.autoMigrate) {
      await db.bootstrap();
      await secretsBackend.bootstrap();
    }

    const keyRing = {
      activeKid: config.secretsActiveKid,
      keys: {
        [config.secretsActiveKid]: Buffer.from(config.secretsMasterKey, "hex"),
      },
    };

    const runtimePlugins = {};
    if (config.runtime === "container" && config.runner !== null) {
      runtimePlugins[CONTAINER_RUNTIME_PLUGIN_NAME] = createContainerRuntimePlugin({
        runnerUrl: config.runner.url,
        token: config.runner.token,
        timeoutMs: config.runner.timeoutMs,
      });
    }

    const catalog = await new HostRuntimePluginCatalog({
      includeSeedPackages: true,
      runtimePlugins,
    }).warm();

    const laneHub = new CommitDiffShapeSource(db);
    const tenantByKernel = new Map();

    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      laneHub,
      ownsLaneHub: true,
      idleEvictMs: config.idleEvictMs,
      ...(config.egressAllowlist.length > 0 ? { egressAllowlist: config.egressAllowlist } : {}),
      ...catalog.kernelOptions(),
      createSecretsVault(kernelId) {
        const tenantId = tenantByKernel.get(kernelId) ?? kernelId.split(":", 2)[0] ?? "default";
        return new EncryptedSecretsVault({
          backend: secretsBackend,
          keyRing,
          tenantId,
          kernelId,
          ownsBackend: false,
        });
      },
      createBlobBucket(kernelId) {
        const tenantId = tenantByKernel.get(kernelId) ?? kernelId.split(":", 2)[0] ?? "default";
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
        return new LocalVolumeBlobBucket(join(config.blobsDir, sanitizeTenantDir(tenantId)));
      },
    });

    const portable = createPortableHarnessServer({
      registry,
      ownsRegistry: true,
      ...(config.allowedOrigins.length > 0 ? { allowedOrigins: config.allowedOrigins } : {}),
      ...(config.egressAllowlist.length > 0 ? { egressAllowlist: config.egressAllowlist } : {}),
      authenticate(req) {
        if (config.authToken === undefined) return null;
        const presented = extractBearerToken(req);
        if (!safeEqualString(presented, config.authToken)) return null;

        const tenantId = readHeader(req, "x-verified-tenant-id", "x-harness-tenant-id") ?? "default";
        const subjectId = readHeader(req, "x-verified-user-id", "x-harness-user-id") ?? "operator";
        const rawRole = readHeader(req, "x-verified-role", "x-harness-role") ?? "operator";
        if (rawRole !== "operator" && rawRole !== "client") return null;

        const kernelId =
          readHeader(req, "x-verified-kernel-id", "x-harness-kernel-id") ?? `${tenantId}:${subjectId}`;
        tenantByKernel.set(kernelId, tenantId);
        return {
          tenantId,
          kernelId,
          role: rawRole,
          subjectId,
        };
      },
    });

    attachPostgresHealthcheck(portable.server, pool, config.runtime);

    const address = await portable.listen(config.port, config.host);

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await portable[Symbol.asyncDispose]();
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
      db,
      secretsBackend,
      pool,
      secretsPool,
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
    `[harness-server] listening on ${started.address.url} (ws: ${started.address.wsUrl}) — /healthz, /rpc/*, /uhp/v1/*`,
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
