# Portable Multi-Tenant Server Installation Guide

This guide describes how to deploy `@inhuman.tools/harness/server` as a **stateless, horizontally scalable** multi-tenant agent backend backed by **PostgreSQL**, **ElectricSQL**, **Hono**, **Caddy**, and **S3-compatible object storage**.

> [!TIP]
> A runnable drop-in template matching this guide lives in [`examples/reference-server/`](../examples/reference-server/README.md) — complete with a single auth integration boundary (`src/auth.ts`), full Hono HTTP + WebSocket `upgrade` + ElectricSQL `/v1/shape` gateway (`src/gateway.ts`), stateless `harness-server` (`src/harness-server.ts`), Docker Compose (`postgres` + `electric` + `s3`), Caddyfile, Dockerfile, and E2E suite (`pnpm test:reference-server` from the repo root).

---

## 1. Architecture Overview (`"server"` vs `"local"` Contour)

`@inhuman.tools/harness` runs in two symmetric contours sharing the same session runtime, turn loop, LiveShape state plane, and HTTP oRPC v2 contract:

| Capability | `"local"` contour (`HarnessDaemon`) | `"server"` contour (`createPortableHarnessServer` / `MultiKernelRegistry`) |
| --- | --- | --- |
| Primary transport | UNIX domain socket + loopback HTTP/WS | Portable HTTP oRPC v2 (`/rpc/*`) + WebSocket LiveShape/Presence |
| Kernel multiplicity | Single host kernel (`kernelId: "local"`) | Pooled in-memory kernels keyed by `kernelId`. While loaded in memory, one `kernelId` binds to one `tenantId` (the binding clears on eviction or registry disposal); one tenant may own many kernels |
| Persistence backend | `@inhuman.tools/scope-plane-sqlite` (`better-sqlite3` when available, else `node:sqlite`) | `@inhuman.tools/scope-plane-postgres` (`pgPoolDriver` + PostgreSQL) |
| Reactive read plane | `CommitDiffShapeSource` (commit diffs over WebSocket) | `CommitDiffShapeSource` (active turn WS) + `@inhuman.tools/scope-plane-electric` (HTTP shapes via ElectricSQL) |
| Filesystem watcher (`KernelReflector`) | Watches local user directory & `.scm` files | **Disabled**; Scheme policy and compaction resources live in `scm_resources` DB rows |
| Local `FS` / `shell` plugins | Enabled by default | **Hard-blocked** (`SERVER_DISALLOWED_PLUGINS`: `@inhuman.tools/plugin-machine-runtime`, `@inhuman.tools/plugin-local-env`, `toolkit`, `shell`); `local.plugins.install` is absent on `"server"` |
| Host plugins | Loaded per workspace/install | Warmed once in `HostRuntimePluginCatalog`. `warm()` reads seed manifests from disk at process start and then reuses the cache; later kernel boots do not re-read those files |
| Lifecycle & eviction | Resident daemon process | `KernelLease` ref-counting. `idleEvictMs` defaults to `0` (timer off). A positive value evicts only after the last lease drops and the kernel has no live session roots |

---

## 2. Driver-Agnostic Storage & Reactive Stream Contracts

All storage and replication layers are split behind two driver-agnostic contracts exported by `@inhuman.tools/scope-plane`:

