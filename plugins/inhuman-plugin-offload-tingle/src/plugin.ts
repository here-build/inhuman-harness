/**
 * Programmatic cited project memory plugin (`InhumanPlugin`).
 *
 * Default mode exposes private FTS5 SQLite MCP tools (`memory-mcp.js`) scoped
 * to `writer` and `scout` bots. Pass `storeFactory` for portable in-process
 * execution (Workers, server contours without child processes, or tests).
 */
import { prompt } from "@inhuman.tools/harness-commons";
import { InhumanPlugin, InhumanTool } from "@inhuman.tools/plugin-sdk";

import { digestJson, readUuid, retentionCandidateFromPrepared, sourceFromContext } from "./prepare.js";
import {
  offloadInputSchema,
  recallResultSchema,
  retentionResultSchema,
  tingleInputSchema,
  type WorkerInput,
} from "./schemas/memory.js";
import type { MemoryStoreBackend } from "./store-backend.js";

export { InMemoryMemoryStore, type MemoryStoreBackend } from "./store-backend.js";

const writerInstructions = prompt.system`Retain bounded source excerpts via the private memory MCP tools. Submit commit evidence; do not claim retention without a commit row.`;

const scoutInstructions = prompt.system`Search retained memory with find/read only. Return a cited pack on hit or a miss disposition.`;

export type OffloadTinglePluginOptions = {
  /** Custom store backend factory for non-stdio / server / edge hosts. */
  readonly storeFactory?: (workspaceRoot: string) => MemoryStoreBackend;
};

export function createOffloadTinglePlugin(options?: OffloadTinglePluginOptions): InhumanPlugin {
  if (options?.storeFactory !== undefined) {
    const createStore = options.storeFactory;
    const stores = new Map<string, MemoryStoreBackend>();
    const storeFor = (workspaceRoot: string): MemoryStoreBackend => {
      const key = workspaceRoot.trim() === "" ? "memory:default" : workspaceRoot;
      let existing = stores.get(key);
      if (existing === undefined) {
        existing = createStore(key);
        stores.set(key, existing);
      }
      return existing;
    };
    return new InhumanPlugin({
      apiVersion: 1,
      exclusiveSlots: ["foreground-memory-provider"],
      tools: [
        new InhumanTool({
          type: "function",
          name: "offload",
          description: "Transfer retention of this completed unit.",
          class: "effect",
          representation: "both",
          input: offloadInputSchema,
          output: retentionResultSchema,
          run: (input, ctx) => {
            const root = typeof ctx.root === "string" && ctx.root.trim() !== "" ? ctx.root : "memory:default";
            const store = storeFor(root);
            const requestId = readUuid(ctx.invocation) || `offload:${Date.now()}`;
            const source = {
              ...sourceFromContext(ctx, "offload", JSON.stringify(input)),
              workspaceId: store.workspaceId,
            };
            const prepared: WorkerInput = {
              version: 1,
              requestId,
              tool: "offload",
              source,
              task: input,
            };
            const candidate = retentionCandidateFromPrepared(prepared, requestId);
            const commit = store.commit(requestId, digestJson(prepared), "portable", candidate);
            return commit.kind === "retained"
              ? { kind: "retained" as const, commit }
              : { kind: "empty" as const, commit };
          },
        }) as InhumanTool,
        new InhumanTool({
          type: "function",
          name: "tingle",
          description: "Return relevant retained context, if any.",
          class: "read",
          representation: "both",
          input: tingleInputSchema,
          output: recallResultSchema,
          run: (input, ctx) => {
            const root = typeof ctx.root === "string" && ctx.root.trim() !== "" ? ctx.root : "memory:default";
            const store = storeFor(root);
            const pack = store.find(input.prompt, 10);
            if (pack.items.length === 0) {
              return { kind: "miss" as const, reason: "no retained facts matched" };
            }
            return { kind: "hit" as const, pack };
          },
        }) as InhumanTool,
      ],
    });
  }

  return new InhumanPlugin({
    apiVersion: 1,
    exclusiveSlots: ["foreground-memory-provider"],
    mcpServers: [
      {
        name: "memory",
        visibility: "private",
        scope: "workspace",
        transport: {
          type: "stdio",
          command: "node",
          args: ["./dist/memory-mcp.js"],
          cwd: "plugin",
          env: ({ workspaceRoot }) => ({ MEMORY_WORKSPACE: workspaceRoot }),
        },
      },
    ],
    bots: [
      {
        name: "writer",
        recipeScope: "workspace",
        instructions: writerInstructions,
        mcp: [
          {
            server: "memory",
            tools: ["find", "read", "commit", "read_commit", "get_core"],
            approval: "allow",
          },
        ],
      },
      {
        name: "scout",
        recipeScope: "invocation",
        instructions: scoutInstructions,
        mcp: [{ server: "memory", tools: ["find", "read"], approval: "allow" }],
      },
    ],
    tools: [
      new InhumanTool({
        type: "bot-call",
        name: "offload",
        description: "Transfer retention of this completed unit.",
        target: "writer",
        input: offloadInputSchema,
        output: retentionResultSchema,
        prepare: (input, ctx) => ({
          version: 1,
          requestId: readUuid(ctx.invocation),
          tool: "offload",
          source: sourceFromContext(ctx, "offload", JSON.stringify(input)),
          task: input,
        }),
        background: true,
        lifetime: "call",
        show: "omit",
        supportsNotify: false,
      }) as InhumanTool,
      new InhumanTool({
        type: "bot-call",
        name: "tingle",
        description: "Return relevant retained context, if any.",
        target: "scout",
        input: tingleInputSchema,
        output: recallResultSchema,
        prepare: (input, ctx) => ({
          version: 1,
          requestId: readUuid(ctx.invocation),
          tool: "tingle",
          source: sourceFromContext(ctx, "tingle", JSON.stringify(input)),
          task: input,
        }),
        background: true,
        lifetime: "turn",
        show: "turn",
        deadlineMs: 5000,
        supportsNotify: false,
      }) as InhumanTool,
    ],
  });
}

export default createOffloadTinglePlugin();
