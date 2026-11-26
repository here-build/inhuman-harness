/**
 * Install -> use -> restart -> disable -> re-enable across the plugin surface.
 *
 * A plugin reaches the kernel as a dependency carrying `plugin.json`. On the
 * `"local"` contour, `PackPluginCatalogHost` loads declared `plugins[].importPath`
 * modules into compiled recipes and pack tools, and `.prompt` bots compile into
 * surface recipes (`pluginBotRecipes`). Disabling drops the plugin from the
 * catalog and `pluginInstall`; re-enabling brings it back. The same kernel
 * dirs survive a restart.
 */
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BotCallJob } from "@inhuman.tools/harness-model";
import { isCallPaused } from "@inhuman.tools/turn/agent-calls";
import { mkdtemp } from "fs-extra";
import { when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { pluginContributionRevision } from "#harness/extensions/index.js";

import { localRuntimePlugins } from "./helpers/local-plugins.js";
import { reflectKernel } from "../daemon/kernel/fs-reflection/reflectKernel.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { MACHINE_RUNTIME_PLUGIN_NAME } from "../system-plugins/index.js";

const PLUGIN_ROOT = fileURLToPath(new URL("../../../../../plugins/inhuman-plugin-offload-tingle", import.meta.url));
const PLUGIN_NPM = "@inhuman.tools/plugin-offload-tingle";
const PLUGIN_NAME = "offload-tingle";
const TASKS_ROOT = fileURLToPath(new URL("../../../../../plugins/inhuman-plugin-tasks", import.meta.url));
const TASKS_NPM = "@inhuman.tools/plugin-tasks";
const TASKS_NAME = "tasks";
const BOT = "scout";
const TIMEOUT = 8_000;

function installPlugin(kernelRoot: string, kernel: KernelDaemon, npmName: string, pluginRoot: string): void {
  const pkgPath = join(kernelRoot, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    dependencies?: Record<string, string>;
  };
  pkg.dependencies = { ...pkg.dependencies, [npmName]: "0.0.0" };
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  const link = join(kernelRoot, "node_modules", ...npmName.split("/"));
  mkdirSync(dirname(link), { recursive: true });
  try {
    symlinkSync(pluginRoot, link);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
  }
  reflectKernel(kernelRoot, kernel.doc.root);
}

function setEnabled(kernelRoot: string, kernel: KernelDaemon, pluginName: string, enabled: boolean): void {
  writeFileSync(
    join(kernelRoot, "config.json"),
    enabled ? "{}\n" : `${JSON.stringify({ plugins: { [pluginName]: { enabled: false } } }, null, 2)}\n`,
  );
  kernel.adjustConfig(() => {});
}

function packWires(kernel: KernelDaemon, pluginName: string): string[] {
  const names: string[] = [];
  for (const entry of kernel.catalog.packEntries) {
    if (entry.source.kind === "pack" && entry.source.pluginName === pluginName) names.push(entry.wireName);
  }
  names.sort();
  return names;
}

describe("plugin lifecycle", () => {
  it("install_restart_disable_reenable", async () => {
    const system = await mkdtemp(join(tmpdir(), "harness-life-k-"));
    let kernel = new KernelDaemon({ root: system, runtimePlugins: localRuntimePlugins() });
    await kernel.ready;
    installPlugin(system, kernel, PLUGIN_NPM, PLUGIN_ROOT);
    await when(() => kernel.catalog.recipe(BOT) != null && kernel.catalog.pluginInstall.plugins.has(PLUGIN_NAME), {
      timeout: TIMEOUT,
    });
    const installed = {
      category: kernel.catalog.recipe(BOT)?.category,
      behavior: kernel.catalog.recipe(BOT)?.spec.behavior,
      tools: kernel.catalog.recipe(BOT)?.spec.tools,
      wires: packWires(kernel, PLUGIN_NAME).sort(),
    };

    kernel[Symbol.dispose]();
    kernel = new KernelDaemon({ root: system, runtimePlugins: localRuntimePlugins() });
    await kernel.ready;
    await when(() => kernel.catalog.recipe(BOT) != null && kernel.catalog.pluginInstall.plugins.has(PLUGIN_NAME), {
      timeout: TIMEOUT,
    });
    const restarted = {
      category: kernel.catalog.recipe(BOT)?.category,
      behavior: kernel.catalog.recipe(BOT)?.spec.behavior,
      tools: kernel.catalog.recipe(BOT)?.spec.tools,
      wires: packWires(kernel, PLUGIN_NAME).sort(),
    };

    setEnabled(system, kernel, PLUGIN_NAME, false);
    await when(() => kernel.catalog.recipe(BOT) == null && !kernel.catalog.pluginInstall.plugins.has(PLUGIN_NAME), {
      timeout: TIMEOUT,
    });

    setEnabled(system, kernel, PLUGIN_NAME, true);
    await when(() => kernel.catalog.recipe(BOT) != null && kernel.catalog.pluginInstall.plugins.has(PLUGIN_NAME), {
      timeout: TIMEOUT,
    });

    const installedRecord = kernel.catalog.pluginInstall.plugins.get(PLUGIN_NAME);
    const revision = installedRecord ? pluginContributionRevision(installedRecord) : "";
    const accepted = new BotCallJob({
      name: "agent__send",
      contributionPluginName: PLUGIN_NAME,
      contributionBotName: BOT,
      contributionRevision: revision,
      acceptedAt: Date.now(),
    });

    setEnabled(system, kernel, PLUGIN_NAME, false);
    await when(() => isCallPaused(accepted, kernel.catalog), { timeout: TIMEOUT });
    const paused = isCallPaused(accepted, kernel.catalog);

    setEnabled(system, kernel, PLUGIN_NAME, true);
    await when(() => !isCallPaused(accepted, kernel.catalog), { timeout: TIMEOUT });

    expect({
      installed,
      restarted,
      reenabled: {
        category: kernel.catalog.recipe(BOT)?.category,
        behavior: kernel.catalog.recipe(BOT)?.spec.behavior,
        tools: kernel.catalog.recipe(BOT)?.spec.tools,
        wires: packWires(kernel, PLUGIN_NAME).sort(),
      },
      revisionRecorded: revision !== "",
      paused,
      resumed: isCallPaused(accepted, kernel.catalog),
    }).toEqual({
      installed: {
        category: "plugin",
        behavior: null,
        tools: [],
        wires: ["offload", "tingle"],
      },
      restarted: {
        category: "plugin",
        behavior: null,
        tools: [],
        wires: ["offload", "tingle"],
      },
      reenabled: {
        category: "plugin",
        behavior: null,
        tools: [],
        wires: ["offload", "tingle"],
      },
      revisionRecorded: true,
      paused: true,
      resumed: false,
    });

    installPlugin(system, kernel, TASKS_NPM, TASKS_ROOT);
    await when(() => packWires(kernel, TASKS_NAME).includes("task__create"), { timeout: TIMEOUT });
    const machine = packWires(kernel, MACHINE_RUNTIME_PLUGIN_NAME);
    const namedAgents = packWires(kernel, "named-agents");
    const taskQuestion = kernel.doc.root.pluginTool("task__create")?.question ?? "";
    setEnabled(system, kernel, TASKS_NAME, false);
    await when(() => packWires(kernel, TASKS_NAME).length === 0, { timeout: TIMEOUT });
    const disabled = {
      tasks: packWires(kernel, TASKS_NAME),
      machine: packWires(kernel, MACHINE_RUNTIME_PLUGIN_NAME),
      namedAgents: packWires(kernel, "named-agents"),
      taskFace: kernel.doc.root.pluginTool("task__create")?.question ?? null,
      shellFace: kernel.doc.root.pluginTool("shell") != null,
    };
    setEnabled(system, kernel, TASKS_NAME, true);
    await when(() => packWires(kernel, TASKS_NAME).includes("task__create"), { timeout: TIMEOUT });

    expect({
      taskQuestionLoaded: taskQuestion !== "",
      hostShellPresent: machine.includes("shell"),
      hostAgentsPresent: namedAgents.length > 0,
      disabled,
      restored: kernel.doc.root.pluginTool("task__create")?.question ?? "",
    }).toEqual({
      taskQuestionLoaded: true,
      hostShellPresent: true,
      hostAgentsPresent: true,
      disabled: {
        tasks: [],
        machine,
        namedAgents,
        taskFace: null,
        shellFace: true,
      },
      restored: taskQuestion,
    });

    onTestFinished(() => kernel[Symbol.dispose]());
  });
});
