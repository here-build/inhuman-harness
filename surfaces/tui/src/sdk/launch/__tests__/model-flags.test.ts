/**
 * `--connection` / `--model` resolve copy. Unique production failure: the
 * operator sees the wrong connection, or an error that does not name the
 * colliding providers.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KERNEL_SCOPE_ID } from "@inhuman.tools/harness-contract/schema";
import { KernelDocument } from "@inhuman.tools/harness-model/kernel";
import { decodePlaneFrame, encodePlaneFrame, encodePresenceState } from "@inhuman.tools/harness-peer";
import { createControlRouter, type ControlRpcPort } from "@inhuman.tools/rpc/control/server";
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
  MemoryKvStore,
  normalizeHarnessRow,
} from "@inhuman.tools/scope-plane";
import { afterEach, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { Client } from "../../client.js";
import { daemonSocketPath, daemonTokenPath } from "@inhuman.tools/harness-commons/paths";
import { applyResolvedAgent, resolveAgent, resolveCliAgent, unsupportedAgentFlagsError } from "../model-flags.js";

const grok = {
  id: "grok",
  name: "Grok",
  driver: "grok",
  abilityClaim: ["completion", "web-search"],
  enabled: true,
};
const openai = {
  id: "openai",
  name: "OpenAI",
  driver: "openai-compat",
  abilityClaim: ["completion"],
  enabled: true,
};
const github = {
  id: "github",
  name: "GitHub",
  driver: "mcp-stdio",
  abilityClaim: ["mcp"],
  enabled: true,
};
const parked = {
  id: "parked",
  name: "Parked",
  driver: "openai-compat",
  abilityClaim: ["completion"],
  enabled: false,
};
const studio = {
  id: "lm-studio",
  name: "LM Studio",
  driver: "openai-compat",
  abilityClaim: ["completion"],
  enabled: true,
};

const catalogs = [
  { id: "grok", models: ["grok-4", "grok-4.6"], error: "" },
  { id: "openai", models: ["gpt-4", "grok-4"], error: "" },
  { id: "lm-studio", models: ["qwen/qwen3.8-27b"], error: "" },
];

it.each([
  {
    name: "connection only",
    flags: { connection: "grok" },
    catalogs: undefined,
    want: { ok: true, agent: { connection: "grok" } },
  },
  {
    name: "unique model",
    flags: { model: "gpt-4" },
    catalogs,
    want: { ok: true, agent: { connection: "openai", model: "gpt-4" } },
  },
  {
    name: "scoped model",
    flags: { connection: "grok", model: "grok-4" },
    catalogs,
    want: { ok: true, agent: { connection: "grok", model: "grok-4" } },
  },
  {
    name: "slashed model id is literal",
    flags: { model: "qwen/qwen3.8-27b" },
    catalogs,
    want: { ok: true, agent: { connection: "lm-studio", model: "qwen/qwen3.8-27b" } },
  },
  {
    name: "unknown connection names providers",
    flags: { connection: "foo" },
    catalogs: undefined,
    want: {
      ok: false,
      error: [
        'unknown connection "foo".',
        "Completion connections: grok, lm-studio, openai.",
        "MCP connections: github.",
      ].join("\n"),
    },
  },
  {
    name: "mcp connection is not completion",
    flags: { connection: "github" },
    catalogs: undefined,
    want: {
      ok: false,
      error: [
        'connection "github" is not a completion connection (mcp-stdio).',
        "Completion connections: grok, lm-studio, openai.",
      ].join("\n"),
    },
  },
  {
    name: "disabled connection",
    flags: { connection: "parked" },
    catalogs: undefined,
    want: { ok: false, error: 'connection "parked" is disabled.' },
  },
  {
    name: "model missing on connection names the catalog",
    flags: { connection: "grok", model: "gpt-4" },
    catalogs,
    want: {
      ok: false,
      error: ['model "gpt-4" is not available on connection "grok".', "Models on grok: grok-4, grok-4.6."].join("\n"),
    },
  },
  {
    name: "ambiguous names both providers",
    flags: { model: "grok-4" },
    catalogs,
    want: {
      ok: false,
      error: [
        'model "grok-4" is available on multiple connections: grok, openai.',
        "Pass --connection to pick one.",
      ].join("\n"),
    },
  },
  {
    name: "missing across names searched catalogs",
    flags: { model: "nope" },
    catalogs,
    want: {
      ok: false,
      error: [
        'model "nope" was not found on any completion connection.',
        "Searched: grok (grok-4, grok-4.6); openai (gpt-4, grok-4); lm-studio (qwen/qwen3.8-27b).",
      ].join("\n"),
    },
  },
  {
    name: "slashed model scoped to the named connection",
    flags: { connection: "lm-studio", model: "qwen/qwen3.8-27b" },
    catalogs,
    want: { ok: true, agent: { connection: "lm-studio", model: "qwen/qwen3.8-27b" } },
  },
] as const)("resolveAgent $name", ({ flags, catalogs: face, want }) => {
  expect(
    resolveAgent({
      flags,
      connections: [grok, openai, github, parked, studio],
      ...(face === undefined ? {} : { catalogs: face }),
    }),
  ).toEqual(want);
});

it("unsupported verbs name the command", () => {
  expect(unsupportedAgentFlagsError("inhuman mcp add")).toMatch(/inhuman mcp add[\s\S]*does not select a model/);
});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function operatorContext(): RpcRequestContext {
  return {
    requestId: "req-mf",
    contour: "local",
    remote: false,
    principal: { tenantId: "local", kernelId: "local", role: "operator" },
  };
}

function stubRuntimePort(
  onPatchSettings?: (input: Parameters<RuntimeRpcPort["sessions"]["patchSettings"]>[0]) => void,
): RuntimeRpcPort {
  return {
    sessions: {
      create: async (i) => ({ sessionId: i.sessionId ?? "s-1" }),
      rename: async (i) => ({ title: i.title }),
      patchSettings: async (i) => {
        onPatchSettings?.(i);
        return { ok: true };
      },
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
    plugins: { invoke: async () => ({ ok: true, value: null }) },
  };
}

function stubControlPort(hooks: {
  readonly onRefreshModels: (connectionId: string) => Promise<void>;
  readonly onRefreshAll: () => Promise<string[]>;
}): ControlRpcPort {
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
      eval: async () => ({ ok: true, turnId: "t-1", programId: "p-1" }),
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
      create: async () => ({ status: "done", result: { connectionId: "c-1" } }),
      patch: async () => ({ ok: true }),
      delete: async () => ({ deleted: true }),
      startAuth: async () => ({ status: "done", result: { authenticated: true } }),
      logout: async () => ({ ok: true }),
      refreshModels: async ({ connectionId }) => {
        await hooks.onRefreshModels(connectionId);
        return { probed: true };
      },
      refreshAllModels: async () => {
        const probedIds = await hooks.onRefreshAll();
        return { probedIds };
      },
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
}

it("resolveCliAgent reads Electric connections lane + refreshModels/refreshAllModels and applyResolvedAgent uses runtime.sessions.patchSettings", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-model-flags-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const socketPath = daemonSocketPath(root);
  const token = "mf-token";
  writeFileSync(daemonTokenPath(root), `${token}\n`, { encoding: "utf8", mode: 0o600 });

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
    tx.setMany("connections", [
      normalizeHarnessRow("connections", {
        id: "local:grok",
        kernelId: "local",
        connectionId: "grok",
        name: "Grok",
        driver: "grok",
        abilityClaimJson: JSON.stringify(["completion", "web-search"]),
        enabled: true,
        modelsJson: "[]",
        updatedAtMs: 1,
      }),
      normalizeHarnessRow("connections", {
        id: "local:openai",
        kernelId: "local",
        connectionId: "openai",
        name: "OpenAI",
        driver: "openai-compat",
        abilityClaimJson: JSON.stringify(["completion"]),
        enabled: true,
        modelsJson: "[]",
        updatedAtMs: 1,
      }),
    ]);
  });

  const refreshCalls: string[] = [];
  const patchCalls: Array<Parameters<RuntimeRpcPort["sessions"]["patchSettings"]>[0]> = [];

  const handler = createHarnessRpcHandler({
    runtime: createRuntimeRouter(stubRuntimePort((input) => patchCalls.push(input))),
    control: createControlRouter(
      stubControlPort({
        onRefreshModels: async (connectionId) => {
          refreshCalls.push(`one:${connectionId}`);
          await kv.batch((tx) => {
            tx.set(
              "connections",
              normalizeHarnessRow("connections", {
                id: `local:${connectionId}`,
                kernelId: "local",
                connectionId,
                name: connectionId === "grok" ? "Grok" : "OpenAI",
                driver: connectionId === "grok" ? "grok" : "openai-compat",
                abilityClaimJson: JSON.stringify(["completion"]),
                enabled: true,
                modelsJson: JSON.stringify(connectionId === "grok" ? ["grok-4", "grok-4.6"] : ["gpt-4"]),
                updatedAtMs: 2,
              }),
            );
          });
        },
        onRefreshAll: async () => {
          refreshCalls.push("all");
          await kv.batch((tx) => {
            tx.setMany("connections", [
              normalizeHarnessRow("connections", {
                id: "local:grok",
                kernelId: "local",
                connectionId: "grok",
                name: "Grok",
                driver: "grok",
                abilityClaimJson: JSON.stringify(["completion"]),
                enabled: true,
                modelsJson: JSON.stringify(["grok-4", "grok-4.6"]),
                updatedAtMs: 3,
              }),
              normalizeHarnessRow("connections", {
                id: "local:openai",
                kernelId: "local",
                connectionId: "openai",
                name: "OpenAI",
                driver: "openai-compat",
                abilityClaimJson: JSON.stringify(["completion"]),
                enabled: true,
                modelsJson: JSON.stringify(["gpt-4", "grok-4"]),
                updatedAtMs: 3,
              }),
            ]);
          });
          return ["grok", "openai"];
        },
      }),
    ),
    flow: createFlowRouter(flowStore),
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (ws) => {
    const clientId = randomUUID();
    ws.on("message", (raw) => {
      const frame = decodePlaneFrame(typeof raw === "string" ? raw : raw.toString());
      if (frame === null) return;
      switch (frame.kind) {
        case "shape/subscribe":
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
      const response = await handler.handle(request, operatorContext());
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

  await using handle = await Client.kernel(root);
  const byConn = await resolveCliAgent(handle, { connection: "grok", model: "grok-4.6" });
  const byModel = await resolveCliAgent(handle, { model: "gpt-4" });
  const ambiguous = await resolveCliAgent(handle, { model: "grok-4" });

  expect({ byConn, byModel, ambiguous, refreshCalls }).toEqual({
    byConn: { ok: true, agent: { connection: "grok", model: "grok-4.6" } },
    byModel: { ok: true, agent: { connection: "openai", model: "gpt-4" } },
    ambiguous: {
      ok: false,
      error: [
        'model "grok-4" is available on multiple connections: grok, openai.',
        "Pass --connection to pick one.",
      ].join("\n"),
    },
    refreshCalls: ["one:grok", "all", "all"],
  });

  await applyResolvedAgent({ sessionId: "sess-1", runtime: handle.runtime }, { connection: "grok", model: "grok-4.6" });
  await applyResolvedAgent({ sessionId: "sess-1", runtime: handle.runtime }, { connection: "" });
  expect(patchCalls).toEqual([{ sessionId: "sess-1", connectionId: "grok", model: "grok-4.6" }]);
});
