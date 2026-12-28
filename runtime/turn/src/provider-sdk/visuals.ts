/**
 * Read seam for stored pictures. The session's picture store belongs to the
 * daemon; a provider that projects a turn onto its wire reads bytes through
 * here and never imports the store.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** Bytes of one stored picture, or null when the id is unknown or unreadable. */
export type VisualReader = (sessionId: string, id: string) => Uint8Array | null;

const readerContext = new AsyncLocalStorage<VisualReader>();

/** Binds a visual reader scoped to the current async execution context. */
export function runWithVisualReader<T>(read: VisualReader, fn: () => T): T {
  return readerContext.run(read, fn);
}

/** Null while nothing is bound, so a wire projection names the picture as omitted. */
export function readVisual(sessionId: string, id: string): Uint8Array | null {
  const active = readerContext.getStore() ?? null;
  return active === null ? null : active(sessionId, id);
}
