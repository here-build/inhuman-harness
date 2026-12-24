# Architecture Simplification Roadmap

Status: locked decisions — execution blueprint (`2026-12-24`)
Scope: `packages/scope-plane*`, `packages/harness-contract`, `packages/harness-model`, `packages/harness`, `packages/harness-transcript`, `packages/harness-plugin-sdk`, `packages/expectations`, `packages/inhuman`, `packages/quickdraw/rust`, `plugins/*`, `surfaces/web`, `surfaces/tui`
Constraint: **Every step must strictly simplify the codebase.** Each step delivers a net deletion or collapse of code, dialects, or parallel execution paths — never a permanent second universe alongside the old one.

---

## 1. Context & Core Thesis

1. **The event loop is a tool-by-tool linear propagating machine.** Today that linear progression is disguised behind reactive [`Orchestrator.registerExecutor`](../../packages/expectations/src/executor/orchestrator.ts) `autorun`s (11 registrations in [`SessionOrchestrator.ts`](../../packages/harness/src/server/daemon/session/SessionOrchestrator.ts)) and persistent `Job.after` dependency chains across 22 job subclasses under [`packages/harness-model/src/session/jobs/`](../../packages/harness-model/src/session/jobs/).
2. **Declarative round annotations are projection-only facts, not imperative void jobs.** `update_metadata` and `context_need` carry round-level declarations that can be read directly from `CompletionExpectation.responseCalls` (and, when emitted inside `scheme_repl`, from a proposed `ProgrammaticJob.declaredFacts` field) rather than materialized as scheduled tool jobs.
3. **Tool-level parallelism comes from admit-after-start promise pipelining.** Admit tool `i + 1` immediately after tool `i` starts, attaching an in-memory `Promise` over prior conflicting lane/path dependencies right before execution instead of persisting DAG edges across the document graph.
4. **One dialect, one kernel, thin projections.** Unify local and server storage onto PostgreSQL (via PGlite locally), keep the external session/turn control FSM in Rust Sans-I/O `harness-core`, run programmable workflows/plugins/hooks on `@here.build/arrival` `0.14.6`, render plugin chrome through a small closed UI AST, and keep ACP/UHP adapters stateless.

```mermaid
flowchart LR
  subgraph Control["External Control Plane"]
    Core["harness-core (Rust Sans-I/O)\npackages/inhuman/rust"]
    Pipe["Linear Tool Loop +\nAdmit-After-Start Pipelining"]
  end
  subgraph Internal["Programmable Internals (@here.build/arrival 0.14.6)"]
    Scheme["scheme_repl / scheme_watch /\ncompact.scm / hooks / plugins"]
  end
  subgraph Data["Single Storage Dialect (PostgreSQL)"]
    PG["PostgresKvStore (PgDriverPort)\nPostgresMemoryStore (PgExecutorPort)"]
    PGlite["@electric-sql/pglite (local)\n& Postgres pool (server)"]
    Shape["PostgresKvStore.onCommit(CommitDiff)\n-> CommitDiffShapeSource -> LiveShape"]
  end
  subgraph Surfaces["Thin Stateless Projections"]
    QD["qd (Ratatui Rust)"]
    Web["Web (<UiNodeView />)"]
    Proto["ACP / UHP adapters"]
  end
  Core --> Pipe
  Pipe --> Scheme
  Pipe --> PG
  PG --> PGlite
  PG --> Shape
  Shape --> QD
  Shape --> Web
  Core --> Proto
  Shape --> Proto
```

---

## 2. Explicit Non-Goals

- **OS / WASM sandboxing (`bwrap`, `seatbelt`, `landlock`, `wasmtime`):** explicitly deferred to a later dedicated security track.
- **Atomic filesystem rollback (`git-harness`, `AgentFS`):** consciously rejected; rely on `git` rather than attempting transparent filesystem rollback under arbitrary `shell` execution.

---

## 3. Locked Architectural Decisions

### 3.1 Single PostgreSQL engine via PGlite (Step 0)
Replace local SQLite (`scope-plane-sqlite`, `harness-contract/src/schema/sqlite.ts`, `offload-tingle/src/storage/sqlite-store.ts`, `better-sqlite3` / `node-gyp`) with `@electric-sql/pglite` routed through [`PostgresKvStore`](../../packages/scope-plane-postgres/src/postgres-kv-store.ts) ([`PgDriverPort`](../../packages/scope-plane-postgres/src/driver.ts)) and [`PostgresMemoryStore`](../../plugins/inhuman-plugin-offload-tingle/src/storage/postgres-store.ts) (`PgExecutorPort`).

