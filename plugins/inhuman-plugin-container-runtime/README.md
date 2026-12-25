# `@inhuman.tools/plugin-container-runtime`

DMZ-safe L3 container workspace runtime plugin for `@inhuman.tools/harness`.

Exposes the same well-known interchangeable workspace tools as `@inhuman.tools/plugin-machine-runtime` (`read_file`, `list_dir`, `glob`, `grep`, `write_file`, `edit_file`, `shell`) and the shared coding bots (`quick-search`, `explore`, `implementer`, `test-writer`, `security-auditor`, `design-writer`, `design-reviewer`, `reviewer`) over an internal L3 HTTP runner — with **zero** `/var/run/docker.sock` access and **zero** host filesystem imports.

## Usage

```ts
import {
  CONTAINER_RUNTIME_PLUGIN_NAME,
  createContainerRuntimePlugin,
} from "@inhuman.tools/plugin-container-runtime";

const plugin = createContainerRuntimePlugin({
  runnerUrl: process.env.HARNESS_RUNNER_URL,
  token: process.env.HARNESS_RUNNER_TOKEN,
  timeoutMs: 30_000,
});
```

When `runnerUrl` is omitted or empty, the plugin degrades cleanly to a no-op (registers zero tools and zero bots) so the harness server stays in pure `kind: "virtual"` mode.

## Mutual Exclusion

Both `@inhuman.tools/plugin-machine-runtime` (host runtime) and `@inhuman.tools/plugin-container-runtime` (containerized runtime) claim `exclusiveSlots: ["workspace-environment"]`, ensuring at most one workspace runtime is active per project.

## Runner HTTP Contract

All requests are `POST` JSON with `Authorization: Bearer <token>` (when configured) and `X-Harness-Project-Id`, `X-Harness-Workspace`, `X-Harness-Kernel-Id` headers:

- `POST /v1/files/read` `{ path, maxBytes? }` -> `{ path, content, bytes, truncated? }`
- `POST /v1/files/write` `{ path, content, createDirs }` -> `{ ok: true, path, bytes }`
- `POST /v1/files/list` `{ path, recursive }` -> `{ path, entries: [{ name, path, kind, bytes? }] }`
- `POST /v1/cells/exec` `{ runtime: "command", command, cwd?, env?, timeoutMs }` -> `{ exitCode, stdout, stderr, durationMs, timedOut? }`
