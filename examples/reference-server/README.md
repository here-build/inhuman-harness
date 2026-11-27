# Inhuman Reference Server Deployment

A self-contained, drop-in multi-tenant deployment of `@inhuman.tools/harness/server` behind a **Hono** HTTP/WebSocket/ElectricSQL gateway, backed by **PostgreSQL** (`wal_level=logical`), **ElectricSQL**, and **S3-compatible object storage (RustFS)**, fronted optionally by **Caddy**.

## Layout

| File | Purpose |
| --- | --- |
| [`src/auth.ts`](./src/auth.ts) | **Single integration point for auth.** Replace `createEnvTokenAuthenticator` with your product session / JWT + PostgreSQL membership lookup. |
| [`src/config.ts`](./src/config.ts) | Strict `zod` environment validation for both `harness-server` and `gateway`. |
| [`src/plugins/virtual-docs.ts`](./src/plugins/virtual-docs.ts) | Sample `"server"`-safe `InhumanPlugin` implementing `WorkspaceEnvPort`, `doc_read`, and `doc_write`. |
| [`src/harness-server.ts`](./src/harness-server.ts) | Stateless `createPortableHarnessServer` + `MultiKernelRegistry` + `PostgresKvStore` + `PostgresSecretsBackend` + `EncryptedSecretsVault` + `AsyncCachedBlobBucket(S3BlobBucket)` + graceful `SIGTERM` drain. |
| [`src/gateway.ts`](./src/gateway.ts) | Hono edge gateway: authenticates requests, strips untrusted `x-verified-*` / `x-agent-gateway-*` headers, proxies HTTP `/rpc/*` & `/assets/*`, relays WebSocket upgrades (`/session`, `/project`, `/kernel`), and enforces tenant `WHERE` predicates on `/v1/shape`. |
| [`docker-compose.yml`](./docker-compose.yml) | PostgreSQL 18 (`wal_level=logical`), ElectricSQL, MinIO + bucket init, and optional `full` profile with Caddy + `harness-server` + `gateway`. |
| [`Caddyfile`](./Caddyfile) | HTTP/2 + WebSocket reverse proxy to `gateway:8788`. |
| [`Dockerfile`](./Dockerfile) | Production container image (`node:22-bookworm-slim`). |
| [`test/e2e.test.mjs`](./test/e2e.test.mjs) | Full end-to-end verification suite against real PostgreSQL, ElectricSQL, and MinIO. |

## Quick Start (Backing Services in Docker, Node Services Locally)

1. Copy `.env.example` and install dependencies:

   ```sh
   cp .env.example .env
   pnpm install
   pnpm build
   ```

2. Start PostgreSQL (`wal_level=logical`), ElectricSQL, and S3 (RustFS) and initialize the bucket:

   ```sh
   docker compose up -d --wait postgres electric s3
   docker compose up --exit-code-from s3-init s3-init
   ```

3. Run `harness-server` and `gateway` in separate terminals:

   ```sh
   set -a && source .env && set +a
   pnpm start:harness
   ```

   ```sh
   set -a && source .env && set +a
   pnpm start:gateway
   ```

4. Run the full E2E suite:

   ```sh
   set -a && source .env && set +a
   pnpm test:e2e
   ```

## Full Container Stack (Including Caddy)

```sh
docker compose --profile full up -d --build
```

## Adapting Auth for Production

Edit [`src/auth.ts`](./src/auth.ts) and return `{ tenantId, userId, role, kernelId }` from your own session/JWT verifier, or `null` to fail closed with `401`. Never remove header sanitization in [`src/gateway.ts`](./src/gateway.ts), and always bind `harness-server` (`HARNESS_HOST`) to `127.0.0.1` or a private VPC network.
