import { listProcedures } from "@inhuman.tools/rpc-core";
import { createRpcClient } from "@inhuman.tools/rpc-core/client";
import { flowContract } from "@inhuman.tools/rpc-core/flow";
import { generateOpenApiSpec } from "@inhuman.tools/rpc-core/openapi";
import {
  createFlowRouter,
  createHarnessRpcHandler,
  FlowStore,
  type RpcRequestContext,
} from "@inhuman.tools/rpc-core/server";
import { describe, expect, it } from "vitest";

import { controlContract } from "../contract.js";
import { createControlRouter, type ControlRpcPort } from "../server.js";

function fakeControlPort(flowStore: FlowStore): ControlRpcPort {
  return {
    kernel: { patchConfig: async () => ({ ok: true }) },
    projects: {
      create: async (i) => ({ projectId: i.projectId ?? "proj-1" }),
      patch: async () => ({ ok: true }),
      delete: async () => ({ deleted: true }),
      setClassMode: async (i) => ({ effectiveMode: i.mode }),
      skills: { upsert: async (i) => ({ skillId: i.name }), delete: async () => ({ deleted: true }) },
      bots: { upsert: async (i) => ({ botId: i.name }), delete: async () => ({ deleted: true }) },
      plugins: { invoke: async () => ({ ok: true, value: null }) },
    },
    sessions: {
      eval: async () => ({ ok: true, turnId: "t1", programId: "p1" }),
      cancelEval: async () => ({ cancelled: true }),
      setResident: async (i) => ({ resident: i.resident }),
      vacuumBlobs: async (i) => ({
        dryRun: i.dryRun === true,
        fileMutates: 0,
        promptMessages: 0,
        promptTexts: 0,
        bytesMoved: 0,
        imageBytesBefore: 0,
        imageBytesAfter: 0,
      }),
    },
    connections: {
      create: async (input, ctx) =>
        flowStore.start(ctx, { plane: "control", allowRemote: true }, async (prompt) => {
          const res = await prompt({ kind: "input", title: "API key", secret: true });
          return { connectionId: `${input.name ?? "conn"}-${res.kind === "text" ? res.input : "none"}` };
        }),
      patch: async () => ({ ok: true }),
      delete: async () => ({ deleted: true }),
      startAuth: async () => ({ status: "done", result: { authenticated: true } }),
      logout: async () => ({ ok: true }),
      refreshModels: async () => ({ probed: true }),
      refreshAllModels: async () => ({ probedIds: [] }),
    },
    grants: {
      create: async () => ({ ok: false, reason: "invalid-scope" }),
      revoke: async () => ({ revoked: true }),
    },
    plugins: {
      patch: async () => ({ ok: true }),
      invoke: async () => ({ ok: true, value: null }),
    },
    skills: { upsert: async (i) => ({ skillId: i.name }), delete: async () => ({ deleted: true }) },
    bots: { upsert: async (i) => ({ botId: i.name }), delete: async () => ({ deleted: true }) },
    registries: { searchMcp: async () => ({ servers: [] }) },
  };
}

describe("rpc-control", () => {
  it("declares 30 operator procedures with unique HTTP routes and generates OpenAPI", async () => {
    const entries = listProcedures(controlContract);
    expect(entries).toHaveLength(30);
    const routes = entries.map((e) => `${e.procedure["~orpc"].route.method} ${e.procedure["~orpc"].route.path}`);
    expect(new Set(routes).size).toBe(30);
    for (const entry of entries) {
      expect(entry.meta.plane).toBe("control");
      expect(entry.meta.audience).toBe("operator");
      expect(entry.meta.contours).toEqual(["local", "server"]);
      expect(entry.meta.allowRemote).toBe(true);
    }
    const spec = await generateOpenApiSpec({ control: controlContract }, { title: "Control", version: "0.4.0" });
    const paths = spec.paths as Record<string, Record<string, unknown>>;
    const opCount = Object.values(paths).reduce((sum, item) => sum + Object.keys(item).length, 0);
    expect(opCount).toBe(30);
  });

  it("blocks client role with 403 and supports operator connection creation flow", async () => {
    using flowStore = new FlowStore();
    const handler = createHarnessRpcHandler({
      control: createControlRouter(fakeControlPort(flowStore)),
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
        fetch: async (req) => {
          const res = await handler.handle(req, activeCtx);
          return res ?? new Response("not found", { status: 404 });
        },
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
    expect(deleted).toEqual({ deleted: true });

    const created = await client.control.connections.create({
      source: { kind: "driver", driver: "openrouter" },
      name: "main",
    });
    expect(created.status).toBe("needs_input");
    if (created.status !== "needs_input") throw new Error("expected needs_input");
    const done = await client.flow.submit({
      flowId: created.flowId,
      answer: { kind: "text", input: "key1" },
    });
    expect(done).toEqual({ status: "done", result: { connectionId: "main-key1" } });
  });
});
