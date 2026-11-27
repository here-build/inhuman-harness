# Changelog

All notable changes to the public `@inhuman.tools/*` packages and `inhuman` CLI are documented here.

## 0.5.0 (plus `@inhuman.tools/substrate@0.10.0`, `@inhuman.tools/arrival-manifold@0.9.2`)

### Release & Packaging
- Split `@inhuman.tools/qd-{darwin,linux}-{arm64,x64}` binary publishing to `npm publish` with executable permission preservation (`0755`), `type: "commonjs"`, `prepublishOnly` binary checks, and `README.md` + `LICENSE.md` in every tarball.
- Fixed missing runtime dependencies in `@inhuman.tools/harness-sdk` (`@inhuman.tools/harness-commons`, `@types/ws`) and `@inhuman.tools/harness` (`@types/ws`), and moved `typescript` out of `@inhuman.tools/turn` runtime dependencies.
- Decoupled `REASONING_EFFORTS` into `@inhuman.tools/harness-commons` so `@inhuman.tools/plugin-sdk` and `@inhuman.tools/env-capability-dotprompt` do not pull in server storage schemas.
- Fixed monorepo-relative `.d.ts` leaks across `@inhuman.tools/rpc-{control,runtime,local}` and `@inhuman.tools/scope-plane-sqlite`, and fixed `@inhuman.tools/plugin-sdk` `types/` packaging, exports, and `AsyncCachedBlobBucket` compatibility under `es2022`.
- Standardized all 56 public manifests (`engines.node`, `repository`, `homepage`, `bugs`, `LICENSE.md`, `README.md`, `!**/__tests__/**`), relaxed `react` (`^19.0.0`) and `mobx` (`^6.16.0`) peer/dependency ranges, and synchronized `plugins/*/plugin.json` versions (`0.5.0`).
- Added explicit AGPL-3.0-only notice and `THIRD-PARTY-NOTICES.md` for `@inhuman.tools/policy-tirith`'s `tirith` runtime dependency.

### Security & Libraries
- Upgraded `drizzle-orm` (`0.45.4`), `hono` (`4.13.19`), and `@hono/node-server` (`2.1.11`).
- Fixed iterative AST partitioning and guard checks in `@inhuman.tools/policy-bash-disassembler` and `@inhuman.tools/policy`, plus empty-command short-circuiting and closed stdin in `@inhuman.tools/policy-tirith`.
- Fixed `@inhuman.tools/tool-call-normalize` `<think>` tool-call buffering and input validation, `@inhuman.tools/chunked-websocket` malformed frame draining, `@inhuman.tools/statusline` linear line scan, `@inhuman.tools/continuation` empty/fenced vote handling, `@inhuman.tools/activity` metadata validation, and `@inhuman.tools/project-skills` `INHUMAN_HOME` handling.

### CLI, TUI, Web, SDK & OpenAPI
- Added `inhuman --version` (`-v`), `inhuman help [command]`, and `inhuman plugins [--json]`, and scoped `--connection`/`--model` to interactive `inhuman` / `inhuman eval` commands.
- Tightened CLI validation and exit codes (`2` for invalid `--port` bounds `1..65535`, non-TTY TUI fast-fail, `http://`/`https://` URL checks on `mcp add`, non-TTY OAuth flow cancellation, and `-y`/`--yes` requirement for destructive non-TTY actions).
- Fixed relative path plugin installs, durable uninstalled-seed opt-out (`inhumanRemovedSeeds`), and plugin load warnings; fixed `arrival-manifold` symlinked `bin` entry resolution.
- Suppressed spurious TUI stderr dump on clean exit, guarded OS Unix domain socket path limits with clear errors, surfaced explicit HTTP 401 token errors in `harness-peer`/`harness-sdk`, added favicon + compression on the loopback web server, aligned `/rpc/*` and `/assets/*` 401 JSON errors, and added `bearerAuth` + `info.license` to `@inhuman.tools/harness-contract` OpenAPI output.
