# `@inhuman.tools/harness`

Core runtime, daemon (`HarnessDaemon`), portable multi-tenant server (`@inhuman.tools/harness/server`), providers, tool catalog, and SQLite reactivity plane for the Inhuman Harness.

Requires **Node.js 22.13.0+**.

## Install

```sh
npm install @inhuman.tools/harness
```

## Entry points

| Import | Purpose |
| --- | --- |
| `@inhuman.tools/harness` | Light client/lifecycle facade (`daemonRunning`, `ensure`, `stop`, `hostAllowed`, `originAllowed`, `fileInsideRoots`); the loopback web server (`listenWebApp`) lives in `@inhuman.tools/harness-web-app/server` |
| `@inhuman.tools/harness/server` | Portable stateless HTTP + WS multi-tenant server (`createPortableHarnessServer`, `MultiKernelRegistry`, `EncryptedSecretsVault`, `HostRuntimePluginCatalog`, `S3BlobBucket`, `AsyncCachedBlobBucket`, `SERVER_PROVIDERS`) |
| `@inhuman.tools/harness/daemon` | Resident daemon binary and `HarnessDaemon` server entrypoint |
| `@inhuman.tools/harness/testkit` | Daemon and mock OpenAI-compatible test harness utilities |

See the [server installation guide](https://github.com/here-build/inhuman-harness/blob/main/docs/server-installation.md) for deployment architecture and PostgreSQL + ElectricSQL setup.

## License

[MIT](./LICENSE.md).
