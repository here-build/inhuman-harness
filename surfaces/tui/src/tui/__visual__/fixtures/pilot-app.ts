import { renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";

import type {
  ConnectionRow,
  KernelStateRow,
  ProjectRow,
  ShapeDeltaFrame,
  UiSlotRow,
} from "@inhuman.tools/harness-contract";
import {
  CompletionExpectation,
  CompletionJob,
  KernelDocument,
  KernelRoot,
  ProjectDocument,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  STATUSLINE_NOTE_SEP,
} from "@inhuman.tools/harness-model";
import { Client, type HarnessRpc, type PlaneClient } from "../../../../dist/sdk/index.js";
import type { ShapeTransport } from "../../../../dist/sdk/readonly-client.js";
import { prompt } from "@inhuman.tools/harness-commons";
import { localContract, type LocalContract } from "@inhuman.tools/rpc/local";
import { runInAction } from "mobx";

import { startRustPresent, type RustPresent } from "../../../../dist/tui/rust-present.js";
import { Tea } from "../../../../dist/tui/tea.js";

const projectPath = process.env.PILOT_CWD ?? "/workspace/demo-app";
const sessionId = process.env.PILOT_SESSION_ID ?? "pilot-session";
const model = process.env.PILOT_MODEL ?? "gpt-5";
const scenario = process.env.PILOT_SCENARIO ?? "conversation";
const controlFile = process.env.PILOT_CONTROL_FILE;

function createStubRpc(): HarnessRpc {
  return {
    runtime: {
      turns: {
        start: async () => ({ turnId: "pilot-turn-next" }),
        steer: async () => ({ ok: true as const }),
        continue: async () => ({ ok: true as const }),
        cancel: async () => ({ ok: true as const }),
        rewind: async (input: { turnId: string }) => ({ turnId: input.turnId }),
        retry: async (input: { turnId: string }) => ({ turnId: input.turnId }),
      },
      sessions: {
        patchSettings: async () => ({ ok: true as const }),
        rename: async (input: { title: string }) => ({ title: input.title }),
        compact: async () => ({ accepted: true }),
      },
      queue: {
        enqueue: async () => ({ itemId: "pilot-q-1" }),
        steer: async () => ({ promoted: true }),
        remove: async () => ({ removed: true }),
      },
    } as unknown as HarnessRpc["runtime"],
    control: {} as HarnessRpc["control"],
    flow: {} as HarnessRpc["flow"],
    createPlaneClient: ((contract: unknown) => {
      if (contract === localContract) {
        return {
          daemon: { shutdown: async () => ({ shuttingDown: true }) },
        } as unknown as PlaneClient<LocalContract>;
      }
      throw new Error("unexpected plane contract in pilot fixture");
    }) as HarnessRpc["createPlaneClient"],
    assetUrl: (sid: string, kind: string, id: string) => `http://127.0.0.1/assets/sessions/${sid}/${kind}/${id}`,
    fetchAsset: async () => new Response(null, { status: 404 }),
  };
}

function slotRow(slotId: UiSlotRow["slotId"], ownerId: string, node: Record<string, unknown>, revision = 1): UiSlotRow {
  return {
    id: `${sessionId}:${slotId}:${ownerId}`,
    kernelId: "pilot-kernel",
    sessionId,
    slotId,
    ownerId,
    revision,
    nodeJson: JSON.stringify(node),
    updatedAtMs: Date.now(),
  };
}

function seedDocuments(): { kernelDoc: KernelDocument; projectDoc: ProjectDocument; sessionDoc: SessionDocument } {
  const kernelDoc = KernelDocument.bootstrap(new KernelRoot());
  const projectDoc = ProjectDocument.create(projectPath);
  const sessionDoc = SessionDocument.create(sessionId, projectPath);

  runInAction(() => {
    sessionDoc.root.kvs.connection = "openai-1";
    sessionDoc.root.kvs.model = model;
    sessionDoc.root.statuslineLeft = `main${STATUSLINE_NOTE_SEP}ready`;

    if (scenario === "conversation" || scenario === "ui-slots") {
      const expectation = new CompletionExpectation({ connectionId: "openai-1" });
      expectation.model = model;
      expectation.responseText = "All checks passed after updating the import path.";
      expectation.responseThought = "Checking the failing test output first.";
      const reply = new CompletionJob({ expectation });
      const turn = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`Check why the build failed`,
        doneWork: [reply],
        queue: [],
        reducerExited: true,
      });
      sessionDoc.root.head = turn;
      sessionDoc.root.tip = turn;
    }
  });

  return { kernelDoc, projectDoc, sessionDoc };
}

