# `@inhuman.tools/harness-sdk`

Node.js client SDK for the Inhuman Harness daemon: Unix domain socket client (`Client`), daemon filesystem path helpers (`./paths`), CLI launch/flag helpers (`./launch`), and plain-text work-cell formatters (`./text`).

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/harness-sdk
```

## Entry points

- `@inhuman.tools/harness-sdk` — `Client`, `createUnixRpc`, `openUnixRoom`, `RestoreNotFound`, `RoomNotFound`
- `@inhuman.tools/harness-sdk/paths` — daemon root, socket, and token path helpers
- `@inhuman.tools/harness-sdk/launch` — `--connection`/`--model` flag resolution and terminal continue state
- `@inhuman.tools/harness-sdk/text` — terminal/eval plain-text work cell formatting

## License

[MIT](./LICENSE.md).
