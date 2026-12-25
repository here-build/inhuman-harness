# `@inhuman.tools/chunked-websocket`

Transparent WebSocket message chunking: splits binary and text messages over 1 MiB into reassemblable chunks (compatible with `workerd` frame size limits).

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/chunked-websocket
```

## Entry points

- `@inhuman.tools/chunked-websocket` — shared chunk framing and protocol helpers
- `@inhuman.tools/chunked-websocket/client` — client-side chunking wrapper
- `@inhuman.tools/chunked-websocket/server` — server-side reassembly wrapper

## License

[MIT](./LICENSE.md).
