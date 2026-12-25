import type { HarnessClient } from "@inhuman.tools/harness-client";
import { defineTool, InhumanPlugin, type WorkspaceEnvPort } from "@inhuman.tools/plugin-sdk";
import type { FlowAnswer, FlowResult, FlowStep } from "@inhuman.tools/rpc-core";
import { WebSocket } from "ws";
import { z } from "zod";

export type PlaneDelta = {
  readonly subscriptionId: string;
  readonly offset: number;
  readonly upserts: ReadonlyArray<Record<string, unknown>>;
  readonly deletes: readonly string[];
};

export type PlaneWsClient = {
  readonly ws: WebSocket;
  readonly deltas: PlaneDelta[];
  sendFrame(frame: Record<string, unknown>): void;
  waitClose(): Promise<number>;
  close(): Promise<void>;
};

export async function waitUntil(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

export async function driveFlow<T>(
  client: HarnessClient,
  initial: FlowResult<T>,
  answer: (step: FlowStep) => FlowAnswer | Promise<FlowAnswer> = () => ({ kind: "dismiss" }),
): Promise<FlowResult<T>> {
  let current = initial;
  while (current.status === "needs_input") {
    current = (await client.flow.submit({
      flowId: current.flowId,
      answer: await answer(current.step),
    })) as FlowResult<T>;
  }
  return current;
}

export async function openPlaneWs(url: string, headers: Record<string, string>): Promise<PlaneWsClient> {
  const ws = new WebSocket(url, { headers });
  const deltas: PlaneDelta[] = [];
  const closed = Promise.withResolvers<number>();

  ws.on("message", (raw) => {
    const text = typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8");
    if (text === " ping") {
      ws.send(" pong");
      return;
    }
    if (text === " pong") return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.kind === "shape/delta" && typeof msg.subscriptionId === "string") {
      deltas.push({
        subscriptionId: msg.subscriptionId,
        offset: Number(msg.offset ?? 0),
        upserts: Array.isArray(msg.upserts) ? (msg.upserts as Array<Record<string, unknown>>) : [],
        deletes: Array.isArray(msg.deletes) ? (msg.deletes as string[]) : [],
      });
    }
  });

  ws.once("close", (code) => {
    closed.resolve(code);
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (error) => reject(error));
    ws.once("unexpected-response", (_req, res) => {
      reject(new Error(`Unexpected HTTP status ${res.statusCode ?? 0}`));
    });
  });

  return {
    ws,
    deltas,
    sendFrame(frame: Record<string, unknown>): void {
      ws.send(JSON.stringify(frame));
    },
    waitClose(): Promise<number> {
      return closed.promise;
    },
    async close(): Promise<void> {
      if (ws.readyState === WebSocket.CLOSED) return;
      ws.close();
      await closed.promise;
    },
  };
}

export async function expectWsRejected(url: string, headers: Record<string, string>): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error(`Expected WS rejection for ${url}, but connection opened`));
    });
    ws.once("error", () => {
      /* unexpected-response handles handshake failure */
    });
  });
}

export function extractVisualIdFromDeltas(deltas: readonly PlaneDelta[]): string | undefined {
  for (const delta of deltas) {
    for (const row of delta.upserts) {
      const rawJson = row.rowJson ?? row.row_json;
      if (typeof rawJson !== "string") continue;
      const parsed = JSON.parse(rawJson) as {
        readonly tag?: unknown;
        readonly state?: { readonly visualsJson?: unknown };
      };
      if (parsed.tag !== "harness:session:turn" || typeof parsed.state?.visualsJson !== "string") continue;
      const visuals = JSON.parse(parsed.state.visualsJson) as Array<{ readonly id?: unknown }>;
      const id = visuals[0]?.id;
      if (typeof id === "string" && id !== "") return id;
    }
  }
  return undefined;
}

export function createVfsReadPlugin(): InhumanPlugin {
  const vfsConfigSchema = z.object({
    rootLabel: z.string().min(1),
    files: z.record(z.string(), z.string()),
  });

  return new InhumanPlugin({
    projectConfigSchema: vfsConfigSchema,
    activateProject(ctx, rawConfig) {
      const cfg = vfsConfigSchema.parse(rawConfig);
      const env: WorkspaceEnvPort = {
        logicalRoot: ctx.workspacePath,
        resolveCanonicalPathSync: (target) => target,
        probeWriteTarget: (target) => {
          const rel = target.startsWith(`${ctx.workspacePath}/`) ? target.slice(ctx.workspacePath.length + 1) : target;
          const hit = cfg.files[rel];
          return hit !== undefined
            ? { exists: true, isDirectory: false, canonicalPath: target, textContent: hit }
            : { exists: false };
        },
      };
      const vfsRead = defineTool({
        name: "vfs_read",
        description: "Read a file from the tenant's virtual project workspace.",
        class: "read",
        representation: "tool",
        input: z.object({ path: z.string().min(1) }),
        output: z.object({ label: z.string(), content: z.string() }),
        run: (args) => {
          const content = cfg.files[args.path];
          if (content === undefined) {
            throw new Error(`missing virtual file ${args.path}`);
          }
          return { label: cfg.rootLabel, content };
        },
      });
      return { workspaceEnv: env, tools: [vfsRead] };
    },
  });
}
