# `@inhuman.tools/harness-peer`

Browser- and React-Native-safe sync peer for the Inhuman Harness daemon: Electric/LiveShape subscriptions (`RoomConnection`), presence awareness, and `waitForSync`. Zero `node:` or `ws` imports.

Requires **Node.js 22+** (or modern browser / React Native WebSocket environment).

## Install

```sh
npm install @inhuman.tools/harness-peer
```

## Entry points

- `@inhuman.tools/harness-peer` — `RoomConnection`, `waitForSync`, `detachLocalPresence`, `destroyRoomConnection`
- `@inhuman.tools/harness-peer/frames` — wire frame encoders/decoders and `applyNodeShapeDelta`
- `@inhuman.tools/harness-peer/awareness` — local awareness frame encoder

## License

[MIT](./LICENSE.md).
