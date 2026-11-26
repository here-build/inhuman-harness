export {
  FieldAwareness,
  ReactiveAwareness,
  type AwarenessSerializable,
  type AwarenessShape,
  type AwarenessUpdateChange,
  type AwarenessUpdateListener,
  type PresenceEntry,
  type ShapeOfAwareness,
} from "./awareness.js";
export { DocumentContainer } from "./container.js";
export { model } from "./decorator-model.js";
export { BrokenReferenceError, ReadOnlyDocumentError } from "./errors.js";
export { getModelByTag, getModelMetadata, getModelTag } from "./metadata.js";
export { Model, type ModelContainerLink } from "./model.js";
export {
  collectReachableNodes,
  hydrateFromNodeRows,
  hydrateModel,
  serializeDocument,
  serializeModel,
  serializeNodeRow,
} from "./serialize.js";
export { state } from "./state.js";
export type {
  ModelClassMetadata,
  ModelConstructor,
  ModelNodeDelta,
  ModelPatch,
  ModelPatchBatch,
  SerializedDocument,
  SerializedDocumentNode,
  SerializedModel,
  SerializedModelGraph,
  SerializedModelRow,
  StateFieldKind,
  StateFieldMetadata,
} from "./types.js";
