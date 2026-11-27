# `@inhuman.tools/scope-plane`

Driver-agnostic storage and reactive lane contracts (`HarnessKvStore`, `MemoryKvStore`, `ShapeSource`, `CommitDiffShapeSource`, `LiveShape`). SQLite, PostgreSQL, and ElectricSQL adapters live in separate `@inhuman.tools/scope-plane-*` packages.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/scope-plane
```

## Entry points

- `@inhuman.tools/scope-plane` — `HarnessKvStore`, `MemoryKvStore`, `CommitDiff`
- `@inhuman.tools/scope-plane/live-shape` — `ShapeSource`, `CommitDiffShapeSource`, `LiveShape`
- `@inhuman.tools/scope-plane/testing` — `runHarnessKvComplianceSuite`

## License

[MIT](./LICENSE.md).
