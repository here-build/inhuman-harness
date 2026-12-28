import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  KERNEL_SCOPE_ID,
  projectScopeId,
  type KernelStateRowInsert,
  type PendingApprovalRowInsert,
  type ProjectRowInsert,
} from "@inhuman.tools/harness-contract/schema";
import { KernelDocument, ProjectDocument } from "@inhuman.tools/harness-model/kernel";
import { SessionDocument } from "@inhuman.tools/harness-model/session";
import { decodePlaneFrame, encodePlaneFrame, encodePresenceState } from "@inhuman.tools/harness-peer";
import { createControlRouter, type ControlRpcPort } from "@inhuman.tools/rpc/control/server";
import { flowCancelInput, flowCancelOutput, localProc } from "@inhuman.tools/rpc";
import {
  createFlowRouter,
  createHarnessRpcHandler,
  FlowStore,
  type RpcRequestContext,
} from "@inhuman.tools/rpc/server";
import { createRuntimeRouter, type RuntimeRpcPort } from "@inhuman.tools/rpc/runtime/server";
import {
  CommitDiffShapeSource,
  commitScopeNodesInBatch,
  commitSessionNodesInBatch,
  MemoryKvStore,
  normalizeHarnessRow,
} from "@inhuman.tools/scope-plane";
import { when } from "mobx";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { Client, RestoreNotFound } from "../client.js";
import { daemonSocketPath, daemonTokenPath } from "@inhuman.tools/harness-commons/paths";
import { harnessUpgradePath } from "../transport/unix.js";

