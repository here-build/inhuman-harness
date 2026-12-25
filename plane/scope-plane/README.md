# `@inhuman.tools/scope-plane`

Driver-agnostic storage and reactive lane contracts (`HarnessKvStore`, `MemoryKvStore`, `ShapeSource`, `CommitDiffShapeSource`, `LiveShape`). SQLite, PostgreSQL, and ElectricSQL adapters live in separate `@inhuman.tools/scope-plane-*` packages.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/scope-plane
```

## Entry points

- `@inhuman.tools/scope-plane` — `HarnessKvStore`, `MemoryKvStore`, `ShapeSource`, `CommitDiffShapeSource`, `CommitDiff`
- `@inhuman.tools/scope-plane/live-shape` — `LiveShape`, `applyNodeShapeDelta`, `createLocalShapeTransport`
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