function seedKernelLanes(): {
  readonly kernelMeta: KernelStateRow;
  readonly project: ProjectRow;
  readonly connection: ConnectionRow;
} {
  return {
    kernelMeta: {
      id: "local",
      kernelId: "local",
      defaultModel: model,
      permissionMode: "manual",
      enabledPluginsJson: "[]",
      kvsJson: "{}",
      remoteStatusJson: "{}",
      policyWarningsJson: "[]",
      projectionJson: JSON.stringify({
        drivers: {
          openai: {
            name: "openai",
            abilityClaim: ["completion"],
          },
        },
        connections: {
          "openai-1": {
            id: "openai-1",
            driverName: "openai",
            name: "OpenAI",
            readyState: "ready",
            live: { models: [model] },
          },
        },
      }),
      updatedAtMs: 1_000,
    },
    project: {
      projectId: "pilot-project",
      kernelId: "local",
      title: "Demo App",
      kind: "local",
      workspacePath: projectPath,
      defaultPermissionMode: "manual",
      authorizationJson: "",
      repoAuthorizationJson: "",
      policyWarningsJson: "[]",
      kvsJson: "{}",
      lastUsedModelJson: "{}",
      enabledPluginsJson: "[]",
      pluginConfigsJson: "{}",
      botsRosterJson: "{}",
      trusted: true,
      contentHash: null,
      revision: 1,
      updatedAtMs: 1_000,
    },
    connection: {
      id: "openai-1",
      kernelId: "local",
      connectionId: "openai-1",
      name: "OpenAI",
      driver: "openai",
      abilityClaimJson: JSON.stringify(["completion"]),
      enabled: true,
      status: "ready",
      toolCount: 0,
      error: "",
      settingsJson: "{}",
      modelsJson: JSON.stringify([model]),
      modelCapabilitiesJson: "{}",
      modelsError: "",
      updatedAtMs: 1_000,
    },
  };
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    req.on("error", reject);
  });
}

function writeControlFile(target: string | undefined, payload: Record<string, unknown>): void {
  if (target === undefined || target === "") return;
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload), "utf8");
  renameSync(tmp, target);
}

const { kernelDoc, projectDoc, sessionDoc } = seedDocuments();
const initialLanes = seedKernelLanes();
const laneCallbacks = new Map<string, (delta: ShapeDeltaFrame) => void>();
const initialSnapshots = new Map<string, Record<string, unknown>[]>([
  ["kernel_meta", [initialLanes.kernelMeta]],
  ["projects", [initialLanes.project]],
  ["connections", [initialLanes.connection]],
  ["active_sessions", []],
  ["recent_sessions", []],
  ["grants", []],
  ["scm_resources", []],
  ["pending_approvals", []],
]);
const subscribeLane = (
  request: { lane: string; subscriptionId?: string },
  onDelta?: (delta: ShapeDeltaFrame) => void,
) => {
  if (onDelta !== undefined) {
    laneCallbacks.set(request.lane, onDelta);
    const seed = initialSnapshots.get(request.lane);
    if (seed !== undefined) {
      queueMicrotask(() => {
        onDelta({
          kind: "shape/delta",
          subscriptionId: request.subscriptionId ?? `pilot-${request.lane}`,
          offset: 1,
          reset: true,
          upserts: seed,
          deletes: [],
        });
      });
    }
  }
  return () => undefined;
};
const sessionProvider = {
  on: () => undefined,
  off: () => undefined,
  subscribeLane,
  asShapeTransport: (): ShapeTransport => ({ subscribe: subscribeLane }),
} as unknown as Client["sessionProvider"];
const kernelProvider = {
  on: () => undefined,
  off: () => undefined,
  subscribeLane,
  asShapeTransport: (): ShapeTransport => ({ subscribe: subscribeLane }),
} as unknown as Client["kernelProvider"];
const client = new Client(
  "/tmp/pilot-kernel",
  projectPath,
  sessionId,
  kernelDoc,
  projectDoc,
  sessionDoc,
  sessionProvider,
  kernelProvider,
  null,
  createStubRpc(),
  { projectionOnlyScope: true },
);

