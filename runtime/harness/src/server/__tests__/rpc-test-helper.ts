import { randomUUID } from "node:crypto";

import { controlContract } from "@inhuman.tools/rpc/control";
import { flowContract, isRpcContractError as rawIsRpcContractError, type RpcContour } from "@inhuman.tools/rpc";
import { createRpcClient } from "@inhuman.tools/rpc/client";
import type { FlowAnswer, FlowResult, FlowStep } from "@inhuman.tools/rpc/flow";
import type { PrincipalRole, RpcRequestContext } from "@inhuman.tools/rpc/server";
import { localContract } from "@inhuman.tools/rpc/local";
import {
  adjustKernelRemovedSeeds,
  captureInstallStreams,
  createLocalRouter,
  installLocalPlugin,
  NativeDirectoryPicker,
  removeLocalPluginFiles,
} from "@inhuman.tools/rpc/local/server";
import { runtimeContract } from "@inhuman.tools/rpc/runtime";

import { isSeedPackage, resolveSeedPackageRoot, seedRange } from "../daemon/kernel/kernel-package.js";
import type { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { rpcBadRequest, rpcForbidden, rpcNotFound } from "../rpc/errors.js";
import { createKernelHttpRpc, type ExtraRpcPlanesFactory, type KernelHttpRpc } from "../rpc/handler.js";
import { SYSTEM_PLUGIN_NAMES } from "../system-plugins/index.js";

export interface TestLocalPlanesOptions {
  readonly pickDirectory?: () => Promise<string | null>;
  readonly onShutdown?: () => void;
}

/**
 * Test-only `ExtraRpcPlanesFactory` wiring `@inhuman.tools/rpc/local` (`local` plane)
 * using `@inhuman.tools/rpc/local/server` helpers (devDependency only).
 */
export function createTestExtraRpcPlanes(options: TestLocalPlanesOptions = {}): ExtraRpcPlanesFactory {
  const picker = new NativeDirectoryPicker();
  return ({ kernel, flowStore, requestShutdown }) => ({
    local: createLocalRouter({
      daemon: {
        shutdown: async () => {
          (options.onShutdown ?? requestShutdown)?.();
          return { pid: process.pid };
        },
      },
      filesystem: {
        pickDirectory: async () => {
          const picked = options.pickDirectory !== undefined ? await options.pickDirectory() : await picker.pick();
          return picked !== null && picked.trim() !== "" ? { picked: true, path: picked } : { picked: false };
        },
      },
      plugins: {
        install: async (input) => {
          const { streams, stderr } = captureInstallStreams();
          const result = await installLocalPlugin(streams, kernel.root, input.spec, {
            resolveSeedPackage: (npmName) => {
              const root = resolveSeedPackageRoot(npmName);
              return root === null ? null : { root, range: seedRange(npmName) };
            },
          });
          if (result.code !== 0 || result.plugin === undefined || result.npmName === undefined) {
            throw rpcBadRequest(stderr().trim() || `plugin install failed (${result.code})`);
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
            if (SYSTEM_PLUGIN_NAMES.has(input.plugin) || Object.hasOwn(kernel.runtimePlugins, input.plugin)) {
              throw rpcForbidden(`cannot uninstall built-in plugin ${input.plugin}`);
            }
            throw rpcNotFound(`unknown plugin ${input.plugin}`);
          }
          const sourceNpm = row.sourceNpm;
          kernel.adjustConfig((config) => {
            delete config.plugins[input.plugin];
          });
          if (sourceNpm.trim() !== "") {
            removeLocalPluginFiles(kernel.root, sourceNpm);
            if (isSeedPackage(sourceNpm)) {
              adjustKernelRemovedSeeds(kernel.root, "record", sourceNpm);
            }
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
  });
}

export interface TestRpcClientOptions {
  readonly contour?: RpcContour;
  readonly remote?: boolean;
  readonly role?: PrincipalRole;
  readonly tenantId?: string;
  readonly kernelId?: string;
  readonly rpc?: KernelHttpRpc;
  readonly extraRpcPlanes?: ExtraRpcPlanesFactory;
}

export interface KernelTestRpcClients {
  readonly runtime: ReturnType<typeof createRpcClient<typeof runtimeContract>>;
  readonly control: ReturnType<typeof createRpcClient<typeof controlContract>>;
  readonly flow: ReturnType<typeof createRpcClient<typeof flowContract>>;
  readonly local: ReturnType<typeof createRpcClient<typeof localContract>>;
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly fetchAsset: (pathOrUrl: string, init?: RequestInit) => Promise<Response>;
  driveFlow<T>(
    initial: FlowResult<T>,
    answer: (step: FlowStep) => FlowAnswer | Promise<FlowAnswer>,
  ): Promise<FlowResult<T>>;
  dispose(): void;
}

const BASE_URL = "http://harness.local";

export function createTestRpcContext(
  kernel: KernelDaemon,
  options: Omit<TestRpcClientOptions, "rpc" | "extraRpcPlanes"> = {},
): RpcRequestContext {
  return {
    requestId: randomUUID(),
    contour: options.contour ?? kernel.contour,
    remote: options.remote ?? false,
    principal: {
      tenantId: options.tenantId ?? "local",
      kernelId: options.kernelId ?? kernel.kernelId,
      role: options.role ?? "operator",
    },
  };
}

/**
 * Create typed in-process HTTP oRPC v2 clients (`runtime`, `control`, `flow`, `local`)
 * and asset fetcher directly against a `KernelDaemon`.
 */
export function createKernelTestClients(
  kernel: KernelDaemon,
  options: TestRpcClientOptions = {},
): KernelTestRpcClients {
  const ownsRpc = options.rpc === undefined && options.extraRpcPlanes !== undefined;
  const httpRpc =
    options.rpc ??
    (options.extraRpcPlanes !== undefined
      ? createKernelHttpRpc(kernel, { extraRpcPlanes: options.extraRpcPlanes })
      : kernel.httpRpc());

  const dispatchFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(new URL(String(input), BASE_URL), init);
    const pathname = new URL(request.url, BASE_URL).pathname;
    if (pathname.startsWith("/assets/")) {
      return await kernel.handleAssetRequest(request);
    }
    const ctx = createTestRpcContext(kernel, options);
    const response = await httpRpc.handleRpc(request, ctx);
    return response ?? new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  };

  const rpcBase = `${BASE_URL}/rpc`;
  const runtime = createRpcClient(runtimeContract, { baseUrl: rpcBase, fetch: dispatchFetch });
  const control = createRpcClient(controlContract, { baseUrl: rpcBase, fetch: dispatchFetch });
  const flow = createRpcClient(flowContract, { baseUrl: rpcBase, fetch: dispatchFetch });
  const local = createRpcClient(localContract, { baseUrl: rpcBase, fetch: dispatchFetch });

  return {
    runtime,
    control,
    flow,
    local,
    fetch: dispatchFetch,
    fetchAsset: (pathOrUrl, init) => dispatchFetch(new URL(pathOrUrl, BASE_URL), init),
    async driveFlow<T>(
      initial: FlowResult<T>,
      answer: (step: FlowStep) => FlowAnswer | Promise<FlowAnswer>,
    ): Promise<FlowResult<T>> {
      let current = initial;
      while (current.status === "needs_input") {
        const reply = await answer(current.step);
        const submitted = await flow.submit({ flowId: current.flowId, answer: reply });
        current = submitted as FlowResult<T>;
      }
      return current;
    },
    dispose(): void {
      if (ownsRpc) {
        httpRpc.dispose();
      }
    },
  };
}

export function isRpcContractError(
  error: unknown,
): error is Error & { readonly code: string; readonly status: number; readonly data?: unknown } {
  return rawIsRpcContractError(error);
}
