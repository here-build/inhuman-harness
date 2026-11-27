# `@inhuman.tools/plugin-offload-tingle`

Cited project memory powered by the programmatic `InhumanPlugin` (`dist/plugin.js`, declared in [`plugin.json`](./plugin.json) `extensions["tools.inhuman"].plugins`), alongside [`behavior/project.scm`](./behavior/project.scm) for cross-plugin Scheme state consumers such as `fusion`.

## Architecture

- **Programmatic plugin (`dist/plugin.js`):** registers `writer` and `scout` bots, `offload` and `tingle` `bot-call` tools, and claims `exclusiveSlots: ["foreground-memory-provider"]`.
- **SQLite FTS5 MCP:** private workspace-scoped child server (`better-sqlite3`) using FTS5 lexical search, idempotent commits, and optimistic core revision checks.
- **Portable backend (`createOffloadTinglePlugin({ storeFactory })`, `InMemoryMemoryStore`):** allows server/Workers hosts without stdio child processes to inject a `MemoryStoreBackend`.
- **Scheme state ([`behavior/project.scm`](./behavior/project.scm)):** retains every cited fact and searches across all retained entries with no 800-character truncation limit.

## License

[MIT](./LICENSE.md).
