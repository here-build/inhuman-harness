# `@inhuman.tools/harness-client`

Typed HTTP oRPC v2 client and pure plane WebSocket helpers for the inhuman harness daemon,
built on [`@inhuman.tools/rpc-core`](https://github.com/here-build/inhuman-harness/tree/main/packages/rpc-core),
[`@inhuman.tools/rpc-runtime`](https://github.com/here-build/inhuman-harness/tree/main/packages/rpc-runtime), and
[`@inhuman.tools/rpc-control`](https://github.com/here-build/inhuman-harness/tree/main/packages/rpc-control).

```sh
npm install @inhuman.tools/harness-client
npm install ws   # only for the Node entry point
```

## HTTP oRPC v2 client (Browser, Relay, or Node)

```ts
import { createHarnessClient } from "@inhuman.tools/harness-client";

const client = createHarnessClient({
  baseUrl: "http://127.0.0.1:4242", // or "/m/<machineId>" under Relay
  token,
});

const { sessionId } = await client.runtime.sessions.create({ scope: { kind: "global" } });
const res = await client.fetchAsset(sessionId, "blobs", sha256);
```

## Node, over the daemon's unix socket

```ts
import { createUnixHarnessClient, connectUnixWebSocket } from "@inhuman.tools/harness-client/node";
import { localContract } from "@inhuman.tools/rpc-local";

const client = createUnixHarnessClient({ socketPath: "<kernel>/daemon.sock" });
const local = client.createPlaneClient(localContract);
await local.daemon.shutdown({});

// Pure plane WebSocket (LiveShape + presence)
const ws = await connectUnixWebSocket({
  socketPath: "<kernel>/daemon.sock",
  target: { host: "session", sessionId },
});
```

## Browser or React Native plane WebSockets

Use `connectWebSocket(url)` from the main entry. `harnessUpgradePath(target)` and
`harnessUpgradeUrl(base, target)` build the `/kernel`, `/project?path=...`, or
`/session?sessionId=...` target paths.

The full HTTP contract spec is in
[`packages/harness-contract/spec`](https://github.com/here-build/inhuman-harness/tree/main/packages/harness-contract/spec).

MIT
