import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChunkedWebSocket, RESET_SENTINEL, sendChunked } from "@inhuman.tools/chunked-websocket";
import { createControlRouter, type ControlRpcPort } from "@inhuman.tools/rpc-control/server";
import { flowCancelInput, flowCancelOutput, localProc } from "@inhuman.tools/rpc-core";
import {
  createFlowRouter,
  createHarnessRpcHandler,
  FlowStore,
  type RpcRequestContext,
} from "@inhuman.tools/rpc-core/server";
import { runtimeContract } from "@inhuman.tools/rpc-runtime";
import { createRuntimeRouter, type RuntimeRpcPort } from "@inhuman.tools/rpc-runtime/server";
import { afterAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import {
  createHarnessClient,
  HarnessClosedError,
  harnessUpgradePath,
  harnessUpgradeUrl,
  isRpcContractError,
  ORPCError,
  webSocketTransport,
  type WebSocketLike,
} from "../index.js";
import { connectUnixWebSocket, createUnixHarnessClient } from "../node.js";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRuntimePort(overrides: Partial<RuntimeRpcPort> = {}): RuntimeRpcPort {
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
    ...overrides,
  };
}

function makeControlPort(flowStore: FlowStore, overrides: Partial<ControlRpcPort> = {}): ControlRpcPort {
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
          const step1 = await prompt({ kind: "input", title: "API key", secret: true });
          return { connectionId: `${input.name ?? "conn"}-${step1.kind === "text" ? step1.input : "none"}` };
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
    ...overrides,
  };
}

function operatorContext(overrides: Partial<RpcRequestContext> = {}): RpcRequestContext {
  return {
    requestId: "req-1",
    contour: "local",
    remote: false,
    principal: { tenantId: "t1", kernelId: "k1", role: "operator", subjectId: "user-1" },
    ...overrides,
  };
}

