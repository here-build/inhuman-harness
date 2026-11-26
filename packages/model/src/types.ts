declare global {
  interface SymbolConstructor {
    readonly metadata: unique symbol;
  }
}

export type StateFieldKind = "scalar" | "ref" | "child" | "list" | "refList" | "childList" | "record" | "childRecord";

export interface StateFieldMetadata {
  readonly propertyKey: string;
  readonly kind: StateFieldKind;
}

export interface ModelClassMetadata {
  readonly tag: string;
  readonly stateFields: Map<string, StateFieldMetadata>;
}

export type ModelPatch = (
  | {
      readonly op: "set";
      readonly nodeId: string;
      readonly field: string;
      readonly value: unknown;
      readonly key?: string;
    }
  | {
      readonly op: "splice";
      readonly nodeId: string;
      readonly field: string;
      readonly index: number;
      readonly deleteCount: number;
      readonly items: readonly unknown[];
    }
  | {
      readonly op: "del";
      readonly nodeId: string;
      readonly field: string;
      readonly key: string;
    }
) & { readonly encoding?: "rows-v1" };

export interface ModelPatchBatch {
  readonly revision: number;
  readonly patches: readonly ModelPatch[];
}

export interface SerializedDocumentNode {
  readonly uuid: string;
  readonly tag: string;
  readonly columns: Record<string, unknown>;
  readonly state: Record<string, unknown>;
  readonly refs: Record<string, string | null>;
  readonly refLists: Record<string, readonly string[]>;
  readonly children: Record<string, SerializedDocumentNode | null>;
  readonly childLists: Record<string, readonly SerializedDocumentNode[]>;
  readonly childRecords?: Record<string, Record<string, SerializedDocumentNode>>;
}

/** One entity row. All relationships contain identities, never embedded entities. */
export interface SerializedModelRow {
  readonly uuid: string;
  readonly tag: string;
  readonly columns: Record<string, unknown>;
  readonly state: Record<string, unknown>;
  readonly refs: Record<string, string | null>;
  readonly refLists: Record<string, readonly string[]>;
  readonly children: Record<string, string | null>;
  readonly childLists: Record<string, readonly string[]>;
  readonly childRecords: Record<string, Record<string, string>>;
}

export interface SerializedModelGraph {
  readonly format: "rows-v1";
  readonly uuid: string;
  readonly tag: string;
  readonly nodes: Record<string, SerializedModelRow>;
}

export type SerializedModel = SerializedDocumentNode | SerializedModelGraph;

export interface SerializedDocument {
  readonly guid?: string;
  readonly revision: number;
  readonly root: SerializedModel;
  readonly meta?: Record<string, Record<string, unknown>>;
}

export interface ModelNodeDelta {
  readonly rootId: string;
  readonly revision: number;
  readonly upserts: readonly SerializedModelRow[];
  readonly deletes: readonly string[];
  readonly reset?: boolean;
}

export type ClassLike =
  (abstract new (...args: any[]) => unknown) | { readonly prototype: unknown; readonly name: string };

export type ModelConstructor<TModel = any> = new (...args: any[]) => TModel;
export type AbstractModelConstructor<TModel = any> = abstract new (...args: any[]) => TModel;
