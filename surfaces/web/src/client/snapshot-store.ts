import type {
  ConnectionRow,
  KernelRow,
  PendingApprovalRow,
  ProjectRow,
  ScmResourceRow,
  SessionSummaryRow,
  StoredGrantRow,
} from "@inhuman.tools/harness-contract";
import { createStore, del, get, set } from "idb-keyval";

export type DialCacheSnapshot = {
  /** Retained optional field to tolerate legacy IndexedDB records created before Wave 2A. */
  readonly kernelDoc?: unknown;
  readonly kernelMeta?: readonly KernelRow[];
  readonly projects?: readonly ProjectRow[];
  readonly connections?: readonly ConnectionRow[];
  readonly activeSessions?: readonly SessionSummaryRow[];
  readonly recentSessions?: readonly SessionSummaryRow[];
  readonly pendingApprovals?: readonly PendingApprovalRow[];
  readonly grants?: readonly StoredGrantRow[];
  readonly scmResources?: readonly ScmResourceRow[];
  readonly savedAtMs: number;
};

export interface SnapshotStore {
  get(key: string): Promise<DialCacheSnapshot | null>;
  set(key: string, snapshot: DialCacheSnapshot): Promise<void>;
  delete(key: string): Promise<void>;
}

/** In-memory SnapshotStore for tests and non-IndexedDB runtimes. */
export class MemorySnapshotStore implements SnapshotStore {
  readonly #entries = new Map<string, DialCacheSnapshot>();

  async get(key: string): Promise<DialCacheSnapshot | null> {
    return this.#entries.get(key) ?? null;
  }

  async set(key: string, snapshot: DialCacheSnapshot): Promise<void> {
    this.#entries.set(key, snapshot);
  }

  async delete(key: string): Promise<void> {
    this.#entries.delete(key);
  }
}

/** IndexedDB-backed SnapshotStore for instant cold-start UI hydration before WS sync. */
export function createBrowserSnapshotStore(): SnapshotStore {
  const store = createStore("inhuman-harness-dial", "snapshots");
  return {
    async get(key: string): Promise<DialCacheSnapshot | null> {
      try {
        const value = await get<DialCacheSnapshot>(key, store);
        return value ?? null;
      } catch {
        return null;
      }
    },
    async set(key: string, snapshot: DialCacheSnapshot): Promise<void> {
      try {
        await set(key, snapshot, store);
      } catch {
        /* ignore quota / private-browsing IndexedDB errors */
      }
    },
    async delete(key: string): Promise<void> {
      try {
        await del(key, store);
      } catch {
        /* ignore IndexedDB teardown / private-browsing errors */
      }
    },
  };
}
