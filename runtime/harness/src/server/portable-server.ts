import { randomUUID } from "node:crypto";
import { type IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import { createAdaptorServer, type HttpBindings } from "@hono/node-server";
import { DEFAULT_MAX_BATCH_BYTES } from "@inhuman.tools/chunked-websocket";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { WebSocketServer } from "ws";

import { runWithEgressPolicy, type EgressPolicy } from "#harness/providers/ssrf.js";

import { KernelDaemon } from "./daemon/kernel/KernelDaemon.js";
import { handleElectricShapeProxyRequest, type PortableElectricProxyOptions } from "./electric-shape-proxy.js";
import { type KernelLease, MultiKernelRegistry } from "./multi-kernel-registry.js";
import { handleUhpRequest } from "./rpc/uhp-routes.js";
import type { PlaneHost } from "./transport/plane-host.js";
import { classifyPublicUpgrade, UPGRADE_NOT_FOUND, UPGRADE_ROUTE_FAILED } from "./transport/routes.js";
import { originAllowed } from "./web-app-routes.js";

const MAX_RPC_BODY_BYTES = 24 * 1024 * 1024;
const MAX_ATTACHMENT_UPLOAD_BODY_BYTES = 52 * 1024 * 1024;
const ATTACHMENT_UPLOAD_PATH_RE = /^\/rpc\/runtime\/sessions\/[^/]+\/attachments$/;

export interface PortablePrincipal {
  readonly tenantId: string;
  readonly kernelId: string;
  readonly role: "operator" | "client";
  readonly subjectId?: string;
  /** Optional per-request headers to forward to allowlisted upstream hosts (e.g. capability tokens). */
  readonly upstreamHeaders?: Readonly<Record<string, string>>;
  /** Hostnames or wildcard patterns permitted to receive `upstreamHeaders` (falls back to server `egressAllowlist`). */
  readonly upstreamHeaderHosts?: readonly string[];
}

export type PortableRequestContext = {
  readonly kind: "http" | "upgrade";
  readonly req: IncomingMessage;
  readonly principal: PortablePrincipal;
  readonly kernel: KernelDaemon;
};

export interface PortableHarnessServerOptions {
  readonly registry: MultiKernelRegistry;
  /** Whether `[Symbol.asyncDispose]` also disposes `registry`. Default: `true`. */
  readonly ownsRegistry?: boolean;
  readonly authenticate: (req: IncomingMessage) => Promise<PortablePrincipal | null> | PortablePrincipal | null;
  readonly allowedOrigins?: readonly string[];
  /** Optional host hook run after authentication and kernel acquisition before route dispatch. */
  readonly prepareRequest?: (context: PortableRequestContext) => Promise<void> | void;
  /** Optional internal ElectricSQL `/v1/shape` proxy configuration with automatic tenant and role isolation. */
  readonly electric?: PortableElectricProxyOptions;
  /** Operator-only allowed internal hostnames, wildcards, or CIDRs for server egress (#06). */
  readonly egressAllowlist?: readonly string[];
}

export interface PortableListenAddress {
  readonly port: number;
  readonly host: string;
  readonly url: string;
  readonly wsUrl: string;
}

export interface PortableHarnessServer extends AsyncDisposable {
  readonly server: Server;
  readonly registry: MultiKernelRegistry;
  listen(port?: number, host?: string): Promise<PortableListenAddress>;
  [Symbol.asyncDispose](): Promise<void>;
}

type PortableAuthedBindings = HttpBindings & {
  readonly principal: PortablePrincipal;
  readonly lease: KernelLease;
};

function refuseUpgrade(socket: Duplex, goneRef: { gone: boolean }, status: number, reason: string): void {
  if (goneRef.gone || socket.destroyed) return;
  socket.write(`HTTP/1.1 ${status} ${reason}\r\n\r\n`);
  socket.destroy();
}

function formatHttpHost(address: AddressInfo, requestedHost: string): string {
  if (address.family === "IPv6") {
    return address.address === "::" ? `[${requestedHost}]` : `[${address.address}]`;
  }
  return address.address === "0.0.0.0" ? requestedHost : address.address;
}

/**
 * Composes a portable multi-tenant HTTP + WebSocket server backed by {@link MultiKernelRegistry}.
 *
 * Designed for direct import by external SaaS / self-hosted deployments via `@inhuman.tools/harness/server`
 * without altering local UNIX-socket daemon startup (`HarnessDaemon`).
 */
export function createPortableHarnessServer(options: PortableHarnessServerOptions): PortableHarnessServer {
  const { registry, authenticate } = options;
  const ownsRegistry = options.ownsRegistry ?? true;
  const serverEgressPolicy: EgressPolicy = {
    blockPrivateNetwork: true,
    ...(options.egressAllowlist === undefined ? {} : { allowlist: options.egressAllowlist }),
  };
  const allowedOriginSet =
    options.allowedOrigins === undefined
      ? null
      : new Set(options.allowedOrigins.map((origin) => origin.trim().toLowerCase()).filter((origin) => origin !== ""));
  const wss = new WebSocketServer({ noServer: true, maxPayload: DEFAULT_MAX_BATCH_BYTES });
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let listenPromise: Promise<PortableListenAddress> | null = null;
  let listeningAddress: PortableListenAddress | null = null;

  const isOriginAllowed = (req: IncomingMessage): boolean => {
    if (allowedOriginSet === null) return true;
    return originAllowed(req.headers.origin, allowedOriginSet);
  };

  const authenticateChecked = async (
    req: IncomingMessage,
  ): Promise<
    { readonly ok: true; readonly principal: PortablePrincipal } | { readonly ok: false; readonly status: 401 | 403 }
  > => {
    let principal: PortablePrincipal | null = null;
    try {
      principal = await authenticate(req);
    } catch {
      return { ok: false, status: 401 };
    }
    if (
      principal === null ||
      typeof principal.tenantId !== "string" ||
      principal.tenantId === "" ||
      typeof principal.kernelId !== "string" ||
      principal.kernelId === "" ||
      (principal.role !== "operator" && principal.role !== "client")
    ) {
      return { ok: false, status: 401 };
    }
    if (!registry.bindTenant(principal.kernelId, principal.tenantId)) {
      return { ok: false, status: 403 };
    }
    return { ok: true, principal };
  };

  const authedApp = new Hono<{ Bindings: PortableAuthedBindings }>();

  authedApp.all(
    "/rpc/*",
    bodyLimit({
      maxSize: MAX_ATTACHMENT_UPLOAD_BODY_BYTES,
      onError: (c) => c.json({ error: "request body exceeds limit" }, 413),
    }),
    async (c, next) => {
      if (ATTACHMENT_UPLOAD_PATH_RE.test(c.req.path)) {
        await next();
        return;
      }
      return bodyLimit({
        maxSize: MAX_RPC_BODY_BYTES,
        onError: (ctx) => ctx.json({ error: "request body exceeds limit" }, 413),
      })(c, next);
    },
    async (c) => {
      const { principal, lease } = c.env;
      const response = await lease.kernel.handleRpcRequest(c.req.raw, {
        requestId: randomUUID(),
        contour: "server",
        remote: true,
        principal: {
          tenantId: principal.tenantId,
          kernelId: principal.kernelId,
          role: principal.role,
          ...(principal.subjectId === undefined ? {} : { subjectId: principal.subjectId }),
        },
      });
      return response ?? c.json({ error: "not found" }, 404);
    },
  );

  authedApp.all(
    "/uhp/v1/*",
    bodyLimit({
      maxSize: MAX_RPC_BODY_BYTES,
      onError: (c) => c.json({ error: "request body exceeds limit" }, 413),
    }),
    async (c) => {
      const { principal, lease } = c.env;
      return await handleUhpRequest(lease.kernel, c.req.raw, {
        requestId: randomUUID(),
        contour: "server",
        remote: true,
        principal: {
          tenantId: principal.tenantId,
          kernelId: principal.kernelId,
          role: principal.role,
          ...(principal.subjectId === undefined ? {} : { subjectId: principal.subjectId }),
        },
      });
    },
  );

  authedApp.on(["GET", "HEAD"], "/assets/*", async (c) => {
    return await c.env.lease.kernel.handleAssetRequest(c.req.raw);
  });

  authedApp.notFound((c) => c.json({ error: "not found" }, 404));
  authedApp.onError((err, c) => c.json({ error: err instanceof Error ? err.message : "internal error" }, 500));

  const outerApp = new Hono<{ Bindings: HttpBindings }>();

  outerApp.use("*", async (c, next) => {
    if (disposed) {
      return c.json({ error: "server shutting down" }, 503);
    }
    if (!isOriginAllowed(c.env.incoming)) {
      return c.json({ error: "forbidden origin" }, 403);
    }
    await next();
    return;
  });

  outerApp.get("/healthz", (c) => c.json({ ok: true }, 200));

  outerApp.all("*", async (c) => {
    const req = c.env.incoming;
    const auth = await authenticateChecked(req);
    if (!auth.ok) {
      return c.json({ error: auth.status === 401 ? "unauthorized" : "forbidden kernel tenant" }, auth.status);
    }

    if (options.electric !== undefined && (c.req.path === "/electric/v1/shape" || c.req.path === "/v1/shape")) {
      return await handleElectricShapeProxyRequest(c.req.raw, auth.principal, options.electric);
    }

    const lease = await registry.acquire(auth.principal.kernelId);
    let leaseTransferred = false;
    try {
      if (auth.principal.upstreamHeaders !== undefined && Object.keys(auth.principal.upstreamHeaders).length > 0) {
        lease.kernel.setUpstreamHeaders({
          headers: auth.principal.upstreamHeaders,
          allowHosts: auth.principal.upstreamHeaderHosts ?? options.egressAllowlist,
        });
      }
      let dispatchRequest = c.req.raw;
      if (options.prepareRequest !== undefined) {
        const originalUrl = req.url ?? "/";
        await options.prepareRequest({
          kind: "http",
          req,
          principal: auth.principal,
          kernel: lease.kernel,
        });
        const preparedUrl = req.url ?? "/";
        if (preparedUrl !== originalUrl) {
          const nextUrl = new URL(preparedUrl, new URL(c.req.url).origin).href;
          const init: RequestInit & { duplex?: "half" } = {
            method: c.req.raw.method,
            headers: c.req.raw.headers,
            signal: c.req.raw.signal,
          };
          if (c.req.raw.method !== "GET" && c.req.raw.method !== "HEAD" && c.req.raw.body !== null) {
            init.body = c.req.raw.body;
            init.duplex = "half";
          }
          dispatchRequest = new Request(nextUrl, init);
        }
      }
      const response = await authedApp.fetch(dispatchRequest, { ...c.env, principal: auth.principal, lease });
      if (response.headers.get("content-type")?.toLowerCase().includes("text/event-stream") && response.body != null) {
        const source = response.body;
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let cancelled = false;
        const releaseLease = (): void => {
          lease[Symbol.dispose]();
        };
        const wrappedBody = new ReadableStream<Uint8Array>({
          start() {
            reader = source.getReader();
          },
          async pull(controller) {
            const activeReader = reader;
            if (activeReader === null) {
              releaseLease();
              if (!cancelled) controller.close();
              return;
            }
            try {
              const { done, value } = await activeReader.read();
              if (done) {
                if (reader === activeReader) {
                  reader = null;
                  activeReader.releaseLock();
                }
                releaseLease();
                if (!cancelled) controller.close();
                return;
              }
              if (!cancelled) {
                controller.enqueue(value);
              }
            } catch (error) {
              if (reader === activeReader) {
                reader = null;
                activeReader.releaseLock();
              }
              releaseLease();
              if (!cancelled) controller.error(error);
            }
          },
          async cancel(reason) {
            cancelled = true;
            const activeReader = reader;
            reader = null;
            try {
              if (activeReader !== null) {
                await activeReader.cancel(reason).catch(() => undefined);
                activeReader.releaseLock();
              } else {
                await source.cancel(reason).catch(() => undefined);
              }
            } finally {
              releaseLease();
            }
          },
        });
        const wrappedResponse = new Response(wrappedBody, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
        leaseTransferred = true;
        return wrappedResponse;
      }
      return response;
    } finally {
      if (!leaseTransferred) {
        lease[Symbol.dispose]();
      }
    }
  });

  outerApp.onError((err, c) => c.json({ error: err instanceof Error ? err.message : "internal error" }, 500));

  const server = createAdaptorServer({
    fetch: (incomingReq, env) => runWithEgressPolicy(serverEgressPolicy, () => outerApp.fetch(incomingReq, env)),
    hostname: "portable.invalid",
  });
  if (!(server instanceof Server)) {
    throw new TypeError("Expected HTTP/1.1 Server from createAdaptorServer");
  }

  server.on("upgrade", (req, socket, head) => {
    const goneRef = { gone: false };
    socket.on("error", () => {
      goneRef.gone = true;
    });
    socket.once("close", () => {
      goneRef.gone = true;
    });

    const runUpgrade = async (): Promise<void> => {
      if (disposed) {
        refuseUpgrade(socket, goneRef, 503, "Service Unavailable");
        return;
      }
      if (!isOriginAllowed(req)) {
        refuseUpgrade(socket, goneRef, 403, "Forbidden");
        return;
      }
      const [rawPathname = "/"] = (req.url ?? "/").split("?");
      if (rawPathname !== "/kernel" && rawPathname !== "/project" && rawPathname !== "/session") {
        refuseUpgrade(socket, goneRef, UPGRADE_NOT_FOUND, "not found");
        return;
      }

      const auth = await authenticateChecked(req);
      if (!auth.ok) {
        refuseUpgrade(socket, goneRef, auth.status, auth.status === 401 ? "Unauthorized" : "Forbidden");
        return;
      }
      if (goneRef.gone || socket.destroyed) return;

      const lease = await registry.acquire(auth.principal.kernelId);
      let transferred = false;
      try {
        if (auth.principal.upstreamHeaders !== undefined && Object.keys(auth.principal.upstreamHeaders).length > 0) {
          lease.kernel.setUpstreamHeaders({
            headers: auth.principal.upstreamHeaders,
            allowHosts: auth.principal.upstreamHeaderHosts ?? options.egressAllowlist,
          });
        }
        if (options.prepareRequest !== undefined) {
          await options.prepareRequest({
            kind: "upgrade",
            req,
            principal: auth.principal,
            kernel: lease.kernel,
          });
        }
        if (goneRef.gone || socket.destroyed) return;

        const classified = classifyPublicUpgrade(req.url ?? "/");
        if (classified.action === "refuse") {
          refuseUpgrade(socket, goneRef, classified.status, classified.reason);
          return;
        }

        const isSessionUpgrade = classified.key.kind === "sessions";
        if (auth.principal.role === "client" && !isSessionUpgrade) {
          refuseUpgrade(socket, goneRef, 403, "Forbidden");
          return;
        }

        let host: PlaneHost | null = null;
        const { key } = classified;
        if (key.kind === "kernel") {
          host = lease.kernel;
        } else if (key.kind === "projects") {
          if (!lease.kernel.hasProject(key.id)) {
            refuseUpgrade(socket, goneRef, UPGRADE_NOT_FOUND, "not found");
            return;
          }
          const project = lease.kernel.project(key.id);
          await project.ready;
          host = project;
        } else {
          host = (await lease.kernel.resolveSession(key.id)) ?? null;
        }

        if (host === null) {
          refuseUpgrade(socket, goneRef, UPGRADE_NOT_FOUND, "not found");
          return;
        }
        if (goneRef.gone || socket.destroyed) return;

        transferred = true;
        socket.once("close", () => {
          lease[Symbol.dispose]();
        });
        host.accept(socket, req, head, wss, { remote: true, client: auth.principal.role === "client" });
      } finally {
        if (!transferred) {
          lease[Symbol.dispose]();
        }
      }
    };

    void runWithEgressPolicy(serverEgressPolicy, () =>
      runUpgrade().catch((error) => {
        const reason = error instanceof Error ? error.message : "route failed";
        refuseUpgrade(socket, goneRef, UPGRADE_ROUTE_FAILED, reason);
      }),
    );
  });

  const portable: PortableHarnessServer = {
    server,
    registry,

    async listen(port = 0, host = "127.0.0.1"): Promise<PortableListenAddress> {
      if (disposed) {
        throw new Error("PortableHarnessServer has been disposed");
      }
      if (listeningAddress !== null) return listeningAddress;
      if (listenPromise !== null) return listenPromise;

      listenPromise = new Promise<PortableListenAddress>((resolve, reject) => {
        const onError = (error: Error): void => {
          reject(error);
        };
        server.once("error", onError);
        server.listen(port, host, () => {
          server.off("error", onError);
          const rawAddr = server.address();
          if (rawAddr === null || typeof rawAddr === "string") {
            reject(new Error("PortableHarnessServer failed to bind a TCP port"));
            return;
          }
          const formattedHost = formatHttpHost(rawAddr, host);
          const resolved: PortableListenAddress = {
            port: rawAddr.port,
            host: formattedHost,
            url: `http://${formattedHost}:${rawAddr.port}`,
            wsUrl: `ws://${formattedHost}:${rawAddr.port}`,
          };
          listeningAddress = resolved;
          resolve(resolved);
        });
      });

      return listenPromise;
    },

    async [Symbol.asyncDispose](): Promise<void> {
      if (disposePromise !== null) return disposePromise;
      disposed = true;
      disposePromise = (async () => {
        await new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate();
          wss.close(() => {
            if (!server.listening) {
              resolve();
              return;
            }
            server.close(() => resolve());
            server.closeIdleConnections?.();
          });
        });
        if (ownsRegistry) {
          await registry[Symbol.asyncDispose]();
        }
      })();
      return disposePromise;
    },
  };

  return portable;
}

