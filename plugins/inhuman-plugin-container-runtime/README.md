# `@inhuman.tools/plugin-container-runtime`

DMZ-safe L3 container workspace runtime plugin for `@inhuman.tools/harness/server`.

Communicates with an isolated workspace runner strictly over HTTP (`Authorization: Bearer <token>`) on an internal L3 network — **zero `/var/run/docker.sock` access** and **zero host filesystem access**.

## Usage

```ts
import { HostRuntimePluginCatalog } from "@inhuman.tools/harness/server";
import { createContainerRuntimePlugin } from "@inhuman.tools/plugin-container-runtime";

const catalog = await new HostRuntimePluginCatalog({
  includeSeedPackages: true,
  runtimePlugins: {
    "container-runtime": createContainerRuntimePlugin({
      runnerUrl: process.env.HARNESS_RUNNER_URL,
      token: process.env.HARNESS_RUNNER_TOKEN,
      timeoutMs: 30_000,
    }),
  },
}).warm();
```

When `runnerUrl` is unset or empty, the plugin degrades cleanly to a no-op (registers zero container tools so the server stays in pure `kind: "virtual"` mode).

## Runner HTTP Contract

Every request sends:

- `Authorization: Bearer <token>` (when `token` is configured)
- `X-Harness-Project-Id: <projectId>`
- `X-Harness-Workspace: <workspace>`
- `X-Harness-Kernel-Id: <kernelId>`

Endpoints:

- `POST /v1/files/read` — `{ path, maxBytes? }` → `{ path, content, bytes, truncated? }`
- `POST /v1/files/write` — `{ path, content, createDirs }` → `{ ok: true, path, bytes }`
- `POST /v1/files/list` — `{ path, recursive }` → `{ path, entries: [{ name, path, kind, bytes? }] }`
- `POST /v1/cells/exec` — `{ runtime: "node" | "python" | "command", code?, command?, cwd?, env?, timeoutMs? }` → `{ exitCode, stdout, stderr, durationMs, timedOut? }`
