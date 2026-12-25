import { createControlRouter } from "@inhuman.tools/rpc-control/server";
import type { AnyContractRouter } from "@inhuman.tools/rpc-core";
import {
  createFlowRouter,
  createHarnessRpcHandler,
  FlowStore,
  type RpcRequestContext,
} from "@inhuman.tools/rpc-core/server";
import { createRuntimeRouter } from "@inhuman.tools/rpc-runtime/server";
import type { Router } from "@orpc/server";

import { handleAssetRequest } from "./assets.js";
import { createControlRpcPort } from "./control-port.js";
import { createRuntimeRpcPort } from "./runtime-port.js";
import type { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";

/**
 * Host composition hook allowing `packages/inhuman` (or tests with devDependencies)
 * to mount `@inhuman.tools/rpc-local` on local contours without coupling `@inhuman.tools/harness`
 * to `@inhuman.tools/rpc-local`.
 */
export type ExtraRpcPlanesFactory = (ctx: {
  readonly kernel: KernelDaemon;
  readonly flowStore: FlowStore;
  readonly requestShutdown?: () => void;
}) => Record<string, Router<AnyContractRouter, RpcRequestContext>>;

export interface KernelHttpRpc extends Disposable {
  readonly flowStore: FlowStore;
  handleRpc(request: Request, context: RpcRequestContext): Promise<Response | undefined>;
  handleAsset(request: Request): Promise<Response>;
  dispose(): void;
}

export interface CreateKernelHttpRpcOptions {
  readonly flowStore?: FlowStore;
  readonly extraRpcPlanes?: ExtraRpcPlanesFactory;
  readonly requestShutdown?: () => void;
}

/**
 * Build and cache ONE OpenAPI HTTP RPC handler + asset handler for a `KernelDaemon`
 * (`runtime` + `control` + `flow` + optional host-supplied planes such as `local`).
 */
export function createKernelHttpRpc(kernel: KernelDaemon, options: CreateKernelHttpRpcOptions = {}): KernelHttpRpc {
  const ownsFlowStore = options.flowStore === undefined;
  const flowStore = options.flowStore ?? new FlowStore();
  const extra =
    options.extraRpcPlanes?.({
      kernel,
      flowStore,
      ...(options.requestShutdown === undefined ? {} : { requestShutdown: options.requestShutdown }),
    }) ?? {};

  const router = {
    runtime: createRuntimeRouter(createRuntimeRpcPort(kernel)),
    control: createControlRouter(createControlRpcPort(kernel, flowStore)),
    flow: createFlowRouter(flowStore),
    ...extra,
  } as unknown as Router<AnyContractRouter, RpcRequestContext>;

  const rpcHandler = createHarnessRpcHandler(router, { prefix: "/rpc" });

  return {
    flowStore,
    handleRpc: (request, context) => rpcHandler.handle(request, context),
    handleAsset: (request) => handleAssetRequest(kernel, request),
    dispose(): void {
      if (ownsFlowStore) {
        flowStore[Symbol.dispose]();
      }
    },
    [Symbol.dispose](): void {
      this.dispose();
    },
  };
}
