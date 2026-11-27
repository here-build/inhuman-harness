# `@inhuman.tools/harness-tui`

Terminal shell for the Inhuman Harness daemon: Tea state machine, Ratatui paint pipeline (`@inhuman.tools/qd-*`), and host/worker bridge.

Requires **Node.js 22+**. Prebuilt `qd` binaries are pulled via optional platform packages on macOS/Linux (`darwin`/`linux`, `arm64`/`x64`).

## Install

```sh
npm install @inhuman.tools/harness-tui
```

## Entry point

- `@inhuman.tools/harness-tui` — `attachTui` terminal client attachment helper (used by the `inhuman` CLI)

## License

[MIT](./LICENSE.md).
