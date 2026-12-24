/**
 * Contour-agnostic MCP tool dispatcher over `UniversalMemoryStore`.
 *
 * Shared by:
 * 1. `memory-mcp.ts` (`"local"` stdio child process backed by `PostgresUniversalStore` over PGlite).
 * 2. In-process `"server"` contour execution (`PostgresUniversalStore` / `InMemoryUniversalStore`)
 *    where spawning `stdio` child processes is forbidden.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { refKey } from "./extraction.js";
import {
  citedPackSchema,
  commitInputSchema,
  coreRowSchema,
  findInputSchema,
  getCoreInputSchema,
  memoryCommitRowSchema,
  readCommitInputSchema,
  readInputSchema,
  type CitedPack,
  type CoreRow,
} from "./schemas/memory.js";
import { createGitFreshnessProbe, probeGitHeadAndBlob } from "./storage/freshness.js";
import {
  memoryNoteRowSchema,
  normalizeAnchorPath,
  universalEpisodeRowSchema,
  type CodeAnchor,
  type CreateNoteInput,
  type UniversalMemoryStore,
} from "./storage/types.js";

export type EmbedQueryFn = (
  query: string,
) => Promise<{ readonly vector: readonly number[]; readonly modelId: string } | null>;

export type EmbedDocumentsFn = (
  texts: readonly string[],
) => Promise<{ readonly vectors: ReadonlyArray<readonly number[]>; readonly modelId: string } | null>;

export interface UniversalDispatcherOptions {
  readonly workspacePath?: string;
  readonly defaultContributionRevision?: string;
  readonly embedQuery?: EmbedQueryFn;
  readonly embedDocuments?: EmbedDocumentsFn;
  readonly coreMap?: Map<string, CoreRow>;
}

export const UNIVERSAL_MEMORY_MCP_TOOLS = [
  {
    name: "toc",
    description: "Read the compact table of contents of active canonical memory notes.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number" },
      },
    },
  },
  {
    name: "find",
    description:
      "Hybrid search (exact identifiers + subwords + optional vector RRF + 1-hop graph + anchor freshness) over retained memory notes.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        kinds: {
          type: "array",
          items: { type: "string", enum: ["correction", "dead_end", "decision", "fact", "hypothesis"] },
        },
        paths: { type: "array", items: { type: "string" } },
        limit: { type: "number" },
        tokenCeiling: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "read",
    description:
      "Polymorphic read: pass episodeId for raw episode slices, noteId for a full canonical note, toc=true for the table of contents, or verifyAnchorPath (+ optional verifySymbol) to check live workspace lines.",
    inputSchema: {
      type: "object",
      properties: {
        episodeId: { type: "string" },
        noteId: { type: "string" },
        toc: { type: "boolean" },
        limit: { type: "number" },
        verifyAnchorPath: { type: "string" },
        verifySymbol: { type: "string" },
      },
    },
  },
  {
    name: "read_note",
    description: "Read a full canonical memory note by noteId.",
    inputSchema: {
      type: "object",
      properties: { noteId: { type: "string" } },
      required: ["noteId"],
    },
  },
  {
    name: "read_episode",
    description: "Read an immutable episodic source excerpt record by episodeId.",
    inputSchema: {
      type: "object",
      properties: { episodeId: { type: "string" } },
      required: ["episodeId"],
    },
  },
  {
    name: "commit",
    description: "Commit episodic source excerpts and structured canonical memory notes/updates.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        inputDigest: { type: "string" },
        contributionRevision: { type: "string" },
        candidate: { type: "object" },
      },
      required: ["requestId", "inputDigest", "candidate"],
    },
  },
  {
    name: "read_commit",
    description: "Read commit evidence for a request id.",
    inputSchema: {
      type: "object",
      properties: { requestId: { type: "string" } },
      required: ["requestId"],
    },
  },
  {
    name: "get_core",
    description: "Read session core at current revision.",
    inputSchema: {
      type: "object",
      properties: { scopeSessionId: { type: "string" } },
      required: ["scopeSessionId"],
    },
  },
] as const;

function deriveSummary(body: string): string {
  const firstLine = body.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine.length <= 140) return firstLine || "Memory note";
  return `${firstLine.slice(0, 137)}...`;
}

function enrichAnchorsFromWorkspace(workspacePath: string | undefined, anchors: readonly CodeAnchor[]): CodeAnchor[] {
  if (workspacePath === undefined || workspacePath.trim() === "" || !existsSync(workspacePath)) {
    return [...anchors];
  }
  const missingPaths = anchors.filter((a) => !a.blobSha || !a.commit).map((a) => a.path);
  if (missingPaths.length === 0) return [...anchors];
  const probed = probeGitHeadAndBlob(workspacePath, missingPaths);
  return anchors.map((anchor) => {
    const key = normalizeAnchorPath(anchor.path);
    return {
      path: anchor.path,
      symbol: anchor.symbol ?? null,
      commit: anchor.commit ?? probed.headCommit,
      blobSha: anchor.blobSha ?? probed.blobs[key] ?? null,
    };
  });
}

function verifyWorkspaceAnchor(
  workspacePath: string | undefined,
  relPath: string,
  symbol?: string,
): {
  readonly exists: boolean;
  readonly freshness: "verified" | "missing_anchor" | "unverified";
  readonly headCommit: string | null;
  readonly blobSha: string | null;
  readonly snippet: string;
} {
  if (workspacePath === undefined || workspacePath.trim() === "" || !existsSync(workspacePath)) {
    return { exists: false, freshness: "unverified", headCommit: null, blobSha: null, snippet: "" };
  }
  const rootReal = realpathSync(workspacePath);
  const candidate = resolve(rootReal, relPath);
  const rel = relative(rootReal, candidate);
  if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(candidate)) {
    return { exists: false, freshness: "missing_anchor", headCommit: null, blobSha: null, snippet: "" };
  }
  const realCandidate = realpathSync(candidate);
  const realRel = relative(rootReal, realCandidate);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    return { exists: false, freshness: "missing_anchor", headCommit: null, blobSha: null, snippet: "" };
  }
  const probed = probeGitHeadAndBlob(rootReal, [relPath]);
  const blobSha = probed.blobs[normalizeAnchorPath(relPath)] ?? null;
  // Safe sandboxed read within rootReal verified via realpathSync + relative check above.
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const content = readFileSync(realCandidate, "utf8");
  const lines = content.split(/\r?\n/);
  let snippet = lines.slice(0, 40).join("\n");
  if (symbol !== undefined && symbol.trim() !== "") {
    const idx = lines.findIndex((line) => line.includes(symbol.trim()));
    if (idx === -1) {
      return {
        exists: true,
        freshness: "missing_anchor",
        headCommit: probed.headCommit,
        blobSha,
        snippet: lines.slice(0, 30).join("\n"),
      };
    }
    const start = Math.max(0, idx - 5);
    const end = Math.min(lines.length, idx + 20);
    snippet = lines.slice(start, end).join("\n");
  }
  return {
    exists: true,
    freshness: "verified",
    headCommit: probed.headCommit,
    blobSha,
    snippet: snippet.slice(0, 2400),
  };
}

export async function runUniversalFindAsPack(
  store: UniversalMemoryStore,
  rawArgs: unknown,
  options: UniversalDispatcherOptions = {},
): Promise<CitedPack> {
  const input = findInputSchema.parse(rawArgs ?? {});
  let queryVector: readonly number[] | null = null;
  let modelId: string | null = null;
  if (options.embedQuery !== undefined && input.query.trim() !== "") {
    try {
      const embedded = await options.embedQuery(input.query);
      if (embedded !== null && embedded.vector.length > 0) {
        queryVector = embedded.vector;
        modelId = embedded.modelId;
      }
    } catch {
      /* fallback cleanly to exact + subword lexical FTS */
    }
  }
  const freshnessProbe =
    options.workspacePath !== undefined && options.workspacePath.trim() !== "" && existsSync(options.workspacePath)
      ? createGitFreshnessProbe(options.workspacePath)
      : undefined;

  const searchPack = await store.find({
    query: input.query,
    queryVector,
    modelId,
    kinds: input.kinds,
    paths: input.paths,
    limit: input.limit,
    tokenCeiling: input.tokenCeiling,
    freshnessProbe,
  });

  return citedPackSchema.parse({
    snapshotRevision: searchPack.snapshotRevision,
    tokenCount: searchPack.tokenCount,
    items: searchPack.items.map((card) => ({
      factId: card.noteId,
      noteId: card.noteId,
      slug: card.slug,
      kind: card.kind,
      priority: card.priority,
      summary: card.summary,
      episodeId: card.episodeId ?? "",
      snippet: card.snippet,
      score: card.score,
      revision: card.revision,
      validAt: card.validAt,
      invalidAt: card.invalidAt,
      anchors: card.anchors,
      freshness: card.freshness,
      driftedPaths: card.driftedPaths,
      citations: card.citations,
    })),
  });
}