describe("harness v2 HTTP oRPC client", () => {
  it("dispatches runtime, control, and flow calls against OpenAPIHandler + OpenAPILink", async () => {
    using flowStore = new FlowStore();
    const continueCalls: Array<{ sessionId: string; turnId: string }> = [];
    const runtimePort = makeRuntimePort({
      turns: {
        ...makeRuntimePort().turns,
        continue: async (input) => {
          continueCalls.push(input);
          return { ok: true };
        },
      },
    });
    const handler = createHarnessRpcHandler({
      runtime: createRuntimeRouter(runtimePort),
      control: createControlRouter(makeControlPort(flowStore)),
      flow: createFlowRouter(flowStore),
    });

    const seenRequests: Array<{ method: string; url: string; auth: string | null; custom: string | null }> = [];
    const client = createHarnessClient({
      baseUrl: "http://127.0.0.1:4242/",
      token: "test-token",
      headers: { "x-client-tag": "vitest" },
      fetch: async (request) => {
        seenRequests.push({
          method: request.method,
          url: request.url,
          auth: request.headers.get("authorization"),
          custom: request.headers.get("x-client-tag"),
        });
        const response = await handler.handle(request, operatorContext());
        return response ?? new Response("not found", { status: 404 });
      },
    });

    expect(client.baseUrl).toBe("http://127.0.0.1:4242");

    const createdSession = await client.runtime.sessions.create({
      sessionId: "sess-1",
      scope: { kind: "global" },
      title: "Initial",
    });
    expect(createdSession).toEqual({ sessionId: "sess-1" });

    expect(await client.runtime.turns.continue({ sessionId: "sess-1", turnId: "turn-9" })).toEqual({ ok: true });
    expect(continueCalls).toEqual([{ sessionId: "sess-1", turnId: "turn-9" }]);

    expect(await client.runtime.queue.remove({ sessionId: "sess-1", itemId: "q-7" })).toEqual({ removed: true });
    expect(await client.control.kernel.patchConfig({ defaultPermissionMode: "auto" })).toEqual({ ok: true });
    expect(await client.control.projects.delete({ projectId: "proj-4" })).toEqual({ deleted: true });

    const started = await client.control.connections.create({
      source: { kind: "driver", driver: "openrouter" },
      name: "primary",
    });
    expect(started.status).toBe("needs_input");
    if (started.status !== "needs_input") throw new Error("expected needs_input");
    const completed = await client.flow.submit({
      flowId: started.flowId,
      answer: { kind: "text", input: "key-abc" },
    });
    expect(completed).toEqual({ status: "done", result: { connectionId: "primary-key-abc" } });

    expect(seenRequests.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      "POST http://127.0.0.1:4242/rpc/runtime/sessions",
      "POST http://127.0.0.1:4242/rpc/runtime/sessions/sess-1/turns/turn-9/continue",
      "DELETE http://127.0.0.1:4242/rpc/runtime/sessions/sess-1/queue/q-7",
      "PATCH http://127.0.0.1:4242/rpc/control/kernel/config",
      "DELETE http://127.0.0.1:4242/rpc/control/projects/proj-4",
      "POST http://127.0.0.1:4242/rpc/control/connections",
      `POST http://127.0.0.1:4242/rpc/flow/${started.flowId}/submit`,
    ]);
    for (const entry of seenRequests) {
      expect(entry.auth).toBe("Bearer test-token");
      expect(entry.custom).toBe("vitest");
    }

    // @ts-expect-error `scope` is required by runtime.sessions.create
    void client.runtime.sessions.create({}).catch(() => undefined);
  });

  it("supports createPlaneClient for custom plane contracts without importing rpc-local", async () => {
    using flowStore = new FlowStore();
    const handler = createHarnessRpcHandler({
      runtime: createRuntimeRouter(makeRuntimePort()),
      flow: createFlowRouter(flowStore),
    });

    const subsetClient = createHarnessClient({
      baseUrl: "http://127.0.0.1:4242",
      token: "plane-token",
      fetch: async (request) =>
        (await handler.handle(request, operatorContext())) ?? new Response(null, { status: 404 }),
    });
    const sessionsPlane = subsetClient.createPlaneClient({ sessions: runtimeContract.sessions });
    expect(await sessionsPlane.sessions.rename({ sessionId: "s-1", title: "Renamed" })).toEqual({ title: "Renamed" });

    const localLikeContract = {
      demo: {
        cancel: localProc({
          target: "kernel",
          method: "POST",
          path: "/local/demo/{flowId}/cancel",
          summary: "Demo local procedure",
        })
          .input(flowCancelInput)
          .output(flowCancelOutput),
      },
    };

    const requests: Array<{ method: string; url: string; auth: string | null }> = [];
    const customClient = createHarnessClient({
      baseUrl: "/m/mac-1",
      token: "custom-bearer",
      fetch: async (request) => {
        requests.push({
          method: request.method,
          url: request.url,
          auth: request.headers.get("authorization"),
        });
        return Response.json({ cancelled: true }, { status: 200 });
      },
    });
    const localLike = customClient.createPlaneClient(localLikeContract);
    expect(await localLike.demo.cancel({ flowId: "flow-42" })).toEqual({ cancelled: true });
    expect(requests).toEqual([
      {
        method: "POST",
        url: "http://localhost/m/mac-1/rpc/local/demo/flow-42/cancel",
        auth: "Bearer custom-bearer",
      },
    ]);
  });

  it("handles relative baseUrl prefixes, assetUrl encoding, fetchAsset auth/header merging, and interceptors", async () => {
    const captured: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const interceptorLog: string[] = [];

    const client = createHarnessClient({
      baseUrl: "/m/mac-1/",
      token: "bearer-one",
      headers: async () => new Headers([["x-dynamic", "dyn-1"]]),
      interceptors: [
        async (opts) => {
          interceptorLog.push(opts.path.join("."));
          return await opts.next();
        },
      ],
      fetch: async (request) => {
        const headers: Record<string, string> = {};
        request.headers.forEach((v, k) => {
          headers[k] = v;
        });
        captured.push({ method: request.method, url: request.url, headers });
        if (new URL(request.url).pathname.startsWith("/m/mac-1/assets/")) {
          return new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return Response.json({ sessionId: "s-1" }, { status: 200 });
      },
    });

    expect(client.baseUrl).toBe("/m/mac-1");
    expect(client.assetUrl("sess/1", "blobs", "sha 256")).toBe("/m/mac-1/assets/sessions/sess%2F1/blobs/sha%20256");
    expect(client.assetUrl("s1", "visuals", "vis-9")).toBe("/m/mac-1/assets/sessions/s1/visuals/vis-9");

    await client.runtime.sessions.create({ scope: { kind: "global" } });
    expect(interceptorLog).toEqual(["sessions.create"]);

    const assetRes = await client.fetchAsset("s1", "visuals", "vis-9", {
      method: "HEAD",
      headers: { "if-none-match": '"visual-vis-9"' },
    });
    expect(assetRes.status).toBe(200);

    const overrideRes = await client.fetchAsset("s1", "blobs", "abc", {
      headers: { authorization: "Bearer per-call-override" },
    });
    expect(overrideRes.status).toBe(200);

    expect(captured).toEqual([
      {
        method: "POST",
        url: "http://localhost/m/mac-1/rpc/runtime/sessions",
        headers: {
          authorization: "Bearer bearer-one",
          "content-type": "application/json",
          "x-dynamic": "dyn-1",
        },
      },
      {
        method: "HEAD",
        url: "http://localhost/m/mac-1/assets/sessions/s1/visuals/vis-9",
        headers: {
          authorization: "Bearer bearer-one",
          "if-none-match": '"visual-vis-9"',
          "x-dynamic": "dyn-1",
        },
      },
      {
        method: "GET",
        url: "http://localhost/m/mac-1/assets/sessions/s1/blobs/abc",
        headers: {
          authorization: "Bearer per-call-override",
          "x-dynamic": "dyn-1",
        },
      },
    ]);

    const rootClient = createHarnessClient({
      baseUrl: "/",
      fetch: async (request) => {
        captured.push({ method: request.method, url: request.url, headers: {} });
        return new Response("ok", { status: 200 });
      },
    });
    expect(rootClient.baseUrl).toBe("");
    expect(rootClient.assetUrl("s1", "blobs", "b1")).toBe("/assets/sessions/s1/blobs/b1");
    await rootClient.fetchAsset("s1", "blobs", "b1");
    expect(captured.at(-1)).toEqual({
      method: "GET",
      url: "http://localhost/assets/sessions/s1/blobs/b1",
      headers: {},
    });
  });

  it("propagates ORPCError and distinguishes contract errors via isRpcContractError", async () => {
    using flowStore = new FlowStore();
    const runtimePort = makeRuntimePort({
      sessions: {
        ...makeRuntimePort().sessions,
        compact: async () => {
          throw new ORPCError("BAD_REQUEST", { message: "bad compact input", data: { reason: "empty" } });
        },
        rename: async () => {
          throw new Error("unexpected boom");
        },
      },
    });
    const handler = createHarnessRpcHandler({
      runtime: createRuntimeRouter(runtimePort),
      control: createControlRouter(makeControlPort(flowStore)),
      flow: createFlowRouter(flowStore),
    });

    let activeCtx: RpcRequestContext | undefined = operatorContext();
    const client = createHarnessClient({
      baseUrl: "http://127.0.0.1:4242",
      fetch: async (request) =>
        (await handler.handle(request, activeCtx as RpcRequestContext)) ?? new Response(null, { status: 404 }),
    });

    const badReq = await client.runtime.sessions.compact({ sessionId: "s1" }).catch((error: unknown) => error);
    expect(badReq).toBeInstanceOf(ORPCError);
    expect(isRpcContractError(badReq)).toBe(true);
    expect(badReq).toMatchObject({
      code: "BAD_REQUEST",
      status: 400,
      message: "bad compact input",
      data: { reason: "empty" },
    });

    expect(await client.flow.cancel({ flowId: "missing" })).toEqual({ cancelled: false });
    const missingFlow = await client.flow
      .submit({ flowId: "missing", answer: { kind: "dismiss" } })
      .catch((error: unknown) => error);
    expect(missingFlow).toBeInstanceOf(ORPCError);
    expect(isRpcContractError(missingFlow)).toBe(true);
    expect(missingFlow).toMatchObject({ code: "NOT_FOUND", status: 404 });

    const invalidInput = await client.runtime.sessions.compact({ sessionId: "   " }).catch((error: unknown) => error);
    expect(invalidInput).toBeInstanceOf(ORPCError);
    expect(isRpcContractError(invalidInput)).toBe(true);
    expect(invalidInput).toMatchObject({
      code: "BAD_REQUEST",
      status: 400,
      message: "Input validation failed",
    });

    activeCtx = operatorContext({
      principal: { tenantId: "t1", kernelId: "k1", role: "client" },
    });
    const forbidden = await client.control.projects.delete({ projectId: "p1" }).catch((error: unknown) => error);
    expect(forbidden).toBeInstanceOf(ORPCError);
    expect(isRpcContractError(forbidden)).toBe(true);
    expect(forbidden).toMatchObject({ code: "FORBIDDEN", status: 403 });

    activeCtx = undefined;
    const unauth = await client.runtime.sessions.create({ scope: { kind: "global" } }).catch((error: unknown) => error);
    expect(unauth).toBeInstanceOf(ORPCError);
    expect(isRpcContractError(unauth)).toBe(true);
    expect(unauth).toMatchObject({ code: "UNAUTHORIZED", status: 401 });

    activeCtx = operatorContext();
    const internal = await client.runtime.sessions
      .rename({ sessionId: "s1", title: "x" })
      .catch((error: unknown) => error);
    expect(internal).toBeInstanceOf(ORPCError);
    expect(isRpcContractError(internal)).toBe(false);
    expect(internal).toMatchObject({ code: "INTERNAL_SERVER_ERROR", status: 500 });
  });
});

