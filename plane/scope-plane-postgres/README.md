# `@inhuman.tools/scope-plane-postgres`

PostgreSQL driver for [`@inhuman.tools/scope-plane`](https://www.npmjs.com/package/@inhuman.tools/scope-plane) (`PostgresKvStore` implementing `HarnessKvStore` and `PostgresSecretsBackend` implementing `AsyncSecretsStoreBackend`).

- Chunked transactional batch upserts via Drizzle `ON CONFLICT DO UPDATE` with primary-key deduplication
- `monotonicRevision`, `ifAbsent`, `retainOnly`, and transactional `CommitDiff` emission
- Cascading `sessions` delete across all six child tables returning deleted rows (`SESSION_CASCADE_TABLES`)
- Configurable PostgreSQL schema isolation (`{ schema }`) for harness tables and connection secrets

## Install

```sh
npm install @inhuman.tools/scope-plane-postgres pg
```

## License

[MIT](./LICENSE.md).
