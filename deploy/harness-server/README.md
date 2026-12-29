# Hermetic Harness Server Stack

Hermetic Docker Compose deployment for `@inhuman.tools/harness/server`. The `harness-server` container runs with `read_only: true`, zero local disk volumes, and zero `/var/run/docker.sock` access, sitting exclusively over PostgreSQL, internal ElectricSQL, and `BlobBucket` (`PostgresBlobBucket` by default, or S3/R2/RustFS when `HARNESS_S3_*` is configured).

- **Read-only container root filesystem** (`read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`, non-root `USER node`)
- **Unified versioned PostgreSQL bootstrap** (`bootstrapHarnessPostgres` covers all 14 Electric-replicated KV tables, views, `harness_blobs`, `plugin_kv_entries`, `memory_*` with `pgvector`, and `__harness_secrets_migrations`; zero runtime DDL under `HARNESS_AUTO_MIGRATE=0`)
- **Internal ElectricSQL with tenant/role shape proxy**: Electric runs on an internal-only Docker network with no host ports; `harness-server` exposes `/electric/v1/shape` enforcing `kernel_id = $1` and restricting `role: "client"` to session tables
- **External HTTP Auth Endpoint (`HARNESS_AUTH_URL`)**: autonomous request/upgrade introspection (`POST` `{ method, path, query, headers }`) supporting browser cookies and ticket auth for WebSocket upgrades without mounting custom JS into the container
- **Declarative plugin & policy config (`HARNESS_CONFIG_FILE`)**: configure bundled plugins (`documents`, `systemBots`, `tirith`, `containerRuntime`, seed packs), `managedAuthorization`, and `clientPolicy` via read-only JSON

## Quickstart

1. **Create `.env` and generate secrets:**
   ```bash
   cd deploy/harness-server
   cp .env.example .env
   ```
   Set `HARNESS_SECRETS_MASTER_KEY` (`openssl rand -hex 32`) and either `HARNESS_AUTH_URL` (your external auth service) or `HARNESS_AUTH_TOKEN` (`openssl rand -hex 24`).

2. **Start the hermetic stack (`postgres` + `electric` + `harness-server`):**
   ```bash
   docker compose up -d --build
   curl http://127.0.0.1:8798/healthz
   ```

   To include bundled S3-compatible object storage (`rustfs`) instead of the default `PostgresBlobBucket`:
   ```bash
   docker compose --profile s3 up -d --build
   ```

## External Auth Endpoint Contract (`HARNESS_AUTH_URL`)

When `HARNESS_AUTH_URL` is configured, `harness-server` sends an HTTP `POST` on every HTTP request and WebSocket upgrade:

```json
{
  "method": "GET",
  "path": "/session",
  "query": "sessionId=sess-1",
  "headers": {
    "cookie": "session=...",
    "authorization": "Bearer ...",
    "origin": "https://app.example.com"
  }
}
```

Return HTTP `200` with JSON:

```json
{
  "tenantId": "acme",
  "kernelId": "acme:user-42",
  "role": "client",
  "subjectId": "user-42"
}
```

Any non-`200` status, timeout, schema mismatch, or `{ "authenticated": false }` fails closed with `401`.

## Declarative Configuration (`HARNESS_CONFIG_FILE`)

Mount a read-only JSON file (for example `/etc/harness/config.json:ro`) and set `HARNESS_CONFIG_FILE=/etc/harness/config.json`:

```json
{
  "includeSeedPackages": true,
  "systemPrompt": "You are an assistant for Acme Workspace.",
  "systemPromptByProvider": {
    "openai-compat": "Keep responses concise."
  },
  "defaultPlugins": {
    "offload-tingle": { "enabled": true }
  },
  "bots": [
    {
      "name": "analyst",
      "description": "Data analysis helper",
      "instructions": "Verify figures before concluding."
    }
  ],
  "providerPolicy": {
    "allowedClientAbilities": ["completion"]
  },
  "nativeMcpToolConnections": ["workspace-mcp"],
  "plugins": {
    "documents": true,
    "systemBots": true,
    "tirith": false
  },
  "managedAuthorization": {
    "allowedPermissionModes": ["manual", "auto"]
  },
  "allowedOrigins": ["https://app.example.com"]
}
```

`systemPrompt` is layered **after** `HARNESS_CONSTITUTION` (never replacing the harness safety constitution) and before bot-specific instructions.

## On-Demand Per-User Config Pull (`HARNESS_USER_CONFIG_URL`)

Set `HARNESS_USER_CONFIG_URL` to pull per-user / per-provider overrides (`systemPrompt`, `systemPromptMode`, `systemPromptByProvider`, `plugins`, `bots`, `providerPolicy`, managed `connections`, `defaults`) on demand:

- **On-demand cold kernels**: nothing is fetched until a kernel receives its first request.
- **Stale-while-revalidate (`HARNESS_USER_CONFIG_STALE_MS`, default 1 hour)**: warm kernels serve cached config with zero latency and revalidate in the background after the TTL expires.
- **Instant invalidation via PostgreSQL `LISTEN/NOTIFY`**: set `HARNESS_CONFIG_NOTIFY_CHANNEL` (default `harness_config_invalidate`) and issue `SELECT pg_notify('harness_config_invalidate', '{"tenantId":"acme"}')` (or `{"kernelId":"acme:u1"}` / `{"all":true}`). Resident kernels refresh in the background; cold kernels remain untouched until their next request.

## Multi-Key Rotation & Operator Tenant Purge

- Set `HARNESS_SECRETS_KEYS_JSON` (e.g. `{"k1":"<64-hex>","k2":"<64-hex>"}`) and `HARNESS_SECRETS_ACTIVE_KID=k2` for zero-downtime secrets key rotation.
- Set `HARNESS_MAX_KERNELS` to cap resident kernels with LRU eviction.
- `POST /operator/tenants/:tenantId/purge` (requires `role: "operator"`) force-evicts all resident kernels for that tenant and deletes its rows from `harness.*` and `vault.harness_connection_secrets`.

## Restricted Database Roles (`HARNESS_AUTO_MIGRATE=0`)

Apply migrations ahead of time with `bootstrapHarnessPostgres` using a DDL-capable role, then run `harness-server` with a DML-only database user (`SELECT, INSERT, UPDATE, DELETE`) and `HARNESS_AUTO_MIGRATE=0`. The runtime executes zero DDL statements.