describe("node UNIX domain socket client and pure plane WebSocket", () => {
  it("round-trips RPC, /assets/*, auth errors, and pure plane WS over a real node:http UDS server", async () => {
    using flowStore = new FlowStore();
    const rpcHandler = createHarnessRpcHandler({
      runtime: createRuntimeRouter(makeRuntimePort()),
      control: createControlRouter(makeControlPort(flowStore)),
      flow: createFlowRouter(flowStore),
    });

    const dir = mkdtempSync(join(tmpdir(), "harness-client-uds-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "daemon.sock");
    const token = "uds-test-token";
    writeFileSync(join(dir, "daemon.token"), `${token}\n`, "utf8");

    const blobBytes = new TextEncoder().encode("hello-blob-payload");
    const wss = new WebSocketServer({ noServer: true });
    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        const text = typeof data === "string" ? data : data.toString();
        if (text === " ping") {
          ws.send(" pong");
          return;
        }
        const parsed = JSON.parse(text) as { kind?: string };
        if (parsed.kind === "presence/query") {
          ws.send(JSON.stringify({ kind: "presence/state", entries: [] }));
        }
      });
    });

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.statusCode = 401;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname === "/assets/sessions/sess-1/blobs/abc123") {
          if (req.headers["if-none-match"] === '"sha256-abc123"') {
            res.statusCode = 304;
            res.end();
            return;
          }
          res.statusCode = 200;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.setHeader("etag", '"sha256-abc123"');
          res.end(req.method === "HEAD" ? undefined : Buffer.from(blobBytes));
          return;
        }
        if (url.pathname.startsWith("/assets/")) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }

        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(chunk as Buffer);
        }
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
        const response = await rpcHandler.handle(request, operatorContext());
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

    server.on("upgrade", (req, socket, head) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!(req.url ?? "").startsWith("/session?sessionId=")) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      // Auto-reads daemon.token from beside daemon.sock.
      const client = createUnixHarnessClient({ socketPath });

      const created = await client.runtime.sessions.create({
        sessionId: "sess-1",
        scope: { kind: "global" },
      });
      expect(created).toEqual({ sessionId: "sess-1" });

      const flowStart = await client.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "uds-conn",
      });
      expect(flowStart.status).toBe("needs_input");
      if (flowStart.status !== "needs_input") throw new Error("expected needs_input");
      expect(await client.flow.submit({ flowId: flowStart.flowId, answer: { kind: "text", input: "k9" } })).toEqual({
        status: "done",
        result: { connectionId: "uds-conn-k9" },
      });

      const assetRes = await client.fetchAsset("sess-1", "blobs", "abc123");
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("etag")).toBe('"sha256-abc123"');
      expect(await assetRes.text()).toBe("hello-blob-payload");

      const cachedRes = await client.fetchAsset("sess-1", "blobs", "abc123", {
        headers: { "if-none-match": '"sha256-abc123"' },
      });
      expect(cachedRes.status).toBe(304);

      const missingAsset = await client.fetchAsset("sess-1", "blobs", "missing");
      expect(missingAsset.status).toBe(404);

      // Bad token propagates 401 UNAUTHORIZED over UDS.
      const wrongClient = createUnixHarnessClient({ socketPath, token: "wrong-token" });
      const unauthorized = await wrongClient.runtime.sessions
        .compact({ sessionId: "sess-1" })
        .catch((error: unknown) => error);
      expect(unauthorized).toBeInstanceOf(ORPCError);
      expect(isRpcContractError(unauthorized)).toBe(true);
      expect(unauthorized).toMatchObject({ code: "UNAUTHORIZED", status: 401 });

      // Pure plane WebSocket connection over ws+unix://.
      const socket = await connectUnixWebSocket({
        socketPath,
        target: { host: "session", sessionId: "sess-1" },
      });
      try {
        const transport = webSocketTransport(socket);
        const received: string[] = [];
        transport.onMessage((text) => received.push(text));
        transport.send(" ping");
        transport.send(JSON.stringify({ kind: "presence/query" }));
        await new Promise<void>((resolve) => {
          const check = (): void => {
            if (received.includes(" pong") && received.some((m) => m.includes('"presence/state"'))) {
              resolve();
              return;
            }
            setTimeout(check, 5);
          };
          check();
        });
        expect(received).toContain(" pong");
        expect(received).toContain(JSON.stringify({ kind: "presence/state", entries: [] }));
        transport.close();
      } finally {
        socket.close();
      }

      await expect(
        connectUnixWebSocket({
          socketPath,
          token: "wrong-token",
          target: { host: "session", sessionId: "sess-1" },
        }),
      ).rejects.toBeInstanceOf(HarnessClosedError);
    } finally {
      await new Promise<void>((resolve) => {
        for (const ws of wss.clients) ws.terminate();
        wss.close(() => server.close(() => resolve()));
      });
    }
  });
});

