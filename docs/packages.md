# Package map

Start with `inhuman` to run the product. Choose an SDK or standalone library
when embedding part of it. A package being public in its manifest does not
promise a stable API or independent support; check its README, exports, and
requirements before depending on it. “Private” below means the manifest excludes
it from npm publishing.

## Repository layout

- `surfaces/` — executable products (`inhuman` CLI with its `rust/` crate, `tui`, `web`, `harness-relay`).
- `plane/` — wire contract, PostgreSQL/PGlite/Electric storage & readonly projections, WS peer, oRPC v2 routers, ACP/UHP protocols, and client SDKs.
- `runtime/` — daemon, `harness-core` WASM wrapper, reactive models, turn/scheme runtime, policy engine, activity/continuation/statusline libraries, and provider/plugin SDKs.
- `ui/` — shared React primitives, transcript renderer, tool formatter, and the `quickdraw` Rust/Ratatui terminal engine + platform binary packages.
- `env-capabilities/` — Arrival environment capabilities (dotprompt, meta-reactivity, module-prompt, decision adapters).
- `plugins/` — Inhuman system and product plugin packs (including `inhuman-plugin-documents/rust`).
- `other-harness-integrations/` — private adapters for external harnesses grouped by target (`aider`, `continue`, `crush`, `openclaw`, `opencode`, `pi`).
- `extras/` — standalone extras (`arrival-manifold`, `skill-to-program`).
- `internal/` — private ESLint and TypeScript configs (`@-internal-/*`).

## Flagship

| Package | Source | Purpose |
| --- | --- | --- |
| `inhuman` | [CLI](../surfaces/inhuman) | Terminal and web clients, daemon lifecycle, remote access, ACP stdio, MCP and plugin commands (`rust/` holds `harness-core`) |

The [root README](../README.md) covers installation and first use.

## Extension and integration entry points

| Package | Source | Use it for |
| --- | --- | --- |
| `@inhuman.tools/plugin-sdk` | [Plugin SDK](../runtime/harness-plugin-sdk) | Plugin tools, actions, `WorkspaceEnvPort`/`activateProject`, and optional environment capabilities |
| `@inhuman.tools/harness-provider-sdk` | [Provider SDK](../runtime/harness-provider-sdk) | Model-provider registration and capability contracts |
| `@inhuman.tools/harness-sdk` | [Node SDK](../plane/harness-sdk) | Connect to the daemon over a Unix socket (`projectionOnlyScope: true` by default) and use launch helpers |
| `@inhuman.tools/harness-client` | [Typed client](../plane/harness-client) | Use the daemon contract with a supplied transport |
| `@inhuman.tools/harness-peer` | [Sync peer](../plane/harness-peer) | Browser-safe session sync, awareness, and `LiveShape` transport |
| `@inhuman.tools/harness-contract` | [RPC contract](../plane/harness-contract) | Wire schemas, PostgreSQL/PGlite Drizzle migrations, and generated [OpenAPI 3.1 specification](../plane/harness-contract/spec/README.md) |
| `@inhuman.tools/harness-protocols` | [Protocols](../plane/harness-protocols) | Stateless ACP (JSON-RPC 2.0) and UHP v1 protocol adapters |
| `@inhuman.tools/rpc-core`, `rpc-runtime`, `rpc-control`, `rpc-local` | [rpc-core](../plane/rpc-core) | Modular oRPC v2 error taxonomy, Zod schemas, flow engine, and plane contracts (`runtime.*`, `control.*`, `local.*`) |
| `@inhuman.tools/arrival-manifold` | [MCP manifold](../extras/arrival-manifold) | Present multiple MCP servers through a Scheme REPL tool; released separately |
| `@inhuman.tools/tool-call-normalize` | [Normalizer](../runtime/tool-call-normalize) | Normalize streamed and batch model tool-call dialects |

Core policy and status libraries live under [runtime/](../runtime): `policy`,
`policy-bash-disassembler`, `policy-tirith` (which depends on `tirith`, licensed under AGPL-3.0-only),
`statusline`, `activity`, and `continuation`.

Private adapters for external harnesses (`aider`, `continue`, `crush`,
`openclaw`, `opencode`, `pi`) live under
[other-harness-integrations/](../other-harness-integrations), grouped by target
harness. Some are wrappers rather than native host plugins; read the specific
adapter README before using one.

