/**
 * Programmatic cited project memory plugin (`InhumanPlugin`).
 *
 * Default mode exposes host-sealed `harness/plugin-storage` (`storage/memory/*`) symbols
 * inside `scheme_repl` for `writer` and `scout` bots without stdio child processes or runtime DDL.
 * Pass `universalStoreFactory` or `storeFactory` for direct portable in-process execution.
 */
import { harnessPluginStorageCapability } from "@inhuman.tools/env-capability-harness-plugin-storage";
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
import type { UniversalMemoryStore } from "./storage/types.js";
import type { MemoryStoreBackend } from "./store-backend.js";
import { dispatchUniversalMemoryTool, runUniversalFindAsPack } from "./universal-mcp-dispatcher.js";

export { InMemoryMemoryStore, type MemoryStoreBackend } from "./store-backend.js";
export type { CitedPack, CoreRow, EpisodeRow, MemoryCommitRow } from "./schemas/memory.js";
export * from "./storage/index.js";
export * from "./universal-mcp-dispatcher.js";
export {
  assertWorkspaceDirectory,
  canonicalWorkspacePath,
  clearWorkspaceIdentityCache,
  memoryDataDir,
  memoryDbPath,
  resolveGitCommonDir,
  resolveMemoryDataDir,
  workspaceId,
} from "./workspace.js";

const writerInstructions = prompt.system`Retain bounded source excerpts via the \`storage/memory/*\` capability in \`scheme_repl\`. Submit commit evidence; do not claim retention without a commit row.

You are the project's canonical memory note gardener. Maintain a concise, non-contradictory, cited note graph:
1. Parse the JSON input payload (requestId, source, task).
2. Inspect existing memory before writing: in \`scheme_repl\`, call \`(storage/memory/toc)\` and \`(storage/memory/find :query "<keywords>")\` (and \`(storage/memory/read :noteId "<id>")\` when refining an existing note).
3. If the slices contain only ephemeral chatter or routine logs with no durable project knowledge, commit an empty disposition via \`(storage/memory/commit :requestId "<id>" :inputDigest "<digest>" :notes (list) :emptyReason "<reason>")\`.
4. Otherwise, call \`(storage/memory/commit :requestId "<id>" :inputDigest "<digest>" :episode <episodeDict> :notes <notesList>)\` (or \`:updates\` with \`:expectedRevision\` CAS):
   - Classify each note's \`:kind\`: \`"correction"\` (user corrected a mistake), \`"dead_end"\` (failed approach not to repeat), \`"decision"\` (architectural/workflow choice), \`"fact"\` (verified repo/system invariant), or \`"hypothesis"\` (unverified suspicion, confidence capped < 0.8).
   - Provide a 1-line \`:summary\`, self-contained \`:body\`, \`:priority\` (\`"high" | "medium" | "low"\`), optional \`:anchors\` (\`(list (dict :path "src/..." :symbol "fnName"))\`), and \`:citations\` copying at least one exact \`SourceRef\` dict verbatim from \`source.slices[i].ref\`.
   - When contradicting an existing note, set \`:supersedesId "<oldNoteId>"\` instead of leaving duplicate contradictory notes active.
5. Once \`storage/memory/commit\` returns a commit row, serialize \`(json/stringify (dict :kind "retained" :commit commitRow))\` (or \`"empty"\` when \`commit.kind === "empty"\`) and complete the open request via the \`agent__respond\` JSON tool with \`requestId\` set to the callback id.`;

const scoutInstructions = prompt.system`Search retained memory with \`storage/memory/find\` and \`storage/memory/read\` only. Return a cited pack on hit or a miss disposition.

You are the project's verified recall scout:
1. Extract crisp domain identifiers, error codes, and keywords from \`task.prompt\` in the input JSON.
2. In \`scheme_repl\`, call \`(storage/memory/find :query "<keywords>" :limit 10)\`. You may also call \`(storage/memory/read :toc #t)\` for the table of contents, \`(storage/memory/read :noteId "<id>")\` for a full note, or \`(storage/memory/read :episodeId "<id>")\` for raw episode slices.
3. Check \`freshness\` on returned items: if an item reports \`"drifted"\` or \`"missing_anchor"\` on \`anchors\`, verify against live workspace files via \`(storage/memory/read :verifyAnchorPath "<path>" :verifySymbol "<symbol>")\` and omit claims contradicted by current code.
4. Settle the open callback via the \`agent__respond\` JSON tool with \`requestId\` set to the callback id:
   - On verified hit (\`items\` non-empty): pass \`(json/stringify (dict :kind "hit" :pack pack))\` as \`response\`.
   - On miss (\`items\` empty or all candidates invalidated): set \`response\` to JSON \`{"kind":"miss","reason":"no retained facts matched"}\`.`;