describe("upgrade urls", () => {
  it("builds the path each room target is routed by", () => {
    expect(harnessUpgradePath({ host: "kernel" })).toBe("/kernel");
    expect(harnessUpgradePath({ host: "project", path: "/work/a b" })).toBe("/project?path=%2Fwork%2Fa+b");
    expect(harnessUpgradePath({ host: "session", sessionId: "s1" })).toBe("/session?sessionId=s1");
    expect(harnessUpgradeUrl("ws://h:1/", { host: "kernel" })).toBe("ws://h:1/kernel");
    expect(harnessUpgradeUrl("wss://relay.test/m/m1/room", { host: "session", sessionId: "s 1" })).toBe(
      "wss://relay.test/m/m1/room/session?sessionId=s+1",
    );

    // @ts-expect-error implicit session creation by path without sessionId is removed
    const invalidTarget: Parameters<typeof harnessUpgradePath>[0] = { host: "session", path: "/w" };
    expect(invalidTarget).toBeDefined();
  });
});

describe("webSocketTransport chunked framing", () => {
  it("reassembles >1.5 MB chunked plane frames and ignores y-pk-reset", () => {
    const listeners = new Map<string, Set<(ev: any) => void>>([
      ["message", new Set()],
      ["close", new Set()],
      ["error", new Set()],
      ["open", new Set()],
    ]);
    const sentFrames: unknown[] = [];
    const mockSocket: WebSocketLike & { emit(type: string, ev: any): void } = {
      readyState: 1,
      binaryType: "blob",
      send(data: unknown) {
        sentFrames.push(data);
      },
      close() {
        for (const fn of listeners.get("close") ?? []) fn({ reason: "" });
      },
      addEventListener(type, listener) {
        listeners.get(type)?.add(listener as (ev: any) => void);
      },
      emit(type, ev) {
        for (const fn of listeners.get(type) ?? []) fn(ev);
      },
    };

    const transport = webSocketTransport(mockSocket);
    expect(mockSocket.binaryType).toBe("arraybuffer");
    const received: string[] = [];
    transport.onMessage((text) => received.push(text));

    // Swallow reset sentinel without forwarding to plane listeners.
    mockSocket.emit("message", { data: RESET_SENTINEL });
    expect(received).toEqual([]);

    // Inbound >1.5 MB chunked text payload reassembles into one string.
    const huge = "x".repeat(1_600_000);
    const wire = {
      send: (d: unknown) =>
        mockSocket.emit("message", {
          data: d instanceof Uint8Array ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d,
        }),
    };
    sendChunked(huge, wire);
    expect(received).toEqual([huge]);

    // Outbound >1.5 MB text payload chunks cleanly.
    transport.send(huge);
    expect(sentFrames.length).toBeGreaterThan(2);
    expect(typeof sentFrames[0]).toBe("string");
    expect(sentFrames[0] as string).toContain("y-pk-batch#");

    // ChunkedWebSocket instanceof branch preserves type export usage.
    expect(typeof ChunkedWebSocket).toBe("function");
    transport.close();
  });
});
