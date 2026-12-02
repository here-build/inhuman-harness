/**
 * Worker tool ceiling. The one implementation: the session view and admit/execute both call it.
 * Bot-granted MCP and private plugin MCP are answered by the catalog's `workerHost`.
 */
import {
  AGENT_VOID,
  AskAgentSpec,
  SCHEME_REPL_TOOL_NAME,
  SCHEME_WATCH_TOOL_NAME,
  SessionRoot,
} from "@inhuman.tools/harness-model";

import { CONTEXT_RECALL_TOOL_NAME } from "./recall.js";
import {
  behaviorEntriesOf,
  isAgentCommsTool,
  isToolAllowedInReadonly,
  type KernelToolCatalog,
} from "../tool-catalog/index.js";

function askWorkerToolAllowed(catalog: KernelToolCatalog, wire: string): boolean {
  if (wire === AGENT_VOID) return false;
  return (
    wire === SCHEME_REPL_TOOL_NAME ||
    wire === SCHEME_WATCH_TOOL_NAME ||
    wire === CONTEXT_RECALL_TOOL_NAME ||
    catalog.catalogEntry(wire)?.isSideChannel === true ||
    isAgentCommsTool(wire)
  );
}

export function workerToolAllowed(
  catalog: KernelToolCatalog,
  recipeName: string,
  wire: string,
  sessionRoot?: SessionRoot,
): boolean {
  const spec = sessionRoot?.agent.spec;
  if (spec?.readonly === true) {
    const entry =
      catalog.catalogEntry(wire) ??
      behaviorEntriesOf(sessionRoot).find((row) => row.wireName === wire) ??
      catalog.privateWorkerEntries.find((row) => row.wireName === wire);
    if (!isToolAllowedInReadonly(wire, entry)) return false;
  }
  if (spec instanceof AskAgentSpec) {
    if (wire === AGENT_VOID) return spec.voidLegal === true;
    if (behaviorEntriesOf(sessionRoot).some((entry) => entry.wireName === wire)) return true;
    if (spec.inheritCallerTools) return true;
    if (askWorkerToolAllowed(catalog, wire)) return true;
    if (spec.tools?.includes(wire) === true) return true;
    if (spec.name === "" || spec.toolsOnly) return false;
    const named = catalog.recipe(spec.name);
    if (named == null) return false;
    if (catalog.privateWorkerEntries.some((row) => row.wireName === wire)) return true;
    if (catalog.workerHost.privateWireAllowed(spec.name, wire, sessionRoot)) return true;
    return catalog.workerHost.recipeGrantsWire(catalog, named.spec, wire, sessionRoot?.path ?? "");
  }
  if (wire === AGENT_VOID && spec?.voidLegal === false) return false;
  if (recipeName === "") return true;
  if (behaviorEntriesOf(sessionRoot).some((entry) => entry.wireName === wire)) return true;
  const recipe = catalog.recipe(recipeName);
  if (recipe == null) return false;
  if (catalog.privateWorkerEntries.some((row) => row.wireName === wire)) return true;
  const entry = catalog.catalogEntry(wire);
  if (entry == null) return catalog.workerHost.privateWireAllowed(recipeName, wire, sessionRoot);
  if (
    wire === SCHEME_REPL_TOOL_NAME ||
    wire === SCHEME_WATCH_TOOL_NAME ||
    wire === CONTEXT_RECALL_TOOL_NAME ||
    entry.isSideChannel === true ||
    isAgentCommsTool(wire)
  ) {
    return true;
  }
  return catalog.workerHost.recipeGrantsWire(catalog, recipe.spec, wire, sessionRoot?.path ?? "");
}

export { isToolAllowedInReadonly } from "../tool-catalog/index.js";
