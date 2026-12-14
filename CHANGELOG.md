# Changelog

All notable changes to the public `@inhuman.tools/*` packages and `inhuman` CLI are documented here.

## 0.5.4 (plus `@inhuman.tools/substrate@0.10.2`, `@inhuman.tools/arrival-manifold@0.9.3`, `@inhuman.tools/harness-sdk@0.5.3`, `@inhuman.tools/scheme-program@0.5.3`, `@inhuman.tools/policy@0.5.2`, `@inhuman.tools/plugin-sdk@0.5.2`, `@inhuman.tools/scheme-watch@0.5.2`, `@inhuman.tools/env-capability-{dotprompt,meta-reactivity,module-prompt}@0.5.2`)

- Upgraded `@here.build/arrival*` dependencies across all workspaces to `^0.12.0` (schema-first provenance, R14).
- Migrated all `EnvCapability` definitions off `ProvenanceRole` (`provenance: "source" | "pipe" | "sink"`) to orthogonal `effectful: false` + `z.pipe(...)` and void `output: []` contracts.
- Updated `policy/classifier` sink callbacks in `@inhuman.tools/policy` (`classifier/*`, `soft-deny/*`, `bypass/judge`) to `sz.lambda({ outOfTime: true })` with `output: []` and added dedicated `outOfTime` lifecycle tests.
- Migrated `buildWireframe` consumers (`@inhuman.tools/scheme-program` and `@inhuman.tools/harness`) from `Classifier.roleOf` to `Classifier.metaOf`.
- Marked pure hidden verbs (`__mcp-display`, `dotprompt/parse`, `arrival-manifold` normalizers, pure `behavior/*`) as `effectful: false` + `z.pipe(...)`, while keeping `s/*` validators as pure attestation genesis (`effectful: false`, unpiped).

## 0.5.1 (plus `@inhuman.tools/substrate@0.10.1`)

- Upgraded `@here.build/arrival*` dependencies across all workspaces to `^0.11.0` and removed the upstreamed `@here.build/arrival-provenance@0.10.0` patch.
- Adapted `write_file`, `edit_file`, and `shell` in `@inhuman.tools/harness-scheme` to serializable keyword-rest codecs (`keywordTokenCodec` / `decodedKeywordsOf`) to satisfy `arrival@0.11.0`'s `assertResourcePathContractShape` and `canonicalJson` requirements.
- Updated `@inhuman.tools/substrate` (`0.10.1`) `importDoor` handling to match `arrival@0.11.0`'s `import @ scheme/r7rs/syntax is not available.` error.
- Replaced removed `EvalTrace` MobX `entries` observation in `@inhuman.tools/harness-transcript` with `observeTrace` (`enter`/`exit` hooks).

## 0.5.0 (plus `@inhuman.tools/substrate@0.10.0`, `@inhuman.tools/arrival-manifold@0.9.2`)

### Release & Packaging
- Split `@inhuman.tools/qd-{darwin,linux}-{arm64,x64}` binary publishing to `npm publish` with executable permission preservation (`0755`), `type: "commonjs"`, `prepublishOnly` binary checks, and `README.md` + `LICENSE.md` in every tarball.
- Fixed missing runtime dependencies in `@inhuman.tools/harness-sdk` (`@inhuman.tools/harness-commons`, `@types/ws`) and `@inhuman.tools/harness` (`@types/ws`).
- Decoupled `@inhuman.tools/harness-model` from `@inhuman.tools/harness-contract` and removed its duplicate `mobx` `peerDependencies` entry so `pnpm` consumers no longer split `@inhuman.tools/harness-model` into multiple physical instances and crash with duplicate `Model tag "harness:installed-plugin"` registration.
- Added missing runtime dependency `@inhuman.tools/harness-commons` to `@inhuman.tools/harness-tui`, removed dead `packages/harness/src/server/ack-requests.ts` and duplicate `packages/harness/src/server/listen.ts`, and wired `inhuman web` / `inhuman start` (`web-door`) directly to `@inhuman.tools/harness-web-app/server`.
- Added `rm -rf dist` pre-clean to public package build scripts, fixed `!**/__*__/**` tarball exclusions in `arrival-manifold`, `substrate`, `turn`, and `harness-transcript`, and extended `pnpm release:check` to validate all 56 public packages.
- Fixed monorepo-relative `.d.ts` leaks across `@inhuman.tools/rpc-{control,runtime,local}` and `@inhuman.tools/scope-plane-sqlite`, and fixed `@inhuman.tools/plugin-sdk` `types/` packaging, exports, and `AsyncCachedBlobBucket` compatibility under `es2022`.
- Standardized all 56 public manifests (`engines.node`, `repository`, `homepage`, `bugs`, `LICENSE.md`, `README.md`, `!**/__tests__/**`), relaxed `react` (`^19.0.0`) and `mobx` (`^6.16.0`) ranges across all packages, and synchronized `plugins/*/plugin.json` versions (`0.5.0`).
- Added explicit AGPL-3.0-only notice and `THIRD-PARTY-NOTICES.md` for `@inhuman.tools/policy-tirith`'s `tirith` runtime dependency.

