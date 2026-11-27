# `@inhuman.tools/scope-plane-sqlite`

Local SQLite storage adapter implementing `@inhuman.tools/scope-plane` `HarnessKvStore` (`SqliteKvStore`) and `SqliteSecretsBackend`.

Automatically uses optional native `better-sqlite3` when available in the host/CLI dependency graph, falling back cleanly to Node's built-in `node:sqlite` `DatabaseSync` (requires **Node.js 22.13.0+**, zero native dependencies required).

## Install

```sh
npm install @inhuman.tools/scope-plane-sqlite
```

## Usage

```ts
import { SqliteKvStore } from "@inhuman.tools/scope-plane-sqlite";

const kv = new SqliteKvStore(":memory:");
await kv.batch((tx) => {
  tx.set("kernel_state", { kernelId: "local", kvsJson: "{}", updatedAtMs: Date.now() });
});
await kv.close();
```

## License

[MIT](./LICENSE.md).
