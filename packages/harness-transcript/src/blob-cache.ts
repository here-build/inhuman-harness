/**
 * Blob text for the tape. The document names a large body by hash and keeps its
 * head; a file mutation's prior text is the first such body. The daemon serves
 * the rest over HTTP `GET /assets/sessions/:sessionId/blobs/:sha256`. One cache
 * serves the page, seated by the dial's context over the open session's asset port.
 *
 * A peek is a MobX read keyed by hash, so a tape computed that peeked a blob
 * recomputes when that text lands, as it does when the document changes, and
 * no other computed does.
 */
import type { BlobPeek } from "@inhuman.tools/harness-model";
import { type BlobAssetPort, type BlobCache, createBlobCache } from "@inhuman.tools/harness-peer";
import { observable, runInAction } from "mobx";

export type { BlobAssetPort } from "@inhuman.tools/harness-peer";

/** Bumped per landing of a hash, so a re-landing after an eviction is a change too. */
const landed = observable.map<string, number>([], { deep: false });
/** Observable, so a tape that computed before a dial seated its cache recomputes after. */
const seat = observable.box<BlobCache | null>(null, { deep: false });

function land(sha256: string): void {
  runInAction(() => {
    landed.set(sha256, (landed.get(sha256) ?? 0) + 1);
  });
}

const view: BlobPeek = {
  peek(sha256) {
    const cache = seat.get();
    if (cache === null) return null;
    landed.get(sha256);
    return cache.peek(sha256);
  },
  want(sha256) {
    seat.get()?.want(sha256);
  },
};

/**
 * Seat a cache over `port`, an HTTP `/assets/sessions/:sessionId/blobs/:sha256`
 * asset port; `null` clears the seat. What the previous cache held goes with it.
 * The release it returns clears the seat only if it still holds this cache.
 */
export function bindBlobCache(port: BlobAssetPort | null): () => void {
  const cache = port === null ? null : createBlobCache(port, land);
  runInAction(() => {
    seat.set(cache);
  });
  return () => {
    runInAction(() => {
      if (seat.get() === cache) seat.set(null);
    });
  };
}

/** The seated cache as the tape reads it. Peeks null and wants nothing until a dial seats one. */
export function blobs(): BlobPeek {
  return view;
}
