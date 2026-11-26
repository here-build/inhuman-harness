import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ORPCError } from "@orpc/contract";
import { implement } from "@orpc/server";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createRpcClient } from "../client.js";
import { flowContract, flowResult, localProc, runtimeProc } from "../index.js";
import { createUnixSocketFetch } from "../node.js";
import { generateOpenApiSpec } from "../openapi.js";
import {
  authorizeProcedure,
  createFlowRouter,
  createHarnessRpcHandler,
  FlowStore,
  planeAuthMiddleware,
  type RpcRequestContext,
} from "../server.js";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function ctx(overrides: Partial<RpcRequestContext> = {}): RpcRequestContext {
  return {
    requestId: "req-1",
    contour: "local",
    remote: false,
    principal: {
      tenantId: "t1",
      kernelId: "k1",
      role: "operator",
      subjectId: "user-1",
    },
    ...overrides,
  };
}

describe("authorizeProcedure", () => {
  const rtMeta = runtimeProc({
    target: "session",
    method: "POST",
    path: "/runtime/sessions/{sessionId}/ping",
    summary: "ping",
  })["~orpc"].meta;

  const localMeta = localProc({
    target: "kernel",
    method: "POST",
    path: "/local/ping",
    summary: "local ping",
  })["~orpc"].meta;

  it("rejects missing principal with UNAUTHORIZED", () => {
    expect(() => authorizeProcedure(rtMeta, undefined)).toThrowError(ORPCError);
    try {
      authorizeProcedure(rtMeta, undefined);
    } catch (error) {
      expect(error).toBeInstanceOf(ORPCError);
      expect((error as ORPCError<string, unknown>).code).toBe("UNAUTHORIZED");
    }
  });

  it("enforces contour, remote, and role boundaries", () => {
    expect(() => authorizeProcedure(localMeta, ctx({ contour: "server" }))).toThrowError(/not available on "server"/);
    expect(() => authorizeProcedure(localMeta, ctx({ remote: true }))).toThrowError(/remote connection/);
    expect(() =>
      authorizeProcedure(localMeta, ctx({ principal: { tenantId: "t1", kernelId: "k1", role: "client" } })),
    ).toThrowError(/Operator role is required/);
    expect(() => authorizeProcedure(localMeta, ctx())).not.toThrow();
    expect(() =>
      authorizeProcedure(
        rtMeta,
        ctx({ contour: "server", remote: true, principal: { tenantId: "t1", kernelId: "k1", role: "client" } }),
      ),
    ).not.toThrow();
  });
});

