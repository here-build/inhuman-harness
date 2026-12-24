# `@inhuman.tools/plugin-offload-tingle`

Cited project memory powered by the programmatic `InhumanPlugin` (`dist/plugin.js`, declared in [`plugin.json`](./plugin.json) `extensions["tools.inhuman"].plugins`), alongside [`behavior/project.scm`](./behavior/project.scm) for cross-plugin Scheme state consumers such as `fusion`.

## Architecture

- **Programmatic plugin (`dist/plugin.js`):** registers `writer` and `scout` bots, `offload` and `tingle` `bot-call` tools, and claims `exclusiveSlots: ["foreground-memory-provider"]`.
- **PostgreSQL / PGlite MCP:** private workspace-scoped child server (`@electric-sql/pglite` via `@inhuman.tools/scope-plane-postgres/pglite`) running `PostgresUniversalStore` with `'simple'` GIN `tsvector` exact/subword lexical search, optional `pgvector` cosine RRF, idempotent commits, and optimistic revision checks. The same `PostgresUniversalStore` serves both local PGlite directories (`pgdata/`) and remote PostgreSQL.
- **Portable backend (`createOffloadTinglePlugin({ universalStoreFactory })`, `createOffloadTinglePlugin({ storeFactory })`, `InMemoryUniversalStore`, `InMemoryMemoryStore`):** allows server/Workers hosts without stdio child processes to inject a `UniversalMemoryStore` or legacy `MemoryStoreBackend`.
- **Scheme state ([`behavior/project.scm`](./behavior/project.scm)):** retains every cited fact and searches across all retained entries with no 800-character truncation limit.

## License

[MIT](./LICENSE.md).
