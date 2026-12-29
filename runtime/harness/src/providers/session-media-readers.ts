import type { SessionRoot } from "@inhuman.tools/harness-model";

export interface SessionMediaReaders {
  readonly readBlob?: (sha256: string) => Uint8Array | null;
  readonly readVisual?: (id: string) => Uint8Array | null;
  readonly readAttachment?: (id: string) => Uint8Array | null;
}

const sessionMediaReaders = new WeakMap<SessionRoot, SessionMediaReaders>();

/** Associates per-kernel blob/visual/attachment readers with a session root without retaining references across GC. */
export function bindSessionMediaReaders(root: SessionRoot, readers: SessionMediaReaders): void {
  sessionMediaReaders.set(root, readers);
}

export function getSessionMediaReaders(root: SessionRoot): SessionMediaReaders | undefined {
  return sessionMediaReaders.get(root);
}