[plugins/](../plugins) contains the extracted system plugins (`plugin-metadata`,
`plugin-named-agents`, `plugin-scheme-repl`, `plugin-web-search`) and product
packs (`plugin-tasks`, `plugin-fusion`, `plugin-goal`, `plugin-offload-tingle`,
`plugin-machine-runtime`, `plugin-system-bots`, plus private `plugin-cua` and
`plugin-documents`). Read each pack's README before depending on it directly.

## Implementation packages

These packages compose the product or support its runtime. Public manifests
allow publishing dependencies needed by `inhuman`; choose them directly only
when their documented interface fits your use case.

| Source | Packages and responsibilities |
| --- | --- |
| [runtime/harness](../runtime/harness) | `@inhuman.tools/harness` (and `@inhuman.tools/harness/server`): daemon, runtime, providers, sync composition, UHP v1 HTTP/SSE routes, and portable multi-tenant server entry (`createPortableHarnessServer`, `MultiKernelRegistry`, `EncryptedSecretsVault`, `HostRuntimePluginCatalog`, `AsyncCachedBlobBucket`) |
| [runtime/harness-core](../runtime/harness-core) | Prebuilt WASM bindings for the Sans-I/O Rust `harness-core` crate in `surfaces/inhuman/rust` |
| [surfaces/tui](../surfaces/tui), [surfaces/web](../surfaces/web) | Terminal client and browser client with loopback web server |
| [surfaces/harness-relay](../surfaces/harness-relay) | Private Cloudflare remote-access relay |
| [ui/quickdraw](../ui/quickdraw) | Internal terminal rendering engine (`rust/` Ratatui `qd` + `irosashi`) |
| [ui/qd-*](../ui) | `@inhuman.tools/qd-{darwin,linux}-{arm64,x64}`: prebuilt native renderer binaries produced by release CI |
| [ui/pretty-mcp](../ui/pretty-mcp) | Human-readable MCP and toolkit call summaries used by the clients |
| [ui/harness-transcript](../ui/harness-transcript), [ui/harness-ui](../ui/harness-ui) | Public React UI primitives and session transcript components bundled into the web client |
| [runtime/harness-model](../runtime/harness-model), [runtime/model](../runtime/model), [runtime/harness-commons](../runtime/harness-commons) | Document models, reactive entity kernel (`Model`, `DocumentContainer`), shared prompt brands, and disposal guard |
| [runtime/harness-scheme](../runtime/harness-scheme) | Session Scheme runtime; only its documented browser entry points are browser-safe |
| [runtime/turn](../runtime/turn), [runtime/substrate](../runtime/substrate), [runtime/scheme-program](../runtime/scheme-program), [runtime/scheme-watch](../runtime/scheme-watch) | Turn processing, REPL teaching/replay, and program/watch tools |
| [runtime/expectations](../runtime/expectations), [runtime/decision-protocol](../runtime/decision-protocol) | Work expectations, jobs, executor, and structured decision protocol |
| [runtime/harness-diagnostics](../runtime/harness-diagnostics), [runtime/error-with-invariant](../runtime/error-with-invariant) | Process logging, debug gates, and invariant error helper |
| [runtime/project-instructions](../runtime/project-instructions), [runtime/project-skills](../runtime/project-skills) | Discover instruction files and skill drawers |
| [env-capabilities/](../env-capabilities) | Dotprompt, meta-reactivity, module-prompt, and decision capabilities (Jev/Sage/structured adapters are private) |
| [plane/chunked-websocket](../plane/chunked-websocket) | WebSocket chunk transport |
| [plane/scope-plane](../plane/scope-plane), [plane/scope-plane-postgres](../plane/scope-plane-postgres), [plane/scope-plane-electric](../plane/scope-plane-electric) | Canonical `HarnessKvStore`, readonly MobX plane views, PostgreSQL / embedded PGlite (`@inhuman.tools/scope-plane-postgres/pglite`), and ElectricSQL storage/shape adapters |
| [internal/](../internal) | Private ESLint and TypeScript configuration packages |

For source setup and checks, see [CONTRIBUTING.md](../CONTRIBUTING.md). For the
standard to apply when exposing a package to consumers, see
[package guidelines](package-guidelines.md).
