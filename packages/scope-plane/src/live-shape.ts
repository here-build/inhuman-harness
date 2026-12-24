import {
  shapeSubscribeFrameSchema,
  storedModelRowSchema,
  type ShapeDeltaFrame,
  type ShapeSubscribeFrame,
  type UpdateLaneName,
} from "@inhuman.tools/harness-contract";
import type { DocumentContainer, Model, SerializedModelRow } from "@inhuman.tools/model";
import {
  createAtom,
  observable,
  runInAction,
  when,
  type IAtom,
  type IObservableValue,
  type ObservableMap,
  type ObservableSet,
} from "mobx";

import type { ShapeSource } from "./shape-source.js";

function hasApplyRow<T>(val: unknown): val is { applyRow: (row: T) => void } {
  return (
    typeof val === "object" &&
    val !== null &&
    "applyRow" in val &&
    typeof (val as Record<string, unknown>).applyRow === "function"
  );
}

export interface ShapeTransport {
  subscribe(frame: ShapeSubscribeFrame, onDelta: (frame: ShapeDeltaFrame) => void): () => void;
}

export function createLocalShapeTransport(hub: Pick<ShapeSource, "subscribe">, clientId = "local"): ShapeTransport {
  return {
    subscribe(frame: ShapeSubscribeFrame, onDelta: (frame: ShapeDeltaFrame) => void): () => void {
      return hub.subscribe(frame, onDelta, clientId);
    },
  };
}

export type IndexExtractor<TRow extends Record<string, unknown>> = (
  row: TRow,
) => string | readonly string[] | null | undefined;

export interface LiveShapeOptions<
  TRow extends Record<string, unknown> = Record<string, unknown>,
  TIndexes extends string = never,
> {
  readonly graceMs?: number;
  readonly onDelta?: (delta: ShapeDeltaFrame) => void;
  readonly indexes?: Readonly<Record<TIndexes, IndexExtractor<TRow>>>;
}

export interface ReadonlyTableProjection<TModel, TIndexes extends string = never> {
  readonly lane: UpdateLaneName | undefined;
  readonly rows: ReadonlyMap<string, TModel>;
  readonly list: readonly TModel[];
  readonly size: number;
  readonly synced: boolean;
  readonly upToDate: boolean;
  readonly error: Error | null;
  readonly offset: number;
  get(key: string): TModel | undefined;
  has(key: string): boolean;
  by(index: TIndexes, value: string): readonly TModel[];
  ready(signal?: AbortSignal): Promise<void>;
}