1. **Ordered KV + Atomic Batch Contract (`HarnessKvStore`)**
   - Models the **13 harness spaces** (+ 2 SQL views) as an ordered key-value store with atomic cross-table `batch()`, prefix/range scans (`scan()`, `count()`), and `sessions` delete cascading across all 6 child tables (`SESSION_CASCADE_TABLES`: `pending_approvals`, `grants`, `session_turns`, `session_nodes`, `session_effects`, `session_blobs`).
   - Mutating operations return a `CommitDiff` describing exact per-table upserts and deletes, decoupling runtime state from SQLite or PostgreSQL specifics.
   - Implementations:
     - **Server (stateless)**: `PostgresKvStore` in `@inhuman.tools/scope-plane-postgres`
     - **Local CLI**: `SqliteKvStore` in `@inhuman.tools/scope-plane-sqlite` (uses optional `better-sqlite3` when installed, falling back to Node's built-in `node:sqlite` `DatabaseSync` with zero native addons required)
     - **Unit & gateway tests**: `MemoryKvStore` in `@inhuman.tools/scope-plane`
   - Any custom adapter can be verified with `runHarnessKvComplianceSuite` from `@inhuman.tools/scope-plane/testing`.

2. **Reactive Stream Contract (`ShapeSource` & `LiveShape`)**
   - `ShapeSource` abstracts resumable offset-ordered lane subscriptions across all **11 lanes** (`kernel_meta`, `projects`, `connections`, `scope_nodes`, `session_nodes`, `active_sessions`, `recent_sessions`, `child_sessions`, `pending_approvals`, `grants`, `scm_resources`) and cold snapshots (`evaluateLane()`).
   - **Active turns over WebSocket**: `CommitDiffShapeSource` turns `HarnessKvStore` commit diffs into filtered `LiveShape` delta frames (`shape/delta`).
   - **Durable UI lists & cold catch-up**: `@inhuman.tools/scope-plane-electric` provides `ElectricShapeSource`, `compileElectricLaneQuery`, and `subscribeElectricLiveShape` backed by PostgreSQL logical replication and ElectricSQL `/v1/shape` HTTP streams.

---

## 3. Three-Database Isolation Model

Production deployments separate product transactional data, high-frequency agent state, and provider credentials:

1. **Product Database (PostgreSQL)**
   - Owned by your host application (`Hono` gateway + domain services).
   - Stores users, tenants/workspaces, roles/memberships, domain records, and external session identifiers.
   - Stores **no** agent prompt history, runtime KV state, or encrypted model credentials.

2. **Dedicated Agent State Schema (`harness.*` in shared or per-tenant PostgreSQL)**
   - Provision the agent schema inside a shared database or **per-tenant / BYO-PostgreSQL databases** via `MultiKernelRegistry({ resolveStore })`, either by running versioned Drizzle migrations via `await db.bootstrap()` (backed by `@inhuman.tools/harness-contract/migrations`) or applying `HARNESS_POSTGRES_DDL` exported from `@inhuman.tools/harness-contract/schema`.
   - Storing `harness.*` inside each tenant's own data database lets reactive list shapes share the tenant's PostgreSQL replication stream (no second ElectricSQL instance) and ensures enterprise BYO-PostgreSQL tenants retain conversation history on their own database server.
   - Canonical **13 `kernel_id`-partitioned tables** (+ 2 SQL views: `active_sessions_view`, `project_summary_view`):
     `kernel_state`, `projects`, `connections`, `scope_nodes`, `sessions`, `pending_approvals`, `grants`, `session_turns`, `session_nodes`, `session_effects`, `session_blobs`, `scm_resources`, and `plugin_state_logs`.
   - `HARNESS_POSTGRES_DDL` sets `REPLICA IDENTITY FULL` on **all 13 canonical tables** (`ALL_PG_TABLES`), so ElectricSQL streams carry full row images across single-table `WHERE` predicates and deletes.
   - Zero local SQLite files or ephemeral disk state are required on agent pods: any pod can evict a kernel or restart cold and rehydrate transparently from PostgreSQL.

3. **Dedicated Secrets Storage (`<schema>.harness_connection_secrets` in PostgreSQL)**
   - Separate storage schema holding AES-256-GCM encrypted provider API keys and integration tokens, isolated from agent `sessions` / `session_nodes` / `LiveShape` streams.
   - `PostgresSecretsBackend` (`@inhuman.tools/scope-plane-postgres`) implements `AsyncSecretsStoreBackend` over table `"<schema>"."harness_connection_secrets"`:
     - Primary key: `(tenant_id, kernel_id, connection_id)`
     - Envelope columns: `kid TEXT`, `iv BYTEA`, `auth_tag BYTEA`, `ciphertext BYTEA`, `updated_at_ms BIGINT`
   - `EncryptedSecretsVault` binds canonical Additional Authenticated Data (`encodeCanonicalAad(tenantId, kernelId, connectionId)`) to prevent cross-tenant or cross-connection ciphertext transplant attacks, supports key rotation via `SecretsKeyRing`, and stays safe under synchronous runtime access:
     - `KernelDaemon` automatically calls `await secrets.warm()` during kernel acquisition/boot so in-turn `readConnectionSecrets()` calls remain synchronous.
     - Writes enqueue ordered async write-through persistence. `await secrets.flush()` waits for that queue.
     - `MultiKernelRegistry[Symbol.asyncDispose]()` calls `kernel[Symbol.asyncDispose]()` for every loaded kernel, which flushes dirty KV rows, `secrets.flush()`, and `blobs.flush()`, then async-disposes owned vaults and blob buckets—all raced against `shutdownDeadlineMs` (`SHUTDOWN_DEADLINE_MS = 5_000` by default). Only if that deadline expires does it fall back to synchronous `[Symbol.dispose]()`.
     - Key rotation re-wraps persisted records cleanly via `await vault.rewrapAllAsync()` (which also flushes after rewriting).

---

## 4. Packages & Runtime Prerequisites

- **Node.js**: `>= 22.13.0` (`node:sqlite`, native `AsyncDisposable` / `Symbol.asyncDispose`, and `node:crypto`). Server deployments using `@inhuman.tools/harness/server` + `@inhuman.tools/scope-plane-postgres` do not require SQLite at runtime (though `@inhuman.tools/harness` currently includes `@inhuman.tools/plugin-offload-tingle` and `sharp` in its package dependencies).

### Server service dependencies

- `@inhuman.tools/harness` (`@inhuman.tools/harness/server` exports `createPortableHarnessServer`, `MultiKernelRegistry`, `KernelDaemon`, `HostRuntimePluginCatalog`, `EncryptedSecretsVault`, `MemorySecretsBackend`, `MemorySecretsVault`, `SqliteSecretsBackend`, `SecretsAuthError`, `encodeCanonicalAad`, `S3BlobBucket`, `AsyncCachedBlobBucket`, `MemoryAsyncBlobBucket`, `BLOB_KEY_PREFIX`, `blobKeyOf`, `sha256OfBlobKey`, `SharpImageProcessor`, `defaultSharpImageProcessor`, `CommitDiffShapeSource`, `UpdateLaneHub`, `MemoryKvStore`, `DriverRegistry`, `isDriverRegistry`, `openDriverRegistry`, `SERVER_PROVIDERS`, `PRODUCT_PROVIDERS`, `providersForContour`, `isPolicyJudgePurpose`, `viewWire`, `toolsFor`, `chatContentText`, `completionCatalogOf`, `liveToolDescriptionOf`, `DEFAULT_CLIENT_KV_KEYS`, `createKernelHttpRpc`, `handleAssetRequest`). PostgreSQL adapters (`pgPoolDriver`, `PostgresKvStore`, `PostgresSecretsBackend`) live in `@inhuman.tools/scope-plane-postgres`, and `pg` is not a runtime dependency of `@inhuman.tools/harness`.
- `@inhuman.tools/scope-plane` (`HarnessKvStore`, `ShapeSource`, `CommitDiffShapeSource`, `LiveShape`, `MemoryKvStore`)
- `@inhuman.tools/scope-plane-postgres` (`pgPoolDriver`, `PostgresKvStore`, `PostgresSecretsBackend`)
- `@inhuman.tools/scope-plane-electric` (when reading shapes directly from ElectricSQL in backend/worker processes)
- `@inhuman.tools/harness-contract` (`HARNESS_POSTGRES_DDL`, `bootstrapHarnessPostgresSql`, `HARNESS_PG_MIGRATIONS_DIR`)
- `@inhuman.tools/harness-model` (`SessionDocument`)
- `@inhuman.tools/model` (`DocumentContainer`)
- `@inhuman.tools/plugin-sdk` (`InhumanPlugin`, `defineTool`, `WorkspaceEnvPort`)
- `pg` (`>= 8`)

### Browser client dependencies

- `@inhuman.tools/harness-client` (`createHarnessClient` — typed HTTP oRPC v2 client for `runtime.*`, `control.*`, and `flow.*`)
- `@inhuman.tools/harness-peer` (`RoomConnection`, `SessionDocument`, `bindRoomAwareness`, `createDoc`, `destroyRoomConnection`, `publishKernelSeat`, `waitForSync` — pure LiveShape/presence WebSocket dial)
- `@inhuman.tools/harness-contract`
- `@inhuman.tools/harness-model`
- `@inhuman.tools/scope-plane` & `@electric-sql/client` (with `@inhuman.tools/scope-plane-electric`'s `subscribeElectricLiveShape` if subscribing to Electric `/v1/shape` directly)

> [!NOTE]
> Keep the `@inhuman.tools/harness/server` service decoupled from heavy frontend bundles and unrelated domain schemas. Authenticate requests at the Hono edge gateway against PostgreSQL, forward signed verified headers (including `x-verified-role`), and leave tenant business logic in external plugins or gateway services.

---

## 5. Curating Host Plugins & Virtual Workspaces

In the `"server"` contour, tenant users cannot execute arbitrary local disk code or call `local.plugins.install` (`@inhuman.tools/rpc-local` is not mounted on `"server"`, and `SERVER_DISALLOWED_PLUGINS` are hard-blocked). Register curated plugins once at startup via `HostRuntimePluginCatalog`:

1. **Seed packages**: seed packages are included unless `includeSeedPackages: false`. `await catalog.warm()` reads their manifests, commands, and bot graphs once into memory. Later kernel boots reuse that cache. A malformed optional package is skipped, not failed.
2. **Custom server `InhumanPlugin` extensions**: implement domain capabilities (virtual document collections, cloud storage, SQL query tools, remote APIs, or VM bridges) via `@inhuman.tools/plugin-sdk`.
3. **Virtual workspaces via `WorkspaceEnvPort`**: return `{ workspaceEnv }` from `activateProject(ctx, config)` so path resolution and write-admission policy validate against a logical root without probing the container filesystem.

```ts
import { defineTool, InhumanPlugin, type WorkspaceEnvPort } from "@inhuman.tools/plugin-sdk";
import { z } from "zod";

const virtualDocsConfig = z.object({
  tenantId: z.string().min(1),
  workspaceId: z.string().min(1),
});

function createVirtualEnv(logicalRoot: string): WorkspaceEnvPort {
  return {
    logicalRoot,
    resolveCanonicalPathSync(rawPath) {
      const normalized = rawPath.replace(/^\/+/, "");
      if (normalized.includes("..")) return null;
      return `${logicalRoot}/${normalized}`;
    },
    probeWriteTarget(rawPath) {
      const canonicalPath = rawPath.includes("..") ? undefined : rawPath;
      return { exists: false, isDirectory: false, canonicalPath };
    },
  };
}

export const virtualDocsPlugin = new InhumanPlugin({
  projectConfigSchema: virtualDocsConfig,
  activateProject(ctx, cfg) {
    return {
      workspaceEnv: createVirtualEnv(ctx.workspacePath),
      tools: [
        defineTool({
          name: "doc_read",
          description: "Read a document from the tenant's virtual workspace.",
          class: "read",
          representation: "tool",
          // Pitfall: avoid naming an argument `file`; OpenAI-compatible normalization aliases `file` -> `path`.
          input: z.object({ path: z.string().min(1) }),
          output: z.object({ content: z.string(), revision: z.number() }),
          async run({ path }) {
            return await loadDocumentFromStore(cfg.tenantId, cfg.workspaceId, path);
          },
        }),
      ],
    };
  },
});
```

---

## 6. Bootstrapping Stateless `createPortableHarnessServer` over PostgreSQL

The entry point below mounts a stateless HTTP oRPC v2 + WebSocket server backed by `pg.Pool`, `PostgresKvStore`, `PostgresSecretsBackend`, `CommitDiffShapeSource`, `MultiKernelRegistry`, warmed plugins, and bounded S3 blob caching via the built-in `S3BlobBucket`:

```ts
import { timingSafeEqual } from "node:crypto";
import {
  AsyncCachedBlobBucket,
  createPortableHarnessServer,
  EncryptedSecretsVault,
  HostRuntimePluginCatalog,
  MultiKernelRegistry,
  S3BlobBucket,
  type SecretsKeyRing,
} from "@inhuman.tools/harness/server";
import { pgPoolDriver, PostgresKvStore, PostgresSecretsBackend } from "@inhuman.tools/scope-plane-postgres";
import { Pool } from "pg";

function safeEqualHeader(candidate: string | string[] | undefined, expected: string): boolean {
  if (typeof candidate !== "string") return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

// 1. Shared PostgreSQL pool for encrypted secrets (and/or shared agent DB)
const secretsPool = new Pool({
  connectionString: process.env.AGENT_SECRETS_DATABASE_URL!,
  max: Number(process.env.AGENT_PG_POOL_MAX ?? 16),
});
const secretsBackend = new PostgresSecretsBackend(pgPoolDriver(secretsPool), {
  schema: process.env.AGENT_SECRETS_SCHEMA ?? "vault",
});
await secretsBackend.bootstrap();

const keyRing: SecretsKeyRing = {
  activeKid: process.env.AGENT_SECRETS_ACTIVE_KID ?? "k1",
  keys: {
    k1: Buffer.from(process.env.AGENT_SECRETS_KEY_K1_HEX!, "hex"), // exact 32 bytes (64 hex chars)
  },
};

// 2. Warm bundled + host plugins once before accepting traffic
const catalog = await new HostRuntimePluginCatalog({
  includeSeedPackages: true,
  runtimePlugins: {
    "virtual-docs": virtualDocsPlugin,
  },
}).warm();

// 3. Pooled per-kernel registry with idle eviction (stateless: RAM only caches active leases)
// Pass either a shared `db`/`laneHub` OR `resolveStore(kernelId)` for per-tenant / BYO-Postgres stores.
const registry = new MultiKernelRegistry({
  async resolveStore(kernelId) {
    const [tenantId] = kernelId.split(":", 2);
    const tenantPool = getOrCreateTenantPool(tenantId!);
    const db = new PostgresKvStore(pgPoolDriver(tenantPool), { schema: "harness" });
    await db.bootstrap(); // idempotent migration / baseline adoption
    return { db, ownsDb: false, ownsLaneHub: true };
  },
  idleEvictMs: 10 * 60_000,
  ...catalog.kernelOptions(),
  createSecretsVault(kernelId) {
    const [tenantId] = kernelId.split(":", 2);
    return new EncryptedSecretsVault({
      backend: secretsBackend,
      keyRing,
      tenantId: tenantId!,
      kernelId,
      ownsBackend: false,
    });
  },
  createBlobBucket(kernelId) {
    const [tenantId] = kernelId.split(":", 2);
    return new AsyncCachedBlobBucket({
      remote: new S3BlobBucket({
        bucket: process.env.AGENT_BLOB_BUCKET!,
        endpoint: process.env.AGENT_S3_ENDPOINT!,
        region: process.env.AGENT_S3_REGION ?? "auto",
        accessKeyId: process.env.AGENT_S3_ACCESS_KEY_ID!,
        secretAccessKey: process.env.AGENT_S3_SECRET_ACCESS_KEY!,
        prefix: `tenants/${tenantId!}/blobs`,
      }),
      maxCacheBytes: 64 * 1024 * 1024,
    });
  },
});

// 4. Portable HTTP oRPC v2 + WebSocket server
const gatewaySecret = process.env.AGENT_GATEWAY_SECRET!;
const server = createPortableHarnessServer({
  registry,
  ownsRegistry: true,
  allowedOrigins: [process.env.PUBLIC_ORIGIN!],
  // Allow internal LLM gateways / private CIDRs when needed (SSRF blocks private IPs by default):
  egressAllowlist: ["llm-gateway.internal"],
  async authenticate(req) {
    if (!safeEqualHeader(req.headers["x-agent-gateway-secret"], gatewaySecret)) {
      return null;
    }
    const tenantId = req.headers["x-verified-tenant-id"];
    const userId = req.headers["x-verified-user-id"];
    const role = req.headers["x-verified-role"];
    if (
      typeof tenantId !== "string" ||
      !tenantId ||
      typeof userId !== "string" ||
      !userId ||
      (role !== "operator" && role !== "client")
    ) {
      return null;
    }
    return {
      tenantId,
      kernelId: `${tenantId}:${userId}`,
      role, // mandatory: "operator" | "client" (missing/invalid role fails closed with 401)
      subjectId: userId,
    };
  },
  // Optional hook:
  // prepareRequest({ kind, req, principal, kernel }) — sync host connections, auto-configure virtual projects, or rewrite req.url
});

const address = await server.listen(Number(process.env.HARNESS_PORT ?? 8799), "127.0.0.1");
console.log(`Portable harness server listening on ${address.url}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void (async () => {
      // `server[Symbol.asyncDispose]()` closes sockets and disposes the registry, which calls
      // `kernel[Symbol.asyncDispose]()` to flush dirty KV rows, `secrets.flush()`, and `blobs.flush()`
      // within `shutdownDeadlineMs` (5s default; falls back to sync dispose on expiry).
      await server[Symbol.asyncDispose]();
      await secretsBackend.close();
      await secretsPool.end();
      // Also end any pools created by `getOrCreateTenantPool`.
    })().finally(() => process.exit(0));
  });
}
```

> [!TIP]
> For unit and gateway tests that do not need a PostgreSQL server, substitute `MemoryKvStore` + `MemorySecretsBackend` behind the exact same `MultiKernelRegistry` and `createPortableHarnessServer` API.

### Exposed Server Endpoints

| Route | Protocol | Role / Access | Purpose |
| --- | --- | --- | --- |
| `GET /healthz` | HTTP | Public (`Origin` checked if `allowedOrigins` set) | Liveness probe (`200 { ok: true }`) |
| `ALL /rpc/runtime/*` | HTTP oRPC v2 | `client` or `operator` (24 MiB limit) | End-user session lifecycle, turns, queue, approvals, session policy, and session plugin actions |
| `ALL /rpc/control/*` | HTTP oRPC v2 | `operator` only (`403` for `client`) | Kernel/project configuration, connections, grants, plugins, skills, bots, MCP search, and session eval/resident/vacuum |
| `ALL /rpc/flow/*` | HTTP oRPC v2 | Owner principal | `flow.submit` / `flow.cancel` for multi-step `mayFlow` auth/adopt procedures |
| `GET`/`HEAD /assets/sessions/:sessionId/(blobs\|visuals)/:id` | HTTP | `client` or `operator` | Immutable content-addressed blobs and visuals (`ETag`, `304`, `nosniff`, safe CSP) |
| `/kernel` | WebSocket | `operator` only (`403` for `client`) | Kernel `scope_nodes`, kernel presence (`seat`), and all 11 kernel-scoped LiveShape lanes (zero RPC on WS) |
| `/project?path=...` | WebSocket | `operator` only (`403` for `client`) | Project `scope_nodes` and project/session LiveShape lanes (zero RPC on WS) |
| `/session?sessionId=...` | WebSocket | `client` or `operator` (session must exist; `404` otherwise) | `session_nodes`, `child_sessions`, `pending_approvals`, session `grants`, and session presence; auto-retains seat for `client` role unless `peek=1` |

See [`packages/harness-contract/spec/README.md`](../packages/harness-contract/spec/README.md) and [`openapi.json`](../packages/harness-contract/spec/openapi.json) for all 56 oRPC v2 routes and schemas.

---

## 7. Edge, ElectricSQL & Gateway Topology (Caddy + Hono + PostgreSQL)

### Why Caddy sits at the edge

Browser tabs keep ElectricSQL `/v1/shape` streams, HTTP oRPC calls, and WebSocket rooms (`/session`) open on the same origin. Serving the browser over HTTP/1.1 limits browsers to 6 TCP connections per origin and causes head-of-line stalls. Place **Caddy** in front for TLS termination and HTTP/2 + WebSocket pass-through:

```caddyfile
https://app.example.com {
  # Note: Caddy inline multi-wildcard matchers (`/api/tenants/*/agent/*`) use single-segment `*` globs
  # and miss deeper paths like `/rpc/control/connections`. Use `path_regexp` instead.
  @agent_api path_regexp ^/api/tenants/[^/]+/agent(/|$)
  handle @agent_api {
    # Proxy both HTTP oRPC/asset calls and WebSocket upgrades through the Hono auth gateway
    reverse_proxy 127.0.0.1:8788
  }

  @electric path /v1/shape /v1/shape/*
  handle @electric {
    # Proxy browser ElectricSQL shape requests through the auth gateway so tenant WHERE filters stay server-enforced.
    # Caddy path matchers are not globs; `/v1/shape*` does not match.
    reverse_proxy 127.0.0.1:8788
  }

  handle /api/* {
    reverse_proxy 127.0.0.1:8788
  }

  handle {
    reverse_proxy 127.0.0.1:5173
  }
}
```

### Hono Gateway Pattern (Auth, Membership, WebSocket & Electric Shape Proxying)

Browser `WebSocket` and `EventSource` / `ShapeStream` requests rely on cookies or URL parameters for auth rather than trusted identity headers. Always authenticate the caller in **Hono** against **PostgreSQL**, verify active tenant membership, strip **all** client-supplied `x-verified-*` and `x-agent-gateway-*` headers, inject `x-agent-gateway-secret` + `x-verified-tenant-id` / `x-verified-user-id` / `x-verified-role`, and enforce single-table `WHERE` predicates when proxying ElectricSQL shapes (`harness.sessions`, `harness.session_nodes`, etc.).

> [!IMPORTANT]
> Standard `fetch()` in a Hono route handles HTTP oRPC (`/rpc/*`) and `/assets/*` requests, **not** WebSocket upgrades (`/session`, `/project`, `/kernel`). Proxy WebSocket upgrades on your Node/edge server's HTTP `upgrade` event after performing the same cookie/session verification and header stripping/injection.

```ts
import { Hono } from "hono";

// 1. Always strip ALL inbound x-verified-* and x-agent-gateway-* headers before setting your own.
// 2. Verify session cookie + active non-guest tenant role in PostgreSQL on HTTP requests,
//    WebSocket upgrades, and ElectricSQL shape proxy requests.
// 3. Revalidate membership periodically or on logout / role downgrade and close active sockets.

export function registerAgentGatewayRoutes(app: Hono, harnessOrigin: string, gatewaySecret: string) {
  app.all("/api/tenants/:tenantId/agent/*", async (c) => {
    const tenantId = c.req.param("tenantId");
    const session = await verifyUserAndTenantInPostgres(c.req.raw.headers, tenantId);
    if (!session) return c.json({ error: "Unauthorized or forbidden" }, 401);

    const url = new URL(c.req.url);
    const strippedPath = url.pathname.replace(`/api/tenants/${tenantId}/agent`, "") || "/";
    const upstreamHeaders = new Headers();
    for (const [key, value] of c.req.raw.headers.entries()) {
      const lower = key.toLowerCase();
      if (lower.startsWith("x-verified-") || lower.startsWith("x-agent-gateway-")) continue;
      upstreamHeaders.append(key, value);
    }
    upstreamHeaders.set("x-agent-gateway-secret", gatewaySecret);
    upstreamHeaders.set("x-verified-tenant-id", tenantId);
    upstreamHeaders.set("x-verified-user-id", session.userId);
    upstreamHeaders.set("x-verified-role", session.isOperator ? "operator" : "client");

    return fetch(`${harnessOrigin}${strippedPath}${url.search}`, {
      method: c.req.method,
      headers: upstreamHeaders,
      body: c.req.method === "GET" || c.req.method === "HEAD" ? undefined : c.req.raw.body,
      duplex: "half",
    } as RequestInit);
  });
}
```

For sidebar session lists powered by ElectricSQL directly from `harness.sessions`:

- Table: `harness.sessions` (tenant data PostgreSQL database or shared control DB)
- `WHERE` predicate: `kernel_id = $1 and project_id = $2 and parent_session_id is null and archived_at_ms is null`
- Bound params (server-injected, never client-supplied): `params[0] = "${tenantId}:${userId}"`, `params[1] = workspaceId`
- Columns read by clients: `session_id`, `title`, `last_active_at_ms` (Unix epoch ms), `running` (`boolean`).
- Note: `compileElectricLaneQuery` for `recent_sessions` omits `parent_session_id is null`; adding `parent_session_id is null` in your gateway's ElectricSQL proxy predicate keeps sub-agent child sessions out of the top-level sidebar.

> [!WARNING]
> Always strip all `x-verified-*` and `x-agent-gateway-*` headers from untrusted external requests in Hono/Caddy, verify the shared gateway secret on the harness server with constant-time comparison, and bind `createPortableHarnessServer` strictly to `127.0.0.1` or a private VPC interface.

---

## 8. Provisioning Connections & Virtual Projects via HTTP oRPC v2 (`control.*`)

Operator provisioning uses `@inhuman.tools/harness-client` (with `role: "operator"`) over HTTP `/rpc/control/*`:

```ts
import { createHarnessClient } from "@inhuman.tools/harness-client";

const operatorClient = createHarnessClient({
  baseUrl: "http://127.0.0.1:8799",
  headers: {
    "x-agent-gateway-secret": process.env.AGENT_GATEWAY_SECRET!,
    "x-verified-tenant-id": "tenant-a",
    "x-verified-user-id": "ops-1",
    "x-verified-role": "operator",
  },
});

// 1. Model connection (`POST /rpc/control/connections`) -> returns a FlowResult.
//    Secrets go to EncryptedSecretsVault -> <schema>.harness_connection_secrets.
//    If baseUrl points to a private/internal host, add that host/CIDR to `egressAllowlist`.
const connFlow = await operatorClient.control.connections.create({
  source: { kind: "driver", driver: "openai-compat" },
  name: "Primary LLM",
  settings: { baseUrl: "https://llm-gateway.internal/v1" },
  secrets: { apiKey: "sk-..." },
});
if (connFlow.status !== "done") {
  // Interactive auth flows can be completed via operatorClient.flow.submit({ flowId: connFlow.flowId, answer })
  throw new Error(`Connection flow pending: ${connFlow.status}`);
}
const { connectionId } = connFlow.result;

// 2. Virtual workspace project (`POST /rpc/control/projects`)
//    On "server" contour, `kind: "local"` is rejected; use `kind: "virtual"`.
const { projectId } = await operatorClient.control.projects.create({
  projectId: "ws-42",
  workspacePath: "/virtual/tenant-a/ws-42",
  kind: "virtual",
  title: "Workspace 42",
  enabledPlugins: ["virtual-docs", "tasks"],
  pluginConfigs: {
    "virtual-docs": { tenantId: "tenant-a", workspaceId: "ws-42" },
  },
});
```

Never store provider secrets inside `kernel_state.kvs_json`, `projects.kvs_json`, or `session_nodes`. Note that the `"server"` contour defaults to `SERVER_PROVIDERS`, which blocks `mcp-stdio`, `chatgpt`, and `grok` drivers.

---

## 9. Browser Client Integration (`@inhuman.tools/harness-client` & `@inhuman.tools/harness-peer`)

Client documents mirror server `session_nodes` via `ShapeDeltaFrame` (`LiveShape`) and enforce read-only immutability in the browser (`ReadOnlyDocumentError` on accidental local mutations). RPC commands use `createHarnessClient` over HTTP `/rpc/runtime/*`, while `/session?sessionId=...` carries LiveShape deltas and presence over WebSocket:

```ts
import { createHarnessClient } from "@inhuman.tools/harness-client";
import "@inhuman.tools/harness-model/register";
import {
  bindRoomAwareness,
  createDoc,
  destroyRoomConnection,
  RoomConnection,
  SessionDocument,
  waitForSync,
} from "@inhuman.tools/harness-peer";

export async function openRemoteAgentSession(
  httpBaseUrl: string, // e.g. "https://app.example.com/api/tenants/tenant-a/agent"
  wsOrigin: string,    // e.g. "wss://app.example.com/api/tenants/tenant-a/agent"
  projectId: string,
  sessionId?: string,
) {
  const client = createHarnessClient({ baseUrl: httpBaseUrl });

  // 1. Create or ensure the session explicitly before opening `/session` WS (`404` otherwise).
  const targetSessionId =
    sessionId ??
    (await client.runtime.sessions.create({ scope: { kind: "project", projectId } })).sessionId;

  // 2. Session room: node deltas + presence. For `role: "client"`, connecting without `peek=1`
  //    automatically retains a server-side seat. (Never open `/kernel` as `role: "client"` — it returns 403.)
  const sessionRaw = createDoc({ guid: `harness:session:${targetSessionId}` });
  const sessionConn = new RoomConnection(wsOrigin, "session", sessionRaw, {
    params: { sessionId: targetSessionId },
  });
  await waitForSync(sessionConn, "session", 8_000);

  const doc = SessionDocument.connect(sessionRaw, { readOnly: true });
  const stopAwareness = bindRoomAwareness(doc.awareness, sessionConn);

  // Subscribe to live approval prompts on the `/session` socket:
  const unsubApprovals = sessionConn.subscribeLane(
    { subscriptionId: "approvals", lane: "pending_approvals", params: { sessionId: targetSessionId } },
    (delta) => {
      // Apply delta.upserts / delta.deletes to approval UI state
      void delta;
    },
  );

  return {
    sessionId: targetSessionId,
    doc,
    root: doc.root, // MobX-reactive SessionRoot for transcript & status rendering
    client,
    async sendTurn(prompt: string, connectionId: string, model: string) {
      await client.runtime.sessions.patchSettings({
        sessionId: targetSessionId,
        connectionId,
        model,
      });
      return client.runtime.turns.start({ sessionId: targetSessionId, prompt });
    },
    async answerApproval(approvalId: string, decision: "allow" | "deny", comment?: string) {
      return client.runtime.approvals.decide({
        sessionId: targetSessionId,
        approvalId,
        decision,
        ...(comment === undefined ? {} : { comment }),
      });
    },
    dispose() {
      unsubApprovals();
      stopAwareness();
      destroyRoomConnection(sessionConn);
      doc.destroy();
    },
  };
}
```

Lane subscription boundaries:
- On `/session`, only `session_nodes`, `child_sessions`, `pending_approvals` (for this session/workers), and session-scoped `grants` are permitted. Attempting to subscribe to `recent_sessions`, `active_sessions`, `kernel_meta`, `projects`, `connections`, `scope_nodes`, or `scm_resources` on `/session` closes the WebSocket with code `1008`.
- For sidebar session lists (`recent_sessions`), browser end-users (`role: "client"`) should read from ElectricSQL `/v1/shape` (`harness.sessions`) via the Hono gateway; `/kernel` WebSocket subscriptions require `role: "operator"`.

> [!NOTE]
> **0.5.0 Compatibility & Async Flush Consistency**:
> - `@inhuman.tools/harness-model` (`./session` and `.`) retains `@deprecated export const SessionPlexus = SessionDocument` and `export type SessionPlexus = SessionDocument`, and `@inhuman.tools/turn/context` keeps `@deprecated export const projectHistory = projectModelHistory` for incremental migrations.
> - Custom completion drivers on `"server"` contour should be registered alongside **`SERVER_PROVIDERS`** (or `providersForContour("server")`, both exported from `@inhuman.tools/harness/server`), because `PRODUCT_PROVIDERS` includes `mcp-stdio`, `chatgpt`, and `grok` which are disallowed on `"server"`. You can also import `viewWire`, `toolsFor`, `completionCatalogOf`, and `liveToolDescriptionOf` from `@inhuman.tools/harness/server`.
> - Under async `HarnessKvStore` backends such as `PostgresKvStore`, `DocumentContainer.commitSnapshot` marks only snapshotted node revisions committed so concurrent mutations applied while `db.batch()` is awaiting PostgreSQL are preserved cleanly for the next flush.

---

## 10. Security, Sizing & Operational Checklist

- **Origin, Role & Tenant Binding**: Configure `allowedOrigins` in production. `authenticate(req)` fails closed with `401` if `role` is missing or not `"operator" | "client"`; `role: "client"` is blocked from `/rpc/control/*`, `/kernel`, and `/project` with `403`. While a kernel is resident, another tenant attempting to claim the same `kernelId` fails with `403` (the binding clears on kernel eviction or registry disposal).
- **SSRF Protection**: `"server"` contour blocks private/loopback/link-local networks by default; explicitly allowlist internal LLM gateways or webhook targets via `egressAllowlist` on `createPortableHarnessServer` / `MultiKernelRegistry`.
- **Cross-Tenant Isolation**: Direct oRPC calls, `/assets/*` requests, or WS `/session?sessionId=...` upgrades targeting another kernel's `sessionId` or `projectId` return `404`; spoofing `params.kernelId` or subscribing to a disallowed lane in `shape/subscribe` immediately closes the WebSocket with code `1008` (`forbidden kernel subscription`).
- **Key Rotation**: Add the new 32-byte key to `SecretsKeyRing.keys`, promote `activeKid` to the new key ID, deploy, run `await vault.rewrapAllAsync()` for active/migrated kernels, and retire the legacy key once all rows use the new `kid`.
- **PostgreSQL & ElectricSQL Readiness**: Ensure `wal_level = logical` is enabled on the control PostgreSQL server and run migrations/DDL (`await agentDb.bootstrap()` or `HARNESS_POSTGRES_DDL` covering all 13 tables + 2 views, plus `await secretsBackend.bootstrap()` for `<schema>.harness_connection_secrets`) before starting pods.
- **Memory Capacity Planning**:
  - Set `MultiKernelRegistry({ idleEvictMs })` so dormant kernels flush to PostgreSQL and release heap memory promptly.
  - Bound `AsyncCachedBlobBucket({ maxCacheBytes })` per kernel according to total pod RAM (`maxConcurrentKernels × maxCacheBytes` worst-case clean cache ceiling).
- **Liveness & Graceful Drain**: Point orchestrator readiness probes at `GET /healthz`. On `SIGTERM`, await `server[Symbol.asyncDispose]()` (flushes dirty KV batches, encrypted secrets, and cached S3 blobs within `shutdownDeadlineMs`, 5s default) before closing `secretsBackend` and `pool.end()`.
