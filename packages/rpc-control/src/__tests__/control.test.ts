import { createRpcClient } from "@inhuman.tools/rpc-core/client";
import { flowContract } from "@inhuman.tools/rpc-core/flow";
import {
  createFlowRouter,
  createHarnessRpcHandler,
  FlowStore,
  type RpcRequestContext,
} from "@inhuman.tools/rpc-core/server";
import { describe, expect, it } from "vitest";

import { controlContract } from "../contract.js";
import { createControlRouter, type ControlRpcPort } from "../server.js";

function stubControlPort(flowStore: FlowStore): ControlRpcPort {
  const unimplemented = async (): Promise<never> => {
    throw new Error("unexpected control procedure call");
  };
  return {
    kernel: { patchConfig: unimplemented },
    projects: {
      create: unimplemented,
      patch: unimplemented,
      delete: async () => ({ deleted: true }),
      setClassMode: unimplemented,
      skills: { upsert: unimplemented, delete: unimplemented },
      bots: { upsert: unimplemented, delete: unimplemented },
      plugins: { invoke: unimplemented },
    },
    sessions: {
      eval: unimplemented,
      cancelEval: unimplemented,
      setResident: unimplemented,
      vacuumBlobs: unimplemented,
    },
    connections: {
      create: async (input, ctx) =>
        flowStore.start(ctx, { plane: "control", allowRemote: true }, async (prompt) => {
          const res = await prompt({ kind: "input", title: "API key", secret: true });
          return { connectionId: `${input.name ?? "conn"}-${res.kind === "text" ? res.input : "none"}` };
        }),
      patch: unimplemented,
      delete: unimplemented,
      startAuth: unimplemented,
      logout: unimplemented,
      refreshModels: unimplemented,
      refreshAllModels: unimplemented,
    },
    grants: { create: unimplemented, revoke: unimplemented },
    plugins: { patch: unimplemented, invoke: unimplemented },
    skills: { upsert: unimplemented, delete: unimplemented },
    bots: { upsert: unimplemented, delete: unimplemented },
    registries: { searchMcp: unimplemented },
  };
}

describe("rpc-control", () => {
  it("blocks client role with 403 and supports operator connection creation flow", async () => {
    using flowStore = new FlowStore();
    const handler = createHarnessRpcHandler({
      control: createControlRouter(stubControlPort(flowStore)),
      flow: createFlowRouter(flowStore),
    });

    let activeCtx: RpcRequestContext = {
      requestId: "r1",
      contour: "server",
      remote: true,
      principal: { tenantId: "t1", kernelId: "k1", role: "client" },
    };

    const client = createRpcClient(
      { control: controlContract, flow: flowContract },
      {
        baseUrl: "http://harness.local/rpc",
        fetch: async (req) => (await handler.handle(req, activeCtx)) ?? new Response("not found", { status: 404 }),
      },
    );

    await expect(client.control.projects.delete({ projectId: "p1" })).rejects.toMatchObject({ code: "FORBIDDEN" });

    activeCtx = {
      requestId: "r2",
      contour: "server",
      remote: true,
      principal: { tenantId: "t1", kernelId: "k1", role: "operator" },
    };
    const deleted = await client.control.projects.delete({ projectId: "p1" });
    const created = await client.control.connections.create({
      source: { kind: "driver", driver: "openrouter" },
      name: "main",
    });
    if (created.status !== "needs_input") throw new Error(`expected needs_input, got ${created.status}`);
    const done = await client.flow.submit({
      flowId: created.flowId,
      answer: { kind: "text", input: "key1" },
    });

    expect({ deleted, done }).toEqual({
      deleted: { deleted: true },
      done: { status: "done", result: { connectionId: "main-key1" } },
    });
  });
});