- **LiveShape locally:** PGlite does not run an Electric logical replication server. Local `LiveShape` continues via `PostgresKvStore.onCommit(CommitDiff) -> CommitDiffShapeSource` (new hook/source wired to [`packages/scope-plane/src/shape-source.ts`](../../packages/scope-plane/src/shape-source.ts)).
- **Why this wins:** one PostgreSQL dialect, one schema and migration pipeline everywhere, dockerless PG test execution, no native `better-sqlite3` / `node-gyp` build toolchain, and direct readiness for future `pglite-sync`.

### 3.2 Lane tainting policy
Failure or `deny` on a mutating or destructive call in lane `L` taints subsequent **mutating and destructive** calls on lane `L` (emitting `LaneTainted`). **Read queries continue executing unaffected.**

### 3.3 Wire contract for declarative calls
- `update_metadata` remains append-only on the model wire with a synthetic empty `tool` result derived from `CompletionExpectation.responseCalls` (preserving provider prompt prefix cache stability).
- `context_need` remains stripped from model history.
- Invalid arguments for either declarative call fall back silently to the previous valid value (preserving the existing `failedKeeps` invariant).

### 3.4 Rust Sans-I/O `harness-core` & Arrival boundary
- **`harness-core` lives in `packages/inhuman/rust`** (NOT `packages/quickdraw/rust`).
- Published with prebuilt `.wasm` as `@inhuman.tools/harness-core` for Node, `kley` (no `cargo` required at consumer install time), and Web, and linked natively by [`packages/quickdraw/rust/qd`](../../packages/quickdraw/rust/qd).
- **Split of responsibilities:**
  - External session/turn control FSM lives in Rust `harness-core`.
  - Internal programmable workflows, plugins, hooks, `scheme_repl` / `scheme_watch`, and `compact.scm` run on `@here.build/arrival` `0.14.6` (`RustExecSession`, `Σ`, `resumeExec`, `HostSlab`, `MemoryEffectLog` / `burst`).
- **Pre-dispatch durability note:** `onCrossing` in Arrival `0.14.6` is synchronous `void`, so durable pre-dispatch `intent` barriers must live inside `async hostImpl` capabilities or `RunContext.membraneClosure`.

### 3.5 System plugins as external well-known packages
Keep **"monolith in mind"** — the core is allowed to recognize well-known plugin entities and behaviors — while extracting system plugins (`scheme-repl`, `web-search`, `named-agents`, and remaining `metadata` tools `context_recall` / `job_stop`) out of [`packages/harness/src/builtin-tools/`](../../packages/harness/src/builtin-tools/) into dedicated packages under [`plugins/`](../../plugins/) for isolated testing.

- Retain [`PackPluginCatalogHost`](../../packages/harness/src/extensions/pack-plugin-host.ts) for now.
- Fix documentation drift in [`packages/harness-plugin-sdk/README.md`](../../packages/harness-plugin-sdk/README.md) (which currently describes `HostRuntimePluginCatalog` and notes that third-party JS `plugins[].importPath` modules are not loaded by the CLI, without documenting `PackPluginCatalogHost`).

### 3.6 HBA as conceptual architecture
Adapt HBA concepts (`HbaModel`, `DisposableBag` with `[Symbol.dispose]()`, `KeyedHandles`, `ExternalSignal`, `AsyncIntent` / `SteppedIntent`, MDD invariants) natively for Node + TypeScript `7.1.2`:
- Zero DOM leakage.
- No `Proxy`-wrapping `this` over ES `#private` fields (pass `ctx` explicitly or use factory helpers).
- Third-party plugins never inherit MobX or HBA classes.

