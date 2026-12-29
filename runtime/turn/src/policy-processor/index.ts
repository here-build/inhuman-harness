/**
 * YAML floor compiler and license wait. Remainder classifiers stay Scheme.
 * Authors edit policy.json; they do not import this.
 */

export type { Disposition as Disposition, Policy as Policy } from "@inhuman.tools/policy/floor";
export {
  decideFloor as decideFloor,
  SHELL_CHUNK_TOOL_NAME as SHELL_CHUNK_TOOL_NAME,
  shellChunkDecomposer as shellChunkDecomposer,
  type DescribeToolCallHook as DescribeToolCallHook,
  type ToolCallEnrichment as ToolCallEnrichment,
  type ToolCallEnrichmentInput as ToolCallEnrichmentInput,
} from "./scope.js";
