/**
 * Read seam for stored file attachments. The session's attachment store belongs
 * to the daemon / host; a provider that projects a turn onto its wire reads
 * bytes through here and never imports the store.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** Bytes of one stored attachment, or null when the id is unknown or unreadable. */
export type AttachmentReader = (sessionId: string, id: string) => Uint8Array | null;

const readerContext = new AsyncLocalStorage<AttachmentReader>();

/** Binds an attachment reader scoped to the current async execution context. */
export function runWithAttachmentReader<T>(read: AttachmentReader, fn: () => T): T {
  return readerContext.run(read, fn);
}

/** Null while nothing is bound, so a wire projection leaves only metadata. */
export function readAttachment(sessionId: string, id: string): Uint8Array | null {
  const active = readerContext.getStore() ?? null;
  return active === null ? null : active(sessionId, id);
}
