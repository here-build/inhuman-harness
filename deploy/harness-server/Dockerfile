# Multi-stage production Dockerfile for turnkey @inhuman.tools/harness server.
# - Zero cargo/rustc required (uses prebuilt .wasm shipped in runtime/harness-core/wasm)
# - Zero /var/run/docker.sock access
# - Runs as non-root USER node
#
# Build from the repository root:
#   docker build -f deploy/harness-server/Dockerfile -t inhuman-harness-server .

FROM node:22-bookworm-slim AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.34.8 --activate

# Copy workspace manifests first for dependency layer caching
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml turbo.json tsconfig.base.json ./
COPY internal ./internal
COPY plane ./plane
COPY runtime ./runtime
COPY env-capabilities ./env-capabilities
COPY plugins ./plugins
COPY deploy/harness-server ./deploy/harness-server

# Install workspace dependencies (no Rust toolchain needed)
RUN pnpm install --frozen-lockfile

# Build only the server runtime, Postgres scope plane, and L3 container-runtime plugin
RUN pnpm turbo build \
  --filter=@inhuman.tools/harness... \
  --filter=@inhuman.tools/scope-plane-postgres... \
  --filter=@inhuman.tools/plugin-container-runtime...

# Wire standalone entrypoint module resolution for deploy/harness-server/server.mjs
RUN mkdir -p /app/deploy/harness-server/node_modules/@inhuman.tools \
  && ln -s /app/runtime/harness /app/deploy/harness-server/node_modules/@inhuman.tools/harness \
  && ln -s /app/plane/scope-plane-postgres /app/deploy/harness-server/node_modules/@inhuman.tools/scope-plane-postgres \
  && ln -s /app/plugins/inhuman-plugin-container-runtime /app/deploy/harness-server/node_modules/@inhuman.tools/plugin-container-runtime \
  && npm install --prefix /app/deploy/harness-server --no-save --omit=dev pg@^8.23.0

FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8798
ENV HARNESS_BLOBS_DIR=/data/blobs

# Copy built workspace and standalone server entrypoint
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/plane ./plane
COPY --from=builder /app/runtime ./runtime
COPY --from=builder /app/env-capabilities ./env-capabilities
COPY --from=builder /app/plugins ./plugins
COPY --from=builder /app/deploy/harness-server ./deploy/harness-server

# Prepare writable blob volume directory owned by non-root `node` user
RUN mkdir -p /data/blobs && chown -R node:node /data/blobs /app/deploy/harness-server

USER node

EXPOSE 8798

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '8798') + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "deploy/harness-server/server.mjs"]