### 3.7 Declarative multi-surface UI slots (`SlotId` + `UiNode`)
Introduce a small closed semantic AST (8–10 node variants) plus a `ui_slots` LiveShape lane rendered natively by `qd` (Ratatui Rust) and Web (`<UiNodeView />`). This deletes [`packages/harness-transcript/src/plugin-progress.ts`](../../packages/harness-transcript/src/plugin-progress.ts) and the hardcoded `TASK_TOOLS` / `GOAL_TOOLS` sets in [`packages/harness-transcript/src/tape-read.ts`](../../packages/harness-transcript/src/tape-read.ts#L402-L403).

### 3.8 Thin ACP / UHP adapters
Implement ACP and UHP adapters as stateless projections over `runtime.*` oRPC v2, `harness-core` events, and `ui_slots`.

---

## 4. Eight-Step Execution Plan

LOC figures below are approximate counts of existing files measured from the current working tree. Symbols and paths prefixed as *proposed* do not exist yet.

| Step | Summary | Primary Deletion / Collapse |
| :--- | :--- | :--- |
| **0** | Single PostgreSQL engine via PGlite | `scope-plane-sqlite` (~1.4k src / ~0.7k test LOC), `sqlite.ts` (573 LOC), `sqlite-store.ts` (1,708 LOC), `better-sqlite3` |
| **1** | Declarative round facts (`update_metadata`, `context_need`) | `ContextNeedToolJob.ts` (29 LOC), metadata builtin tool paths & void-job scheduling branches |
| **2** | Linear tool loop + admit-after-start promise pipelining | `SessionOrchestrator` `registerExecutor` `autorun` web (11 sites), persistent `Job.after` edges |
| **3** | Rust Sans-I/O `harness-core` + Arrival `0.14.6` boundary | Duplicated TS turn/session FSM state transitions across `SessionDaemon` / `SessionOrchestrator` |
| **4** | System plugins extracted to `plugins/` + SDK README fix | [`packages/harness/src/builtin-tools/`](../../packages/harness/src/builtin-tools/) (~623 remaining src LOC) & `server/system-plugins/` stub |
| **5** | Native Node HBA lifecycle & intent primitives | Ad-hoc disposable/signal/intent plumbing across `KernelDaemon` (5,070 LOC) & `SessionDaemon` (1,904 LOC) |
| **6** | Declarative UI slots (`SlotId` + `UiNode` + `ui_slots`) | `plugin-progress.ts` (214 LOC), hardcoded `TASK_TOOLS` / `GOAL_TOOLS` in `tape-read.ts` |
| **7** | Thin stateless ACP / UHP adapters | Any ad-hoc per-protocol state mirrors or surface-coupled adapters |

---

### Step 0 — Single PostgreSQL Engine via PGlite

- **Goal:** Eliminate SQLite entirely so local and server contours share one PostgreSQL dialect, schema, and migration pipeline via `@electric-sql/pglite`.
- **Deleted / Collapsed:**
  - [`packages/scope-plane-sqlite/`](../../packages/scope-plane-sqlite/) (`src/driver.ts` 329, `src/sqlite-kv-store.ts` 491, `src/sqlite-migration.ts` 487, `src/sqlite-secrets-backend.ts` 120, `src/index.ts` 10 ≈ **1,437 src LOC**; plus tests ≈ **738 LOC**).
  - [`packages/harness-contract/src/schema/sqlite.ts`](../../packages/harness-contract/src/schema/sqlite.ts) (**573 LOC**).
  - [`plugins/inhuman-plugin-offload-tingle/src/storage/sqlite-store.ts`](../../plugins/inhuman-plugin-offload-tingle/src/storage/sqlite-store.ts) (**1,708 LOC**).
  - `better-sqlite3` / `@types/better-sqlite3` / `node-gyp` dependencies and dialect branching in `KernelDaemon.ts`, `secrets-encrypted.ts`, `offload-tingle/src/store.ts`, `memory-mcp.ts`, and `packages/scope-plane/src/__tests__/boundary.test.ts`.
- **Minimal Additions:**
  - PGlite adapter implementing [`PgDriverPort`](../../packages/scope-plane-postgres/src/driver.ts) and `PgExecutorPort` (proposed interface aligned with `PgExecutor`).
  - *Proposed:* `PostgresKvStore.onCommit(CommitDiff)` hook feeding `CommitDiffShapeSource` so local `LiveShape` keeps zero-server reactivity.
  - Shared PGlite Vitest pool helper for fast dockerless PG tests.
- **Honest Contract & Edge Cases:**
  - **No Electric server locally:** `CommitDiffShapeSource` is the sole local shape feed; do not emulate logical replication slots in PGlite.
  - **Single-process file lock & `SIGKILL`:** Verify `NodeFS` behavior under abrupt `SIGKILL` (WAL replay / unclean exit recovery) before removing the fallback.
  - **Shared Vitest pool:** Isolate schemas/databases per worker/test inside the shared PGlite instance to avoid WASM heap churn and startup cost.
- **Verification Gate:**
  - Zero references to `better-sqlite3`, `scope-plane-sqlite`, or `sqlite.ts` remain in `package.json` / `src/`.
  - `PostgresKvStore` and `PostgresMemoryStore` pass full suites on dockerless PGlite (including `LiveShape` delta delivery via `CommitDiffShapeSource` and `NodeFS` `SIGKILL` crash-recovery check).
  - Repo-level `pnpm test:session-runtime` passes (`kley` / session-runtime gate).

---

### Step 1 — Declarative Round Annotations as Projection-Only Facts

- **Goal:** Stop scheduling `update_metadata` and `context_need` as imperative void tool jobs; project them directly from `CompletionExpectation.responseCalls` and `ProgrammaticJob.declaredFacts`.
- **Deleted / Collapsed:**
  - [`packages/harness-model/src/session/jobs/ContextNeedToolJob.ts`](../../packages/harness-model/src/session/jobs/ContextNeedToolJob.ts) (**29 LOC**) and `instanceof ContextNeedToolJob` checks across `context-need.ts` (36 LOC), `call-order.ts` (157 LOC), and `spawn-history.ts`.
  - Void-job execution branches in [`packages/harness/src/builtin-tools/metadata/context-need.ts`](../../packages/harness/src/builtin-tools/metadata/context-need.ts) (**48 LOC**) and [`update-metadata.ts`](../../packages/harness/src/builtin-tools/metadata/update-metadata.ts) (**36 LOC**), keeping only schema definitions and projection helpers.
- **Minimal Additions:**
  - *Proposed:* `ProgrammaticJob.declaredFacts` on [`ProgrammaticJob.ts`](../../packages/harness-model/src/session/jobs/ProgrammaticJob.ts) (222 LOC) for declarations authored inside `scheme_repl`.
  - Projection functions reading `CompletionExpectation.responseCalls` (`ResponseCall[]`, [`ResponseCall.ts`](../../packages/harness-model/src/session/expectations/ResponseCall.ts)) + `ProgrammaticJob.declaredFacts`.
- **Honest Contract & Edge Cases:**
  - **Prompt prefix cache:** `update_metadata` stays append-only on the model wire with a synthetic empty `tool` result derived from `responseCalls`.
  - **History stripping:** `context_need` stays stripped from model history.
  - **Invalid args (`failedKeeps`):** malformed or schema-failing args fall back silently to the previous valid value without failing the round.
  - **`content_filter` guard:** when [`CompletionExpectation.finishReason`](../../packages/harness-model/src/session/expectations/CompletionExpectation.ts#L159-L161) is `content_filter` (or a `ResponseCall.dropReason` is non-empty), do not apply partial/truncated declarative facts.
  - **Legacy replay:** keep read compatibility for historical serialized `ContextNeedToolJob` nodes in old snapshots until migration drops them, without minting new instances.
- **Verification Gate:**
  - `update-metadata.test.ts`, `context-need.test.ts`, `prompt-prefix-stability.test.ts`, and `scheme_repl` declared-fact tests pass.
  - Zero new `ContextNeedToolJob` or void `update_metadata` `SystemToolJob` rows are admitted during a turn.

---

### Step 2 — Linear Tool Loop + Admit-After-Start Promise Pipelining

- **Goal:** Replace reactive `registerExecutor` `autorun` choreography and persistent `Job.after` graphs with a linear tool-by-tool propagating machine that achieves concurrency via admit-after-start promise pipelining.
- **Deleted / Collapsed:**
  - Reactive scheduling `autorun`s and 11 `this.registerExecutor(...)` registrations in [`SessionOrchestrator.ts`](../../packages/harness/src/server/daemon/session/SessionOrchestrator.ts) (**2,081 LOC** total; major collapse) and supporting machinery in [`packages/expectations/src/executor/orchestrator.ts`](../../packages/expectations/src/executor/orchestrator.ts) (**481 LOC**).
  - Persistent `Job.after` dependency wiring across call scheduling paths.
- **Minimal Additions:**
  - Single linear loop step: admit tool `i`, start its flight (recording lane/path dependency promises), immediately admit tool `i + 1`, and `await settleDeps` right before executing tool `i + 1`.
  - *Proposed:* `LaneTainted` status emitted when a mutating/destructive call fails or is denied in lane `L`.
  - *Proposed:* `writeFileAdmitSnap` captured after dependency settlement.
- **Honest Contract & Edge Cases:**
  - **Approval ordering:** human approval continues to serialize strictly via [`SequenceJob.approvalHead`](../../packages/harness-model/src/session/jobs/SequenceJob.ts#L28-L41); pipelined admission never reorders or bypasses the active approval head.
  - **`shell` root barrier:** `shell` occupies the `["local"]` root lane barrier, serializing conflicting local filesystem mutations around shell invocations.
  - **Write snapshot timing:** compute `writeFileAdmitSnap` and persist the durable pre-dispatch `intent` strictly **after** `await settleDeps`, so `priorContent` / `priorBlobJson` reflects the true pre-write file state rather than a stale admission-time read.
  - **Lane tainting:** failure or `deny` on a mutating/destructive call in lane `L` taints subsequent **mutating and destructive** calls in lane `L` (`LaneTainted`); **read queries continue executing**.
  - **`content_filter` guard:** abort admission of calls on completions with `finishReason === "content_filter"` or non-empty `dropReason`.
- **Verification Gate:**
  - Concurrent read/read execution overlaps; conflicting write/write and `shell` barriers serialize in wire order.
  - Mutating failure taints subsequent writes/deletes on the same lane while reads proceed.
  - Approval cursor (`approval-cursor.test.ts`), `writeFileAdmitSnap` post-`settleDeps`, and `pnpm test:session-runtime` pass.

---

### Step 3 — Rust Sans-I/O `harness-core` + Arrival `0.14.6` Boundary

- **Goal:** Extract the external session/turn control FSM into a pure Sans-I/O Rust crate (`harness-core`) while keeping programmable internals on `@here.build/arrival` `0.14.6`.
- **Deleted / Collapsed:**
  - Duplicated TypeScript turn/session FSM reducer branches scattered across [`SessionDaemon.ts`](../../packages/harness/src/server/daemon/session/SessionDaemon.ts) (**1,904 LOC**) and [`SessionOrchestrator.ts`](../../packages/harness/src/server/daemon/session/SessionOrchestrator.ts) (**2,081 LOC**).
- **Minimal Additions:**
  - New crate at `packages/inhuman/rust` (NOT `packages/quickdraw/rust`), published with prebuilt `.wasm` as `@inhuman.tools/harness-core` for Node, `kley`, and Web, and linked natively by [`packages/quickdraw/rust/qd`](../../packages/quickdraw/rust/qd).
  - Clean host boundary onto `@here.build/arrival` `0.14.6` (`RustExecSession`, `Σ`, `resumeExec`, `HostSlab`, `MemoryEffectLog` / `burst`) for `scheme_repl`, `scheme_watch`, `compact.scm`, hooks, and plugins.
- **Honest Contract & Edge Cases:**
  - **No `cargo` for JS consumers:** publish prebuilt `.wasm` artifacts inside `@inhuman.tools/harness-core` so Node and `kley` install cleanly without a Rust toolchain.
  - **Arrival `onCrossing` constraint:** `onCrossing` in Arrival `0.14.6` is synchronous `void`; durable pre-dispatch `intent` barriers MUST execute inside `async hostImpl` capabilities or `RunContext.membraneClosure`, never inside `onCrossing`.
  - **Single source of truth for transitions:** TypeScript hosts execute commands returned by `harness-core` and feed back events; no shadow FSM flags in TS.
- **Verification Gate:**
  - `cargo test` in `packages/inhuman/rust` and native link build in `packages/quickdraw/rust/qd` succeed.
  - WASM parity tests in Node and Web match native Rust outputs on the same event traces.
  - Durable `intent` barrier test confirms crash before `hostImpl` completion recovers cleanly; `pnpm test:session-runtime` passes.

---

### Step 4 — Extract System Plugins to `plugins/` + Fix SDK README

- **Goal:** Move remaining system plugins out of core into dedicated packages under [`plugins/`](../../plugins/) for isolated testing while keeping "monolith in mind" (core may recognize well-known plugin entities/behaviors).
- **Deleted / Collapsed:**
  - [`packages/harness/src/builtin-tools/`](../../packages/harness/src/builtin-tools/) (~**623 remaining non-test LOC**: `scheme-repl/register.ts` 68, `web-search/web-search.ts` 21, `web-search/web-extract.ts` 34, `named-agents/agent-catalog.ts` 201, `metadata/context-recall.ts` 29, `shell/job-stop.ts` 22, plus registration/envelope glue `catalog-entry.ts` 44, `index.ts` 91, `pretty-mcp-toolkit.ts` 105, `schemas/tool-result.ts` 8; `context-need.ts` 48 and `update-metadata.ts` 36 are already collapsed in Step 1).
  - Duplicate stub under [`packages/harness/src/server/system-plugins/`](../../packages/harness/src/server/system-plugins/) (`index.ts` 26, `named-agents/agent-catalog.ts` 15).
- **Minimal Additions:**
  - Dedicated workspace packages under `plugins/` for `scheme-repl`, `web-search`, `named-agents`, and remaining `metadata` (`context_recall`, `job_stop`) tools.
  - Update [`packages/harness-plugin-sdk/README.md`](../../packages/harness-plugin-sdk/README.md) (161 LOC) to eliminate drift around `PackPluginCatalogHost` vs `HostRuntimePluginCatalog` and CLI loading semantics.
- **Honest Contract & Edge Cases:**
  - **Retain `PackPluginCatalogHost`:** keep [`PackPluginCatalogHost`](../../packages/harness/src/extensions/pack-plugin-host.ts) (146 LOC) as the host catalog for now — do not introduce a second plugin loader.
  - **Well-known identities preserved:** tool names, permission classes, continuation policies, and session state keys remain unchanged so existing transcripts and grants keep working.
  - **Isolated tests:** each extracted plugin runs its own unit/contract tests against `@inhuman.tools/plugin-sdk` without booting `KernelDaemon`.
- **Verification Gate:**
  - `packages/harness/src/builtin-tools/` and `server/system-plugins/` are removed (or reduced strictly to core well-known constants if needed).
  - Extracted plugins pass standalone tests plus `pack-plugins.test.ts` and `pnpm test:session-runtime`.
  - `packages/harness-plugin-sdk/README.md` matches the live `PackPluginCatalogHost` behavior.

---

### Step 5 — Native Node HBA Lifecycle & Intent Primitives

- **Goal:** Standardize resource lifetime, keying, signals, and multi-step async intents on native Node + TypeScript `7.1.2` HBA concepts without DOM leakage or `Proxy` traps.
- **Deleted / Collapsed:**
  - Bespoke cleanup arrays, manual `AbortController`/timer maps, and ad-hoc inflight guards duplicated across [`KernelDaemon.ts`](../../packages/harness/src/server/daemon/kernel/KernelDaemon.ts) (**5,070 LOC**), [`SessionDaemon.ts`](../../packages/harness/src/server/daemon/session/SessionDaemon.ts) (**1,904 LOC**), and [`behavior-host.ts`](../../packages/harness/src/server/daemon/session/behavior-host.ts) (**626 LOC**).
- **Minimal Additions:**
  - Core primitives: `HbaModel`, `DisposableBag` (implementing `[Symbol.dispose]()`), `KeyedHandles`, `ExternalSignal`, `AsyncIntent` / `SteppedIntent`, and explicit MDD invariants.
- **Honest Contract & Edge Cases:**
  - **No `Proxy` over `#private`:** never `Proxy`-wrap `this` on classes using ES `#private` fields; pass `ctx` explicitly or use factory helpers.
  - **No DOM globals:** strictly Node-safe (no `window`, `document`, `EventTarget` DOM assumptions).
  - **Plugin boundary:** third-party plugins never inherit MobX or HBA classes; they continue to consume plain context objects from `@inhuman.tools/plugin-sdk`.
  - **TypeScript `7.1.2`:** rely on native `using` / `Disposable` semantics cleanly across builds.
- **Verification Gate:**
  - Migrated daemon subsystems dispose cleanly with zero leaked handles/timers (`memory-lifetime.test.ts`, `multi-kernel-lifecycle.test.ts`).
  - Public exports of `@inhuman.tools/plugin-sdk` contain zero MobX/HBA base class inheritance requirements.

---

### Step 6 — Declarative Multi-Surface UI Slots (`SlotId` + `UiNode`)

- **Goal:** Replace hardcoded plugin progress parsers and tool-name sets with a small closed semantic AST (`SlotId` + `UiNode`, 8–10 node variants) broadcast over a `ui_slots` LiveShape lane.
- **Deleted / Collapsed:**
  - [`packages/harness-transcript/src/plugin-progress.ts`](../../packages/harness-transcript/src/plugin-progress.ts) (**214 LOC**).
  - Hardcoded `TASK_TOOLS` and `GOAL_TOOLS` sets in [`packages/harness-transcript/src/tape-read.ts`](../../packages/harness-transcript/src/tape-read.ts#L402-L403) (**1,025 LOC** total) and corresponding special-case checks in [`surfaces/web/src/__stories__/scenes.ts`](../../surfaces/web/src/__stories__/scenes.ts#L65-L66).
- **Minimal Additions:**
  - Closed `UiNode` schema (8–10 semantic variants, validated in `harness-contract`) and `SlotId` registry.
  - `ui_slots` LiveShape lane populated by plugin projections (starting with `tasks` and `goal`).
  - Native renderers: Ratatui widget renderer in [`packages/quickdraw/rust/qd`](../../packages/quickdraw/rust/qd) and `<UiNodeView />` in `surfaces/web`.
- **Honest Contract & Edge Cases:**
  - **Closed AST discipline:** resist adding layout CSS or arbitrary HTML/JSX escape hatches; new plugin UIs compose the existing 8–10 semantic variants.
  - **Rewind safety:** because `ui_slots` derives from durable scoped state, rewind/truncation replaces slot state atomically without inventing synthetic events (preserving the invariant previously hand-coded in `plugin-progress.ts`).
- **Verification Gate:**
  - `tasks` and `goal` render identically across Web (`<UiNodeView />`) and TUI (`qd` Ratatui).
  - `plugin-progress.ts`, `TASK_TOOLS`, and `GOAL_TOOLS` are deleted with zero remaining references.

---

### Step 7 — Thin Stateless ACP / UHP Adapters

- **Goal:** Expose ACP and UHP protocols as thin, stateless projections over existing internal contracts instead of maintaining parallel protocol state machines.
- **Deleted / Collapsed:**
  - Any duplicated session/transcript translation layers or stateful protocol caches introduced ahead of `harness-core` and `ui_slots`.
- **Minimal Additions:**
  - Stateless ACP and UHP adapter modules translating strictly between wire frames and:
    1. `runtime.*` oRPC v2 procedures,
    2. `harness-core` events, and
    3. `ui_slots` LiveShape snapshots/deltas.
- **Honest Contract & Edge Cases:**
  - **Zero adapter-owned truth:** reconnecting clients rebuild state purely from `runtime.*` + `ui_slots` + `harness-core` event streams.
  - **No leakage into core:** protocol-specific quirks stay inside the adapter package; `harness-core` and plugins remain protocol-agnostic.
- **Verification Gate:**
  - Contract tests confirm adapter restart mid-turn produces identical client views from durable state + `ui_slots` without lost events.
  - End-to-end `pnpm test:session-runtime` passes.

---

## 5. Cross-Step Verification Matrix

Every step lands behind its own focused gate plus the shared invariants below:

| Gate | Protects |
| :--- | :--- |
| `pnpm test:session-runtime` (`kley` gate) | Turn/session runtime contract across build + [`scripts/session-runtime.test.mjs`](../../scripts/session-runtime.test.mjs) |
| Net-LOC & dead-path check | Confirms every step deletes/collapses the target files rather than keeping a parallel path |
| Dockerless PGlite pool + `NodeFS` `SIGKILL` check | Step 0 storage durability and fast CI test execution |
| `prompt-prefix-stability.test.ts` + `failedKeeps` | Step 1 wire-contract cache stability and silent fallback |
| `approval-cursor.test.ts` + `LaneTainted` + `shell` barrier | Step 2 concurrency correctness and post-`settleDeps` `writeFileAdmitSnap` |
| `cargo test` + WASM parity + `hostImpl` crash test | Step 3 `harness-core` parity and Arrival `0.14.6` durability boundary |
| Standalone plugin tests + `pack-plugins.test.ts` | Step 4 isolation and `PackPluginCatalogHost` compatibility |
| `memory-lifetime.test.ts` + `multi-kernel-lifecycle.test.ts` | Step 5 HBA disposal and zero leaked handles |
| Web `<UiNodeView />` + `qd` Ratatui snapshot tests | Step 6 parity across closed `UiNode` AST |
| Stateless adapter restart test | Step 7 zero adapter-owned state |
