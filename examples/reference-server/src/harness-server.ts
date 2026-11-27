import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { pathToFileURL } from "node:url";

import {
  AsyncCachedBlobBucket,
  CommitDiffShapeSource,
  createPortableHarnessServer,
  EncryptedSecretsVault,
  HostRuntimePluginCatalog,
  MultiKernelRegistry,
  type PortableHarnessServer,
  type PortableListenAddress,
  type PortablePrincipal,
  S3BlobBucket,
  type SecretsKeyRing,
} from "@inhuman.tools/harness/server";
import { pgPoolDriver, PostgresKvStore, PostgresSecretsBackend } from "@inhuman.tools/scope-plane-postgres";
import { Pool } from "pg";

import { type HarnessConfig, loadHarnessConfig } from "./config.js";
import { virtualDocsPlugin } from "./plugins/virtual-docs.js";

function safeEqualHeader(candidate: string | string[] | undefined, expected: string): boolean {
  if (typeof candidate !== "string") return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function readSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export interface StartedHarnessServer {
  readonly address: PortableListenAddress;
  readonly server: PortableHarnessServer;
  readonly registry: MultiKernelRegistry;
  readonly db: PostgresKvStore;
  readonly secretsBackend: PostgresSecretsBackend;
  readonly pool: Pool;
  readonly secretsPool: Pool;
  close(): Promise<void>;
}

export async function startHarnessServer(config: HarnessConfig = loadHarnessConfig()): Promise<StartedHarnessServer> {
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
  const secretsBackend = new PostgresSecretsBackend(pgPoolDriver(secretsPool), { schema: config.secretsSchema });

  try {
    await db.bootstrap();
    await secretsBackend.bootstrap();

    const keyRing: SecretsKeyRing = {
      activeKid: config.secretsActiveKid,
      keys: {
        [config.secretsActiveKid]: Buffer.from(config.secretsKeyHex, "hex"),
      },
    };

    const catalog = await new HostRuntimePluginCatalog({
      includeSeedPackages: true,
      runtimePlugins: {
        "virtual-docs": virtualDocsPlugin,
      },
    }).warm();

    const laneHub = new CommitDiffShapeSource(db);
    const tenantByKernel = new Map<string, string>();
    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      laneHub,
      ownsLaneHub: true,
      idleEvictMs: config.idleEvictMs,
      ...(config.egressAllowlist.length > 0 ? { egressAllowlist: config.egressAllowlist } : {}),
      ...catalog.kernelOptions(),
      createSecretsVault(kernelId) {
        const tenantId = tenantByKernel.get(kernelId) ?? kernelId.split(":", 2)[0] ?? kernelId;
        return new EncryptedSecretsVault({
          backend: secretsBackend,
          keyRing,
          tenantId,
          kernelId,
          ownsBackend: false,
        });
      },
      createBlobBucket(kernelId) {
        const tenantId = tenantByKernel.get(kernelId) ?? kernelId.split(":", 2)[0] ?? kernelId;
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
      },
    });

    const server = createPortableHarnessServer({
      registry,
      ownsRegistry: true,
      ...(config.allowedOrigins.length > 0 ? { allowedOrigins: config.allowedOrigins } : {}),
      ...(config.egressAllowlist.length > 0 ? { egressAllowlist: config.egressAllowlist } : {}),
      authenticate(req): PortablePrincipal | null {
        if (!safeEqualHeader(req.headers["x-agent-gateway-secret"], config.gatewaySecret)) {
          return null;
        }
        const tenantId = readSingleHeader(req, "x-verified-tenant-id");
        const userId = readSingleHeader(req, "x-verified-user-id");
        const role = readSingleHeader(req, "x-verified-role");
        if (tenantId === undefined || userId === undefined || (role !== "operator" && role !== "client")) {
          return null;
        }
        const explicitKernelId = readSingleHeader(req, "x-verified-kernel-id");
        const kernelId = explicitKernelId ?? `${tenantId}:${userId}`;
        tenantByKernel.set(kernelId, tenantId);
        return {
          tenantId,
          kernelId,
          role,
          subjectId: userId,
        };
      },
    });

    const address = await server.listen(config.port, config.host);

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await server[Symbol.asyncDispose]();
      await secretsBackend.close();
      await db.close();
      if (secretsPool !== pool) {
        await secretsPool.end();
      }
      await pool.end();
    };

    return {
      address,
      server,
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
  console.log(`[harness-server] listening on ${started.address.url} (ws: ${started.address.wsUrl})`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[harness-server] received ${signal}, draining kernels...`);
    void started
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error("[harness-server] shutdown error:", error);
        process.exit(1);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}
