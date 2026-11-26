import { listProcedures } from "@inhuman.tools/rpc-core";
import { createRpcClient } from "@inhuman.tools/rpc-core/client";
import { generateOpenApiSpec } from "@inhuman.tools/rpc-core/openapi";
import { createHarnessRpcHandler, type RpcRequestContext } from "@inhuman.tools/rpc-core/server";
import { ORPCError } from "@orpc/contract";
import { describe, expect, it } from "vitest";

import { runtimeContract } from "../contract.js";
import { createRuntimeRouter, type RuntimeRpcPort } from "../server.js";

function noopPort(): RuntimeRpcPort {
  return {
    sessions: {
      create: async (i) => ({ sessionId: i.sessionId ?? "sess-new" }),
      rename: async (i) => ({ title: i.title }),
      patchSettings: async () => ({ ok: true }),
      compact: async () => ({ accepted: true }),
    },
    turns: {
      start: async () => ({ turnId: "t-1" }),
      steer: async () => ({ ok: true }),
      continue: async () => ({ ok: true }),
      cancel: async () => ({ ok: true }),
      rewind: async (i) => ({ turnId: i.turnId }),
      retry: async (i) => ({ turnId: i.turnId }),
    },
    queue: {
      enqueue: async () => ({ itemId: "q-1" }),
      steer: async () => ({ promoted: true }),
      remove: async () => ({ removed: true }),
    },
    approvals: {
      decide: async () => ({ settled: true }),
    },
    policy: {
      setMode: async (i) => ({ mode: i.mode }),
      setClassMode: async (i) => ({ effectiveMode: i.mode }),
      explain: async () => ({
        tier: "allow",
        classes: [],
        votes: [],
        resolver: null,
        grant: null,
        grantable: [],
        outcome: "runs",
        ack: null,
        reason: "ok",
      }),
    },
    plugins: {
      invoke: async (i) => ({ ok: true, value: { action: i.action } }),
    },
  };
}

describe("rpc-runtime", () => {
  it("declares 18 runtime procedures with unique HTTP routes", async () => {
    const entries = listProcedures(runtimeContract);
    expect(entries).toHaveLength(18);
    const routes = entries.map((e) => `${e.procedure["~orpc"].route.method} ${e.procedure["~orpc"].route.path}`);
    expect(new Set(routes).size).toBe(18);
    for (const entry of entries) {
      expect(entry.meta.plane).toBe("runtime");
      expect(entry.meta.audience).toBe("client");
      expect(entry.meta.contours).toEqual(["local", "server"]);
      expect(entry.meta.allowRemote).toBe(true);
    }
    const spec = await generateOpenApiSpec({ runtime: runtimeContract }, { title: "Runtime", version: "0.4.0" });
    const paths = spec.paths as Record<string, Record<string, unknown>>;
    const opCount = Object.values(paths).reduce((sum, item) => sum + Object.keys(item).length, 0);
    expect(opCount).toBe(18);
  });

  it("round-trips path params + body and overrides spoofed body sessionId with URL segment", async () => {
    const calls: unknown[] = [];
    const port = noopPort();
    port.turns.continue = async (input) => {
      calls.push(input);
      return { ok: true };
    };
    const handler = createHarnessRpcHandler({ runtime: createRuntimeRouter(port) });
    const ctx: RpcRequestContext = {
      requestId: "r1",
      contour: "server",
      remote: true,
      principal: { tenantId: "t1", kernelId: "k1", role: "client" },
    };

    const client = createRpcClient(
      { runtime: runtimeContract },
      {
        baseUrl: "http://harness.local/rpc",
        fetch: async (req) => {
          const res = await handler.handle(req, ctx);
          return res ?? new Response("not found", { status: 404 });
        },
      },
    );

    expect(await client.runtime.turns.continue({ sessionId: "s1", turnId: "t1" })).toEqual({ ok: true });
    expect(calls[0]).toEqual({ sessionId: "s1", turnId: "t1" });
    expect(await client.runtime.queue.remove({ sessionId: "s1", itemId: "q1" })).toEqual({ removed: true });

    // Path param must win over tampered body
    const spoofedRes = await handler.handle(
      new Request("http://harness.local/rpc/runtime/sessions/s-real/turns/t-real/continue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "s-evil", turnId: "t-evil" }),
      }),
      ctx,
    );
    expect(spoofedRes?.status).toBe(200);
    expect(calls[1]).toEqual({ sessionId: "s-real", turnId: "t-real" });
  });

  it("rejects unauthorized requests via middleware", async () => {
    const handler = createHarnessRpcHandler({ runtime: createRuntimeRouter(noopPort()) });
    const unauthCtx = {
      requestId: "r",
      contour: "server",
      remote: true,
      principal: undefined,
    } as unknown as RpcRequestContext;
    const res = await handler.handle(
      new Request("http://harness.local/rpc/runtime/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: { kind: "global" } }),
      }),
      unauthCtx,
    );
    expect(res?.status).toBe(401);
    expect(ORPCError).toBeDefined();
  });
});
