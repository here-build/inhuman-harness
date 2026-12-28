# `@inhuman.tools/scope-plane`

Driver-agnostic storage and reactive lane contracts (`HarnessKvStore`, `MemoryKvStore`, `ShapeSource`, `CommitDiffShapeSource`, `LiveShape`), plus optional PostgreSQL / PGlite and ElectricSQL subpath adapters.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/scope-plane
```

Optional adapter peers (only install what you use):
- `@inhuman.tools/scope-plane/postgres` → `pg`
- `@inhuman.tools/scope-plane/pglite` → `@electric-sql/pglite`
- `@inhuman.tools/scope-plane/electric` → `@electric-sql/client`

## Entry points

- `@inhuman.tools/scope-plane` — browser-safe core: `HarnessKvStore`, `MemoryKvStore`, `ShapeSource`, `CommitDiffShapeSource`, `CommitDiff`
- `@inhuman.tools/scope-plane/live-shape` — `LiveShape`, `applyNodeShapeDelta`, `createLocalShapeTransport`
- `@inhuman.tools/scope-plane/readonly-plane` — `createReadonlyPlane`
- `@inhuman.tools/scope-plane/harness-views` — reactive MobX view projections
- `@inhuman.tools/scope-plane/postgres` — `PostgresKvStore`, `PostgresSecretsBackend`, `PostgresBlobBucket`, `PostgresHarnessPluginStorage`, `pgPoolDriver`, `bootstrapHarnessPostgres`
- `@inhuman.tools/scope-plane/pglite` — `openPgliteDriver` and embedded PGlite helpers
- `@inhuman.tools/scope-plane/electric` — `ElectricShapeSource`, `compileElectricLaneQuery`, `subscribeElectricLiveShape`
- `@inhuman.tools/scope-plane/testing` — `runHarnessKvComplianceSuite`

## Usage

```ts
import { MemoryKvStore } from "@inhuman.tools/scope-plane";

const store = new MemoryKvStore();
await store.batch((tx) => {
  tx.set("kernel_state", { kernelId: "local", kvsJson: "{}", updatedAtMs: Date.now() });
});
```

## License

[MIT](./LICENSE.md).