function normalizeIndexValues(raw: string | readonly string[] | null | undefined): readonly string[] {
  if (raw === null || raw === undefined) return [];
  if (typeof raw === "string") return [raw];
  if (raw.length === 0) return [];
  if (raw.length === 1) return [raw[0]!];
  return [...new Set(raw)];
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function createReadonlyMapView<K, V>(source: ObservableMap<K, V>, onObserve: () => void): ReadonlyMap<K, V> {
  const view: ReadonlyMap<K, V> = {
    get size(): number {
      onObserve();
      return source.size;
    },
    get(key: K): V | undefined {
      onObserve();
      return source.get(key);
    },
    has(key: K): boolean {
      onObserve();
      return source.has(key);
    },
    entries() {
      onObserve();
      return source.entries();
    },
    keys() {
      onObserve();
      return source.keys();
    },
    values() {
      onObserve();
      return source.values();
    },
    forEach(callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
      onObserve();
      source.forEach((value, key) => {
        callbackfn.call(thisArg, value, key, view);
      });
    },
    [Symbol.iterator]() {
      onObserve();
      return source[Symbol.iterator]();
    },
  };
  return Object.freeze(view);
}

export class LiveShape<
  TKey = string,
  TRow extends Record<string, unknown> = Record<string, unknown>,
  TModel = TRow,
  TIndexes extends string = never,
> {
  readonly #lane?: UpdateLaneName;
  readonly #params?: Record<string, unknown>;
  readonly #keyField?: keyof TRow & string;
  readonly #keyFn?: (row: TRow) => unknown;
  readonly #ModelCtor?: new (row: TRow) => TModel;
  readonly #transport?: ShapeTransport;
  readonly #graceMs: number;
  readonly #onDelta?: (delta: ShapeDeltaFrame) => void;
  readonly #lifecycleAtom: IAtom;
  readonly #items: ObservableMap<string, TModel>;
  readonly #readonlyRows: ReadonlyMap<string, TModel>;
  readonly #synced = observable.box(false);
  readonly #error = observable.box<Error | null>(null, { deep: false });
  readonly #offset: IObservableValue<number> = observable.box(0);
  readonly #indexExtractors: readonly (readonly [TIndexes, IndexExtractor<TRow>])[];
  readonly #indexes = new Map<TIndexes, ObservableMap<string, ObservableSet<string>>>();
  readonly #rowIndexValues = new Map<string, Map<TIndexes, readonly string[]>>();
  readonly #subscriptionId: string;
  #readonlyFacade: ReadonlyTableProjection<TModel, TIndexes> | null = null;
  #unsubscribe: (() => void) | null = null;
  #stopTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(keyFn: (row: TRow) => unknown, options?: LiveShapeOptions<TRow, TIndexes>);
  constructor(
    lane: UpdateLaneName,
    params: Record<string, unknown>,
    keyField: keyof TRow & string,
    ModelCtor: (new (row: TRow) => TModel) | undefined,
    transport: ShapeTransport,
    options?: LiveShapeOptions<TRow, TIndexes>,
  );
  constructor(
    laneOrKeyFn: UpdateLaneName | ((row: TRow) => unknown),
    paramsOrOptions?: Record<string, unknown> | LiveShapeOptions<TRow, TIndexes>,
    keyField?: keyof TRow & string,
    ModelCtor?: new (row: TRow) => TModel,
    transport?: ShapeTransport,
    options?: LiveShapeOptions<TRow, TIndexes>,
  ) {
    this.#items = observable.map<string, TModel>([], { deep: false });
    this.#subscriptionId = crypto.randomUUID();
    const resolvedOptions =
      typeof laneOrKeyFn === "function" ? (paramsOrOptions as LiveShapeOptions<TRow, TIndexes> | undefined) : options;

    this.#graceMs = resolvedOptions?.graceMs ?? 3_000;
    this.#onDelta = resolvedOptions?.onDelta;

    const indexEntries: Array<readonly [TIndexes, IndexExtractor<TRow>]> = [];
    if (resolvedOptions?.indexes !== undefined) {
      for (const name of Object.keys(resolvedOptions.indexes) as TIndexes[]) {
        const extractor = resolvedOptions.indexes[name];
        indexEntries.push([name, extractor]);
        this.#indexes.set(name, observable.map<string, ObservableSet<string>>([], { deep: false }));
      }
    }
    this.#indexExtractors = indexEntries;

    if (typeof laneOrKeyFn === "function") {
      this.#keyFn = laneOrKeyFn;
      this.#lifecycleAtom = createAtom("LiveShape:client");
    } else {
      this.#lane = laneOrKeyFn;
      this.#params = (paramsOrOptions as Record<string, unknown> | undefined) ?? {};
      this.#keyField = keyField;
      this.#ModelCtor = ModelCtor;
      this.#transport = transport;
      this.#lifecycleAtom = createAtom(
        `LiveShape:${laneOrKeyFn}`,
        () => this.#onBecomeObserved(),
        () => this.#onBecomeUnobserved(),
      );
      if (this.#onDelta && this.#transport) {
        this.#connect();
      }
    }
    this.#readonlyRows = createReadonlyMapView(this.#items, () => this.#lifecycleAtom.reportObserved());
  }

  get lane(): UpdateLaneName | undefined {
    return this.#lane;
  }

  get subscriptionId(): string {
    return this.#subscriptionId;
  }

  get rows(): ReadonlyMap<string, TModel> {
    this.#lifecycleAtom.reportObserved();
    return this.#readonlyRows;
  }

  get list(): readonly TModel[] {
    this.#lifecycleAtom.reportObserved();
    return [...this.#items.values()];
  }

  get size(): number {
    this.#lifecycleAtom.reportObserved();
    return this.#items.size;
  }

  get synced(): boolean {
    this.#lifecycleAtom.reportObserved();
    return this.#synced.get();
  }

  get upToDate(): boolean {
    return this.synced;
  }

  get error(): Error | null {
    this.#lifecycleAtom.reportObserved();
    return this.#error.get();
  }

  get offset(): number {
    this.#lifecycleAtom.reportObserved();
    return this.#offset.get();
  }

  get isSubscribed(): boolean {
    return this.#unsubscribe != null;
  }

  get(key: string | TKey): TModel | undefined {
    this.#lifecycleAtom.reportObserved();
    return this.#items.get(String(key));
  }

  has(key: string | TKey): boolean {
    this.#lifecycleAtom.reportObserved();
    return this.#items.has(String(key));
  }

  by(index: TIndexes, value: string): readonly TModel[] {
    this.#lifecycleAtom.reportObserved();
    const buckets = this.#indexes.get(index);
    if (buckets === undefined) return [];
    const bucket = buckets.get(value);
    if (bucket === undefined || bucket.size === 0) return [];
    const result: TModel[] = [];
    for (const id of bucket) {
      const item = this.#items.get(id);
      if (item !== undefined) {
        result.push(item);
      }
    }
    return result;
  }

  asReadonly(): ReadonlyTableProjection<TModel, TIndexes> {
    if (this.#readonlyFacade !== null) return this.#readonlyFacade;
    const rowsView = this.#readonlyRows;
    const facade = Object.defineProperties(
      {
        get: (key: string): TModel | undefined => this.get(key),
        has: (key: string): boolean => this.has(key),
        by: (index: TIndexes, value: string): readonly TModel[] => this.by(index, value),
        ready: (signal?: AbortSignal): Promise<void> => this.ready(signal),
      },
      {
        lane: { enumerable: true, get: () => this.#lane },
        rows: {
          enumerable: true,
          get: () => {
            this.#lifecycleAtom.reportObserved();
            return rowsView;
          },
        },
        list: { enumerable: true, get: () => this.list },
        size: { enumerable: true, get: () => this.size },
        synced: { enumerable: true, get: () => this.synced },
        upToDate: { enumerable: true, get: () => this.upToDate },
        error: { enumerable: true, get: () => this.error },
        offset: { enumerable: true, get: () => this.offset },
      },
    ) as ReadonlyTableProjection<TModel, TIndexes>;
    this.#readonlyFacade = Object.freeze(facade);
    return this.#readonlyFacade;
  }

  reportError(cause: unknown): void {
    const err = cause instanceof Error ? cause : new Error(String(cause));
    runInAction(() => {
      this.#error.set(err);
    });
  }

  async ready(signal?: AbortSignal): Promise<void> {
    if (this.#unsubscribe == null && this.#transport && this.#lane && !this.#synced.get()) {
      this.#connect();
    }
    await when(() => this.#synced.get() || this.#error.get() !== null, { signal });
    const err = this.#error.get();
    if (err !== null) {
      throw err;
    }
  }

  /** Resolve the canonical row key for a raw row record. */
  rowKey(row: TRow): string {
    return this.#resolveKey(row);
  }

  #resolveKey(row: TRow): string {
    if (this.#keyFn) return String(this.#keyFn(row));
    if (this.#keyField && row[this.#keyField] !== undefined) return String(row[this.#keyField]);
    const rec = row as Record<string, unknown>;
    const candidate =
      rec.id ??
      rec.sessionId ??
      rec.session_id ??
      rec.approvalId ??
      rec.approval_id ??
      rec.projectId ??
      rec.project_id ??
      rec.connectionId ??
      rec.connection_id ??
      rec.jobId ??
      rec.job_id ??
      "";
    return String(candidate);
  }

  #clearIndexes(): void {
    for (const buckets of this.#indexes.values()) {
      buckets.clear();
    }
    this.#rowIndexValues.clear();
  }

  #removeFromIndexes(id: string): void {
    const prevByIndex = this.#rowIndexValues.get(id);
    if (prevByIndex === undefined) return;
    for (const [name, prevValues] of prevByIndex) {
      const buckets = this.#indexes.get(name);
      if (buckets === undefined) continue;
      for (const value of prevValues) {
        const bucket = buckets.get(value);
        if (bucket === undefined) continue;
        bucket.delete(id);
        if (bucket.size === 0) {
          buckets.delete(value);
        }
      }
    }
    this.#rowIndexValues.delete(id);
  }

  #updateIndexes(id: string, row: TRow): void {
    if (this.#indexExtractors.length === 0) return;
    let prevByIndex = this.#rowIndexValues.get(id);
    if (prevByIndex === undefined) {
      prevByIndex = new Map();
      this.#rowIndexValues.set(id, prevByIndex);
    }

    for (const [name, extractor] of this.#indexExtractors) {
      const buckets = this.#indexes.get(name);
      if (buckets === undefined) continue;
      const prevValues = prevByIndex.get(name) ?? [];
      const nextValues = normalizeIndexValues(extractor(row));
      if (sameStringList(prevValues, nextValues)) continue;

      if (prevValues.length > 0) {
        const nextSet = new Set(nextValues);
        for (const value of prevValues) {
          if (nextSet.has(value)) continue;
          const bucket = buckets.get(value);
          if (bucket === undefined) continue;
          bucket.delete(id);
          if (bucket.size === 0) {
            buckets.delete(value);
          }
        }
      }

      if (nextValues.length > 0) {
        const prevSet = new Set(prevValues);
        for (const value of nextValues) {
          if (prevSet.has(value)) continue;
          let bucket = buckets.get(value);
          if (bucket === undefined) {
            bucket = observable.set<string>([id], { deep: false });
            buckets.set(value, bucket);
          } else {
            bucket.add(id);
          }
        }
      }

      if (nextValues.length === 0) {
        prevByIndex.delete(name);
      } else {
        prevByIndex.set(name, nextValues);
      }
    }

    if (prevByIndex.size === 0) {
      this.#rowIndexValues.delete(id);
    }
  }

  #upsertModelRow(id: string, row: TRow): void {
    const existing = this.#items.get(id);
    if (hasApplyRow<TRow>(existing)) {
      existing.applyRow(row);
    } else if (this.#ModelCtor) {
      this.#items.set(id, new this.#ModelCtor(row));
    } else {
      this.#items.set(id, row as unknown as TModel);
    }
    this.#updateIndexes(id, row);
  }

  applyFrame(frame: unknown): void {
    runInAction(() => {
      if (!frame || typeof frame !== "object") return;
      const obj = frame as Record<string, unknown>;
      if (typeof obj.offset === "number") {
        this.#offset.set(obj.offset);
      }
      const isReset = obj.reset === true;
      if (isReset) {
        this.#items.clear();
        this.#clearIndexes();
      }
      const deletedIds: string[] = [];
      if (Array.isArray(obj.deletes)) {
        for (const id of obj.deletes) {
          const strId = String(id);
          deletedIds.push(strId);
          this.#removeFromIndexes(strId);
          this.#items.delete(strId);
        }
      }
      const rawUpserts = Array.isArray(obj.upserts)
        ? obj.upserts
        : Array.isArray(obj.rows)
          ? obj.rows
          : Array.isArray(obj.items)
            ? obj.items
            : Array.isArray(obj.data)
              ? obj.data
              : Array.isArray(frame)
                ? frame
                : null;
      const upsertedRecords: Record<string, unknown>[] = [];
      if (rawUpserts) {
        for (const raw of rawUpserts) {
          if (raw && typeof raw === "object") {
            const row = raw as TRow;
            const id = this.#resolveKey(row);
            this.#upsertModelRow(id, row);
            upsertedRecords.push(row);
          }
        }
      }
      this.#error.set(null);
      this.#synced.set(true);

      if (this.#onDelta) {
        this.#onDelta({
          kind: "shape/delta",
          subscriptionId: this.#subscriptionId,
          offset: this.#offset.get(),
          upserts: upsertedRecords,
          deletes: deletedIds,
          reset: isReset,
        });
      }
    });
  }

  applyDelta(frame: ShapeDeltaFrame): void {
    this.applyFrame(frame);
  }

  dispose(): void {
    if (this.#stopTimer != null) {
      clearTimeout(this.#stopTimer);
      this.#stopTimer = null;
    }
    this.#disconnect();
    runInAction(() => {
      this.#items.clear();
      this.#clearIndexes();
      this.#synced.set(false);
    });
  }

  connect(): () => void {
    if (this.#stopTimer != null) {
      clearTimeout(this.#stopTimer);
      this.#stopTimer = null;
    }
    if (this.#unsubscribe == null) {
      this.#connect();
    }
    return () => this.#disconnect();
  }

  #onBecomeObserved(): void {
    if (this.#stopTimer != null) {
      clearTimeout(this.#stopTimer);
      this.#stopTimer = null;
    }
    if (this.#unsubscribe == null) {
      this.#connect();
    }
  }

  #onBecomeUnobserved(): void {
    if (this.#onDelta) {
      // Keep active while driving an external DocumentContainer sink until dispose()
      return;
    }
    if (this.#stopTimer != null) {
      clearTimeout(this.#stopTimer);
    }
    this.#stopTimer = setTimeout(() => {
      this.#disconnect();
      this.#stopTimer = null;
    }, this.#graceMs);
  }

  #connect(): void {
    if (!this.#transport || !this.#lane) return;
    const currentOffset = this.#offset.get();
    const frame = shapeSubscribeFrameSchema.parse({
      kind: "shape/subscribe",
      subscriptionId: this.#subscriptionId,
      lane: this.#lane,
      params: this.#params,
      offset: currentOffset > 0 ? currentOffset : undefined,
    });

    this.#unsubscribe = this.#transport.subscribe(frame, (delta) => {
      this.applyDelta(delta);
    });
  }

  #disconnect(): void {
    if (this.#unsubscribe != null) {
      this.#unsubscribe();
      this.#unsubscribe = null;
    }
  }
}