### Security & Libraries
- Upgraded `drizzle-orm` (`0.45.4`), `hono` (`4.13.19`), and `@hono/node-server` (`2.1.11`).
- Fixed iterative AST partitioning and guard checks in `@inhuman.tools/policy-bash-disassembler` and `@inhuman.tools/policy`, plus empty-command short-circuiting and closed stdin in `@inhuman.tools/policy-tirith`.
- Fixed `@inhuman.tools/tool-call-normalize` `<think>` tool-call buffering and input validation, `@inhuman.tools/chunked-websocket` malformed frame draining, `@inhuman.tools/statusline` linear line scan, `@inhuman.tools/continuation` empty/fenced vote handling, `@inhuman.tools/activity` metadata validation, and `@inhuman.tools/project-skills` `INHUMAN_HOME` and project `.inhuman/skills` handling.

### CLI, TUI, Web, SDK & OpenAPI
- Added `inhuman --version` (`-v`), `inhuman help [command]` (with stderr + exit code 2 for unknown commands), and `inhuman plugins [--json]`, scoped `--connection`/`--model` to interactive `inhuman` / `inhuman eval` commands, hid TUI-only flags on `inhuman help eval`, and added `--help`/`-h` (exit 0) to `arrival-manifold`.
- Tightened CLI validation and exit codes (`2` for invalid `--port` bounds `1..65535`, non-TTY TUI fast-fail, `http://`/`https://` URL checks on `mcp add`, non-TTY OAuth flow cancellation, and `-y`/`--yes` requirement for destructive non-TTY actions).
- Fixed relative path plugin installs, durable uninstalled-seed opt-out (`inhumanRemovedSeeds`), and plugin load warnings; fixed `arrival-manifold` symlinked `bin` entry resolution.
- Suppressed spurious TUI stderr dump on clean exit, guarded OS Unix domain socket path limits with clear errors, surfaced explicit HTTP 401 token errors in `harness-peer`/`harness-sdk`, wired `inhuman web` to `@inhuman.tools/harness-web-app/server` (favicon + compression + aligned `/rpc/*` and `/assets/sessions/*` 401 JSON errors), updated `docs/server-installation.md` for oRPC v2 and `S3BlobBucket`, and added `bearerAuth` + `info.license` to `@inhuman.tools/harness-contract` OpenAPI output.

### Server Contour & Reference Deployment
- Added runnable drop-in reference server template ([`examples/reference-server/`](examples/reference-server/)) with Caddy + Hono gateway + `PortableHarnessServer` + PostgreSQL 18 + ElectricSQL + RustFS S3 and `pnpm test:reference-server` tarball/Docker E2E suite (`scripts/reference-server-e2e.mjs`).
- Fixed `S3BlobBucket.put` under Node 22 + `undici@8` by removing the manual `content-length` header (`UND_ERR_INVALID_ARG`).
- Fixed `runtime.turns.start` `idempotencyKey` replay while a turn is running in `SessionDaemon.startTurn`, returning the existing `turnId` or `409 CONFLICT` (`CommandIdConflictError`) on mismatched input.
- Fixed `parentSessionId`, `parentCallId`, and `depth` propagation from `AgentSpec` through `sessionColumns` to PostgreSQL/SQLite `sessions` and the `child_sessions` LiveShape lane for spawned workers and session-scoped bots.
- Fixed Caddy multi-wildcard routing regex in `docs/server-installation.md` and `examples/reference-server/Caddyfile`.
