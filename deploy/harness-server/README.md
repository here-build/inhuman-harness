# Turnkey Harness Server Container

Drop-in Docker deployment for `@inhuman.tools/harness/server` — point `HARNESS_DATABASE_URL` at PostgreSQL, set your encryption key, and run.

- **Zero `/var/run/docker.sock`** inside the harness container
- **Zero `cargo`/`rustc`** in the build or runtime image (uses prebuilt `.wasm`)
- **Non-root `USER node`** with dropped Linux capabilities (`cap_drop: [ALL]`, `no-new-privileges`)
- **Exposes** `/healthz` (live Postgres `SELECT 1` probe), `/rpc/*`, `/uhp/v1/*`, `/assets/*`, and WebSocket rooms (`/kernel`, `/project`, `/session`)

## 3-Step Quickstart

1. **Create `.env` and generate secrets:**
   ```bash
   cd deploy/harness-server
   cp .env.example .env
   ```
   Set `HARNESS_SECRETS_MASTER_KEY` (`openssl rand -hex 32`) and `HARNESS_AUTH_TOKEN` (`openssl rand -hex 24`) in `.env`.

2. **Point `HARNESS_DATABASE_URL` (optional):**
   Leave `HARNESS_DATABASE_URL` commented out to use the bundled `pgvector/pgvector:pg17` service, or set it to your external PostgreSQL connection string.

3. **Start the stack:**
   ```bash
   docker compose up -d --build
   curl http://127.0.0.1:8798/healthz
   ```

## Using an External PostgreSQL Database

If you already run PostgreSQL (e.g. RDS, Neon, or a shared host database), set `HARNESS_DATABASE_URL` in `.env` and start only `harness-server`:

```bash
docker compose up -d --no-deps --build harness-server
```

### Restricted Database Roles (`HARNESS_AUTO_MIGRATE=0`)

By default (`HARNESS_AUTO_MIGRATE=1`), the server runs idempotent `PostgresKvStore.bootstrap()` and `PostgresSecretsBackend.bootstrap()` migrations on startup.

In environments where the application DB role has no DDL (`CREATE SCHEMA` / `CREATE TABLE`) privileges, apply the migrations ahead of time with a privileged role and set:

```dotenv
HARNESS_AUTO_MIGRATE=0
```

## Storage & Optional L3 Workspace Runner

- **Blob storage**: When `HARNESS_S3_ENDPOINT`, `HARNESS_S3_BUCKET`, `HARNESS_S3_ACCESS_KEY_ID`, and `HARNESS_S3_SECRET_ACCESS_KEY` are all set, blobs use `S3BlobBucket` + `AsyncCachedBlobBucket`. Otherwise, blobs fall back to the local `/data/blobs` Docker volume.
- **Workspace runtime (`HARNESS_RUNTIME`)**: Choose `"none"` (pure `kind: "virtual"` mode) or `"container"` (activates `@inhuman.tools/plugin-container-runtime` over an internal HTTP network with `HARNESS_RUNNER_URL` and `HARNESS_RUNNER_TOKEN`, zero Docker socket, zero host filesystem). Defaults to `"container"` when `HARNESS_RUNNER_URL` is set, otherwise `"none"`. `"host"` is explicitly disallowed in the server DMZ contour.
