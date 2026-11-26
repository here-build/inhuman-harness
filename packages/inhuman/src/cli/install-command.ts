import type { KernelRpc } from "@inhuman.tools/harness-sdk";
import { localContract } from "@inhuman.tools/rpc-local";
import { Command, Option } from "clipanion";

import { KernelCommand, type ShellContext } from "./context.js";
import { confirmCliAction } from "./flow.js";
import { openKernelRpc } from "./kernel-client.js";

export type PluginDeps = {
  readonly rpc?: KernelRpc;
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
    const blocked = this.rejectUnsupportedAgentFlags("inhuman install");
    if (blocked !== undefined) return blocked;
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
    const blocked = this.rejectUnsupportedAgentFlags("inhuman uninstall");
    if (blocked !== undefined) return blocked;
    return (await runRemovePlugin({ kernel: this.kernelPath(), plugin: this.plugin, yes: this.yes }, this.context))
      .code;
  }
}

export async function runInstallPlugin(
  args: { readonly kernel: string; readonly spec: string },
  streams: ShellContext,
  deps: PluginDeps = {},
): Promise<{ code: number }> {
  const spec = args.spec.trim();
  if (spec === "") {
    streams.writeErr("package spec is required");
    return { code: 2 };
  }
  const owned = deps.rpc === undefined;
  try {
    const rpc = deps.rpc ?? (await openKernelRpc(args.kernel));
    try {
      const local = rpc.createPlaneClient(localContract);
      const installed = await local.plugins.install({ spec });
      streams.stdout.write(`installed ${installed.plugin} (${installed.npmName})\n`);
      return { code: 0 };
    } finally {
      if (owned) await rpc[Symbol.asyncDispose]();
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
    return { code: 1 };
  }
}
