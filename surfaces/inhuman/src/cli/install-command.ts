import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { parseKernelProjection } from "@inhuman.tools/harness-contract";
import type { KernelHandle, KernelRpc } from "@inhuman.tools/harness-sdk";
import { isRpcContractError } from "@inhuman.tools/rpc-core";
import { localContract } from "@inhuman.tools/rpc-local";
import { Command, Option } from "clipanion";

import { KernelCommand, type ShellContext } from "./context.js";
import { confirmCliAction } from "./flow.js";
import { openKernelHandle, openKernelRpc } from "./kernel-client.js";
import { readLaneSnapshot } from "./lanes.js";

export type PluginDeps = {
  readonly rpc?: KernelRpc;
  readonly handle?: Pick<KernelHandle, "subscribeLane" | typeof Symbol.asyncDispose>;
  readonly readLine?: (stdin: NodeJS.ReadStream) => Promise<string>;
};

export class InstallCommand extends KernelCommand {
  static paths = [["install"]];
  static usage = Command.Usage({
    category: "Plugins",
    description: "install or remove a plugin in the kernel",
    examples: [
      ["npm package", "$0 install @inhuman.tools/plugin-goal"],
      ["remove plugin", "$0 install --remove goal"],
    ],
  });

  remove = Option.Boolean("--remove", false, { description: "uninstall an installed plugin instead of installing" });
  yes = Option.Boolean("--yes,-y", false, { description: "skip confirmation when removing interactively" });
  pkg = Option.String({ name: "package" });

  async execute(): Promise<number> {
    if (this.remove) {
      return (await runRemovePlugin({ kernel: this.kernelPath(), plugin: this.pkg, yes: this.yes }, this.context)).code;
    }
    return (await runInstallPlugin({ kernel: this.kernelPath(), spec: this.pkg }, this.context)).code;
  }
}

export class UninstallCommand extends KernelCommand {
  static paths = [["uninstall"]];
  static usage = Command.Usage({
    category: "Plugins",
    description: "remove an installed plugin from the kernel",
    examples: [["remove plugin", "$0 uninstall goal"]],
  });

  yes = Option.Boolean("--yes,-y", false, { description: "skip confirmation prompt" });
  plugin = Option.String({ name: "plugin" });

  async execute(): Promise<number> {
    return (await runRemovePlugin({ kernel: this.kernelPath(), plugin: this.plugin, yes: this.yes }, this.context))
      .code;
  }
}

export class PluginsCommand extends KernelCommand {
  static paths = [["plugins"], ["plugins", "list"]];
  static usage = Command.Usage({
    category: "Plugins",
    description: "list installed plugins",
    examples: [["List plugins", "$0 plugins"]],
  });

  json = Option.Boolean("--json", false, { description: "print JSON" });

  async execute(): Promise<number> {
    return (await runListPlugins({ kernel: this.kernelPath(), json: this.json }, this.context)).code;
  }
}

function normalizePluginSpec(spec: string, cwd: string): string {
  if (
    spec.startsWith("file:") ||
    spec.startsWith("http://") ||
    spec.startsWith("https://") ||
    spec.startsWith("git+")
  ) {
    return spec;
  }
  if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/") || spec === ".") {
    return pathToFileURL(resolve(cwd, spec)).href;
  }
  const candidate = resolve(cwd, spec);
  // Only rewrite unprefixed names to file:// when a local package dir or tarball exists at cwd.
  if (
    existsSync(candidate) &&
    (candidate.endsWith(".tgz") || candidate.endsWith(".tar.gz") || existsSync(join(candidate, "package.json")))
  ) {
    return pathToFileURL(candidate).href;
  }
  return spec;
}

export async function runInstallPlugin(
  args: { readonly kernel: string; readonly spec: string },
  streams: ShellContext,
  deps: PluginDeps = {},
): Promise<{ code: number }> {
  const rawSpec = args.spec.trim();
  if (rawSpec === "") {
    streams.writeErr("package spec is required");
    return { code: 2 };
  }
  const spec = normalizePluginSpec(rawSpec, streams.cwd);
  const owned = deps.rpc === undefined;
  try {
    const rpc = deps.rpc ?? (await openKernelRpc(args.kernel));
    try {
      const local = rpc.createPlaneClient(localContract);
      const installed = await local.plugins.install({ spec });
      streams.stdout.write(`installed ${installed.plugin} (${installed.npmName})\n`);
      if (installed.warning !== undefined && installed.warning !== "") {
        streams.stderr.write(`warning: ${installed.warning}\n`);
      }
      return { code: 0 };
    } finally {
      if (owned) await rpc[Symbol.asyncDispose]();
    }
  } catch (error) {
    streams.writeErr(error);
    return { code: 1 };
  }
}

export async function runListPlugins(
  args: { readonly kernel: string; readonly json?: boolean },
  streams: ShellContext,
  deps: PluginDeps = {},
): Promise<{ code: number }> {
  const owned = deps.handle === undefined;
  try {
    const handle = deps.handle ?? (await openKernelHandle(args.kernel));
    try {
      const metaRows = await readLaneSnapshot(handle, "kernel_meta", {});
      const meta = metaRows.find((row) => row.id === "local") ?? metaRows[0];
      const rows = Object.values(parseKernelProjection(meta?.projectionJson).plugins)
        .map((row) => ({
          name: row.pluginName,
          sourceNpm: row.sourceNpm,
          version: row.sourceVersion,
          enabled: row.enabled,
          problem: row.problem ?? null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (args.json === true) {
        streams.stdout.write(`${JSON.stringify({ plugins: rows })}\n`);
        return { code: 0 };
      }
      for (const row of rows) {
        const origin = row.sourceNpm !== "" ? row.sourceNpm : "builtin";
        const state = row.enabled ? "enabled" : "disabled";
        const issue = row.problem !== null && row.problem !== "" ? `  error: ${row.problem}` : "";
        streams.stdout.write(`${row.name}  (${origin})  [${state}]${issue}\n`);
      }
      return { code: 0 };
    } finally {
      if (owned) await handle[Symbol.asyncDispose]();
    }
  } catch (error) {
    streams.writeErr(error);
    return { code: 1 };
  }
}

export async function runRemovePlugin(
  args: { readonly kernel: string; readonly plugin: string; readonly yes?: boolean },
  streams: ShellContext,
  deps: PluginDeps = {},
): Promise<{ code: number }> {
  const plugin = args.plugin.trim();
  if (plugin === "") {
    streams.writeErr("plugin name is required");
    return { code: 2 };
  }
  try {
    const confirmed = await confirmCliAction(`Remove plugin ${plugin}?`, streams, {
      yes: args.yes,
      readLine: deps.readLine,
    });
    if (!confirmed) {
      streams.stderr.write("aborted\n");
      return { code: 1 };
    }
    const owned = deps.rpc === undefined;
    const rpc = deps.rpc ?? (await openKernelRpc(args.kernel));
    try {
      const local = rpc.createPlaneClient(localContract);
      const result = await local.plugins.remove({ plugin });
      if (!result.removed) return { code: 1 };
      streams.stdout.write(`removed ${plugin}\n`);
      return { code: 0 };
    } finally {
      if (owned) await rpc[Symbol.asyncDispose]();
    }
  } catch (error) {
    streams.writeErr(error);
    if (
      isRpcContractError(error) &&
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "NOT_FOUND" &&
      (plugin.startsWith("@") || plugin.includes("plugin-"))
    ) {
      streams.stderr.write("hint: pass the plugin manifest name (run 'inhuman plugins' to list installed plugins)\n");
    }
    return { code: 1 };
  }
}
