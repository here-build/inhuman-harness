// Default entry point — wire-format primitives.
//
// Most consumers want one of the higher-level adapters:
//   - `@inhuman.tools/chunked-websocket/client` — `ChunkedWebSocket`, a
//     drop-in browser WebSocket polyfill.
//   - `@inhuman.tools/chunked-websocket/server` — `ChunkedDOTransport`, an
//     adapter for Cloudflare Durable Object hibernation API.
//
// The primitives below are exposed for tests and for protocols that
// can't use either adapter directly.
export {
  CHUNK_MAX_SIZE,
  DEFAULT_BATCH_TTL_MS,
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_BATCH_CHUNKS,
  RESET_SENTINEL,
  createBatchId,
  sendChunked,
  handleChunked,
  isBatchSentinel,
  parseBatchMarker,
  type BatchKind,
  type ChunkedReceiveHandler,
  type HandleChunkedOptions,
  type SendCapableSocket,
  type ChunkedMessageData,
  type ChunkedMessageEvent,
} from "./protocol.js";

// Direct adapter exports for isomorphic consumers
export { ChunkedWebSocket } from "./ChunkedWebSocket.js";
export type { ChunkedWebSocketEventMap, ChunkedWebSocketProtocols } from "./ChunkedWebSocket.js";
export type { ChunkedDOTransportOptions } from "./ChunkedDOTransport.js";
