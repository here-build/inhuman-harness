/**
 * Pack catalog load. Tools run as Job executors, not expectation actors.
 * Wire prefixes `mcp__`, `call__`, `agent__` are reserved — colliding pack
 * tools are skipped, they do not overlay.
 */

import { projectPluginSpec, type KernelRoot, type PluginProjectionRegistry } from "@inhuman.tools/harness-model";
import {
  normalizeDefinitions,
  resolveReferences,
  type InhumanPlugin,
  type ToolDefinition,
} from "@inhuman.tools/plugin-sdk";
import { runInAction } from "mobx";

import { setPackToolCatalog, type PackToolHandle } from "./pack-catalog.js";
import { compilePluginInstall, mergePluginInstallState, type InstalledPluginRecord } from "./plugin-registry.js";
import { type PluginModuleRow } from "./plugin-tools.js";
import { parametersFromZod } from "./tool-entry.js";
import { type KernelToolCatalog } from "./tool-table.js";
import {
  HOST_PLUGINS,
  projectHostPluginSpecs,
  SYSTEM_PLUGIN_NAMES,
  SYSTEM_WIRE_NAMES,
} from "../system-plugins/index.js";

const projectedJsPluginSpecs = new WeakMap<KernelRoot, Set<string>>();

function addPluginError(pluginErrors: Map<string, string[]>, pluginName: string, message: string): void {
  const list = pluginErrors.get(pluginName);
  if (list === undefined) pluginErrors.set(pluginName, [message]);
  else list.push(message);
}

/** Clear JS-pack-projected plugin specs without touching host or Scheme ABI specs. */
export function clearProjectedJsPluginSpecs(kernel: KernelRoot): void {
  const prev = projectedJsPluginSpecs.get(kernel);
  if (prev === undefined || prev.size === 0) return;
  runInAction(() => {
    for (const name of prev) {
      if (SYSTEM_PLUGIN_NAMES.has(name)) continue;
      kernel.replacePluginTools(name, []);
      delete kernel.pluginSpecs[name];
    }
  });
  projectedJsPluginSpecs.set(kernel, new Set());
}