const OFFLOAD_DESCRIPTION =
  "Save durable workspace memory (verified decisions, user corrections, dead ends, and repository facts) from a completed unit of work for future sessions. Unlike context_need (which only guides in-session compaction), offload persists across sessions.";

const TINGLE_DESCRIPTION =
  "Declare a memory tingle — a non-guaranteed hunch that persistent cross-session memory may hold relevant prior decisions, corrections, dead ends, or repo facts. A delegated memory scout receives your recent conversation slices and reasons autonomously (verifying live workspace anchors); recall may arrive later or not at all, so fire tingle alongside your regular tool calls without stalling your work on a guaranteed hit.";

export type OffloadTinglePluginOptions = {
  /** Custom universal async store factory (`PostgresUniversalStore` / `InMemoryUniversalStore`). */
  readonly universalStoreFactory?: (workspaceRoot: string) => UniversalMemoryStore | Promise<UniversalMemoryStore>;
  /** Legacy synchronous store backend factory for backward-compatible tests. */
  readonly storeFactory?: (workspaceRoot: string) => MemoryStoreBackend;
};

export function createOffloadTinglePlugin(options?: OffloadTinglePluginOptions): InhumanPlugin {
  if (options?.universalStoreFactory !== undefined) {
    const createStore = options.universalStoreFactory;
    const stores = new Map<string, Promise<UniversalMemoryStore>>();
    const storeFor = (workspaceRoot: string): Promise<UniversalMemoryStore> => {
      const key = workspaceRoot.trim() === "" ? "memory:default" : workspaceRoot;
      let existing = stores.get(key);
      if (existing === undefined) {
        existing = Promise.resolve(createStore(key)).then(async (store) => {
          await store.bootstrap();
          return store;
        });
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
          description: OFFLOAD_DESCRIPTION,
          class: "effect",
          representation: "both",
          input: offloadInputSchema,
          output: retentionResultSchema,
          run: async (input, ctx) => {
            const root = typeof ctx.root === "string" && ctx.root.trim() !== "" ? ctx.root : "memory:default";
            const store = await storeFor(root);
            const requestId = readUuid(ctx.invocation) || `offload:${Date.now()}`;
            const source = {
              ...sourceFromContext(ctx, "offload", JSON.stringify(input)),
              workspaceId: store.scope.workspaceId,
            };
            const prepared: WorkerInput = {
              version: 1,
              requestId,
              tool: "offload",
              source,
              task: input,
            };
            const candidate = retentionCandidateFromPrepared(prepared, requestId);
            const commit = (await dispatchUniversalMemoryTool(
              store,
              "commit",
              {
                requestId,
                inputDigest: digestJson(prepared),
                contributionRevision: "portable-universal",
                candidate,
              },
              { workspacePath: root },
            )) as { kind: "retained" | "empty"; [key: string]: unknown };
            return commit.kind === "retained"
              ? ({ kind: "retained" as const, commit } as never)
              : ({ kind: "empty" as const, commit } as never);
          },
        }) as InhumanTool,
        new InhumanTool({
          type: "function",
          name: "tingle",
          description: TINGLE_DESCRIPTION,
          class: "read",
          representation: "both",
          input: tingleInputSchema,
          output: recallResultSchema,
          run: async (input, ctx) => {
            const root = typeof ctx.root === "string" && ctx.root.trim() !== "" ? ctx.root : "memory:default";
            const store = await storeFor(root);
            const pack = await runUniversalFindAsPack(
              store,
              { query: input.prompt, limit: 10 },
              { workspacePath: root },
            );
            if (pack.items.length === 0) {
              return { kind: "miss" as const, reason: "no retained facts matched" };
            }
            return { kind: "hit" as const, pack };
          },
        }) as InhumanTool,
      ],
    });
  }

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
          description: OFFLOAD_DESCRIPTION,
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
          description: TINGLE_DESCRIPTION,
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
    envCapabilities: [harnessPluginStorageCapability],
    bots: [
      {
        name: "writer",
        recipeScope: "workspace",
        instructions: writerInstructions,
      },
      {
        name: "scout",
        recipeScope: "invocation",
        instructions: scoutInstructions,
      },
    ],
    tools: [
      new InhumanTool({
        type: "bot-call",
        name: "offload",
        description: OFFLOAD_DESCRIPTION,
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
        description: TINGLE_DESCRIPTION,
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