export {
  AsyncCachedBlobBucket,
  type AsyncCachedBlobBucketOptions,
  MemoryAsyncBlobBucket,
} from "./blobs/async-cached-bucket.js";
export { S3BlobBucket, type S3BlobBucketOptions } from "./blobs/s3-bucket.js";
export {
  type AttachmentEnrichResult,
  type AttachmentEnricher,
  type AttachmentPreviewBinary,
  extractAttachmentPreviewText,
  normalizeAttachmentName,
  type SessionAttachmentHostPort,
  validateAndClassifyAttachment,
} from "./daemon/session/attachment-host.js";
export {
  type CanonicalVisualMime,
  type FitImageInput,
  type FitImageOutput,
  type ImageProcessorPort,
} from "./daemon/session/image-processor.js";
export { defaultSharpImageProcessor, SharpImageProcessor } from "./daemon/session/sharp-image-processor.js";
export {
  type KernelClientPolicy,
  type KernelContour,
  type KernelDaemonOptions,
  KernelDaemon,
  type ManagedAuthorizationOptions,
} from "./daemon/kernel/KernelDaemon.js";
export { DEFAULT_CLIENT_KV_KEYS } from "./daemon/session/SessionDaemon.js";
export { createKernelHttpRpc, type ExtraRpcPlanesFactory, type KernelHttpRpc } from "./rpc/handler.js";
export { handleAssetRequest } from "./rpc/assets.js";
export {
  type DescribeToolCallHook,
  type ToolCallEnrichment,
  type ToolCallEnrichmentInput,
} from "#harness/policy-processor/scope.js";
export { type CompletionPurpose, isPolicyJudgePurpose } from "@inhuman.tools/harness-model";

