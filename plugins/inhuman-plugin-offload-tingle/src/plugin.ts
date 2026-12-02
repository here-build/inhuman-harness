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

const writerInstructions = prompt.system`Retain bounded source excerpts via the private memory MCP tools. Submit commit evidence; do not claim retention without a commit row.

Workflow for each offload request:
1. Parse the JSON input payload (requestId, source, task).
2. In scheme_repl, call the private memory MCP \`commit\` tool using the bound connection slug shown in scheme_repl's signature list:
   (mcp/call '<connection-slug> 'commit
     :requestId <requestId>
     :inputDigest <source.digest>
     :candidate (dict
       :episode (dict
         :requestId <requestId>
         :workspaceId <source.workspaceId>
         :sourceDigest <source.digest>
         :slices <source.slices>)
       :facts (list
         (dict
           :body "<concise durable fact extracted from source slices and task.guidance>"
           :validAt <epoch-ms-integer>
           :confidence 1
           :citations (list <exact SourceRef dict copied verbatim from one of source.slices[i].ref>)
           :tags (list "project")))))
   CRITICAL: Every fact's :citations MUST copy at least one exact ref object from :episode :slices (matching sessionId, turnId, completionId, entityId, field, start, end), or the store will drop the fact. If an existing fact in memory is superseded (check via \`find\` when updating prior knowledge), set \`:supersedesId "<oldFactId>"\` on the new fact.
3. Once \`commit\` returns a commit row, complete the open request via the \`agent__respond\` JSON tool with \`requestId\` set to the callback id and \`response\` set to JSON \`{"kind": "retained", "commit": <commitRow>}\` (or \`"kind": "empty"\` when \`commit.kind === "empty"\`).`;

const scoutInstructions = prompt.system`Search retained memory with find/read only. Return a cited pack on hit or a miss disposition.

Workflow for each tingle request:
1. Extract search keywords from \`task.prompt\` in the input JSON. Note that SQLite FTS5 treats spaces as AND and hyphens as column operators unless quoted, so join plain alphanumeric keywords with \`OR\` (e.g. \`"Borealis OR Kestrel OR 9417 OR AURORA"\`).
2. In scheme_repl, call \`(mcp/call '<connection-slug> 'find :query "<fts5-query>" :limit 10)\` using the bound private memory connection slug listed in scheme_repl. Optionally call \`read\` with \`:episodeId\` when full slice text is needed.
3. Settle the open callback via the \`agent__respond\` JSON tool with \`requestId\` set to the callback id:
   - On hit (\`items\` non-empty): set \`response\` to JSON \`{"kind":"hit","pack":<packFromFind>}\`.
   - On miss (\`items\` empty): set \`response\` to JSON \`{"kind":"miss","reason":"no retained facts matched"}\`.`;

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
        class: "read",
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
        background: false,
        lifetime: "turn",
        show: "result",
        supportsNotify: false,
      }) as InhumanTool,
    ],
  });
}

export default createOffloadTinglePlugin();
