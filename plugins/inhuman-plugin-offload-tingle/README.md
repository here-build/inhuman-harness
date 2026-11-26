# `@inhuman.tools/plugin-offload-tingle`

Cited project memory powered by the programmatic `InhumanPlugin` in [`src/plugin.ts`](./src/plugin.ts) (`dist/plugin.js`, declared in `plugin.json` `extensions["tools.inhuman"].plugins`), alongside [`behavior/project.scm`](./behavior/project.scm) for cross-plugin Scheme state consumers such as `fusion`.

## Architecture

- **Programmatic plugin (`src/plugin.ts`):** registers `writer` and `scout` bots, `offload` and `tingle` `bot-call` tools, and claims `exclusiveSlots: ["foreground-memory-provider"]`.
- **SQLite FTS5 MCP (`src/store.ts`, `src/memory-mcp.js`):** private workspace-scoped child server using FTS5 lexical search, idempotent commits, and optimistic core revision checks.
- **Portable backend (`createOffloadTinglePlugin({ storeFactory })`, `InMemoryMemoryStore` in `src/store-backend.ts`):** allows server/Workers hosts without stdio child processes to inject a `MemoryStoreBackend`.
- **Scheme state (`behavior/project.scm`):** retains every cited fact and searches across all retained entries with no 800-character truncation limit.
