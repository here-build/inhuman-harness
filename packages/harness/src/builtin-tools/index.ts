/**
 * Always-on host plugins. Same InhumanPlugin registration path as user packs.
 * Catalog starts empty; composition registers these entries.
 */
import { projectPluginSpec, type KernelRoot } from "@inhuman.tools/harness-model";
import { webToolsSchemeCapability } from "@inhuman.tools/harness-scheme";
import { InhumanPlugin } from "@inhuman.tools/plugin-sdk";

import type { CatalogEntry } from "#harness/tool-catalog/index.js";

import { catalogEntryFromTool, catalogProjectionFromTool } from "./catalog-entry.js";
import { contextNeedTool } from "./metadata/context-need.js";
import { contextRecallTool } from "./metadata/context-recall.js";
import { updateMetadataTool } from "./metadata/update-metadata.js";
import { AGENT_COMMS_ENTRIES, NAMED_AGENTS_PLUGIN_NAME } from "./named-agents/agent-catalog.js";
import { schemeReplTool, schemeWatchTool } from "./scheme-repl/register.js";
import { jobStopTool } from "./shell/job-stop.js";
import { webExtractTool } from "./web-search/web-extract.js";
import { webSearchTool } from "./web-search/web-search.js";

export const METADATA_PLUGIN_NAME = "metadata";
export const SCHEME_REPL_PLUGIN_NAME = "scheme-repl";
export const WEB_SEARCH_PLUGIN_NAME = "web-search";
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

export const metadataPlugin = new InhumanPlugin({
  tools: [updateMetadataTool, contextNeedTool, contextRecallTool, jobStopTool],
});
export const schemeReplPlugin = new InhumanPlugin({
  tools: [schemeReplTool, schemeWatchTool],
});
export const webSearchPlugin = new InhumanPlugin({
  tools: [webSearchTool, webExtractTool],
  envCapabilities: [webToolsSchemeCapability],
});

export const HOST_PLUGINS: Readonly<Record<string, InhumanPlugin>> = {
  [METADATA_PLUGIN_NAME]: metadataPlugin,
  [SCHEME_REPL_PLUGIN_NAME]: schemeReplPlugin,
  [WEB_SEARCH_PLUGIN_NAME]: webSearchPlugin,
};

export const SYSTEM_ENTRIES: readonly CatalogEntry[] = [
  ...Object.entries(HOST_PLUGINS).flatMap(([pluginName, plugin]) =>
    plugin.tools.map((tool) => {
      const source = { kind: "pack" as const, pluginName };
      return pluginName === SCHEME_REPL_PLUGIN_NAME || pluginName === WEB_SEARCH_PLUGIN_NAME
        ? catalogProjectionFromTool(tool, source)
        : catalogEntryFromTool(tool, source);
    }),
  ),
  ...AGENT_COMMS_ENTRIES,
];

export const SYSTEM_WIRE_NAMES: ReadonlySet<string> = new Set(SYSTEM_ENTRIES.map((entry) => entry.wireName));

/** Always-on host faces owned by this package. Tasks are composition. */
export function projectHostPluginSpecs(root: KernelRoot): void {
  for (const [pluginName, plugin] of Object.entries(HOST_PLUGINS)) {
    projectPluginSpec(root, pluginName, plugin.tools);
  }
}

export * from "./metadata/update-metadata.js";
export * from "./metadata/context-need.js";
export * from "./metadata/context-recall.js";
export * from "./scheme-repl/register.js";
export * from "./web-search/web-search.js";
export * from "./web-search/web-extract.js";
export * from "./named-agents/agent-catalog.js";
export * from "./shell/job-stop.js";

export { ToolError } from "@inhuman.tools/turn/tool-runtime";
export {
  asToolOutcome as asToolResult,
  type ToolOutcomeSnap as ToolResult,
} from "@inhuman.tools/harness-model/schemas";
