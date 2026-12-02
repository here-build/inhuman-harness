/**
 * Portable filesystem-free in-memory implementation of `UniversalMemoryStore`
 * with subword + exact BM25-like lexical scoring, cosine KNN, 1-hop link/anchor
 * graph expansion, and Reciprocal Rank Fusion.
 */
import { randomUUID } from "node:crypto";

import { citationsSupported, retainedRefKeys } from "../extraction.js";
import { cosineSimilarity, reciprocalRankFusion } from "./rrf.js";
import {
  buildNoteIdentifiersRaw,
  buildNoteSubwordsText,
  extractExactCodeTokens,
  extractSubwordTerms,
} from "./tokenize.js";
import {
  anchorMatchesPaths,
  buildCardSnippet,
  CitationIntegrityError,
  CommitDigestConflictError,
  compareTocOrder,
  DEFAULT_FIND_LIMIT,
  DEFAULT_SEARCH_TOKEN_CEILING,
  DEFAULT_TOC_LIMIT,
  estimateCardTokens,
  normalizeAnchorPath,
  normalizeCodeAnchor,
  normalizeNoteConfidence,
  normalizeSlug,
  PRIORITY_RANK,
  resolvePartitionScope,
  StaleNoteRevisionError,
  type AnchorFreshnessProbe,
  type FreshnessStatus,
  type MemoryNoteRow,
  type MemoryPartitionScope,
  type MemorySearchCard,
  type MemorySearchPack,
  type MemoryStoreStatus,
  type MemoryTocEntry,
  type MemoryTocResult,
  type NoteEmbeddingRow,
  type PartialPartitionScope,
  type UniversalCommitInput,
  type UniversalEpisodeRow,
  type UniversalFindInput,
  type UniversalMemoryStore,
  type UpsertEmbeddingEntry,
} from "./types.js";
import type { EpisodeRow, MemoryCommitRow } from "../schemas/memory.js";

interface StoredPartitionState {
  readonly episodes: Map<string, UniversalEpisodeRow>;
  readonly notes: Map<string, MemoryNoteRow>;
  readonly embeddings: Map<string, NoteEmbeddingRow>;
  readonly commits: Map<string, MemoryCommitRow>;
  snapshotRevision: number;
}

export class InMemoryUniversalBacking {
  readonly #partitions = new Map<string, StoredPartitionState>();

  partition(scope: MemoryPartitionScope): StoredPartitionState {
    const key = `${scope.tenantId}\0${scope.kernelId}\0${scope.workspaceId}`;
    let state = this.#partitions.get(key);
    if (state === undefined) {
      state = {
        episodes: new Map(),
        notes: new Map(),
        embeddings: new Map(),
        commits: new Map(),
        snapshotRevision: 0,
      };
      this.#partitions.set(key, state);
    }
    return state;
  }
}

export interface InMemoryUniversalStoreOptions extends PartialPartitionScope {
  readonly backing?: InMemoryUniversalBacking;
}

function cloneNote(note: MemoryNoteRow): MemoryNoteRow {
  return {
    ...note,
    anchors: note.anchors.map((a) => ({ ...a })),
    citations: note.citations.map((c) => ({ ...c })),
    links: note.links.map((l) => ({ ...l })),
    tags: [...note.tags],
  };
}

function scoreTermOverlap(docTokens: readonly string[], queryTokens: readonly string[]): number {
  if (docTokens.length === 0 || queryTokens.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const tok of docTokens) {
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
  }
  let score = 0;
  const k1 = 1.2;
  const b = 0.75;
  const avgLen = 40;
  const norm = 1 - b + (b * docTokens.length) / avgLen;
  for (const qt of queryTokens) {
    const tf = counts.get(qt) ?? 0;
    if (tf > 0) {
      score += ((tf * (k1 + 1)) / (tf + k1 * norm)) * (1 + Math.min(qt.length, 12) * 0.05);
    }
  }
  return score;
}

export class InMemoryUniversalStore implements UniversalMemoryStore {
  readonly scope: MemoryPartitionScope;
  readonly #backing: InMemoryUniversalBacking;

  constructor(optionsOrWorkspaceId: InMemoryUniversalStoreOptions | string = "memory:default") {
    if (typeof optionsOrWorkspaceId === "string") {
      this.scope = resolvePartitionScope({ workspaceId: optionsOrWorkspaceId });
      this.#backing = new InMemoryUniversalBacking();
    } else {
      this.scope = resolvePartitionScope(optionsOrWorkspaceId);
      this.#backing = optionsOrWorkspaceId.backing ?? new InMemoryUniversalBacking();
    }
  }