export { createHttpEndpointAuthenticator, type HttpEndpointAuthenticatorOptions } from "./http-endpoint-auth.js";
export {
  applyUserConfigToKernel,
  DEFAULT_CONFIG_NOTIFY_CHANNEL,
  DEFAULT_USER_CONFIG_STALE_MS,
  declarativeBotSchema,
  managedConnectionSchema,
  parseConfigInvalidationPayload,
  providerPolicySchema,
  startPostgresConfigInvalidator,
  userConfigDefaultsSchema,
  userConfigPayloadSchema,
  UserConfigPuller,
  type ConfigInvalidationTarget,
  type DeclarativeBotConfig,
  type PgNotifyClientLike,
  type UserConfigPayload,
  type UserConfigPullerOptions,
} from "./user-config-pull.js";
export type { KernelProviderPolicy, KernelSystemPromptConfig } from "./daemon/kernel/KernelDaemon.js";
export {
  UsageWebhookReporter,
  type HarnessUsageEvent,
  type UsageWebhookReporterOptions,
} from "./usage-webhook.js";
export {
  currentUpstreamHeaders,
  resolveUpstreamHeadersForUrl,
  runWithUpstreamHeaders,
  type UpstreamHeaderPolicy,
} from "#harness/providers/upstream-headers.js";
export { handleElectricShapeProxyRequest, type PortableElectricProxyOptions } from "./electric-shape-proxy.js";
export {
  HostRuntimePluginCatalog,
  type BundledPluginSpec,
  type HostRuntimePluginCatalogOptions,
} from "./host-plugin-catalog.js";
export {
  type KernelLease,
  type KernelStoreBinding,
  type MultiKernelRegistryOptions,
  MultiKernelRegistry,
} from "./multi-kernel-registry.js";

