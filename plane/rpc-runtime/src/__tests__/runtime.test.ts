import { createRpcClient } from "@inhuman.tools/rpc-core/client";
import { createHarnessRpcHandler, type RpcRequestContext } from "@inhuman.tools/rpc-core/server";
import { describe, expect, it } from "vitest";

import { runtimeContract } from "../contract.js";
import { createRuntimeRouter, type RuntimeRpcPort } from "../server.js";

function stubPort(
  onContinue: (input: unknown) => void,
  overrides?: Partial<Pick<RuntimeRpcPort, "commands">>,
): RuntimeRpcPort {
  const unimplemented = async (): Promise<never> => {
    throw new Error("unexpected runtime procedure call");
  };
  return {
    sessions: { create: unimplemented, rename: unimplemented, patchSettings: unimplemented, compact: unimplemented },
    turns: {
      start: unimplemented,
      steer: unimplemented,
      continue: async (input) => {
        onContinue(input);
        return { ok: true };
      },
      cancel: unimplemented,
      rewind: unimplemented,
      retry: unimplemented,
    },
    attachments: { upload: unimplemented },
    queue: { enqueue: unimplemented, steer: unimplemented, remove: async () => ({ removed: true }) },
    approvals: { decide: unimplemented },
    policy: { setMode: unimplemented, setClassMode: unimplemented, explain: unimplemented },
    plugins: { invoke: unimplemented },
    commands: overrides?.commands ?? { describe: unimplemented, execute: unimplemented },
  };
}

describe("rpc-runtime", () => {
  it("round-trips path params + body and overrides spoofed body sessionId with URL segment", async () => {
    const calls: unknown[] = [];
    const handler = createHarnessRpcHandler({ runtime: createRuntimeRouter(stubPort((input) => calls.push(input))) });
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
        fetch: async (req) => (await handler.handle(req, ctx)) ?? new Response("not found", { status: 404 }),
      },
    );

    const normal = await client.runtime.turns.continue({ sessionId: "s1", turnId: "t1" });
    const removed = await client.runtime.queue.remove({ sessionId: "s1", itemId: "q1" });

    // Path param must win over tampered body
    const spoofedRes = await handler.handle(
      new Request("http://harness.local/rpc/runtime/sessions/s-real/turns/t-real/continue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "s-evil", turnId: "t-evil" }),
      }),
      ctx,
    );

    expect({ normal, removed, spoofedStatus: spoofedRes?.status, calls }).toEqual({
      normal: { ok: true },
      removed: { removed: true },
      spoofedStatus: 200,
      calls: [
        { sessionId: "s1", turnId: "t1" },
        { sessionId: "s-real", turnId: "t-real" },
      ],
    });
  });

  it("round-trips commands.describe and commands.execute with typed results", async () => {
    const described: unknown[] = [];
    const executed: unknown[] = [];
    const handler = createHarnessRpcHandler({
      runtime: createRuntimeRouter(
        stubPort(() => {}, {
          commands: {
            describe: async (input) => {
              described.push(input);
              return {
                catalog: [
                  {
                    verb: "model",
                    description: "Select model",
                    source: "builtin",
                    hasSurface: true,
                  },
                ],
                surface: {
                  kind: "choices",
                  title: "Models",
                  choices: [{ id: "conn1:gpt-5", label: "gpt-5", selected: true }],
                },
              };
            },
            execute: async (input) => {
              executed.push(input);
              if (input.verb === "quit") {
                return { status: "client_effect", effect: "quit" };
              }
              return { status: "done", notice: `ran ${input.verb}` };
            },
          },
        }),
      ),
    });
    const ctx: RpcRequestContext = {
      requestId: "r2",
      contour: "server",
      remote: true,
      principal: { tenantId: "t1", kernelId: "k1", role: "client" },
    };

    const client = createRpcClient(
      { runtime: runtimeContract },
      {
        baseUrl: "http://harness.local/rpc",
        fetch: async (req) => (await handler.handle(req, ctx)) ?? new Response("not found", { status: 404 }),
      },
    );

    const desc = await client.runtime.commands.describe({ sessionId: "s1", verb: "model" });
    const execDone = await client.runtime.commands.execute({
      sessionId: "s1",
      verb: "rename",
      rawArgs: "My Session",
    });
    const execEffect = await client.runtime.commands.execute({
      sessionId: "s1",
      verb: "quit",
    });

    expect(desc.catalog).toHaveLength(1);
    expect(desc.surface?.kind).toBe("choices");
    expect(execDone).toEqual({ status: "done", notice: "ran rename" });
    expect(execEffect).toEqual({ status: "client_effect", effect: "quit" });
    expect(described).toEqual([{ sessionId: "s1", verb: "model" }]);
    expect(executed).toEqual([
      { sessionId: "s1", verb: "rename", rawArgs: "My Session" },
      { sessionId: "s1", verb: "quit" },
    ]);
  });
});