describe("Client HTTP oRPC v2 + pure WS rooms", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  it("creates project/session via HTTP oRPC before WS /session upgrade, supports restore/connect/rpc/assets/flows/lanes", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-sdk-client-k-")));
    const projectPath = realpathSync(mkdtempSync(join(tmpdir(), "harness-sdk-client-p-")));
    cleanups.push(() => {
      rmSync(root, { recursive: true, force: true });
      rmSync(projectPath, { recursive: true, force: true });
    });

    const socketPath = daemonSocketPath(root);
    let activeToken = "client-token-v1";
    writeFileSync(daemonTokenPath(root), `${activeToken}\n`, { encoding: "utf8", mode: 0o600 });

    const kv = new MemoryKvStore();
    const shapeSource = new CommitDiffShapeSource(kv);
    const flowStore = new FlowStore();
    cleanups.push(() => {
      flowStore[Symbol.dispose]();
      shapeSource[Symbol.dispose]();
    });

    const kernelDoc = KernelDocument.create();
    cleanups.push(() => kernelDoc.destroy());
    await kv.batch((tx) => {
      commitScopeNodesInBatch(tx, KERNEL_SCOPE_ID, {
        rootId: kernelDoc.root.uuid,
        revision: kernelDoc.revision,
        upserts: kernelDoc.toNodeRows(),
        replaceAll: true,
      });
    });

    const projects = new Map<string, string>(); // workspacePath -> projectId
    const sessions = new Map<string, SessionDocument>();
    cleanups.push(() => {
      for (const sDoc of sessions.values()) sDoc.destroy();
    });

    const events: string[] = [];
    const runtimeCalls: Array<{ op: string; input: unknown }> = [];
    let pendingContractError: { readonly code: string; readonly status: number; readonly message: string } | null =
      null;

    const customPlaneContract = {
      demo: {
        cancel: localProc({
          target: "kernel",
          method: "POST",
          path: "/local/demo/{flowId}/cancel",
          summary: "Synthetic plane procedure tested via createPlaneClient without rpc-local",
        })
          .input(flowCancelInput)
          .output(flowCancelOutput),
      },
    };

    const runtimePort: RuntimeRpcPort = {
      commands: {
        describe: async () => ({ catalog: [] }),
        execute: async () => ({ status: "done" as const }),
      },
      sessions: {
        create: async (input) => {
          events.push("http:runtime.sessions.create");
          runtimeCalls.push({ op: "sessions.create", input });
          const sid = input.sessionId?.trim() || `sess-${randomUUID().slice(0, 8)}`;
          if (sessions.has(sid)) {
            pendingContractError = { code: "CONFLICT", status: 409, message: `session "${sid}" already exists` };
            throw new Error(pendingContractError.message);
          }
          if (input.scope.kind !== "project") {
            pendingContractError = { code: "BAD_REQUEST", status: 400, message: "expected project scope" };
            throw new Error(pendingContractError.message);
          }
          const ref = input.scope.projectId;
          const resolvedPath = [...projects.entries()].find(([path, id]) => path === ref || id === ref)?.[0];
          if (resolvedPath === undefined) {
            pendingContractError = { code: "NOT_FOUND", status: 404, message: `unknown project ${ref}` };
            throw new Error(pendingContractError.message);
          }
          const sDoc = SessionDocument.create({ sessionId: sid, path: resolvedPath });
          sessions.set(sid, sDoc);
          await kv.batch((tx) => {
            commitSessionNodesInBatch(tx, sid, {
              rootId: sDoc.root.uuid,
              revision: sDoc.revision,
              upserts: sDoc.toNodeRows(),
              replaceAll: true,
            });
          });
          return { sessionId: sid };
        },
        rename: async (i) => ({ title: i.title }),
        patchSettings: async (input) => {
          runtimeCalls.push({ op: "sessions.patchSettings", input });
          return { ok: true };
        },
        compact: async () => ({ accepted: true }),
      },
      turns: {
        start: async (input) => {
          runtimeCalls.push({ op: "turns.start", input });
          return { turnId: "turn-1" };
        },
        steer: async (input) => {
          runtimeCalls.push({ op: "turns.steer", input });
          return { ok: true };
        },
        continue: async (input) => {
          runtimeCalls.push({ op: "turns.continue", input });
          return { ok: true };
        },
        cancel: async (input) => {
          runtimeCalls.push({ op: "turns.cancel", input });
          return { ok: true };
        },
        rewind: async (input) => {
          runtimeCalls.push({ op: "turns.rewind", input });
          return { turnId: input.turnId };
        },
        retry: async (input) => {
          runtimeCalls.push({ op: "turns.retry", input });
          return { turnId: input.turnId };
        },
      },
      attachments: {
        upload: async () => ({ id: "att-1", name: "file.txt", mime: "text/plain", size: 0, kind: "text" }),
      },
      queue: {
        enqueue: async (input) => {
          runtimeCalls.push({ op: "queue.enqueue", input });
          return { itemId: "q-1" };
        },
        steer: async (input) => {
          runtimeCalls.push({ op: "queue.steer", input });
          return { promoted: true };
        },
        remove: async (input) => {
          runtimeCalls.push({ op: "queue.remove", input });
          return { removed: true };
        },
      },
      approvals: {
        decide: async (input) => {
          runtimeCalls.push({ op: "approvals.decide", input });
          return { settled: true };
        },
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
      plugins: { invoke: async () => ({ ok: true, value: null }) },
    };

    const controlPort: ControlRpcPort = {
      kernel: { patchConfig: async () => ({ ok: true }) },
      projects: {
        create: async (input) => {
          events.push("http:control.projects.create");
          const workspace = input.workspacePath ?? input.projectId ?? "";
          const projectId = projects.get(workspace) ?? projectScopeId(workspace);
          if (!projects.has(workspace)) {
            projects.set(workspace, projectId);
            const pDoc = ProjectDocument.create(workspace);
            await kv.batch((tx) => {
              commitScopeNodesInBatch(tx, projectId, {
                rootId: pDoc.root.uuid,
                revision: pDoc.revision,
                upserts: pDoc.toNodeRows(),
                replaceAll: true,
              });
            });
            pDoc.destroy();
          }
          return { projectId };
        },
        patch: async () => ({ ok: true }),
        delete: async () => ({ deleted: true }),
        setClassMode: async (i) => ({ effectiveMode: i.mode }),
        skills: { upsert: async (i) => ({ skillId: i.name }), delete: async () => ({ deleted: true }) },
        bots: { upsert: async (i) => ({ botId: i.name }), delete: async () => ({ deleted: true }) },
        plugins: { invoke: async () => ({ ok: true, value: null }) },
      },
      sessions: {
        eval: async () => ({ ok: true, turnId: "t-1", programId: "p-1" }),
        cancelEval: async () => ({ cancelled: true }),
        setResident: async (i) => ({ resident: i.resident }),
        vacuumBlobs: async () => ({
          dryRun: false,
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
            const step = await prompt({ kind: "input", title: "Token", secret: true });
            return { connectionId: `${input.name ?? "c"}-${step.kind === "text" ? step.input : ""}` };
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
      plugins: { patch: async () => ({ ok: true }), invoke: async () => ({ ok: true, value: null }) },
      skills: { upsert: async (i) => ({ skillId: i.name }), delete: async () => ({ deleted: true }) },
      bots: { upsert: async (i) => ({ botId: i.name }), delete: async () => ({ deleted: true }) },
      registries: { searchMcp: async () => ({ servers: [] }) },
    };

    const handler = createHarnessRpcHandler({
      runtime: createRuntimeRouter(runtimePort),
      control: createControlRouter(controlPort),
      flow: createFlowRouter(flowStore),
    });

    const blobBytes = new TextEncoder().encode("blob-body");
    const wss = new WebSocketServer({ noServer: true });
    const shapeFrames: Array<{ url: string; lane: string }> = [];
    wss.on("connection", (ws, req) => {
      const clientId = randomUUID();
      const reqUrl = req.url ?? "/";
      ws.on("message", (raw) => {
        const frame = decodePlaneFrame(typeof raw === "string" ? raw : raw.toString());
        if (frame === null) return;
        switch (frame.kind) {
          case "shape/subscribe":
            shapeFrames.push({ url: reqUrl, lane: frame.lane });
            shapeSource.subscribe(
              frame,
              (delta) => {
                if (ws.readyState === 1) ws.send(encodePlaneFrame(delta));
              },
              clientId,
            );
            break;
          case "shape/unsubscribe":
            shapeSource.unsubscribe(frame.subscriptionId, clientId);
            break;
          case "presence/query":
            ws.send(encodePresenceState([]));
            break;
          case "ping":
          case "pong":
          case "presence/state":
          case "presence/update":
          case "shape/delta":
            break;
        }
      });
      ws.on("close", () => shapeSource.unsubscribeClient(clientId));
    });

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== `Bearer ${activeToken}`) {
          res.statusCode = 401;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const parsed = new URL(req.url ?? "/", "http://localhost");
        if (parsed.pathname === "/assets/sessions/s-asset/blobs/sha-1") {
          if (req.headers["if-none-match"] === '"sha256-sha-1"') {
            res.statusCode = 304;
            res.end();
            return;
          }
          res.statusCode = 200;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.setHeader("etag", '"sha256-sha-1"');
          res.end(Buffer.from(blobBytes));
          return;
        }
        if (parsed.pathname === "/rpc/local/demo/f-ok/cancel" && req.method === "POST") {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ cancelled: true }));
          return;
        }
        if (parsed.pathname.startsWith("/assets/")) {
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
        const ctx: RpcRequestContext = {
          requestId: randomUUID(),
          contour: "local",
          remote: false,
          principal: { tenantId: "local", kernelId: "local", role: "operator" },
        };
        pendingContractError = null;
        const response = await handler.handle(request, ctx);
        const contractError = pendingContractError as {
          readonly code: string;
          readonly status: number;
          readonly message: string;
        } | null;
        if (contractError !== null) {
          pendingContractError = null;
          res.statusCode = contractError.status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ defined: true, ...contractError }));
          return;
        }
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
      if (req.headers.authorization !== `Bearer ${activeToken}`) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const reqUrl = req.url ?? "/";
      events.push(`ws:${reqUrl}`);
      const parsed = new URL(reqUrl, "http://localhost");
      if (parsed.pathname === "/session") {
        const sid = parsed.searchParams.get("sessionId") ?? "";
        if (!sessions.has(sid)) {
          socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const ws of wss.clients) ws.terminate();
          wss.close(() => server.close(() => resolve()));
        }),
    );

    const scopeState = (client: Client) => ({
      projectionOnlyScope: client.projectionOnlyScope,
      projectProvider: client.projectProvider,
      hasPlane: client.plane !== null,
      hasKernelView: client.kernelView !== null,
      readOnlySession: client.sessionDoc.readOnly,
    });

    // 1. Client.start on an unregistered project creates project & session via HTTP BEFORE WS /session upgrade.
    // Defaults to projectionOnlyScope: true (no /project room, no scope_nodes, read-only sessionDoc).
    const started = await Client.start(root, projectPath);
    cleanups.push(() => started[Symbol.asyncDispose]());

    expect({
      events,
      lost: started.lost,
      ...scopeState(started),
    }).toEqual({
      events: [
        "http:runtime.sessions.create",
        "http:control.projects.create",
        "http:runtime.sessions.create",
        `ws:${harnessUpgradePath({ host: "session", sessionId: started.sessionId, path: projectPath })}`,
        "ws:/kernel",
      ],
      lost: false,
      projectionOnlyScope: true,
      projectProvider: null,
      hasPlane: true,
      hasKernelView: true,
      readOnlySession: true,
    });

    // 2. Second Client.start on already-registered project skips control.projects.create.
    events.length = 0;
    await using second = await Client.start(root, projectPath);
    expect({
      events,
      projectionOnlyScope: second.projectionOnlyScope,
      projectProvider: second.projectProvider,
      readOnlySession: second.sessionDoc.readOnly,
    }).toEqual({
      events: [
        "http:runtime.sessions.create",
        `ws:${harnessUpgradePath({ host: "session", sessionId: second.sessionId, path: projectPath })}`,
        "ws:/kernel",
      ],
      projectionOnlyScope: true,
      projectProvider: null,
      readOnlySession: true,
    });

    // 3. Client.connect to existing session handles CONFLICT cleanly; new explicit id creates via HTTP first.
    await using reattached = await Client.connect(root, projectPath, started.sessionId);
    const explicitId = "explicit-s1";
    await using explicitClient = await Client.connect(root, projectPath, explicitId);
    expect({
      reattached: {
        sessionId: reattached.sessionId,
        projectionOnlyScope: reattached.projectionOnlyScope,
        projectProvider: reattached.projectProvider,
        readOnlySession: reattached.sessionDoc.readOnly,
      },
      explicit: {
        sessionId: explicitClient.sessionId,
        readOnlySession: explicitClient.sessionDoc.readOnly,
      },
    }).toEqual({
      reattached: {
        sessionId: started.sessionId,
        projectionOnlyScope: true,
        projectProvider: null,
        readOnlySession: true,
      },
      explicit: {
        sessionId: explicitId,
        readOnlySession: true,
      },
    });

    // 4. Client.restore & Client.sessionExists never mint.
    events.length = 0;
    await using restored = await Client.restore(root, started.sessionId);
    const restoreHadHttpEvents = events.some((entry) => entry.startsWith("http:"));

    await expect(Client.restore(root, "does-not-exist")).rejects.toBeInstanceOf(RestoreNotFound);
    expect({
      restored: {
        sessionId: restored.sessionId,
        projectPath: restored.projectPath,
        projectionOnlyScope: restored.projectionOnlyScope,
        projectProvider: restored.projectProvider,
        readOnlySession: restored.sessionDoc.readOnly,
        hadHttpEvents: restoreHadHttpEvents,
      },
      exists: {
        existing: await Client.sessionExists(root, started.sessionId),
        missing: await Client.sessionExists(root, "does-not-exist"),
        blank: await Client.sessionExists(root, "  "),
      },
    }).toEqual({
      restored: {
        sessionId: started.sessionId,
        projectPath,
        projectionOnlyScope: true,
        projectProvider: null,
        readOnlySession: true,
        hadHttpEvents: false,
      },
      exists: {
        existing: true,
        missing: false,
        blank: false,
      },
    });

    // 5. Client.kernel & Client.rpc + custom plane client + flow + assets.
    await using kHandle = await Client.kernel(root);
    await using rpcOnly = await Client.rpc(root);
    const flowStart = await kHandle.control.connections.create({
      source: { kind: "driver", driver: "openrouter" },
      name: "primary",
    });
    const flowResult =
      flowStart.status === "needs_input"
        ? await rpcOnly.flow.submit({ flowId: flowStart.flowId, answer: { kind: "text", input: "secret" } })
        : null;
    const localPlane = started.createPlaneClient(customPlaneContract);
    const cancelResult = await localPlane.demo.cancel({ flowId: "f-ok" });
    const assetRes = await started.fetchAsset("s-asset", "blobs", "sha-1");
    const cachedRes = await started.fetchAsset("s-asset", "blobs", "sha-1", {
      headers: { "if-none-match": '"sha256-sha-1"' },
    });
    const missingRes = await started.fetchAsset("s-asset", "blobs", "missing");

    expect({
      flowStartStatus: flowStart.status,
      flowResult,
      cancelResult,
      assetUrl: started.assetUrl("s-asset", "blobs", "sha-1"),
      assetStatus: assetRes.status,
      assetBody: await assetRes.text(),
      cachedStatus: cachedRes.status,
      missingStatus: missingRes.status,
    }).toEqual({
      flowStartStatus: "needs_input",
      flowResult: {
        status: "done",
        result: { connectionId: "primary-secret" },
      },
      cancelResult: { cancelled: true },
      assetUrl: "http://localhost/assets/sessions/s-asset/blobs/sha-1",
      assetStatus: 200,
      assetBody: "blob-body",
      cachedStatus: 304,
      missingStatus: 404,
    });

    // 6. Runtime helper methods forward cleanly to runtime.* oRPC procedures.
    await started.patchSettings({ connectionId: "primary", model: "m-1" });
    await started.decideApproval({ approvalId: "apr-1", decision: "allow" });
    const startTurn = await started.startTurn("hello");
    await started.steerTurn("turn-1", "pivot");
    await started.continueTurn("turn-1");
    await started.cancelTurn("turn-1");
    const rewindTurn = await started.rewindTurn("turn-1");
    const retryTurn = await started.retryTurn("turn-1");
    const enqueuePrompt = await started.enqueuePrompt("next");
    const steerQueued = await started.steerQueued("q-1", "turn-1");
    const removeQueued = await started.removeQueued("q-1");

    expect({
      startTurn,
      rewindTurn,
      retryTurn,
      enqueuePrompt,
      steerQueued,
      removeQueued,
      patchedSettings: runtimeCalls.some((c) => c.op === "sessions.patchSettings"),
      approvalDecideInput: runtimeCalls.find((c) => c.op === "approvals.decide")?.input,
    }).toEqual({
      startTurn: { turnId: "turn-1" },
      rewindTurn: { turnId: "turn-1" },
      retryTurn: { turnId: "turn-1" },
      enqueuePrompt: { itemId: "q-1" },
      steerQueued: { promoted: true },
      removeQueued: { removed: true },
      patchedSettings: true,
      approvalDecideInput: {
        sessionId: started.sessionId,
        approvalId: "apr-1",
        decision: "allow",
      },
    });

    // 7. Electric pending_approvals lane updates client.pendingApprovals LiveShape.
    const approvalRow: PendingApprovalRowInsert = {
      approvalId: "apr-live-1",
      kernelId: "local",
      sessionId: started.sessionId,
      turnId: "turn-1",
      kind: "ask",
      tool: "shell",
      object: "rm -rf build",
      summary: "Remove build folder",
      detail: "",
      verdictJson: "{}",
      flagsJson: "[]",
      grantOptionsJson: "[]",
      ackOptionsJson: "[]",
      widenPath: null,
      escalatedFromSessionId: null,
      createdAtMs: 123,
    };
    await started.pendingApprovals.ready();
    await kv.batch((tx) => {
      tx.set("pending_approvals", normalizeHarnessRow("pending_approvals", approvalRow));
    });
    await when(() => started.pendingApprovals.has("apr-live-1"), { timeout: 2_000 });
    expect(started.pendingApprovals.get("apr-live-1")).toMatchObject({
      approvalId: "apr-live-1",
      tool: "shell",
      summary: "Remove build folder",
    });

    // 8. Dynamic token rotation on disk is reflected by subsequent HTTP RPCs, and disposal marks lost.
    activeToken = "client-token-v2";
    writeFileSync(daemonTokenPath(root), `${activeToken}\n`, { encoding: "utf8", mode: 0o600 });
    const rotatedPatchResult = await started.patchSettings({ mode: "auto" });
    await started[Symbol.asyncDispose]();
    expect({
      rotatedPatchResult,
      lostAfterDispose: started.lost,
    }).toEqual({
      rotatedPatchResult: { ok: true },
      lostAfterDispose: true,
    });

    // 9. Default Client.start and Client.kernel (without passing projectionOnlyScope) use projectionOnlyScope: true,
    // skip the /project room, send zero scope_nodes subscriptions on /kernel, and keep sessionDoc read-only.
    const projId = projects.get(projectPath)!;
    const kernelStateRow: KernelStateRowInsert = {
      id: "local",
      kernelId: "local",
      defaultModel: "gpt-5",
      permissionMode: "auto",
      projectionJson: JSON.stringify({
        superKey: "cmd",
        compactTriggers: { soft: "70%", hard: "90%" },
        botsRoster: { helper: "w-helper" },
      }),
      updatedAtMs: Date.now(),
    };
    const projectRow: ProjectRowInsert = {
      projectId: projId,
      kernelId: "local",
      title: "SDK Projection Project",
      kind: "local",
      workspacePath: projectPath,
      botsRosterJson: JSON.stringify({ reviewer: "w-reviewer" }),
      updatedAtMs: Date.now(),
    };
    await kv.batch((tx) => {
      tx.set("kernel_state", normalizeHarnessRow("kernel_state", kernelStateRow));
      tx.set("projects", normalizeHarnessRow("projects", projectRow));
    });

    events.length = 0;
    shapeFrames.length = 0;
    await using projClient = await Client.start(root, projectPath);
    await when(
      () =>
        projClient.kernelView?.synced === true &&
        projClient.kernelView.superKey === "cmd" &&
        projClient.projectView?.title === "SDK Projection Project",
      { timeout: 2_000 },
    );
    expect({
      events,
      ...scopeState(projClient),
      compactTriggers: projClient.kernelView?.compactTriggers,
      projectBotsRoster: projClient.projectView?.botsRoster,
      botsRoster: projClient.botsRoster,
      kernelScopeNodeFrames: shapeFrames.filter((entry) => entry.url === "/kernel" && entry.lane === "scope_nodes"),
      hasSessionNodesFrame: shapeFrames.some(
        (entry) => entry.url.startsWith("/session?") && entry.lane === "session_nodes",
      ),
    }).toEqual({
      events: [
        "http:runtime.sessions.create",
        `ws:${harnessUpgradePath({ host: "session", sessionId: projClient.sessionId, path: projectPath })}`,
        "ws:/kernel",
      ],
      projectionOnlyScope: true,
      projectProvider: null,
      hasPlane: true,
      hasKernelView: true,
      readOnlySession: true,
      compactTriggers: { soft: "70%", hard: "90%" },
      projectBotsRoster: { reviewer: "w-reviewer" },
      botsRoster: [
        { scope: "project", name: "reviewer", sessionId: "w-reviewer" },
        { scope: "global", name: "helper", sessionId: "w-helper" },
      ],
      kernelScopeNodeFrames: [],
      hasSessionNodesFrame: true,
    });

    events.length = 0;
    shapeFrames.length = 0;
    await using projKernel = await Client.kernel(root);
    await when(() => projKernel.kernelView?.synced === true && projKernel.kernelView.superKey === "cmd", {
      timeout: 2_000,
    });
    expect({
      events,
      projectionOnlyScope: projKernel.projectionOnlyScope,
      hasPlane: projKernel.plane !== null,
      hasKernelView: projKernel.kernelView !== null,
      scopeNodeFrames: shapeFrames.filter((entry) => entry.lane === "scope_nodes"),
    }).toEqual({
      events: ["ws:/kernel"],
      projectionOnlyScope: true,
      hasPlane: true,
      hasKernelView: true,
      scopeNodeFrames: [],
    });
  });
});