function emitUiSlotsDelta(delta: ShapeDeltaFrame): void {
  const onDelta = laneCallbacks.get("ui_slots");
  if (onDelta === undefined) {
    throw new Error("ui_slots lane was not subscribed by Tea");
  }
  onDelta(delta);
}

let shuttingDown = false;
let tea: Tea | null = null;
let server: ReturnType<typeof createServer> | null = null;
let slotOffset = 0;
let rust: RustPresent | null = null;

async function shutdown(code: number, failureReason?: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  tea?.[Symbol.dispose]();
  if (server !== null) {
    const active = server;
    await new Promise<void>((resolve) => active.close(() => resolve()));
  }
  await rust?.restore();
  await client[Symbol.asyncDispose]();
  if (failureReason !== undefined && failureReason !== "") {
    process.stderr.write(`${failureReason}\n`);
  }
  process.exit(code);
}

rust = startRustPresent({
  stderr: process.stderr,
  onUp(message) {
    tea?.handle(message);
  },
  onQuit() {
    void shutdown(0);
  },
  onFailed(reason) {
    void shutdown(1, reason);
  },
});

const activeRust = rust;
const cols = process.stdout.columns !== 0 ? process.stdout.columns : 80;
const rows = process.stdout.rows !== 0 ? process.stdout.rows : 24;

tea = new Tea(
  client,
  (batch) => {
    if (shuttingDown) return;
    for (const message of batch) {
      activeRust.writeDown(message);
    }
  },
  {
    cols: Number.isFinite(cols) ? cols : 80,
    rows: Number.isFinite(rows) ? rows : 24,
    title: (text) => {
      if (!shuttingDown) activeRust.writeDown({ kind: "title", text });
    },
    quit: () => {
      void shutdown(0);
    },
  },
);

if (scenario === "ui-slots") {
  emitUiSlotsDelta({
    kind: "shape/delta",
    subscriptionId: "pilot-ui-slots",
    offset: ++slotOffset,
    upserts: [
      slotRow("statusline_left", "core", { type: "text", content: `slot-init${STATUSLINE_NOTE_SEP}live` }),
      slotRow("turn_progress", "goal", {
        type: "status_item",
        label: "Goal",
        status: "active",
        detail: "Pilot ready",
      }),
    ],
    deletes: [],
  });
}

tea.flushPaint();

server = createServer((req, res) => {
  void (async () => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          cols: tea.cols,
          rows: tea.rows,
          draft: tea.draft.draft,
        }),
      );
      return;
    }
    if (req.method === "POST" && url === "/slots") {
      const body = await readJsonBody(req);
      const nextOffset = typeof body.offset === "number" ? body.offset : ++slotOffset;
      emitUiSlotsDelta({
        kind: "shape/delta",
        subscriptionId: "pilot-ui-slots",
        offset: nextOffset,
        ...(body.reset === true ? { reset: true } : {}),
        upserts: Array.isArray(body.upserts) ? (body.upserts as UiSlotRow[]) : [],
        deletes: Array.isArray(body.deletes) ? (body.deletes as string[]) : [],
      });
      tea.flushPaint();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, offset: nextOffset }));
      return;
    }
    if (req.method === "POST" && url === "/shutdown") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      setImmediate(() => {
        void shutdown(0);
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  })().catch((error: unknown) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  });
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string") return;
  writeControlFile(controlFile, {
    url: `http://127.0.0.1:${address.port}`,
    sessionId,
    pid: process.pid,
  });
});

process.once("SIGINT", () => {
  void shutdown(0);
});
process.once("SIGTERM", () => {
  void shutdown(0);
});
