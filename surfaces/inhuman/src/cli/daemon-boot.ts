import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

import type { ExtraRpcPlanesFactory } from "@inhuman.tools/harness/daemon";
import { createMachineRuntimePlugin, MACHINE_RUNTIME_PLUGIN_NAME } from "@inhuman.tools/plugin-machine-runtime";
import type { InhumanPlugin } from "@inhuman.tools/plugin-sdk";
import { createSystemBotsPlugin, SYSTEM_BOTS_PLUGIN_NAME } from "@inhuman.tools/plugin-system-bots";
import {
  NativeDirectoryPicker,
  adjustKernelRemovedSeeds,
  captureInstallStreams,
  createLocalRouter,
  installLocalPlugin,
  removeLocalPluginFiles,
  type SeedPackageInfo,
} from "@inhuman.tools/rpc-local/server";

type LocalErrorCode = "BAD_REQUEST" | "FORBIDDEN" | "NOT_FOUND";
type OrpcErrorCtor = new (code: LocalErrorCode, options: { readonly message: string }) => Error;

const rpcCoreRequire = createRequire(import.meta.resolve("@inhuman.tools/rpc-core/package.json"));
const harnessRequire = createRequire(import.meta.resolve("@inhuman.tools/harness/package.json"));
const { ORPCError } = rpcCoreRequire("@orpc/server") as { readonly ORPCError: OrpcErrorCtor };

const SEED_FALLBACK_RANGE = "^0.1.0";
const BUILTIN_SYSTEM_PLUGINS: ReadonlySet<string> = new Set(["metadata", "scheme-repl", "web-search", "named-agents"]);

function resolveSeedManifestPath(npmName: string): string | null {
  try {
    switch (npmName) {
      case "@inhuman.tools/plugin-tasks":
        return harnessRequire.resolve("@inhuman.tools/plugin-tasks/package.json");
      case "@inhuman.tools/plugin-fusion":
        return harnessRequire.resolve("@inhuman.tools/plugin-fusion/package.json");
      case "@inhuman.tools/plugin-goal":
        return harnessRequire.resolve("@inhuman.tools/plugin-goal/package.json");
      case "@inhuman.tools/plugin-offload-tingle":
        return harnessRequire.resolve("@inhuman.tools/plugin-offload-tingle/package.json");
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function resolveSeedPackage(npmName: string): SeedPackageInfo | null {
  const manifestPath = resolveSeedManifestPath(npmName);
  if (manifestPath === null) return null;
  let range = SEED_FALLBACK_RANGE;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- resolved seed package manifest path
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { readonly version?: unknown };
    if (typeof manifest.version === "string" && /^\d+\.\d+\.\d+/.test(manifest.version)) {
      range = `^${manifest.version}`;
    }
  } catch {
    /* keep fallback range */
  }
  return { root: dirname(manifestPath), range };
}

export type LocalRuntimeMode = "host" | "none";

export function resolveLocalRuntimeMode(env: NodeJS.ProcessEnv = process.env): LocalRuntimeMode {
  const raw = env.HARNESS_RUNTIME?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "host") return "host";
  if (raw === "none") return "none";
  throw new Error(
    `Invalid HARNESS_RUNTIME="${env.HARNESS_RUNTIME}": local CLI daemon supports "host" (default) or "none".`,
  );
}

export function clientRuntimePlugins(mode: LocalRuntimeMode = resolveLocalRuntimeMode()): Record<string, InhumanPlugin> {
  const plugins: Record<string, InhumanPlugin> = {
    [SYSTEM_BOTS_PLUGIN_NAME]: createSystemBotsPlugin(),
  };
  if (mode === "host") {
    plugins[MACHINE_RUNTIME_PLUGIN_NAME] = createMachineRuntimePlugin();
  }
  return plugins;
}

/** Mount `@inhuman.tools/rpc-local` (`local` plane) for the local CLI/TUI/web daemon composition root. */
export function clientExtraRpcPlanes(): ExtraRpcPlanesFactory {
  return ({ kernel, flowStore, requestShutdown }) => {
    const picker = new NativeDirectoryPicker();
    return {
      local: createLocalRouter({
        daemon: {
          shutdown: () => {
            requestShutdown?.();
            return Promise.resolve({ pid: process.pid });
          },
        },
        filesystem: {
          pickDirectory: async () => {
            const picked = await picker.pick();
            return picked !== null && picked.trim() !== "" ? { picked: true, path: picked } : { picked: false };
          },
        },
        plugins: {
          install: async (input) => {
            const { streams, stderr } = captureInstallStreams();
            const result = await installLocalPlugin(streams, kernel.root, input.spec, {
              resolveSeedPackage,
            });
            if (result.code !== 0 || result.plugin === undefined || result.npmName === undefined) {
              throw new ORPCError("BAD_REQUEST", {
                message: stderr().trim() || `plugin install failed (${result.code})`,
              });
            }
            await kernel.reloadAfterPluginMutation();
            const problem = kernel.doc.root.plugins[result.plugin]?.problem;
            return {
              plugin: result.plugin,
              npmName: result.npmName,
              ...(problem != null && problem !== "" ? { warning: problem } : {}),
            };
          },
          remove: async (input) => {
            await kernel.ready;
            const row = kernel.doc.root.plugins[input.plugin];
            if (row === undefined) {
              if (BUILTIN_SYSTEM_PLUGINS.has(input.plugin) || Object.hasOwn(kernel.runtimePlugins, input.plugin)) {
                throw new ORPCError("FORBIDDEN", { message: `cannot uninstall built-in plugin ${input.plugin}` });
              }
              throw new ORPCError("NOT_FOUND", { message: `unknown plugin ${input.plugin}` });
            }
            const sourceNpm = row.sourceNpm;
            kernel.adjustConfig((config) => {
              delete config.plugins[input.plugin];
            });
            if (sourceNpm.trim() !== "") {
              removeLocalPluginFiles(kernel.root, sourceNpm);
              adjustKernelRemovedSeeds(kernel.root, "record", sourceNpm);
            }
            await kernel.reloadAfterPluginMutation();
            return { removed: true };
          },
        },
        remote: {
          startLogin: (input, ctx) =>
            flowStore.start(ctx, { plane: "local", allowRemote: false }, (prompt, signal) =>
              kernel.startRemoteLogin(prompt, signal, input.machineName),
            ),
          logout: () => kernel.logoutRemote(),
        },
      }),
    };
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const log = process.env.HARNESS_LOG;
  try {
    const { startDaemon } = await import("@inhuman.tools/harness/daemon");
    await startDaemon({
      runtimePlugins: clientRuntimePlugins(),
      extraRpcPlanes: clientExtraRpcPlanes(),
    });
  } catch (error) {
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
    const line = `${new Date().toISOString()} daemon pid=${process.pid} FAIL boot ${text.replaceAll(/\s+/g, " ").trim()}\n`;
    if (log !== undefined && log !== "") {
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- daemon boot failure log path from HARNESS_LOG
        appendFileSync(log, line);
      } catch {
        /* the parent still sees the exit code */
      }
    }
    process.exit(1);
  }
}