export {
  type AsyncSecretsStoreBackend,
  EncryptedSecretsVault,
  type EncryptedSecretRecord,
  encodeCanonicalAad,
  type EncryptedSecretsVaultOptions,
  PostgresSecretsBackend,
  SecretsAuthError,
  MemorySecretsBackend,
  type SecretsKeyRing,
} from "./secrets-encrypted.js";

export {
  BLOB_KEY_PREFIX,
  blobKeyOf,
  sha256OfBlobKey,
  type BlobBucket,
  type BlobBucketSync,
  type BlobListOptions,
  type BlobListPage,
  type BlobStat,
} from "./blobs/bucket.js";
export { DriverRegistry, isDriverRegistry, openDriverRegistry } from "../connections/registry.js";
export { PRODUCT_PROVIDERS, providersForContour, SERVER_PROVIDERS } from "./composition.js";
export { MemorySecretsVault, type SecretsVaultPort } from "./secrets.js";
export { type OpenAiTool } from "../providers/openai-compat/arg-aliases.js";
export {
  completionCatalogOf,
  liveToolDescriptionOf,
  type CompletionFace,
  type LiveToolDescription,
} from "../providers/openai-compat/completion-face.js";
export {
  chatContentText,
  toolsFor,
  viewWire,
  type ChatImagePart,
  type ChatMessage,
} from "../providers/openai-compat/actor.js";

export * from "../auxiliary-models/index.js";
export {
  createGitFreshnessProbe,
  createHarnessPluginStorageCapability,
  HARNESS_PLUGIN_STORAGE_CAPABILITY_NAME,
  harnessPluginStorageCapability,
  InMemoryHarnessPluginStorage,
  memoryDataDir,
  resolveMemoryDataDir,
  workspaceId as memoryWorkspaceId,
  type HarnessPluginStoragePort,
  type MemoryNoteRow,
  type MemorySearchCard,
  type MemoryStoreStatus,
  type MemoryTocEntry,
} from "@inhuman.tools/env-capability-harness-plugin-storage";

export {
  bootstrapHarnessPostgres,
  type BootstrapHarnessPostgresOptions,
  PostgresBlobBucket,
  type PostgresBlobBucketOptions,
  PostgresHarnessPluginStorage,
  type PostgresHarnessPluginStorageOptions,
} from "@inhuman.tools/scope-plane/postgres";
export { openPgliteDriver } from "@inhuman.tools/scope-plane/pglite";

export {
  type HarnessKvStore,
  MemoryKvStore,
  UpdateLaneHub,
  CommitDiffShapeSource,
  type ShapeSource,
} from "@inhuman.tools/scope-plane";
