# `@inhuman.tools/harness-core`

Prebuilt WebAssembly bindings and TypeScript contracts for `packages/inhuman/rust/harness-core` (session/turn control-plane FSM, round arbitration, job recovery classification, effect-lane scheduling, round-fact projection, compaction math, and closed semantic UI slot validation).

Zero workspace or runtime dependencies. Requires **Node.js 22+** (or a browser/worker runtime supporting WebAssembly).

## Loading

- **Node.js 22+**: initializes synchronously on first call via `process.getBuiltinModule("node:fs")` and `import.meta.url` (no static `node:fs` import in the bundle).
- **Browser / Worker / `workerd`**: call `await initHarnessCoreWasm()` (or `initHarnessCoreWasmSync(moduleOrBytes)` with a precompiled `WebAssembly.Module` or `BufferSource`) before invoking the synchronous entrypoints.

## Rebuilding the `.wasm` artifact

```sh
node scripts/harness-core-prebuild.mjs
```

Requires `cargo`, the `wasm32-unknown-unknown` target, `wasm-bindgen` (`0.2.130`), and optionally `wasm-opt` (Binaryen) for `-Oz` optimization.

## License

[MIT](./LICENSE.md).