export async function dispatchUniversalMemoryTool(
  store: UniversalMemoryStore,
  toolName: string,
  rawArgs: Record<string, unknown>,
  options: UniversalDispatcherOptions = {},
): Promise<unknown> {
  switch (toolName) {
    case "toc": {
      const limit =
        typeof rawArgs.limit === "number" && rawArgs.limit > 0 ? Math.min(200, Math.trunc(rawArgs.limit)) : undefined;
      return await store.toc({ ...(limit === undefined ? {} : { limit }) });
    }
    case "find": {
      return await runUniversalFindAsPack(store, rawArgs, options);
    }
    case "read": {
      const input = readInputSchema.parse(rawArgs);
      if (input.toc === true) {
        return await store.toc({ ...(input.limit === undefined ? {} : { limit: input.limit }) });
      }
      if (input.verifyAnchorPath !== undefined && input.verifyAnchorPath.trim() !== "") {
        return verifyWorkspaceAnchor(options.workspacePath, input.verifyAnchorPath.trim(), input.verifySymbol);
      }
      if (input.noteId !== undefined && input.noteId.trim() !== "") {
        const note = await store.readNote(input.noteId.trim());
        return note == null ? null : memoryNoteRowSchema.parse(note);
      }
      if (input.episodeId !== undefined && input.episodeId.trim() !== "") {
        const ep = await store.readEpisode(input.episodeId.trim());
        return ep == null ? null : universalEpisodeRowSchema.parse(ep);
      }
      throw new Error("read requires episodeId, noteId, toc=true, or verifyAnchorPath");
    }
    case "read_note": {
      const noteId = typeof rawArgs.noteId === "string" ? rawArgs.noteId.trim() : "";
      if (noteId === "") throw new Error("noteId is required");
      const note = await store.readNote(noteId);
      return note == null ? null : memoryNoteRowSchema.parse(note);
    }
    case "read_episode": {
      const episodeId = typeof rawArgs.episodeId === "string" ? rawArgs.episodeId.trim() : "";
      if (episodeId === "") throw new Error("episodeId is required");
      const ep = await store.readEpisode(episodeId);
      return ep == null ? null : universalEpisodeRowSchema.parse(ep);
    }
    case "commit": {
      const input = commitInputSchema.parse(rawArgs);
      const revision = input.contributionRevision?.trim() || options.defaultContributionRevision?.trim() || "universal";

      // Session core compatibility
      let nextCoreRevision: number | null = null;
      if (input.candidate.core != null && options.coreMap !== undefined) {
        const current = options.coreMap.get(input.candidate.core.next.scopeSessionId);
        const actualRev = current?.revision ?? 0;
        if (actualRev !== input.candidate.core.expectedRevision) {
          throw new Error(`stale core revision: expected ${input.candidate.core.expectedRevision}, got ${actualRev}`);
        }
        nextCoreRevision = actualRev + 1;
        options.coreMap.set(input.candidate.core.next.scopeSessionId, {
          scopeSessionId: input.candidate.core.next.scopeSessionId,
          revision: nextCoreRevision,
          body: input.candidate.core.next.body,
          sourceRequestId: input.candidate.core.next.sourceRequestId,
          citations: input.candidate.core.next.citations,
        });
      }

      const sliceRefSet = new Set((input.candidate.episode?.slices ?? []).map((slice) => refKey(slice.ref)));

      const notes: CreateNoteInput[] = [];
      for (const note of input.candidate.notes ?? []) {
        if (
          sliceRefSet.size > 0 &&
          note.citations.length > 0 &&
          !note.citations.every((ref) => sliceRefSet.has(refKey(ref)))
        ) {
          continue;
        }
        notes.push({
          id: note.id,
          slug: note.slug,
          kind: note.kind,
          priority: note.priority,
          summary: note.summary,
          body: note.body,
          anchors: enrichAnchorsFromWorkspace(options.workspacePath, note.anchors),
          citations: note.citations,
          links: note.links,
          tags: note.tags,
          confidence: note.confidence,
          validAt: note.validAt,
          invalidAt: note.invalidAt,
          supersedesId: note.supersedesId,
        });
      }

      // Legacy `facts` candidate items map cleanly into canonical `fact` notes while preserving citation drop rules.
      for (const fact of input.candidate.facts) {
        if (fact.body.trim() === "" || fact.citations.length === 0) continue;
        if (sliceRefSet.size > 0 && !fact.citations.every((ref) => sliceRefSet.has(refKey(ref)))) {
          continue;
        }
        notes.push({
          kind: "fact",
          priority: "medium",
          summary: deriveSummary(fact.body),
          body: fact.body.trim(),
          citations: fact.citations,
          tags: fact.tags,
          confidence: fact.confidence,
          validAt: fact.validAt,
          invalidAt: fact.invalidAt,
          supersedesId: fact.supersedesId,
        });
      }

      const updates = (input.candidate.updates ?? []).map((upd) => ({
        ...upd,
        ...(upd.anchors === undefined
          ? {}
          : { anchors: enrichAnchorsFromWorkspace(options.workspacePath, upd.anchors) }),
      }));

      const committed = await store.commit({
        requestId: input.requestId,
        inputDigest: input.inputDigest,
        contributionRevision: revision,
        episode:
          input.candidate.episode == null
            ? null
            : {
                id: input.candidate.episode.id,
                requestId: input.candidate.episode.requestId,
                workspaceId: input.candidate.episode.workspaceId,
                callerSessionId: input.candidate.episode.callerSessionId ?? null,
                originTurnId: input.candidate.episode.originTurnId ?? null,
                headCommit: input.candidate.episode.headCommit ?? null,
                sourceDigest: input.candidate.episode.sourceDigest,
                slices: input.candidate.episode.slices,
              },
        notes,
        updates,
        emptyReason: input.candidate.emptyReason,
      });

      if (committed.kind === "retained" && committed.factIds.length > 0 && options.embedDocuments !== undefined) {
        try {
          const loadedNotes = (await Promise.all(committed.factIds.map((id) => store.readNote(id)))).filter(
            (n): n is NonNullable<typeof n> => n !== null,
          );
          if (loadedNotes.length > 0) {
            const texts = loadedNotes.map((n) => `${n.summary}\n${n.body}`);
            const embedded = await options.embedDocuments(texts);
            if (embedded !== null && embedded.vectors.length === loadedNotes.length) {
              await store.upsertEmbeddings(
                loadedNotes.map((n, idx) => ({
                  noteId: n.id,
                  modelId: embedded.modelId,
                  vector: embedded.vectors[idx]!,
                })),
              );
            }
          }
        } catch {
          /* non-fatal: FTS5/GIN remains authoritative; pending embeddings can be backfilled */
        }
      }

      const finalRow =
        nextCoreRevision === null
          ? committed
          : { ...committed, coreRevision: nextCoreRevision, kind: "retained" as const };
      return memoryCommitRowSchema.parse(finalRow);
    }
    case "read_commit": {
      const input = readCommitInputSchema.parse(rawArgs);
      const row = await store.readCommit(input.requestId);
      return row == null ? null : memoryCommitRowSchema.parse(row);
    }
    case "get_core": {
      const input = getCoreInputSchema.parse(rawArgs);
      const row = options.coreMap?.get(input.scopeSessionId) ?? null;
      return row == null ? null : coreRowSchema.parse(row);
    }
    default:
      throw new Error(`unknown tool ${toolName}`);
  }
}
