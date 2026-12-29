# Multi-stage production Dockerfile for hermetic @inhuman.tools/harness server.
# - Zero cargo/rustc required (uses prebuilt .wasm shipped in runtime/harness-core/wasm)
# - Zero /var/run/docker.sock access, zero local disk volumes (compatible with `read_only: true`)
# - Reproducible pnpm lockfile build with zero ad-hoc registry fetches or symlink hacks
# - Runs as non-root USER node
#
# Build from the repository root:
#   docker build -f deploy/harness-server/Dockerfile -t inhuman-harness-server .

FROM node:22-bookworm-slim AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.34.8 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml turbo.json tsconfig.base.json tsconfig.paths.json ./
COPY internal ./internal
COPY plane ./plane
COPY runtime ./runtime
COPY ui/pretty-mcp ./ui/pretty-mcp
COPY env-capabilities ./env-capabilities
COPY plugins ./plugins
COPY deploy/harness-server ./deploy/harness-server

RUN pnpm install --frozen-lockfile

RUN pnpm turbo build --filter=@-internal-/harness-server-deploy... \
  && rm -rf .turbo \
  && find plane runtime ui/pretty-mcp env-capabilities plugins deploy -type d -name "__tests__" -prune -exec rm -rf {} +

FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8798

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/plane ./plane
COPY --from=builder /app/runtime ./runtime
COPY --from=builder /app/ui/pretty-mcp ./ui/pretty-mcp
COPY --from=builder /app/env-capabilities ./env-capabilities
COPY --from=builder /app/plugins ./plugins
COPY --from=builder /app/deploy/harness-server ./deploy/harness-server

USER node

EXPOSE 8798

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '8798') + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "deploy/harness-server/server.mjs"]
