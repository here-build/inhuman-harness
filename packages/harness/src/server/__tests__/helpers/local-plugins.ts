import { createMachineRuntimePlugin, MACHINE_RUNTIME_PLUGIN_NAME } from "@inhuman.tools/plugin-machine-runtime";
import type { InhumanPlugin } from "@inhuman.tools/plugin-sdk";
import { createSystemBotsPlugin, SYSTEM_BOTS_PLUGIN_NAME } from "@inhuman.tools/plugin-system-bots";

import { catalogEntryFromTool } from "#harness/builtin-tools/catalog-entry.js";

import { compilePluginInstall } from "../../toolkit/plugin-registry.js";
import { KernelToolCatalog } from "../../toolkit/tool-table.js";

export function localRuntimePlugins(): Readonly<Record<string, InhumanPlugin>> {
  return {
    [MACHINE_RUNTIME_PLUGIN_NAME]: createMachineRuntimePlugin(),
    [SYSTEM_BOTS_PLUGIN_NAME]: createSystemBotsPlugin(),
  };
}

export function localToolCatalog(): KernelToolCatalog {
  const catalog = new KernelToolCatalog();
  const machine = createMachineRuntimePlugin();
  const bots = createSystemBotsPlugin();
  const machineEntries = machine.tools.map((tool) =>
    catalogEntryFromTool(tool, { kind: "pack", pluginName: MACHINE_RUNTIME_PLUGIN_NAME }),
  );
  catalog.syncHostAndRuntimePlugins(new Set([MACHINE_RUNTIME_PLUGIN_NAME, SYSTEM_BOTS_PLUGIN_NAME]), machineEntries, [
    compilePluginInstall(MACHINE_RUNTIME_PLUGIN_NAME, machine.definition),
    compilePluginInstall(SYSTEM_BOTS_PLUGIN_NAME, bots.definition),
  ]);
  return catalog;
}
