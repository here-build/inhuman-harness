/**
 * Product roster: always-on host plugins. Same InhumanPlugin registration path as user packs.
 * Catalog starts empty; composition registers these entries.
 */
import { isDeclarativeRoundTool, projectPluginSpec, type KernelRoot } from "@inhuman.tools/harness-model";
import { METADATA_PLUGIN_NAME, metadataPlugin } from "@inhuman.tools/plugin-metadata";
import { AGENT_COMMS_ENTRIES, NAMED_AGENTS_PLUGIN_NAME } from "@inhuman.tools/plugin-named-agents";
import { SCHEME_REPL_PLUGIN_NAME, schemeReplPlugin } from "@inhuman.tools/plugin-scheme-repl";
import { InhumanPlugin } from "@inhuman.tools/plugin-sdk";
import { WEB_SEARCH_PLUGIN_NAME, webSearchPlugin } from "@inhuman.tools/plugin-web-search";

import type { CatalogEntry } from "#harness/tool-catalog/index.js";

import { catalogEntryFromTool, catalogProjectionFromTool } from "../toolkit/tool-entry.js";

export const MACHINE_RUNTIME_PLUGIN_NAME = "@inhuman.tools/plugin-machine-runtime";

export const SERVER_DISALLOWED_PLUGINS: ReadonlySet<string> = new Set([
  MACHINE_RUNTIME_PLUGIN_NAME,
  "@inhuman.tools/plugin-local-env",
  "toolkit",
  "shell",
]);

export const SYSTEM_PLUGIN_NAMES: ReadonlySet<string> = new Set([
  METADATA_PLUGIN_NAME,
  SCHEME_REPL_PLUGIN_NAME,
  WEB_SEARCH_PLUGIN_NAME,
  NAMED_AGENTS_PLUGIN_NAME,
]);

export const HOST_PLUGINS: Readonly<Record<string, InhumanPlugin>> = {
  [METADATA_PLUGIN_NAME]: metadataPlugin,
  [SCHEME_REPL_PLUGIN_NAME]: schemeReplPlugin,
  [WEB_SEARCH_PLUGIN_NAME]: webSearchPlugin,
};

export const SYSTEM_ENTRIES: readonly CatalogEntry[] = [
  ...Object.entries(HOST_PLUGINS).flatMap(([pluginName, plugin]) =>
    plugin.tools.map((tool) => {
      const source = { kind: "pack" as const, pluginName };
      return pluginName === SCHEME_REPL_PLUGIN_NAME ||
        pluginName === WEB_SEARCH_PLUGIN_NAME ||
        isDeclarativeRoundTool(tool.name)
        ? catalogProjectionFromTool(tool, source)
        : catalogEntryFromTool(tool, source);
    }),
  ),
  ...AGENT_COMMS_ENTRIES,
];

export const SYSTEM_WIRE_NAMES: ReadonlySet<string> = new Set(SYSTEM_ENTRIES.map((entry) => entry.wireName));

/** Always-on host faces owned by this package. Task tools come from the plugin ABI. */
export function projectHostPluginSpecs(root: KernelRoot): void {
  for (const [pluginName, plugin] of Object.entries(HOST_PLUGINS)) {
    projectPluginSpec(root, pluginName, plugin.tools);
  }
}

export { renderBotCallWorkerPrompt } from "./named-agents/agent-catalog.js";
export * from "@inhuman.tools/plugin-metadata";
export * from "@inhuman.tools/plugin-scheme-repl";
export * from "@inhuman.tools/plugin-web-search";
export * from "@inhuman.tools/plugin-named-agents";

export { ToolError } from "@inhuman.tools/turn/tool-runtime";
export {
  asToolOutcome as asToolResult,
  type ToolOutcomeSnap as ToolResult,
} from "@inhuman.tools/harness-model/schemas";
