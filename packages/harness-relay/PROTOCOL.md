# Node protocol (daemon connector <-> relay)

For the connector. Everything below is implemented in `src/machine-do.ts`, `src/plane.ts`, and `src/index.ts`; `src/tunnel/protocol.ts` has the control frame types.

## Sockets

The connector opens WebSockets to `wss://<relay>/d/<machineId>/...` with `Authorization: Bearer <WorkOS access token>` (fresh token on every connect). `machineId` matches `^[\w-]{1,64}$`.

| Socket | URL | Count |
|---|---|---|
| control | `/d/<id>/control?name=<display name>` | one; a new one replaces the old (old closes `1012 replaced`) |
| room | `/d/<id>/room<upgrade path and query>` | one per room, dialed on demand |

Every socket speaks chunked framing (`@inhuman.tools/chunked-websocket`, client side `ChunkedWebSocket`): messages over 1 MB are split transparently, text and binary. Expect one `y-pk-reset` text frame from the relay on a socket's first use; the library swallows it.

## Keepalive

Send the text frame `" ping"` (leading space) every 20-30 s on every socket. The edge answers `" pong"` without waking the Durable Object. The library delivers `" pong"` to the application as an ordinary text message; drop it there.

## Control socket: relay -> node

Text JSON frames.

```
{ "t": "open",   "room": "/session?sessionId=s1&path=%2Fwork" }
{ "t": "req",    "id": 12, "method": "GET", "url": "/app/index.html?v=2", "headers": [["accept","text/html"]] }
{ "t": "req",    "id": 13, "method": "POST", "url": "/rpc/runtime/sessions", "headers": [["content-type","application/json"]], "bodyBase64": "eyJzY29wZSI6eyJraW5kIjoiZ2xvYmFsIn19" }
{ "t": "cancel", "id": 12 }
```

- `open`: a browser wants a room and no room socket exists. Dial `/d/<id>/room` + `room` verbatim (path and query exactly as given, then bridge it to the daemon socket with the same path and query). Idempotent: the relay repeats `open` for a room at most every 10 s, and again when the control socket reconnects while browsers wait. Ignore it if the room is already dialed.
- `req`: `url` is the path after `/m/<id>` plus the query:
  - `/rpc/*`: HTTP oRPC v2 methods (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`). Mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`) require fail-closed same-origin `Origin` matching `url.origin` at the relay (missing or cross-origin `Origin` is rejected with `403`). Request bodies are passed via optional `bodyBase64` (omitted when empty or on `GET`/`HEAD`).
  - `/assets/*`: immutable session blobs and visuals (`GET` and `HEAD` only).
  - `/app*`: static web app bundle (`GET` and `HEAD` only).
  - `/file?path=...`: project workspace files (`GET` and `HEAD` only; active web files are hardened to `text/plain` + attachment + sandbox CSP).
  Headers are allowlisted (`accept`, `accept-language`, `cache-control`, `content-type`, `if-*`, `range`, `user-agent`); cookies and `x-relay-*` never arrive. Answer with `head`, binary chunks, `end`.
- `cancel`: the caller went away; abort the local fetch for `id`.

## Control socket: node -> relay

```
{ "t": "head", "id": 12, "status": 200, "statusText": "OK", "headers": [["content-type","text/html"]] }
{ "t": "end",  "id": 12 }
{ "t": "err",  "id": 12, "message": "ENOENT" }
```

Body bytes go as binary frames: `[uint32 big-endian id][bytes]`. Send chunks of 256 KiB or less (`NODE_CHUNK_BYTES`); the transport would split larger ones, but small chunks stream better and keep memory flat. Order: one `head`, any number of chunks, then `end`. `err` (before or after `head`) fails the call: before `head` the browser gets 502 with the message, after `head` the response stream errors. No `head` within 30 s fails the call with 502 and sends `cancel`. `set-cookie` and hop-by-hop headers are dropped by the relay. Statuses `101`, `204`, `205`, `304`, and `HEAD` requests construct the `Response` with a `null` body.

If the control socket drops, every call riding it fails; the relay does not retry.

## Room sockets