/** Daemon pack dataflow writes through here. Host plugins re-seed inside replacePack. */
export async function applyPackPlugins(
  catalog: KernelToolCatalog,
  rows: readonly PluginModuleRow[],
  kernel?: KernelRoot,
  projections?: PluginProjectionRegistry,
  runtimePlugins?: Readonly<Record<string, InhumanPlugin>>,
): Promise<{
  readonly loaded: number;
  readonly errors: readonly string[];
  readonly pluginErrors: ReadonlyMap<string, readonly string[]>;
}> {
  const errors: string[] = [];
  const pluginErrors = new Map<string, string[]>();
  const merged: PackToolHandle[] = [];
  const seen = new Map<string, string>();
  const packRecords: InstalledPluginRecord[] = [];
  const runtimeOwners = new Set<string>(catalog.runtimeInstallRecords.map((record) => record.pluginName));
  if (runtimePlugins !== undefined) {
    for (const name of Object.keys(runtimePlugins)) runtimeOwners.add(name);
  }

  for (const row of rows) {
    if (SYSTEM_PLUGIN_NAMES.has(row.pluginName) || runtimeOwners.has(row.pluginName)) {
      const msg = `${row.pluginName}: plugin name reserved for host registration — skipped`;
      errors.push(msg);
      addPluginError(pluginErrors, row.pluginName, msg);
      continue;
    }
    try {
      const definition = resolveReferences(normalizeDefinitions(row.module, row.pluginName), row.pluginName);
      packRecords.push(compilePluginInstall(row.pluginName, definition));
      for (const handle of handlesFromDefinition(row.pluginName, definition)) {
        if (SYSTEM_WIRE_NAMES.has(handle.name)) {
          const msg = `${row.pluginName}: tool "${handle.name}" collides with a registered tool — skipped`;
          errors.push(msg);
          addPluginError(pluginErrors, row.pluginName, msg);
          continue;
        }
        if (handle.name.startsWith("mcp__")) {
          const msg = `${row.pluginName}: tool name reserved for connection expand: ${handle.name} — skipped`;
          errors.push(msg);
          addPluginError(pluginErrors, row.pluginName, msg);
          continue;
        }
        if (handle.name.startsWith("call__") || handle.name.startsWith("agent__")) {
          const msg = `${row.pluginName}: tool name reserved for named agents: ${handle.name} — skipped`;
          errors.push(msg);
          addPluginError(pluginErrors, row.pluginName, msg);
          continue;
        }
        const prior = seen.get(handle.name);
        if (prior !== undefined) {
          const msg = `${row.pluginName}: tool "${handle.name}" collides with plugin "${prior}" — skipped`;
          errors.push(msg);
          addPluginError(pluginErrors, row.pluginName, msg);
          addPluginError(pluginErrors, prior, msg);
          continue;
        }
        seen.set(handle.name, row.pluginName);
        merged.push(handle);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const msg = `${row.pluginName}: ${detail}`;
      errors.push(msg);
      addPluginError(pluginErrors, row.pluginName, msg);
    }
  }

  const baseRecords = [...catalog.runtimeInstallRecords];
  const slotOwners = new Map<string, string[]>();
  const botOwners = new Map<string, string[]>();
  for (const record of [...baseRecords, ...packRecords]) {
    for (const slot of record.definition.exclusiveSlots) {
      const list = slotOwners.get(slot);
      if (list === undefined) slotOwners.set(slot, [record.pluginName]);
      else list.push(record.pluginName);
    }
    for (const recipe of record.compiledRecipes) {
      const list = botOwners.get(recipe.spec.name);
      if (list === undefined) botOwners.set(recipe.spec.name, [record.pluginName]);
      else list.push(record.pluginName);
    }
  }

  let hasInstallConflict = false;
  for (const [slot, owners] of slotOwners) {
    if (owners.length <= 1) continue;
    hasInstallConflict = true;
    const msg = `exclusive slot "${slot}" claimed by both ${owners.map((o) => `"${o}"`).join(" and ")}`;
    errors.push(msg);
    for (const owner of owners) {
      if (!SYSTEM_PLUGIN_NAMES.has(owner) && !runtimeOwners.has(owner)) {
        addPluginError(pluginErrors, owner, msg);
      }
    }
  }
  for (const [botName, owners] of botOwners) {
    if (owners.length <= 1) continue;
    hasInstallConflict = true;
    const msg = `compiled bot "${botName}" collides across plugins ${owners.join(", ")}`;
    errors.push(msg);
    for (const owner of owners) {
      if (!SYSTEM_PLUGIN_NAMES.has(owner) && !runtimeOwners.has(owner)) {
        addPluginError(pluginErrors, owner, msg);
      }
    }
  }

  let effectivePacks = hasInstallConflict ? [] : packRecords;
  try {
    mergePluginInstallState([...baseRecords, ...effectivePacks]);
    catalog.replacePackInstalledRecords(effectivePacks);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    errors.push(msg);
    for (const record of effectivePacks) {
      if (!SYSTEM_PLUGIN_NAMES.has(record.pluginName) && !runtimeOwners.has(record.pluginName)) {
        addPluginError(pluginErrors, record.pluginName, msg);
      }
    }
    effectivePacks = [];
    catalog.replacePackInstalledRecords([]);
  }
  setPackToolCatalog(catalog, hasInstallConflict ? [] : merged);
  if (kernel != null) projectPackPluginSpecs(kernel, effectivePacks);
  projections?.install({
    ...HOST_PLUGINS,
    ...runtimePlugins,
    ...Object.fromEntries(effectivePacks.map((record) => [record.pluginName, record.definition])),
  });
  return { loaded: hasInstallConflict ? 0 : merged.length, errors, pluginErrors };
}

function projectPackPluginSpecs(
  kernel: KernelRoot,
  installed: readonly ReturnType<typeof compilePluginInstall>[],
): void {
  projectHostPluginSpecs(kernel);
  const prev = projectedJsPluginSpecs.get(kernel) ?? new Set<string>();
  const next = new Set<string>();
  for (const record of installed) {
    if (SYSTEM_PLUGIN_NAMES.has(record.pluginName)) continue;
    projectPluginSpec(kernel, record.pluginName, record.definition.tools);
    next.add(record.pluginName);
  }
  runInAction(() => {
    for (const name of prev) {
      if (!next.has(name) && !SYSTEM_PLUGIN_NAMES.has(name)) {
        kernel.replacePluginTools(name, []);
        delete kernel.pluginSpecs[name];
      }
    }
  });
  projectedJsPluginSpecs.set(kernel, next);
}

function handlesFromDefinition(
  pluginName: string,
  definition: ReturnType<typeof normalizeDefinitions>,
): PackToolHandle[] {
  return definition.tools.map((tool) => handleFromTool(pluginName, tool));
}

function handleFromTool(pluginName: string, tool: ToolDefinition): PackToolHandle {
  const className = tool.class ?? "effect";
  if (tool.type === "bot-call") {
    return {
      pluginName,
      name: tool.name,
      description: tool.description ?? tool.name,
      class: className,
      representation: tool.representation,
      parameters: parametersFromZod(tool.input),
      tool,
      meta: {
        kind: "bot-call",
        pluginName,
        target: tool.target,
        background: tool.background === true,
        lifetime: tool.lifetime ?? "turn",
        show: tool.show ?? "result",
        deadlineMs: tool.deadlineMs,
        supportsNotify: tool.supportsNotify === true,
      },
      continuation: tool.continuation,
      triggersReactLoop: tool.triggersReactLoop,
      // Third-party pack plugins cannot mark tools as side-channel to bypass license().
      isSideChannel: false,
      tapeHidden: tool.tapeHidden,
    };
  }
  return {
    pluginName,
    name: tool.name,
    description: tool.description ?? tool.name,
    class: className,
    representation: tool.representation,
    parameters: parametersFromZod(tool.input),
    tool,
    meta: { kind: "function" },
    execute: async (raw, ctx) => tool.run(tool.input.parse(raw), ctx),
    continuation: tool.continuation,
    triggersReactLoop: tool.triggersReactLoop,
    // Third-party pack plugins cannot mark tools as side-channel to bypass license().
    isSideChannel: false,
    tapeHidden: tool.tapeHidden,
    exam: tool.exam,
  };
}