describe("FlowStore", () => {
  it("supports immediate completion and multi-step submit with owner checks", async () => {
    using store = new FlowStore({ defaultTtlMs: 30_000 });
    const immediate = await store.start(ctx(), { plane: "control", allowRemote: true }, async () => ({ id: "c1" }));
    expect(immediate).toEqual({ status: "done", result: { id: "c1" } });

    const started = await store.start(ctx(), { plane: "control", allowRemote: true }, async (prompt) => {
      const a1 = await prompt({ kind: "open-url", url: "https://example.com/auth", description: "open" });
      expect(a1).toEqual({ kind: "opened", url: "https://example.com/auth" });
      const a2 = await prompt({ kind: "input", title: "Secret", secret: true });
      return { token: a2.kind === "text" ? a2.input : "" };
    });
    expect(started.status).toBe("needs_input");
    if (started.status !== "needs_input") throw new Error("expected needs_input");

    await expect(
      store.submit(
        started.flowId,
        { kind: "opened", url: "https://example.com/auth" },
        ctx({
          principal: { tenantId: "other", kernelId: "k1", role: "operator", subjectId: "user-1" },
        }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      store.submit(
        started.flowId,
        { kind: "opened", url: "https://example.com/auth" },
        ctx({
          principal: { tenantId: "t1", kernelId: "k1", role: "client", subjectId: "user-1" },
        }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const step2 = await store.submit(started.flowId, { kind: "opened", url: "https://example.com/auth" }, ctx());
    expect(step2.status).toBe("needs_input");
    if (step2.status !== "needs_input") throw new Error("expected step 2");
    expect(step2.step).toEqual({ kind: "input", title: "Secret", secret: true });

    const done = await store.submit(started.flowId, { kind: "text", input: "s3cr3t" }, ctx());
    expect(done).toEqual({ status: "done", result: { token: "s3cr3t" } });
    expect(store.size).toBe(0);
  });

  it("aborts signal and rejects waiter on cancel and TTL expiry", async () => {
    using store = new FlowStore({ defaultTtlMs: 40 });
    let aborted = false;
    const started = await store.start(ctx(), { plane: "control", allowRemote: true }, async (prompt, signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      await prompt({ kind: "input", title: "Wait" });
      return { ok: true };
    });
    expect(started.status).toBe("needs_input");
    if (started.status !== "needs_input") throw new Error("expected needs_input");

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(aborted).toBe(true);
    expect(store.size).toBe(0);
    await expect(store.submit(started.flowId, { kind: "text", input: "late" }, ctx())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    using store2 = new FlowStore({ defaultTtlMs: 30_000 });
    let aborted2 = false;
    const f2 = await store2.start(ctx(), { plane: "local", allowRemote: false }, async (prompt, signal) => {
      signal.addEventListener("abort", () => {
        aborted2 = true;
      });
      await prompt({ kind: "input", title: "Cancel me" });
      return { ok: true };
    });
    if (f2.status !== "needs_input") throw new Error("expected needs_input");
    expect(store2.cancel(f2.flowId, ctx())).toBe(true);
    expect(aborted2).toBe(true);
  });
});

describe("OpenAPI HTTP & UNIX socket end-to-end round-trip", () => {
  it("dispatches OpenAPIHandler + OpenAPILink over UDS and generates OpenAPI 3.1 spec", async () => {
    using flowStore = new FlowStore();
    const sampleContract = {
      flow: flowContract,
      items: {
        start: runtimeProc({
          target: "session",
          method: "POST",
          path: "/runtime/sessions/{sessionId}/items",
          summary: "Start an interactive item",
        })
          .input(z.object({ sessionId: z.string().min(1), label: z.string() }))
          .output(flowResult(z.object({ sessionId: z.string(), answer: z.string() }))),
        remove: runtimeProc({
          target: "session",
          method: "DELETE",
          path: "/runtime/sessions/{sessionId}/items/{itemId}",
          summary: "Delete item",
        })
          .input(z.object({ sessionId: z.string().min(1), itemId: z.string().min(1) }))
          .output(z.object({ removedId: z.string(), sessionId: z.string() })),
      },
    };

    const impl = implement(sampleContract).$context<RpcRequestContext>().use(planeAuthMiddleware);
    const router = impl.router({
      flow: createFlowRouter(flowStore),
      items: {
        start: impl.items.start.handler(({ input, context }) =>
          flowStore.start(context, { plane: "runtime", allowRemote: true }, async (prompt) => {
            const ans = await prompt({ kind: "input", title: input.label });
            return { sessionId: input.sessionId, answer: ans.kind === "text" ? ans.input : "" };
          }),
        ),
        remove: impl.items.remove.handler(({ input }) => ({
          removedId: input.itemId,
          sessionId: input.sessionId,
        })),
      },
    });

    const rpcHandler = createHarnessRpcHandler(router);
    const dir = mkdtempSync(join(tmpdir(), "rpc-core-uds-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "daemon.sock");

    const server = createServer((req, res) => {
      void (async () => {
        const auth = req.headers.authorization;
        if (auth !== "Bearer secret-token") {
          res.statusCode = 401;
          res.end("unauthorized");
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
        }
        const request = new Request(`http://localhost${req.url ?? "/"}`, {
          method: req.method ?? "GET",
          headers,
          ...(req.method !== "GET" && req.method !== "HEAD" && body.length > 0 ? { body } : {}),
        });
        const response = await rpcHandler.handle(
          request,
          ctx({ principal: { tenantId: "t", kernelId: "k", role: "client" } }),
        );
        if (response === undefined) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        res.statusCode = response.status;
        response.headers.forEach((v, k) => res.setHeader(k, v));
        res.end(Buffer.from(await response.arrayBuffer()));
      })();
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const client = createRpcClient(sampleContract, {
        baseUrl: "http://harness.unix/rpc",
        fetch: createUnixSocketFetch(sockPath, "secret-token"),
      });

      const deleted = await client.items.remove({ sessionId: "sess-1", itemId: "item-9" });
      expect(deleted).toEqual({ sessionId: "sess-1", removedId: "item-9" });

      const started = await client.items.start({ sessionId: "sess-1", label: "Need token" });
      expect(started.status).toBe("needs_input");
      if (started.status !== "needs_input") throw new Error("expected needs_input");

      const done = await client.flow.submit({
        flowId: started.flowId,
        answer: { kind: "text", input: "hello" },
      });
      expect(done).toEqual({ status: "done", result: { sessionId: "sess-1", answer: "hello" } });

      const spec = await generateOpenApiSpec(sampleContract, { title: "Test", version: "0.4.0" });
      const paths = spec.paths as Record<string, unknown>;
      expect(Object.keys(paths)).toContain("/runtime/sessions/{sessionId}/items/{itemId}");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
