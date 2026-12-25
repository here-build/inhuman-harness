import {
  AGENT_ASK,
  AGENT_MESSAGE,
  AGENT_NOTIFY,
  AGENT_RESPOND,
  AGENT_SEND,
  AGENT_VOID,
  CONTEXT_NEED_TOOL_NAME,
  JOB_STOP_TOOL_NAME,
  SCHEME_REPL_TOOL_NAME,
  SCHEME_WATCH_TOOL_NAME,
  UPDATE_METADATA_TOOL_NAME,
} from "@inhuman.tools/harness-model/session";

import type { CatalogEntry } from "./types.js";

const READONLY_FORBIDDEN_TOOLS = new Set(["write_file", "edit_file", "shell"]);
const CONTEXT_RECALL_TOOL_NAME = "context_recall";

export function isAgentCommsTool(wire: string): boolean {
  return (
    wire === AGENT_RESPOND ||
    wire === AGENT_VOID ||
    wire === AGENT_NOTIFY ||
    wire === AGENT_MESSAGE ||
    wire === AGENT_SEND ||
    wire === AGENT_ASK
  );
}

/** Browser-safe predicate enforcing `:readonly` tool ceiling across context, Scheme, and runtime (#49). */
export function isToolAllowedInReadonly(wire: string, entry: CatalogEntry | undefined): boolean {
  if (READONLY_FORBIDDEN_TOOLS.has(wire)) return false;
  if (
    wire === SCHEME_REPL_TOOL_NAME ||
    wire === SCHEME_WATCH_TOOL_NAME ||
    wire === CONTEXT_RECALL_TOOL_NAME ||
    wire === JOB_STOP_TOOL_NAME ||
    wire === UPDATE_METADATA_TOOL_NAME ||
    wire === CONTEXT_NEED_TOOL_NAME ||
    isAgentCommsTool(wire) ||
    entry?.isSideChannel === true
  ) {
    return true;
  }
  return entry !== undefined && (entry.class === "read" || entry.class === "meta");
}
