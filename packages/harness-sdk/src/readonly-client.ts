import type { UiActionTarget } from "@inhuman.tools/harness-contract";
import {
  createReadonlyPlane,
  type ReadonlyHarnessPlane,
  type ReadonlyPlaneOptions,
  type ShapeTransport,
} from "@inhuman.tools/scope-plane";

import type { HarnessRpc } from "./client.js";

export {
  createLocalShapeTransport,
  createReadonlyPlane,
  KernelProjectionView,
  LiveShape,
  ProjectProjectionView,
  reconcileProjection,
  type KernelProjectionViewSources,
  type ProjectProjectionViewSources,
  type ReadonlyHarnessPlane,
  type ReadonlyPlaneOptions,
  type ReadonlyTableProjection,
  type ReconcileHandle,
  type ReconcileHandlers,
  type ReconcileOptions,
  type ResolvedKernelConnectionView,
  type ShapeTransport,
} from "@inhuman.tools/scope-plane";

export type {
  KernelAgentCallView,
  KernelBotView,
  KernelCommandView,
  KernelCompactTriggers,
  KernelConnectionView,
  KernelDriverView,
  KernelPluginToolView,
  KernelPluginView,
  KernelProjection,
} from "@inhuman.tools/harness-contract/schema";

export interface ReadonlyHarnessClientOptions extends ReadonlyPlaneOptions {
  readonly transport: ShapeTransport;
  readonly rpc: HarnessRpc;
}

export interface ReadonlyHarnessClient extends Disposable {
  readonly plane: ReadonlyHarnessPlane;
  readonly rpc: HarnessRpc;
  readonly runtime: HarnessRpc["runtime"];
  readonly control: HarnessRpc["control"];
  readonly flow: HarnessRpc["flow"];
  dispatchUiAction(sessionId: string, target: UiActionTarget): Promise<void>;
  dispose(): void;
  [Symbol.dispose](): void;
}

function parsePluginArgsJson(
  target: Extract<UiActionTarget, { readonly type: "plugin_invoke" }>,
): Record<string, unknown> {
  if (target.args_json === undefined || target.args_json.trim() === "") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(target.args_json);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`dispatchUiAction(${target.plugin}.${target.action}): invalid args_json: ${detail}`, {
      cause: error,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`dispatchUiAction(${target.plugin}.${target.action}): args_json must decode to a JSON object`);
  }
  return Object.fromEntries(Object.entries(parsed));
}

function mapApprovalDecision(
  decision: Extract<UiActionTarget, { readonly type: "approval_decide" }>["decision"],
): "allow" | "deny" {
  switch (decision) {
    case "allow_once":
    case "allow_session":
    case "allow_always":
      return "allow";
    case "deny":
      return "deny";
    default: {
      const exhaustive: never = decision;
      throw new Error(`unsupported approval decision: ${String(exhaustive)}`);
    }
  }
}

export function createReadonlyHarnessClient(options: ReadonlyHarnessClientOptions): ReadonlyHarnessClient {
  const { transport, rpc, ...planeOptions } = options;
  const plane = createReadonlyPlane(transport, planeOptions);

  const dispose = (): void => {
    plane.dispose();
  };

  return Object.freeze({
    plane,
    rpc,
    runtime: rpc.runtime,
    control: rpc.control,
    flow: rpc.flow,
    async dispatchUiAction(sessionId: string, target: UiActionTarget): Promise<void> {
      switch (target.type) {
        case "plugin_invoke": {
          const input = parsePluginArgsJson(target);
          const result = await rpc.runtime.plugins.invoke({
            sessionId,
            plugin: target.plugin,
            action: target.action,
            input,
          });
          if (!result.ok) {
            throw new Error(`plugin action ${target.plugin}.${target.action} failed: ${result.error}`);
          }
          return;
        }
        case "approval_decide": {
          const decision = mapApprovalDecision(target.decision);
          await rpc.runtime.approvals.decide({
            sessionId,
            approvalId: target.approval_id,
            decision,
          });
          return;
        }
        default: {
          const exhaustive: never = target;
          throw new Error(`unsupported UI action target: ${String(exhaustive)}`);
        }
      }
    },
    dispose,
    [Symbol.dispose]: dispose,
  });
}
