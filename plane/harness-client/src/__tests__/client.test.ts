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
    attachments: {
      upload: async () => ({ id: "att-1", name: "file.txt", mime: "text/plain", size: 0, kind: "text" }),
    },
    queue: {
      enqueue: async () => ({ itemId: "q-1" }),
      steer: async () => ({ promoted: true }),
      remove: async () => ({ removed: true }),
    },
    approvals: { decide: async () => ({ settled: true }) },
    commands: {
      describe: async () => ({ catalog: [] }),
      execute: async () => ({ status: "done" as const }),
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
    plugins: { invoke: async (i) => ({ ok: true, value: { action: i.action } }) },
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
    grants: { create: async () => ({ ok: false, reason: "invalid-scope" }), revoke: async () => ({ revoked: true }) },
    plugins: { patch: async () => ({ ok: true }), invoke: async () => ({ ok: true, value: null }) },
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

describe("harness v2 HTTP oRPC client & node/WS transports", () => {
  it("dispatches runtime/control/flow/custom planes, merges baseUrl/headers/interceptors/assets, formats upgrade URLs, and classifies ORPCError", async () => {
    using flowStore = new FlowStore();
    const continueCalls: Array<{ sessionId: string; turnId: string }> = [];
    const runtimePort = makeRuntimePort({
      sessions: {
        ...makeRuntimePort().sessions,
        compact: async () => {
          throw new ORPCError("BAD_REQUEST", { message: "bad compact input", data: { reason: "empty" } });
        },
        rename: async (i) => {
          if (i.sessionId === "boom") throw new Error("unexpected boom");
          return { title: i.title };
        },
      },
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

    let activeCtx: RpcRequestContext | undefined = operatorContext();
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
        return (await handler.handle(request, activeCtx as RpcRequestContext)) ?? new Response(null, { status: 404 });
      },
    });

    const createdSession = await client.runtime.sessions.create({
      sessionId: "sess-1",
      scope: { kind: "global" },
      title: "Initial",
    });
    const continued = await client.runtime.turns.continue({ sessionId: "sess-1", turnId: "turn-9" });
    const removed = await client.runtime.queue.remove({ sessionId: "sess-1", itemId: "q-7" });
    const patched = await client.control.kernel.patchConfig({ defaultPermissionMode: "auto" });
    const deleted = await client.control.projects.delete({ projectId: "proj-4" });
    const started = await client.control.connections.create({
      source: { kind: "driver", driver: "openrouter" },
      name: "primary",
    });
    if (started.status !== "needs_input") throw new Error("expected needs_input");
    const completed = await client.flow.submit({ flowId: started.flowId, answer: { kind: "text", input: "key-abc" } });

    const sessionsPlane = client.createPlaneClient({ sessions: runtimeContract.sessions });
    const renamedViaPlane = await sessionsPlane.sessions.rename({ sessionId: "s-1", title: "Renamed" });

    // Type check guard: scope is required.
    // @ts-expect-error `scope` is required by runtime.sessions.create
    void client.runtime.sessions.create({}).catch(() => undefined);

    // Error classification matrix: 400 domain, 400 validation, 404 flow, 403 role, 401 unauth vs 500 internal.
    const errSummary = (err: unknown) =>
      err instanceof ORPCError
        ? {
            contract: isRpcContractError(err),
            code: err.code,
            status: err.status,
            message: err.message,
            data: err.data,
          }
        : String(err);

    const badReq = await client.runtime.sessions.compact({ sessionId: "s1" }).catch((error: unknown) => error);
    const missingCancel = await client.flow.cancel({ flowId: "missing" });
    const missingFlow = await client.flow
      .submit({ flowId: "missing", answer: { kind: "dismiss" } })
      .catch((error: unknown) => error);
    const invalidInput = await client.runtime.sessions.compact({ sessionId: "   " }).catch((error: unknown) => error);

    activeCtx = operatorContext({ principal: { tenantId: "t1", kernelId: "k1", role: "client" } });
    const forbidden = await client.control.projects.delete({ projectId: "p1" }).catch((error: unknown) => error);
    activeCtx = undefined;
    const unauth = await client.runtime.sessions.create({ scope: { kind: "global" } }).catch((error: unknown) => error);
    activeCtx = operatorContext();
    const internal = await client.runtime.sessions
      .rename({ sessionId: "boom", title: "x" })
      .catch((error: unknown) => error);

    // Relative baseUrl, custom plane contract, assetUrl encoding, fetchAsset header precedence, interceptors, and root baseUrl.
    const captured: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const interceptorLog: string[] = [];
    const prefixedClient = createHarnessClient({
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
          return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } });
        }
        return Response.json(
          new URL(request.url).pathname.includes("/local/demo/") ? { cancelled: true } : { sessionId: "s-1" },
          { status: 200 },
        );
      },
    });
    const localLike = prefixedClient.createPlaneClient({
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
    });
    await prefixedClient.runtime.sessions.create({ scope: { kind: "global" } });
    const customPlaneRes = await localLike.demo.cancel({ flowId: "flow-42" });
    const assetHeadRes = await prefixedClient.fetchAsset("s1", "visuals", "vis-9", {
      method: "HEAD",
      headers: { "if-none-match": '"visual-vis-9"' },
    });
    const assetOverrideRes = await prefixedClient.fetchAsset("s1", "blobs", "abc", {
      headers: { authorization: "Bearer per-call-override" },
    });

    const rootClient = createHarnessClient({
      baseUrl: "/",
      fetch: async (request) => {
        captured.push({ method: request.method, url: request.url, headers: {} });
        return new Response("ok", { status: 200 });
      },
    });
    await rootClient.fetchAsset("s1", "blobs", "b1");

    // @ts-expect-error implicit session creation by path without sessionId is removed
    const _invalidTarget: Parameters<typeof harnessUpgradePath>[0] = { host: "session", path: "/w" };
    void _invalidTarget;

    expect({
      baseUrl: client.baseUrl,
      rpcResults: { createdSession, continued, continueCalls, removed, patched, deleted, completed, renamedViaPlane },
      firstSevenUrls: seenRequests.slice(0, 7).map((entry) => `${entry.method} ${entry.url}`),
      headerMisses: seenRequests.filter((e) => e.auth !== "Bearer test-token" || e.custom !== "vitest"),
      errors: {
        badReq: errSummary(badReq),
        missingCancel,
        missingFlow: errSummary(missingFlow),
        invalidInput: errSummary(invalidInput),
        forbidden: errSummary(forbidden),
        unauth: errSummary(unauth),
        internal: errSummary(internal),
      },
      prefixed: {
        baseUrl: prefixedClient.baseUrl,
        rootBaseUrl: rootClient.baseUrl,
        blobAssetUrl: prefixedClient.assetUrl("sess/1", "blobs", "sha 256"),
        rootAssetUrl: rootClient.assetUrl("s1", "blobs", "b1"),
        interceptorLog,
        customPlaneRes,
        assetStatuses: [assetHeadRes.status, assetOverrideRes.status],
        captured,
      },
      upgrades: {
        kernel: harnessUpgradePath({ host: "kernel" }),
        project: harnessUpgradePath({ host: "project", path: "/work/a b" }),
        session: harnessUpgradePath({ host: "session", sessionId: "s1" }),
        kernelUrl: harnessUpgradeUrl("ws://h:1/", { host: "kernel" }),
        relaySessionUrl: harnessUpgradeUrl("wss://relay.test/m/m1/room", { host: "session", sessionId: "s 1" }),
      },
    }).toEqual({
      baseUrl: "http://127.0.0.1:4242",
      rpcResults: {
        createdSession: { sessionId: "sess-1" },
        continued: { ok: true },
        continueCalls: [{ sessionId: "sess-1", turnId: "turn-9" }],
        removed: { removed: true },
        patched: { ok: true },
        deleted: { deleted: true },
        completed: { status: "done", result: { connectionId: "primary-key-abc" } },
        renamedViaPlane: { title: "Renamed" },
      },
      firstSevenUrls: [
        "POST http://127.0.0.1:4242/rpc/runtime/sessions",
        "POST http://127.0.0.1:4242/rpc/runtime/sessions/sess-1/turns/turn-9/continue",
        "DELETE http://127.0.0.1:4242/rpc/runtime/sessions/sess-1/queue/q-7",
        "PATCH http://127.0.0.1:4242/rpc/control/kernel/config",
        "DELETE http://127.0.0.1:4242/rpc/control/projects/proj-4",
        "POST http://127.0.0.1:4242/rpc/control/connections",
        `POST http://127.0.0.1:4242/rpc/flow/${started.flowId}/submit`,
      ],
      headerMisses: [],
      errors: {
        badReq: {
          contract: true,
          code: "BAD_REQUEST",
          status: 400,
          message: "bad compact input",
          data: { reason: "empty" },
        },
        missingCancel: { cancelled: false },
        missingFlow: { contract: true, code: "NOT_FOUND", status: 404, message: expect.any(String), data: undefined },
        invalidInput: {
          contract: true,
          code: "BAD_REQUEST",
          status: 400,
          message: "Input validation failed",
          data: expect.anything(),
        },
        forbidden: { contract: true, code: "FORBIDDEN", status: 403, message: expect.any(String), data: undefined },
        unauth: { contract: true, code: "UNAUTHORIZED", status: 401, message: expect.any(String), data: undefined },
        internal: {
          contract: false,
          code: "INTERNAL_SERVER_ERROR",
          status: 500,
          message: expect.any(String),
          data: undefined,
        },
      },
      prefixed: {
        baseUrl: "/m/mac-1",
        rootBaseUrl: "",
        blobAssetUrl: "/m/mac-1/assets/sessions/sess%2F1/blobs/sha%20256",
        rootAssetUrl: "/assets/sessions/s1/blobs/b1",
        interceptorLog: ["sessions.create", "demo.cancel"],
        customPlaneRes: { cancelled: true },
        assetStatuses: [200, 200],
        captured: [
          {
            method: "POST",
            url: "http://localhost/m/mac-1/rpc/runtime/sessions",
            headers: { authorization: "Bearer bearer-one", "content-type": "application/json", "x-dynamic": "dyn-1" },
          },
          {
            method: "POST",
            url: "http://localhost/m/mac-1/rpc/local/demo/flow-42/cancel",
            headers: { authorization: "Bearer bearer-one", "x-dynamic": "dyn-1" },
          },
          {
            method: "HEAD",
            url: "http://localhost/m/mac-1/assets/sessions/s1/visuals/vis-9",
            headers: { authorization: "Bearer bearer-one", "if-none-match": '"visual-vis-9"', "x-dynamic": "dyn-1" },
          },
          {
            method: "GET",
            url: "http://localhost/m/mac-1/assets/sessions/s1/blobs/abc",
            headers: { authorization: "Bearer per-call-override", "x-dynamic": "dyn-1" },
          },
          { method: "GET", url: "http://localhost/assets/sessions/s1/blobs/b1", headers: {} },
        ],
      },
      upgrades: {
        kernel: "/kernel",
        project: "/project?path=%2Fwork%2Fa+b",
        session: "/session?sessionId=s1",
        kernelUrl: "ws://h:1/kernel",
        relaySessionUrl: "wss://relay.test/m/m1/room/session?sessionId=s+1",
      },
    });
  });

  it("round-trips UDS HTTP RPC/assets/auth/WS and reassembles >1.5 MB chunked frames on webSocketTransport", async () => {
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
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const client = createUnixHarnessClient({ socketPath });
      const created = await client.runtime.sessions.create({ sessionId: "sess-1", scope: { kind: "global" } });
      const flowStart = await client.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "uds-conn",
      });
      if (flowStart.status !== "needs_input") throw new Error("expected needs_input");
      const flowDone = await client.flow.submit({ flowId: flowStart.flowId, answer: { kind: "text", input: "k9" } });

      const assetRes = await client.fetchAsset("sess-1", "blobs", "abc123");
      const cachedRes = await client.fetchAsset("sess-1", "blobs", "abc123", {
        headers: { "if-none-match": '"sha256-abc123"' },
      });
      const missingAsset = await client.fetchAsset("sess-1", "blobs", "missing");

      const wrongClient = createUnixHarnessClient({ socketPath, token: "wrong-token" });
      const unauthorized = await wrongClient.runtime.sessions
        .compact({ sessionId: "sess-1" })
        .catch((error: unknown) => error);

      const socket = await connectUnixWebSocket({ socketPath, target: { host: "session", sessionId: "sess-1" } });
      const wsReceived: string[] = [];
      try {
        const transport = webSocketTransport(socket);
        transport.onMessage((text) => wsReceived.push(text));
        transport.send(" ping");
        transport.send(JSON.stringify({ kind: "presence/query" }));
        await new Promise<void>((resolve) => {
          const check = (): void => {
            if (wsReceived.includes(" pong") && wsReceived.some((m) => m.includes('"presence/state"'))) {
              resolve();
              return;
            }
            setTimeout(check, 5);
          };
          check();
        });
        transport.close();
      } finally {
        socket.close();
      }

      const badWsErr = await connectUnixWebSocket({
        socketPath,
        token: "wrong-token",
        target: { host: "session", sessionId: "sess-1" },
      }).catch((error: unknown) => error);

      // Chunked >1.5 MB framing + RESET_SENTINEL handling on webSocketTransport.
      const listeners = new Map<string, Set<(ev: unknown) => void>>([
        ["message", new Set()],
        ["close", new Set()],
        ["error", new Set()],
        ["open", new Set()],
      ]);
      const sentFrames: unknown[] = [];
      const mockSocket: WebSocketLike & { emit(type: string, ev: unknown): void } = {
        readyState: 1,
        binaryType: "blob",
        send(data: unknown) {
          sentFrames.push(data);
        },
        close() {
          for (const fn of listeners.get("close") ?? []) fn({ reason: "" });
        },
        addEventListener(type, listener) {
          listeners.get(type)?.add(listener as (ev: unknown) => void);
        },
        emit(type, ev) {
          for (const fn of listeners.get(type) ?? []) fn(ev);
        },
      };
      const chunkTransport = webSocketTransport(mockSocket);
      const chunkReceived: string[] = [];
      chunkTransport.onMessage((text) => chunkReceived.push(text));
      mockSocket.emit("message", { data: RESET_SENTINEL });
      const receivedAfterReset = [...chunkReceived];
      const huge = "x".repeat(1_600_000);
      sendChunked(huge, {
        send: (d: unknown) =>
          mockSocket.emit("message", {
            data: d instanceof Uint8Array ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d,
          }),
      });
      chunkTransport.send(huge);
      chunkTransport.close();

      expect({
        uds: {
          created,
          flowDone,
          asset: { status: assetRes.status, etag: assetRes.headers.get("etag"), text: await assetRes.text() },
          cachedStatus: cachedRes.status,
          missingStatus: missingAsset.status,
          unauth:
            unauthorized instanceof ORPCError && isRpcContractError(unauthorized)
              ? { code: unauthorized.code, status: unauthorized.status }
              : null,
          wsReceived,
          badWsClosedError: badWsErr instanceof HarnessClosedError,
        },
        chunked: {
          binaryType: mockSocket.binaryType,
          receivedAfterReset,
          reassembledExact: chunkReceived.length === 1 && chunkReceived[0] === huge,
          outboundChunked:
            sentFrames.length > 2 && typeof sentFrames[0] === "string" && sentFrames[0].includes("y-pk-batch#"),
          chunkedCtor: typeof ChunkedWebSocket,
        },
      }).toEqual({
        uds: {
          created: { sessionId: "sess-1" },
          flowDone: { status: "done", result: { connectionId: "uds-conn-k9" } },
          asset: { status: 200, etag: '"sha256-abc123"', text: "hello-blob-payload" },
          cachedStatus: 304,
          missingStatus: 404,
          unauth: { code: "UNAUTHORIZED", status: 401 },
          wsReceived: [" pong", JSON.stringify({ kind: "presence/state", entries: [] })],
          badWsClosedError: true,
        },
        chunked: {
          binaryType: "arraybuffer",
          receivedAfterReset: [],
          reassembledExact: true,
          outboundChunked: true,
          chunkedCtor: "function",
        },
      });
    } finally {
      await new Promise<void>((resolve) => {
        for (const ws of wss.clients) ws.terminate();
        wss.close(() => server.close(() => resolve()));
      });
    }
  });
});