- Path: `/d/<id>/room` + the daemon's upgrade path and query (`/kernel`, `/project?path=...`, `/session?...`). Other paths are closed `4400`.
- Room identity: path plus query sorted by name. `/session?sessionId=s&path=p` and `/session?path=p&sessionId=s` are one room. `/session?sessionId=s` and `/session?sessionId=s&path=p` are two.
- Keepalive on relay sockets uses `" ping"` / `" pong"` (handled by Durable Object auto-response without waking the DO), while local UDS sockets use RFC 6455 `ws.ping()`. Room sockets bridge ONLY UTF-8 JSON reactivity plane frames (`shape/*` across the 12 Electric lanes, `presence/*`, and `ping`/`pong`). Browser `{"kind":"ping"}` frames are answered with `{"kind":"pong"}` directly by the relay; daemon JSON `ping`/`pong` frames are dropped at the connector and `routeDaemonPlaneRecord` so idle browsers do not wake. Legacy WS-RPC frames (`i`/`t`/`p`), `pending_asks`, `stream/delta`, and unrecognized frames are dropped.
- Close the room socket when the daemon socket closes. Pass the cause in the close code:
  - daemon refused the upgrade (404 / 400 / 500): close `4000 + status` (`4404`, `4400`, `4500`) with a short reason. The relay forwards that code and reason to the browsers.
  - anything else: any code; browsers get `4504`.
- The relay closes a room socket with `1000 idle` thirty seconds after the last browser leaves, `1000 machine offline` when the control socket has been gone for 60 s, and `1012 replaced` when the connector dials the same room again. Do not redial on `1000`; redial on demand through the next `open`.
- A control socket that drops does not close room sockets by itself. If the connector process dies, its room sockets die with it.

## Browser-visible close codes

| Code | Meaning |
|---|---|
| `4503` `offline` | no control socket (machine off), or it was lost for over 60 s |
| `4504` | the daemon's room socket closed |
| `4400` | not a room the daemon serves |
| `4413` | browser exceeded per-socket subscription/presence/attachment limits (explicit error, never silently dropped) |
| `4404`, `4400`, `4500` | refusal passed through from the connector |

## Shape Subscriptions (`LiveShape` / 12 Electric Lanes)

Room WebSockets support the 12 canonical Electric/LiveShape lanes (`kernel_meta`, `projects`, `connections`, `scope_nodes`, `session_nodes`, `active_sessions`, `recent_sessions`, `child_sessions`, `pending_approvals`, `grants`, `scm_resources`, `ui_slots`) validated by `shapeSubscribeFrameSchema`. Requests for non-canonical lanes (such as `pending_asks`) or invalid parameters are dropped.

Because the daemon sees one socket per room, the relay prefixes each browser's `subscriptionId` with `<clientTag>:` (`clientTag` is 12 random hex characters per browser socket) on outbound `shape/subscribe` and `shape/unsubscribe` frames, and strips the prefix when routing inbound `shape/delta` frames back to the owning browser.

The relay keeps no in-memory document state across Durable Object hibernation. Active `shape/subscribe` descriptors are persisted in the DO's SQLite table `ws_subscriptions` (`client_tag`, `sub_id`, `room_key`, `lane`, `params_json`), capped explicitly per socket (64 subscriptions, 16 KiB params — overflow closes `4413` instead of dropping existing subscriptions). When a **daemon** room socket connects or redials, the relay replays active `ws_subscriptions` for that room (stripping stale subscribe-time offsets) so `ShapeSource` establishes fresh streams; normal DO hibernation wakes keep sockets open and do not re-trigger `shape/subscribe` snapshots. Forged `shape/delta` frames from browsers are dropped; clients mutate exclusively through HTTP `/m/<id>/rpc/*`.

## Presence (`presence/*`)

Presence frames (`presence/update`, `presence/state`, `presence/query`) are UTF-8 JSON text frames carrying `[clientId, state | null, clock?]` entry tuples. The relay tracks `[clientId, clock]` pairs per browser attachment (capped explicitly, no silent eviction); when a browser disconnects, the relay synthesizes a `presence/update` removal (`[clientId, null, clock + 1]`) to the daemon and peer browsers in the room. When a browser joins while a daemon room socket is open, `presence/query` is sent to the daemon; when a daemon room socket connects/redials, `presence/query` is sent to both the daemon and connected browsers so browsers re-announce their presence state.

The daemon sees one connection per room, not one per browser. Its per-connection cleanup runs when the room socket closes, not when a single browser leaves.
