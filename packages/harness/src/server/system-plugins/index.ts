/**
 * Product roster: builtin-tools plus the always-on host plugins.
 * Catalog starts empty; composition registers runtime plugins separately.
 */
import type { KernelRoot } from "@inhuman.tools/harness-model";

import { projectHostPluginSpecs as projectBuiltinHostPluginSpecs } from "#harness/builtin-tools/index.js";

export * from "./named-agents/agent-catalog.js";

/** Always-on host faces. Task tools come from the plugin ABI, not these specs. */
export function projectHostPluginSpecs(root: KernelRoot): void {
  projectBuiltinHostPluginSpecs(root);
}

export {
  HOST_PLUGINS,
  MACHINE_RUNTIME_PLUGIN_NAME,
  METADATA_PLUGIN_NAME,
  SCHEME_REPL_PLUGIN_NAME,
  SERVER_DISALLOWED_PLUGINS,
  SYSTEM_ENTRIES,
  SYSTEM_PLUGIN_NAMES,
  SYSTEM_WIRE_NAMES,
  WEB_SEARCH_PLUGIN_NAME,
} from "#harness/builtin-tools/index.js";