  get #state(): StoredPartitionState {
    return this.#backing.partition(this.scope);
  }

  #bumpRevision(now = Date.now()): number {
    const state = this.#state;
    state.snapshotRevision = Math.max(now, state.snapshotRevision + 1);
    return state.snapshotRevision;
  }

  async bootstrap(): Promise<void> {}

  async close(): Promise<void> {}

  #isCitationValid(note: MemoryNoteRow): boolean {
    if (note.episodeId == null) return true;
    const episode = this.#state.episodes.get(note.episodeId);
    if (episode === undefined) return false;
    const allowed = retainedRefKeys(episode.slices);
    return citationsSupported(note.citations, allowed);
  }

  async toc(opts?: { limit?: number }): Promise<MemoryTocResult> {
    const limit = Math.max(1, opts?.limit ?? DEFAULT_TOC_LIMIT);
    const state = this.#state;
    const active: MemoryTocEntry[] = [];
    for (const note of state.notes.values()) {
      if (note.invalidAt != null) continue;
      if (!this.#isCitationValid(note)) continue;
      active.push({
        id: note.id,
        slug: note.slug,
        kind: note.kind,
        priority: note.priority,
        summary: note.summary,
        revision: note.revision,
        validAt: note.validAt,
        anchorPaths: note.anchors.map((a) => a.path),
      });
    }
    active.sort(compareTocOrder);
    return {
      snapshotRevision: state.snapshotRevision,
      totalActive: active.length,
      entries: active.slice(0, limit),
    };
  }

  async find(input: UniversalFindInput): Promise<MemorySearchPack> {
    const state = this.#state;
    const limit = Math.max(1, input.limit ?? DEFAULT_FIND_LIMIT);
    const tokenCeiling = input.tokenCeiling ?? DEFAULT_SEARCH_TOKEN_CEILING;
    const kindFilter = input.kinds && input.kinds.length > 0 ? new Set(input.kinds) : null;
    const pathFilter = input.paths ?? [];

    const activeNotes: MemoryNoteRow[] = [];
    const activeById = new Map<string, MemoryNoteRow>();
    for (const note of state.notes.values()) {
      if (note.invalidAt != null) continue;
      if (!this.#isCitationValid(note)) continue;
      activeById.set(note.id, note);
      if (kindFilter !== null && !kindFilter.has(note.kind)) continue;
      if (pathFilter.length > 0 && !anchorMatchesPaths(note.anchors, pathFilter)) continue;
      activeNotes.push(note);
    }

    const rawQuery = input.query.trim();
    const hasVector =
      input.queryVector != null && input.queryVector.length > 0 && input.modelId != null && input.modelId.trim() !== "";

    if (rawQuery === "" && !hasVector) {
      if (kindFilter === null && pathFilter.length === 0) {
        return { snapshotRevision: state.snapshotRevision, items: [], tokenCount: 0 };
      }
      const filteredSorted = [...activeNotes].sort(compareTocOrder).slice(0, limit);
      return this.#packCards(
        filteredSorted.map((n, idx) => ({ note: n, score: 1 / (60 + idx + 1) })),
        [],
        limit,
        tokenCeiling,
        input.freshnessProbe,
      );
    }

    const exactQueryTokens = extractExactCodeTokens(rawQuery);
    const subwordQueryTokens = extractSubwordTerms(rawQuery);

    const exactScored: Array<{ id: string; score: number }> = [];
    const proseScored: Array<{ id: string; score: number }> = [];

    for (const note of activeNotes) {
      if (exactQueryTokens.length > 0) {
        const rawDoc = [
          note.slug,
          buildNoteIdentifiersRaw({ slug: note.slug, anchors: note.anchors, tags: note.tags }),
          note.summary,
          note.body,
        ].join(" ");
        const docExactTokens = extractExactCodeTokens(rawDoc);
        const s =
          scoreTermOverlap(extractExactCodeTokens(`${note.slug} ${buildNoteIdentifiersRaw(note)}`), exactQueryTokens) *
            2.5 +
          scoreTermOverlap(docExactTokens, exactQueryTokens);
        if (s > 0) exactScored.push({ id: note.id, score: s });
      }
      if (subwordQueryTokens.length > 0) {
        const subDoc = buildNoteSubwordsText(note)
          .split(" ")
          .filter((t) => t !== "");
        const summarySub = extractSubwordTerms(`${note.slug} ${note.summary}`);
        const s = scoreTermOverlap(summarySub, subwordQueryTokens) * 1.5 + scoreTermOverlap(subDoc, subwordQueryTokens);
        if (s > 0) proseScored.push({ id: note.id, score: s });
      }
    }

    exactScored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
    proseScored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));

    const vectorScored: Array<{ id: string; score: number }> = [];
    if (hasVector && input.queryVector != null && input.modelId != null) {
      const targetModel = input.modelId.trim();
      for (const note of activeNotes) {
        const emb = state.embeddings.get(note.id);
        if (emb === undefined || emb.modelId !== targetModel || emb.dimensions !== input.queryVector.length) continue;
        const sim = cosineSimilarity(input.queryVector, emb.vector);
        if (sim > 0) {
          vectorScored.push({ id: note.id, score: sim });
        }
      }
      vectorScored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
    }

    const candidateCap = Math.max(limit * 4, 30);
    const exactRank = exactScored.slice(0, candidateCap).map((x) => x.id);
    const proseRank = proseScored.slice(0, candidateCap).map((x) => x.id);
    const vectorRank = vectorScored.slice(0, candidateCap).map((x) => x.id);

    const seedSet = new Set<string>([
      ...exactRank.slice(0, limit),
      ...proseRank.slice(0, limit),
      ...vectorRank.slice(0, limit),
    ]);

    const graphRank: string[] = [];
    if (seedSet.size > 0) {
      const neighborCounts = new Map<string, number>();
      const seedPaths = new Set<string>();
      for (const seedId of seedSet) {
        const seedNote = activeById.get(seedId);
        if (seedNote === undefined) continue;
        for (const link of seedNote.links) {
          const target = activeById.get(link.toNoteId);
          if (target !== undefined && !seedSet.has(target.id)) {
            neighborCounts.set(target.id, (neighborCounts.get(target.id) ?? 0) + 2);
          }
        }
        for (const anchor of seedNote.anchors) {
          seedPaths.add(normalizeAnchorPath(anchor.path));
        }
      }
      for (const note of activeNotes) {
        if (seedSet.has(note.id)) continue;
        for (const link of note.links) {
          if (seedSet.has(link.toNoteId)) {
            neighborCounts.set(note.id, (neighborCounts.get(note.id) ?? 0) + 2);
          }
        }
        if (seedPaths.size > 0) {
          for (const anchor of note.anchors) {
            if (seedPaths.has(normalizeAnchorPath(anchor.path))) {
              neighborCounts.set(note.id, (neighborCounts.get(note.id) ?? 0) + 1);
            }
          }
        }
      }
      const allowedCandidateIds = new Set(activeNotes.map((n) => n.id));
      const sortedNeighbors = [...neighborCounts.entries()]
        .filter(([id]) => allowedCandidateIds.has(id))
        .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])));
      for (const [id] of sortedNeighbors.slice(0, candidateCap)) {
        graphRank.push(id);
      }
    }

    const fused = reciprocalRankFusion([
      { items: exactRank, weight: 1.2 },
      { items: proseRank, weight: 1 },
      { items: vectorRank, weight: 1.1 },
      { items: graphRank, weight: 0.45 },
    ]);

    const candidateMap = new Map(activeNotes.map((n) => [n.id, n]));
    const orderedNotes: Array<{ note: MemoryNoteRow; score: number }> = [];
    for (const entry of fused) {
      const note = candidateMap.get(entry.id);
      if (note !== undefined) {
        orderedNotes.push({ note, score: entry.score });
      }
    }

    return this.#packCards(orderedNotes, subwordQueryTokens, limit, tokenCeiling, input.freshnessProbe);
  }

  async #packCards(
    candidates: readonly { note: MemoryNoteRow; score: number }[],
    queryTerms: readonly string[],
    limit: number,
    tokenCeiling: number,
    freshnessProbe?: AnchorFreshnessProbe,
  ): Promise<MemorySearchPack> {
    const items: MemorySearchCard[] = [];
    let tokenCount = 0;
    for (const { note, score } of candidates) {
      if (items.length >= limit) break;
      const snippet = buildCardSnippet(note.body, queryTerms);
      const cardTokens = estimateCardTokens(note.summary, snippet, note.slug);
      if (tokenCount + cardTokens > tokenCeiling) break;

      let freshness: FreshnessStatus = "unverified";
      let driftedPaths: string[] = [];
      if (freshnessProbe !== undefined && note.anchors.length > 0) {
        const evalRes = await freshnessProbe(note.anchors);
        freshness = evalRes.freshness;
        driftedPaths = [...evalRes.driftedPaths];
      }

      tokenCount += cardTokens;
      items.push({
        noteId: note.id,
        slug: note.slug,
        episodeId: note.episodeId,
        kind: note.kind,
        priority: note.priority,
        summary: note.summary,
        snippet,
        score,
        revision: note.revision,
        validAt: note.validAt,
        invalidAt: note.invalidAt,
        anchors: note.anchors.map((a) => ({ ...a })),
        citations: note.citations.map((c) => ({ ...c })),
        freshness,
        driftedPaths,
      });
    }

    return {
      snapshotRevision: this.#state.snapshotRevision,
      items,
      tokenCount,
    };
  }

  async readNote(
    noteIdOrSlug: string,
    opts?: { freshnessProbe?: AnchorFreshnessProbe },
  ): Promise<(MemoryNoteRow & { freshness: FreshnessStatus; driftedPaths: string[] }) | null> {
    const key = noteIdOrSlug.trim();
    if (key === "") return null;
    const state = this.#state;

    let match = state.notes.get(key);
    if (match === undefined) {
      const slugCandidates: MemoryNoteRow[] = [];
      for (const note of state.notes.values()) {
        if (note.slug === key) {
          slugCandidates.push(note);
        }
      }
      if (slugCandidates.length > 0) {
        slugCandidates.sort((a, b) => {
          const aActive = a.invalidAt == null ? 0 : 1;
          const bActive = b.invalidAt == null ? 0 : 1;
          if (aActive !== bActive) return aActive - bActive;
          if (b.recordedAt !== a.recordedAt) return b.recordedAt - a.recordedAt;
          return a.id.localeCompare(b.id);
        });
        match = slugCandidates[0];
      }
    }

    if (match === undefined) return null;

    let freshness: FreshnessStatus = "unverified";
    let driftedPaths: string[] = [];
    if (opts?.freshnessProbe !== undefined && match.anchors.length > 0) {
      const res = await opts.freshnessProbe(match.anchors);
      freshness = res.freshness;
      driftedPaths = [...res.driftedPaths];
    }

    return {
      ...cloneNote(match),
      freshness,
      driftedPaths,
    };
  }

  async readEpisode(episodeId: string): Promise<EpisodeRow | null> {
    const ep = this.#state.episodes.get(episodeId);
    if (ep === undefined) return null;
    return {
      id: ep.id,
      requestId: ep.requestId,
      workspaceId: ep.workspaceId,
      sourceDigest: ep.sourceDigest,
      slices: ep.slices.map((s) => ({ ref: { ...s.ref }, text: s.text, digest: s.digest })),
      createdAt: ep.createdAt,
      ...(ep.callerSessionId !== undefined ? { callerSessionId: ep.callerSessionId } : {}),
      ...(ep.originTurnId !== undefined ? { originTurnId: ep.originTurnId } : {}),
      ...(ep.headCommit !== undefined ? { headCommit: ep.headCommit } : {}),
    } as EpisodeRow;
  }

  async readCommit(requestId: string): Promise<MemoryCommitRow | null> {
    const row = this.#state.commits.get(requestId);
    if (row === undefined) return null;
    return {
      ...row,
      episodeIds: [...row.episodeIds],
      factIds: [...row.factIds],
    };
  }

  async commit(input: UniversalCommitInput): Promise<MemoryCommitRow> {
    const state = this.#state;
    const existingCommit = state.commits.get(input.requestId);
    if (existingCommit !== undefined) {
      if (existingCommit.inputDigest !== input.inputDigest) {
        throw new CommitDigestConflictError(input.requestId);
      }
      return {
        ...existingCommit,
        episodeIds: [...existingCommit.episodeIds],
        factIds: [...existingCommit.factIds],
      };
    }

    const notes = input.notes ?? [];
    const updates = input.updates ?? [];

    if (input.emptyReason != null && (notes.length > 0 || updates.length > 0)) {
      throw new Error("Empty commit candidate cannot contain note creations or updates.");
    }
    if (input.emptyReason == null && input.episode == null && notes.length === 0 && updates.length === 0) {
      throw new Error("Commit requires at least one of episode, notes, updates, or emptyReason.");
    }

    const newAllowedRefs = input.episode != null ? retainedRefKeys(input.episode.slices) : null;
    for (const note of notes) {
      const citations = note.citations ?? [];
      if (newAllowedRefs !== null) {
        if (!citationsSupported(citations, newAllowedRefs)) {
          throw new CitationIntegrityError(
            `Created episode-backed note "${note.summary.slice(0, 60)}" must include citations resolving against retained episode slices.`,
          );
        }
      } else if (citations.length > 0) {
        throw new CitationIntegrityError(
          `Note "${note.summary.slice(0, 60)}" includes SourceRef citations without an accompanying episode in commit.`,
        );
      }
    }

    for (const upd of updates) {
      const current = state.notes.get(upd.noteId);
      if (current === undefined || current.invalidAt != null || current.revision !== upd.expectedRevision) {
        throw new StaleNoteRevisionError(
          upd.noteId,
          upd.expectedRevision,
          current?.invalidAt != null ? null : (current?.revision ?? null),
        );
      }
      if (upd.citations !== undefined && upd.citations.length > 0) {
        const unionAllowed = new Set<string>(newAllowedRefs);
        if (current.episodeId != null) {
          const prevEp = state.episodes.get(current.episodeId);
          if (prevEp !== undefined) {
            for (const key of retainedRefKeys(prevEp.slices)) unionAllowed.add(key);
          }
        }
        if (!citationsSupported(upd.citations, unionAllowed)) {
          throw new CitationIntegrityError(
            `Updated citations for note "${upd.noteId}" do not resolve against retained episode slices.`,
          );
        }
      }
    }

    const now = Date.now();
    const episodeIds: string[] = [];
    const committedNoteIds: string[] = [];

    let createdEpisodeId: string | null = null;
    if (input.episode != null) {
      createdEpisodeId = input.episode.id?.trim() || randomUUID();
      const epRow: UniversalEpisodeRow = {
        id: createdEpisodeId,
        requestId: input.episode.requestId ?? input.requestId,
        workspaceId: input.episode.workspaceId ?? this.scope.workspaceId,
        callerSessionId: input.episode.callerSessionId ?? null,
        originTurnId: input.episode.originTurnId ?? null,
        headCommit: input.episode.headCommit ?? null,
        sourceDigest: input.episode.sourceDigest,
        slices: input.episode.slices.map((s) => ({ ref: { ...s.ref }, text: s.text, digest: s.digest })),
        createdAt: now,
      };
      state.episodes.set(createdEpisodeId, epRow);
      episodeIds.push(createdEpisodeId);
    }

    for (const upd of updates) {
      const current = state.notes.get(upd.noteId)!;
      const nextKind = upd.kind ?? current.kind;
      const nextSummary = upd.summary ?? current.summary;
      const nextNote: MemoryNoteRow = {
        id: current.id,
        slug: upd.slug !== undefined ? normalizeSlug(upd.slug, nextSummary) : current.slug,
        episodeId: current.episodeId,
        kind: nextKind,
        priority: upd.priority ?? current.priority,
        summary: nextSummary,
        body: upd.body ?? current.body,
        anchors: upd.anchors !== undefined ? upd.anchors.map(normalizeCodeAnchor) : current.anchors,
        citations: upd.citations !== undefined ? upd.citations.map((c) => ({ ...c })) : current.citations,
        links: upd.links !== undefined ? upd.links.map((l) => ({ ...l })) : current.links,
        tags: upd.tags !== undefined ? [...upd.tags] : current.tags,
        revision: current.revision + 1,
        confidence: normalizeNoteConfidence(nextKind, upd.confidence ?? current.confidence),
        validAt: upd.validAt ?? current.validAt,
        invalidAt: upd.invalidAt !== undefined ? upd.invalidAt : current.invalidAt,
        supersedesId: current.supersedesId,
        recordedAt: now,
      };
      state.notes.set(nextNote.id, nextNote);
      committedNoteIds.push(nextNote.id);
    }

    for (const noteInput of notes) {
      const noteId = noteInput.id?.trim() || randomUUID();
      const validAt = noteInput.validAt ?? now;
      if (noteInput.supersedesId != null && noteInput.supersedesId !== "") {
        const prior = state.notes.get(noteInput.supersedesId);
        if (prior !== undefined && prior.invalidAt == null) {
          state.notes.set(prior.id, {
            ...prior,
            invalidAt: validAt,
          });
        }
      }
      const createdNote: MemoryNoteRow = {
        id: noteId,
        slug: normalizeSlug(noteInput.slug, noteInput.summary),
        episodeId: createdEpisodeId,
        kind: noteInput.kind,
        priority: noteInput.priority ?? "medium",
        summary: noteInput.summary,
        body: noteInput.body,
        anchors: (noteInput.anchors ?? []).map(normalizeCodeAnchor),
        citations: (noteInput.citations ?? []).map((c) => ({ ...c })),
        links: (noteInput.links ?? []).map((l) => ({ ...l })),
        tags: [...(noteInput.tags ?? [])],
        revision: 1,
        confidence: normalizeNoteConfidence(noteInput.kind, noteInput.confidence),
        validAt,
        invalidAt: noteInput.invalidAt ?? null,
        supersedesId: noteInput.supersedesId ?? null,
        recordedAt: now,
      };
      state.notes.set(createdNote.id, createdNote);
      committedNoteIds.push(createdNote.id);
    }

    const kind: "retained" | "empty" =
      input.emptyReason != null ? "empty" : committedNoteIds.length > 0 || episodeIds.length > 0 ? "retained" : "empty";
    const reason = input.emptyReason ?? (kind === "empty" ? "empty" : null);
    const committedAt = this.#bumpRevision(now);

    const commitRow: MemoryCommitRow = {
      requestId: input.requestId,
      inputDigest: input.inputDigest,
      contributionRevision: input.contributionRevision ?? "universal-v1",
      kind,
      episodeIds,
      factIds: committedNoteIds,
      coreRevision: null,
      reason,
      committedAt,
    };
    state.commits.set(input.requestId, commitRow);
    return {
      ...commitRow,
      episodeIds: [...commitRow.episodeIds],
      factIds: [...commitRow.factIds],
    };
  }

  async upsertEmbeddings(entries: readonly UpsertEmbeddingEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const state = this.#state;
    const now = Date.now();
    for (const entry of entries) {
      if (entry.vector.length === 0 || entry.modelId.trim() === "") continue;
      if (!state.notes.has(entry.noteId)) continue;
      state.embeddings.set(entry.noteId, {
        noteId: entry.noteId,
        modelId: entry.modelId.trim(),
        dimensions: entry.vector.length,
        vector: [...entry.vector],
        updatedAt: now,
      });
    }
  }

  async listNotesMissingEmbeddings(modelId: string, limit = 100): Promise<readonly MemoryNoteRow[]> {
    const targetModel = modelId.trim();
    const maxItems = Math.max(1, limit);
    const state = this.#state;
    const missing: MemoryNoteRow[] = [];
    for (const note of state.notes.values()) {
      if (note.invalidAt != null) continue;
      const emb = state.embeddings.get(note.id);
      if (emb === undefined || emb.modelId !== targetModel) {
        missing.push(cloneNote(note));
      }
    }
    missing.sort((a, b) => {
      const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (pDiff !== 0) return pDiff;
      if (b.recordedAt !== a.recordedAt) return b.recordedAt - a.recordedAt;
      return a.id.localeCompare(b.id);
    });
    return missing.slice(0, maxItems);
  }

  async forgetNote(noteId: string, _reason?: string): Promise<boolean> {
    const state = this.#state;
    const existing = state.notes.get(noteId);
    if (existing === undefined || existing.invalidAt != null) {
      return false;
    }
    const invalidatedAt = this.#bumpRevision();
    state.notes.set(noteId, {
      ...existing,
      invalidAt: invalidatedAt,
    });
    return true;
  }

  async status(currentModelId?: string | null): Promise<MemoryStoreStatus> {
    const state = this.#state;
    let activeNotes = 0;
    let supersededNotes = 0;
    let embeddedNotes = 0;
    const modelFilter = currentModelId != null && currentModelId.trim() !== "" ? currentModelId.trim() : null;

    for (const note of state.notes.values()) {
      if (note.invalidAt == null) {
        activeNotes += 1;
        const emb = state.embeddings.get(note.id);
        if (emb !== undefined && (modelFilter === null || emb.modelId === modelFilter)) {
          embeddedNotes += 1;
        }
      } else {
        supersededNotes += 1;
      }
    }

    const pendingEmbeddings = modelFilter !== null ? Math.max(0, activeNotes - embeddedNotes) : 0;
    return {
      activeNotes,
      supersededNotes,
      episodes: state.episodes.size,
      embeddedNotes,
      pendingEmbeddings,
      snapshotRevision: state.snapshotRevision,
    };
  }
}
