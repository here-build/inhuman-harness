#!/usr/bin/env node
/**
 * Private workspace memory MCP stdio server backed by `PostgresUniversalStore`
 * over embedded PGlite (`@inhuman.tools/scope-plane-postgres/pglite`).
 */
import { openPgliteDriver } from "@inhuman.tools/scope-plane-postgres/pglite";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import type { CoreRow } from "./schemas/memory.js";
import { PostgresUniversalStore } from "./storage/postgres-store.js";
import {
  dispatchUniversalMemoryTool,
  UNIVERSAL_MEMORY_MCP_TOOLS,
  type EmbedDocumentsFn,
  type EmbedQueryFn,
} from "./universal-mcp-dispatcher.js";
import { assertWorkspaceDirectory, memoryDataDir, workspaceId } from "./workspace.js";

function workspaceFromEnv(): string {
  const raw = process.env.MEMORY_WORKSPACE?.trim() ?? "";
  if (raw === "") throw new Error("MEMORY_WORKSPACE is required");
  assertWorkspaceDirectory(raw);
  return raw;
}

function jsonText(value: unknown): { content: [{ type: "text"; text: string }] } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function normalizeVector(raw: readonly number[]): number[] {
  let sq = 0;
  for (const v of raw) sq += v * v;
  if (sq <= 0) return [...raw];
  const inv = 1 / Math.sqrt(sq);
  return raw.map((v) => v * inv);
}

async function fetchHttpEmbeddings(
  baseUrl: string,
  modelId: string,
  apiKey: string | undefined,
  inputs: readonly string[],
): Promise<number[][] | null> {
  const cleanUrl = baseUrl.trim().replace(/\/+$/, "");
  if (cleanUrl === "" || modelId.trim() === "" || inputs.length === 0) return null;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (apiKey !== undefined && apiKey.trim() !== "") {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  const res = await fetch(`${cleanUrl}/embeddings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: modelId.trim(), input: inputs }),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as {
    data?: Array<{ index?: number; embedding?: number[] }>;
    vectors?: number[][];
  };
  if (Array.isArray(body.data)) {
    return [...body.data]
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((row) => normalizeVector(row.embedding ?? []));
  }
  if (Array.isArray(body.vectors)) {
    return body.vectors.map((vec) => normalizeVector(vec));
  }
  return null;
}

function envEmbedders(): { embedQuery?: EmbedQueryFn; embedDocuments?: EmbedDocumentsFn } {
  const baseUrl = process.env.MEMORY_EMBED_URL?.trim() ?? "";
  const modelId = process.env.MEMORY_EMBED_MODEL?.trim() ?? "";
  const apiKey = process.env.MEMORY_EMBED_KEY?.trim() || undefined;
  if (baseUrl === "" || modelId === "") return {};
  return {
    embedQuery: async (query) => {
      const vecs = await fetchHttpEmbeddings(baseUrl, modelId, apiKey, [query]);
      const first = vecs?.[0];
      return first && first.length > 0 ? { vector: first, modelId } : null;
    },
    embedDocuments: async (texts) => {
      const vecs = await fetchHttpEmbeddings(baseUrl, modelId, apiKey, texts);
      return vecs && vecs.length === texts.length ? { vectors: vecs, modelId } : null;
    },
  };
}

export async function startMemoryMcpServer(workspacePath = workspaceFromEnv()): Promise<PostgresUniversalStore> {
  assertWorkspaceDirectory(workspacePath);
  const wsId = workspaceId(workspacePath);
  const dataDir = memoryDataDir(workspacePath);
  const driver = openPgliteDriver(dataDir);
  const store = new PostgresUniversalStore(driver, {
    workspaceId: wsId,
    closeExecutorOnClose: true,
  });
  await store.bootstrap();

  const coreMap = new Map<string, CoreRow>();
  const { embedQuery, embedDocuments } = envEmbedders();

  const server = new Server({ name: "offload-tingle-memory", version: "0.3.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...UNIVERSAL_MEMORY_MCP_TOOLS],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    try {
      const output = await dispatchUniversalMemoryTool(store, name, args, {
        workspacePath,
        defaultContributionRevision: process.env.MEMORY_CONTRIBUTION_REVISION?.trim() || "universal",
        embedQuery,
        embedDocuments,
        coreMap,
      });
      return jsonText(output);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
    }
  });

  process.stdin.on("end", () => {
    void store.close().finally(() => process.exit(0));
  });
  await server.connect(new StdioServerTransport());
  return store;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startMemoryMcpServer().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
