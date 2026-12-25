import { DisposableClass } from "@inhuman.tools/harness-commons";
import {
  shapeSubscribeFrameSchema,
  type ShapeDeltaFrame,
  type ShapeSubscribeFrame,
} from "@inhuman.tools/harness-contract/schema";
import type { DocumentContainer, SerializedModelRow } from "@inhuman.tools/model";
import { scopeNodeRowId, type ShapeSource } from "@inhuman.tools/scope-plane";

interface ScopeSubscription {
  readonly key: string;
  readonly clientId: string;
  readonly subscriptionId: string;
  readonly kernelId: string;
  readonly scopeId: string;
  readonly sink: (delta: ShapeDeltaFrame) => void;
  readonly prevRows: Map<string, string>;
  readonly doc: DocumentContainer<any, any> | undefined;
  stopPatch: (() => void) | undefined;
  offset: number;
  scheduled: boolean;
  disposed: boolean;
}

function subKey(clientId: string, subscriptionId: string): string {
  return `${clientId}\n${subscriptionId}`;
}

function toScopeNodeRecord(
  kernelId: string,
  scopeId: string,
  rootId: string,
  revision: number,
  row: SerializedModelRow,
  rowJson: string,
): Record<string, unknown> {
  return {
    id: scopeNodeRowId(kernelId, scopeId, row.uuid),
    kernelId,
    scopeId,
    nodeId: row.uuid,
    tag: row.tag,
    isRoot: row.uuid === rootId,
    revision,
    rowJson,
  };
}

/**
 * Serves legacy `scope_nodes` WebSocket subscriptions directly from live
 * in-memory `KernelDocument` / `ProjectDocument` containers with zero DB writes,
 * forwarding all other lanes to the underlying `ShapeSource`.
 */
export class InMemoryScopeShapeBridge extends DisposableClass implements ShapeSource {
  readonly #base: ShapeSource;
  readonly #defaultKernelId: string;
  readonly #resolveDoc: (scopeId: string) => DocumentContainer<any, any> | undefined;
  readonly #subs = new Map<string, ScopeSubscription>();

  constructor(options: {
    readonly base: ShapeSource;
    readonly defaultKernelId: string;
    readonly resolveDoc: (scopeId: string) => DocumentContainer<any, any> | undefined;
  }) {
    super();
    this.#base = options.base;
    this.#defaultKernelId = options.defaultKernelId;
    this.#resolveDoc = options.resolveDoc;
  }

  subscribe(rawFrame: unknown, sink: (delta: ShapeDeltaFrame) => void, clientId = "local"): () => void {
    const parsed = shapeSubscribeFrameSchema.safeParse(rawFrame);
    if (!parsed.success || parsed.data.lane !== "scope_nodes") {
      return this.#base.subscribe(rawFrame, sink, clientId);
    }
    const frame = parsed.data;
    const subscriptionId = frame.subscriptionId;
    const key = subKey(clientId, subscriptionId);
    this.#removeSub(key);

    const kernelId = frame.params.kernelId ?? this.#defaultKernelId;
    const scopeId = frame.params.scopeId;
    const doc = kernelId === this.#defaultKernelId ? this.#resolveDoc(scopeId) : undefined;

    const prevRows = new Map<string, string>();
    const initialUpserts: Record<string, unknown>[] = [];
    if (doc !== undefined && !doc.isDestroyed) {
      const rootId = doc.root.uuid;
      const revision = Math.max(doc.revision, 1);
      for (const row of doc.toNodeRows()) {
        const rowJson = JSON.stringify(row);
        prevRows.set(row.uuid, rowJson);
        initialUpserts.push(toScopeNodeRecord(kernelId, scopeId, rootId, revision, row, rowJson));
      }
    }

    const sub: ScopeSubscription = {
      key,
      clientId,
      subscriptionId,
      kernelId,
      scopeId,
      sink,
      prevRows,
      doc,
      stopPatch: undefined,
      offset: 1,
      scheduled: false,
      disposed: false,
    };
    this.#subs.set(key, sub);

    sink({
      kind: "shape/delta",
      subscriptionId,
      offset: sub.offset,
      upserts: initialUpserts,
      deletes: [],
      reset: true,
    });

    if (doc !== undefined && !doc.isDestroyed) {
      const flushNow = (): void => {
        sub.scheduled = false;
        if (sub.disposed || this.disposed || doc.isDestroyed) return;
        const rootId = doc.root.uuid;
        const revision = Math.max(doc.revision, 1);
        const seen = new Set<string>();
        const upserts: Record<string, unknown>[] = [];
        for (const row of doc.toNodeRows()) {
          seen.add(row.uuid);
          const rowJson = JSON.stringify(row);
          if (sub.prevRows.get(row.uuid) === rowJson) continue;
          sub.prevRows.set(row.uuid, rowJson);
          upserts.push(toScopeNodeRecord(kernelId, scopeId, rootId, revision, row, rowJson));
        }
        const deletes: string[] = [];
        for (const uuid of sub.prevRows.keys()) {
          if (seen.has(uuid)) continue;
          sub.prevRows.delete(uuid);
          deletes.push(scopeNodeRowId(kernelId, scopeId, uuid));
        }
        if (upserts.length === 0 && deletes.length === 0) return;
        sub.offset += 1;
        sub.sink({
          kind: "shape/delta",
          subscriptionId: sub.subscriptionId,
          offset: sub.offset,
          upserts,
          deletes,
          reset: false,
        });
      };

      sub.stopPatch = doc.onPatch(() => {
        if (sub.scheduled || sub.disposed || this.disposed) return;
        sub.scheduled = true;
        queueMicrotask(flushNow);
      });
    }

    return () => {
      this.#removeSub(key);
    };
  }

  unsubscribe(subscriptionId: string, clientId = "local"): void {
    this.#removeSub(subKey(clientId, subscriptionId));
    this.#base.unsubscribe(subscriptionId, clientId);
  }

  unsubscribeClient(clientId: string): void {
    for (const [key, sub] of this.#subs) {
      if (sub.clientId === clientId) this.#removeSub(key);
    }
    this.#base.unsubscribeClient(clientId);
  }

  evaluateLane(frame: ShapeSubscribeFrame): Promise<Record<string, unknown>[]> {
    if (frame.lane !== "scope_nodes") {
      if (this.#base.evaluateLane === undefined) return Promise.resolve([]);
      return this.#base.evaluateLane(frame);
    }
    const kernelId = frame.params.kernelId ?? this.#defaultKernelId;
    const doc = kernelId === this.#defaultKernelId ? this.#resolveDoc(frame.params.scopeId) : undefined;
    if (doc === undefined || doc.isDestroyed) return Promise.resolve([]);
    const rootId = doc.root.uuid;
    const revision = Math.max(doc.revision, 1);
    return Promise.resolve(
      doc
        .toNodeRows()
        .map((row) => toScopeNodeRecord(kernelId, frame.params.scopeId, rootId, revision, row, JSON.stringify(row))),
    );
  }

  #removeSub(key: string): void {
    const sub = this.#subs.get(key);
    if (sub === undefined) return;
    this.#subs.delete(key);
    sub.disposed = true;
    sub.scheduled = false;
    sub.stopPatch?.();
  }

  protected override dispose(): void {
    for (const key of this.#subs.keys()) {
      this.#removeSub(key);
    }
  }
}