/**
 * Hydrate or live-patch a `DocumentContainer` (`KernelDocument`, `ProjectDocument`, `SessionDocument`)
 * from `scope_nodes` or `session_nodes` rows emitted by either local SQLite `UpdateLaneHub` (`camelCase`)
 * or ElectricSQL `/v1/shape` (`snake_case`).
 */
export function applyNodeShapeDelta<TRoot extends Model>(
  container: DocumentContainer<TRoot, any>,
  delta: Pick<ShapeDeltaFrame, "upserts" | "deletes" | "reset">,
): void {
  let rootId: string | undefined;
  let maxRevision: number | undefined;
  const modelUpserts: SerializedModelRow[] = [];

  for (const raw of delta.upserts) {
    const rawRowJson = raw.rowJson ?? raw.row_json;
    if (typeof rawRowJson !== "string") continue;
    const parsedRow = storedModelRowSchema.parse(JSON.parse(rawRowJson));
    modelUpserts.push(parsedRow);

    const isRoot = raw.isRoot === true || raw.isRoot === 1 || raw.is_root === true || raw.is_root === 1;
    if (isRoot) {
      rootId = parsedRow.uuid;
    }
    const rev = typeof raw.revision === "number" ? raw.revision : Number(raw.revision);
    if (Number.isFinite(rev)) {
      maxRevision = maxRevision === undefined ? rev : Math.max(maxRevision, rev);
    }
  }

  container.applyNodeRows({
    rootId,
    revision: maxRevision,
    upserts: modelUpserts,
    deletes: delta.deletes,
    reset: delta.reset,
  });
}
