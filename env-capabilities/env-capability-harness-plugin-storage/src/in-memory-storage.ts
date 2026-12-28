import { randomUUID } from "node:crypto";

import { cosineSimilarity, reciprocalRankFusion } from "./rrf.js";
import { extractExactCodeTokens, extractSubwordTerms } from "./tokenize.js";
import {
  anchorMatchesPaths,
  buildCardSnippet,
  CitationIntegrityError,
  citationsSupported,
  CommitDigestConflictError,
  compareTocOrder,
  DEFAULT_FIND_LIMIT,
  DEFAULT_SEARCH_TOKEN_CEILING,
  DEFAULT_TOC_LIMIT,
  estimateCardTokens,
  normalizeCodeAnchor,
  normalizeNoteConfidence,
  normalizeSlug,
  resolvePluginStorageScope,
  retainedRefKeys,
  StaleNoteRevisionError,
  type AnchorFreshnessProbe,
  type EpisodeRow,
  type FreshnessStatus,
  type HarnessPluginStoragePort,
  type MemoryCommitInput,
  type MemoryCommitRow,
  type MemoryFindInput,
  type MemoryNoteRow,
  type MemorySearchCard,
  type MemorySearchPack,
  type MemoryStoreStatus,
  type MemoryTocEntry,
  type MemoryTocResult,
  type PartialPluginStorageScope,
  type PluginStoragePartitionScope,
  type StorageScope,
  type UpsertEmbeddingEntry,
  type VerifyAnchorHook,
} from "./types.js";

interface StoredKvEntry {
  readonly valueJson: string;
  readonly revision: number;
}

interface StoredEmbedding {
  readonly modelId: string;
  readonly vector: readonly number[];
  readonly updatedAt: number;
}

export interface InMemoryPluginStorageBacking {
  readonly kv: Map<string, StoredKvEntry>;
  readonly episodes: Map<string, EpisodeRow>;
  readonly notes: Map<string, MemoryNoteRow>;
  readonly commits: Map<string, MemoryCommitRow>;
  readonly embeddings: Map<string, StoredEmbedding>;
}

export function createInMemoryPluginStorageBacking(): InMemoryPluginStorageBacking {
  return {
    kv: new Map(),
    episodes: new Map(),
    notes: new Map(),
    commits: new Map(),
    embeddings: new Map(),
  };
}

export interface InMemoryHarnessPluginStorageOptions extends PartialPluginStorageScope {
  readonly backing?: InMemoryPluginStorageBacking;
  readonly verifyAnchor?: VerifyAnchorHook;
}

export class InMemoryHarnessPluginStorage implements HarnessPluginStoragePort {
  readonly scope: PluginStoragePartitionScope;
  readonly verifyAnchor: VerifyAnchorHook | undefined;
  readonly #backing: InMemoryPluginStorageBacking;

  constructor(options: InMemoryHarnessPluginStorageOptions) {
    this.scope = resolvePluginStorageScope(options);
    this.#backing = options.backing ?? createInMemoryPluginStorageBacking();
    this.verifyAnchor = options.verifyAnchor;
  }

  #scopeTargetId(target: StorageScope): string {
    switch (target) {
      case "session": {
        const sid = this.scope.sessionId;
        if (sid === undefined || sid === null || sid === "") {
          throw new Error("Session-scoped storage requires an active sessionId.");
        }
        return sid;
      }
      case "project":
        return this.scope.workspaceId;
      case "global":
        return "global";
    }
  }

  #kvPrefix(target: StorageScope): string {
    const scopeId = this.#scopeTargetId(target);
    return `${this.scope.tenantId}\0${this.scope.kernelId}\0${this.scope.pluginId ?? "default"}\0${target}\0${scopeId}\0`;
  }

  #memPrefix(): string {
    return `${this.scope.tenantId}\0${this.scope.kernelId}\0${this.scope.workspaceId}\0`;
  }

  async readScoped(scope: StorageScope, key: string): Promise<unknown> {
    const cleanKey = key.trim();
    if (cleanKey === "") throw new Error("Storage key must not be empty.");
    const entry = this.#backing.kv.get(`${this.#kvPrefix(scope)}${cleanKey}`);
    if (entry === undefined) return undefined;
    return JSON.parse(entry.valueJson) as unknown;
  }

  async writeScoped(scope: StorageScope, key: string, value: unknown): Promise<{ readonly revision: number }> {
    const cleanKey = key.trim();
    if (cleanKey === "") throw new Error("Storage key must not be empty.");
    const fullKey = `${this.#kvPrefix(scope)}${cleanKey}`;
    const prev = this.#backing.kv.get(fullKey);
    const revision = (prev?.revision ?? 0) + 1;
    const serialized = JSON.stringify(value ?? null);
    this.#backing.kv.set(fullKey, { valueJson: serialized, revision });
    return { revision };
  }

  async deleteScoped(scope: StorageScope, key: string): Promise<boolean> {
    const cleanKey = key.trim();
    if (cleanKey === "") throw new Error("Storage key must not be empty.");
    return this.#backing.kv.delete(`${this.#kvPrefix(scope)}${cleanKey}`);
  }

  async listScopedKeys(scope: StorageScope, prefix = ""): Promise<readonly string[]> {
    const base = this.#kvPrefix(scope);
    const out: string[] = [];
    for (const fullKey of this.#backing.kv.keys()) {
      if (!fullKey.startsWith(base)) continue;
      const localKey = fullKey.slice(base.length);
      if (prefix === "" || localKey.startsWith(prefix)) {
        out.push(localKey);
      }
    }
    out.sort();
    return out;
  }

  #activeNotes(): MemoryNoteRow[] {
    const pfx = this.#memPrefix();
    const out: MemoryNoteRow[] = [];
    for (const [key, note] of this.#backing.notes.entries()) {
      if (!key.startsWith(pfx) || note.invalidAt !== null) continue;
      if (note.episodeId !== null) {
        const ep = this.#backing.episodes.get(`${pfx}${note.episodeId}`);
        if (ep === undefined || !citationsSupported(note.citations, retainedRefKeys(ep.slices))) {
          continue;
        }
      }
      out.push(note);
    }
    return out;
  }

  #snapshotRevision(): number {
    const pfx = this.#memPrefix();
    let maxRev = 0;
    for (const [key, commit] of this.#backing.commits.entries()) {
      if (key.startsWith(pfx) && commit.committedAt > maxRev) maxRev = commit.committedAt;
    }
    for (const [key, note] of this.#backing.notes.entries()) {
      if (!key.startsWith(pfx)) continue;
      const ts = note.invalidAt ?? note.recordedAt;
      if (ts > maxRev) maxRev = ts;
    }
    return maxRev;
  }

  async tocMemory(opts?: { readonly limit?: number }): Promise<MemoryTocResult> {
    const limit = Math.max(1, opts?.limit ?? DEFAULT_TOC_LIMIT);
    const active = this.#activeNotes();
    const entries: MemoryTocEntry[] = active.map((n) => ({
      id: n.id,
      slug: n.slug,
      kind: n.kind,
      priority: n.priority,
      summary: n.summary,
      revision: n.revision,
      validAt: n.validAt,
      anchorPaths: n.anchors.map((a) => a.path),
    }));
    entries.sort(compareTocOrder);
    return {
      snapshotRevision: this.#snapshotRevision(),
      totalActive: entries.length,
      entries: entries.slice(0, limit),
    };
  }

  async findMemory(input: MemoryFindInput): Promise<MemorySearchPack> {
    const limit = Math.max(1, input.limit ?? DEFAULT_FIND_LIMIT);
    const tokenCeiling = input.tokenCeiling ?? DEFAULT_SEARCH_TOKEN_CEILING;
    const kindFilter = input.kinds && input.kinds.length > 0 ? new Set(input.kinds) : null;
    const pathFilter = input.paths ?? [];
    const snapshotRevision = this.#snapshotRevision();
    const active = this.#activeNotes();
    const byId = new Map(active.map((n) => [n.id, n]));

    const rawQuery = input.query.trim();
    const hasVector =
      input.queryVector != null && input.queryVector.length > 0 && input.modelId != null && input.modelId.trim() !== "";

    if (rawQuery === "" && !hasVector) {
      if (kindFilter === null && pathFilter.length === 0) {
        return { snapshotRevision, items: [], tokenCount: 0 };
      }
      const filtered = active.filter(
        (n) =>
          (kindFilter === null || kindFilter.has(n.kind)) &&
          (pathFilter.length === 0 || anchorMatchesPaths(n.anchors, pathFilter)),
      );
      filtered.sort(compareTocOrder);
      return this.#packCards(
        filtered.slice(0, limit).map((note, idx) => ({ note, score: 1 / (60 + idx + 1) })),
        [],
        limit,
        tokenCeiling,
        snapshotRevision,
        input.freshnessProbe,
      );
    }

    const exactTokens = extractExactCodeTokens(rawQuery);
    const subwordTokens = extractSubwordTerms(rawQuery);

    const exactScored: Array<{ id: string; hits: number }> = [];
    const proseScored: Array<{ id: string; hits: number }> = [];
    const vectorScored: Array<{ id: string; sim: number }> = [];
    const pfx = this.#memPrefix();

    for (const note of active) {
      const hayExact =
        `${note.slug} ${note.anchors.map((a) => `${a.path} ${a.symbol ?? ""}`).join(" ")} ${note.tags.join(" ")} ${note.summary} ${note.body}`.toLowerCase();
      let exactHits = 0;
      for (const tok of exactTokens) {
        if (hayExact.includes(tok)) exactHits += 1;
      }
      if (exactHits > 0) exactScored.push({ id: note.id, hits: exactHits });

      let proseHits = 0;
      for (const tok of subwordTokens) {
        if (hayExact.includes(tok)) proseHits += 1;
      }
      if (proseHits > 0) proseScored.push({ id: note.id, hits: proseHits });

      if (hasVector && input.queryVector != null && input.modelId != null) {
        const emb = this.#backing.embeddings.get(`${pfx}${note.id}`);
        if (
          emb !== undefined &&
          emb.modelId === input.modelId.trim() &&
          emb.vector.length === input.queryVector.length
        ) {
          const sim = cosineSimilarity(input.queryVector, emb.vector);
          if (sim > 0) vectorScored.push({ id: note.id, sim });
        }
      }
    }

    exactScored.sort((a, b) => b.hits - a.hits || a.id.localeCompare(b.id));
    proseScored.sort((a, b) => b.hits - a.hits || a.id.localeCompare(b.id));
    vectorScored.sort((a, b) => b.sim - a.sim || a.id.localeCompare(b.id));

    const exactRank = exactScored.map((e) => e.id);
    const proseRank = proseScored.map((e) => e.id);
    const vectorRank = vectorScored.map((e) => e.id);

    const seedSet = new Set([
      ...exactRank.slice(0, limit),
      ...proseRank.slice(0, limit),
      ...vectorRank.slice(0, limit),
    ]);
    const graphWeights = new Map<string, number>();
    for (const seedId of seedSet) {
      const seed = byId.get(seedId);
      if (seed === undefined) continue;
      for (const link of seed.links) {
        if (!seedSet.has(link.toNoteId) && byId.has(link.toNoteId)) {
          graphWeights.set(link.toNoteId, (graphWeights.get(link.toNoteId) ?? 0) + 2);
        }
      }
      const seedPaths = new Set(seed.anchors.map((a) => a.path));
      for (const other of active) {
        if (seedSet.has(other.id)) continue;
        for (const link of other.links) {
          if (link.toNoteId === seedId) {
            graphWeights.set(other.id, (graphWeights.get(other.id) ?? 0) + 2);
          }
        }
        for (const anchor of other.anchors) {
          if (seedPaths.has(anchor.path)) {
            graphWeights.set(other.id, (graphWeights.get(other.id) ?? 0) + 1);
          }
        }
      }
    }
    const graphRank = [...graphWeights.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([id]) => id);

    const fused = reciprocalRankFusion([
      { items: exactRank, weight: 1.2 },
      { items: proseRank, weight: 1 },
      { items: vectorRank, weight: 1.1 },
      { items: graphRank, weight: 0.45 },
    ]);

    const ordered: Array<{ note: MemoryNoteRow; score: number }> = [];
    for (const entry of fused) {
      const note = byId.get(entry.id);
      if (note === undefined) continue;
      if (kindFilter !== null && !kindFilter.has(note.kind)) continue;
      if (pathFilter.length > 0 && !anchorMatchesPaths(note.anchors, pathFilter)) continue;
      ordered.push({ note, score: entry.score });
    }

    return this.#packCards(ordered, subwordTokens, limit, tokenCeiling, snapshotRevision, input.freshnessProbe);
  }

  async #packCards(
    candidates: readonly { note: MemoryNoteRow; score: number }[],
    queryTerms: readonly string[],
    limit: number,
    tokenCeiling: number,
    snapshotRevision: number,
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
        const res = await freshnessProbe(note.anchors);
        freshness = res.freshness;
        driftedPaths = [...res.driftedPaths];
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
        anchors: note.anchors,
        citations: note.citations,
        freshness,
        driftedPaths,
      });
    }
    return { snapshotRevision, items, tokenCount };
  }

  async readMemoryNote(
    noteIdOrSlug: string,
    opts?: { readonly freshnessProbe?: AnchorFreshnessProbe },
  ): Promise<(MemoryNoteRow & { readonly freshness: FreshnessStatus; readonly driftedPaths: string[] }) | null> {
    const target = noteIdOrSlug.trim();
    if (target === "") return null;
    const pfx = this.#memPrefix();
    let found = this.#backing.notes.get(`${pfx}${target}`) ?? null;
    if (found === null) {
      const candidates: MemoryNoteRow[] = [];
      for (const [key, note] of this.#backing.notes.entries()) {
        if (key.startsWith(pfx) && note.slug === target) candidates.push(note);
      }
      candidates.sort((a, b) => {
        const activeDiff = (a.invalidAt === null ? 0 : 1) - (b.invalidAt === null ? 0 : 1);
        if (activeDiff !== 0) return activeDiff;
        return b.recordedAt - a.recordedAt || a.id.localeCompare(b.id);
      });
      found = candidates[0] ?? null;
    }
    if (found === null) return null;
    let freshness: FreshnessStatus = "unverified";
    let driftedPaths: string[] = [];
    if (opts?.freshnessProbe !== undefined && found.anchors.length > 0) {
      const res = await opts.freshnessProbe(found.anchors);
      freshness = res.freshness;
      driftedPaths = [...res.driftedPaths];
    }
    return { ...found, freshness, driftedPaths };
  }

  async readMemoryEpisode(episodeId: string): Promise<EpisodeRow | null> {
    return this.#backing.episodes.get(`${this.#memPrefix()}${episodeId}`) ?? null;
  }

  async readMemoryCommit(requestId: string): Promise<MemoryCommitRow | null> {
    return this.#backing.commits.get(`${this.#memPrefix()}${requestId}`) ?? null;
  }

  async commitMemory(input: MemoryCommitInput): Promise<MemoryCommitRow> {
    const pfx = this.#memPrefix();
    const existing = this.#backing.commits.get(`${pfx}${input.requestId}`);
    if (existing !== undefined) {
      if (existing.inputDigest !== input.inputDigest) {
        throw new CommitDigestConflictError(input.requestId);
      }
      return existing;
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

    const now = Math.max(Date.now(), this.#snapshotRevision() + 1);
    const episodeIds: string[] = [];
    const committedNoteIds: string[] = [];

    let createdEpisodeId: string | null = null;
    if (input.episode != null) {
      createdEpisodeId = input.episode.id?.trim() || randomUUID();
      this.#backing.episodes.set(`${pfx}${createdEpisodeId}`, {
        id: createdEpisodeId,
        requestId: input.episode.requestId ?? input.requestId,
        workspaceId: this.scope.workspaceId,
        sourceDigest: input.episode.sourceDigest,
        slices: [...input.episode.slices],
        createdAt: now,
        callerSessionId: input.episode.callerSessionId ?? null,
        originTurnId: input.episode.originTurnId ?? null,
        headCommit: input.episode.headCommit ?? null,
      });
      episodeIds.push(createdEpisodeId);
    }

    for (const upd of updates) {
      const current = this.#backing.notes.get(`${pfx}${upd.noteId}`);
      if (current === undefined || current.invalidAt !== null || current.revision !== upd.expectedRevision) {
        throw new StaleNoteRevisionError(
          upd.noteId,
          upd.expectedRevision,
          current?.invalidAt != null ? null : current === undefined ? null : current.revision,
        );
      }
      if (upd.citations !== undefined && upd.citations.length > 0) {
        const unionAllowed = new Set<string>(newAllowedRefs);
        if (current.episodeId !== null) {
          const ep = this.#backing.episodes.get(`${pfx}${current.episodeId}`);
          if (ep !== undefined) {
            for (const key of retainedRefKeys(ep.slices)) unionAllowed.add(key);
          }
        }
        if (!citationsSupported(upd.citations, unionAllowed)) {
          throw new CitationIntegrityError(`Updated citations for note "${upd.noteId}" do not resolve.`);
        }
      }
      const nextKind = upd.kind ?? current.kind;
      const nextSummary = upd.summary ?? current.summary;
      this.#backing.notes.set(`${pfx}${current.id}`, {
        id: current.id,
        slug: upd.slug !== undefined ? normalizeSlug(upd.slug, nextSummary) : current.slug,
        episodeId: current.episodeId,
        kind: nextKind,
        priority: upd.priority ?? current.priority,
        summary: nextSummary,
        body: upd.body ?? current.body,
        anchors: upd.anchors !== undefined ? upd.anchors.map(normalizeCodeAnchor) : current.anchors,
        citations: upd.citations !== undefined ? [...upd.citations] : current.citations,
        links: upd.links !== undefined ? [...upd.links] : current.links,
        tags: upd.tags !== undefined ? [...upd.tags] : current.tags,
        revision: current.revision + 1,
        confidence: normalizeNoteConfidence(nextKind, upd.confidence ?? current.confidence),
        validAt: upd.validAt ?? current.validAt,
        invalidAt: upd.invalidAt !== undefined ? upd.invalidAt : current.invalidAt,
        supersedesId: current.supersedesId,
        recordedAt: now,
      });
      committedNoteIds.push(current.id);
    }

    for (const noteInput of notes) {
      const noteId = noteInput.id?.trim() || randomUUID();
      const validAt = noteInput.validAt ?? now;
      if (noteInput.supersedesId != null && noteInput.supersedesId !== "") {
        const old = this.#backing.notes.get(`${pfx}${noteInput.supersedesId}`);
        if (old !== undefined && old.invalidAt === null) {
          this.#backing.notes.set(`${pfx}${old.id}`, { ...old, invalidAt: validAt });
        }
      }
      this.#backing.notes.set(`${pfx}${noteId}`, {
        id: noteId,
        slug: normalizeSlug(noteInput.slug, noteInput.summary),
        episodeId: createdEpisodeId,
        kind: noteInput.kind,
        priority: noteInput.priority ?? "medium",
        summary: noteInput.summary,
        body: noteInput.body,
        anchors: (noteInput.anchors ?? []).map(normalizeCodeAnchor),
        citations: [...(noteInput.citations ?? [])],
        links: [...(noteInput.links ?? [])],
        tags: [...(noteInput.tags ?? [])],
        revision: 1,
        confidence: normalizeNoteConfidence(noteInput.kind, noteInput.confidence),
        validAt,
        invalidAt: noteInput.invalidAt ?? null,
        supersedesId: noteInput.supersedesId ?? null,
        recordedAt: now,
      });
      committedNoteIds.push(noteId);
    }

    const kind: "retained" | "empty" =
      input.emptyReason != null ? "empty" : committedNoteIds.length > 0 || episodeIds.length > 0 ? "retained" : "empty";
    const commitRow: MemoryCommitRow = {
      requestId: input.requestId,
      inputDigest: input.inputDigest,
      contributionRevision: input.contributionRevision ?? "plugin-storage-v1",
      kind,
      episodeIds,
      factIds: committedNoteIds,
      coreRevision: null,
      reason: input.emptyReason ?? (kind === "empty" ? "empty" : null),
      committedAt: now,
    };
    this.#backing.commits.set(`${pfx}${commitRow.requestId}`, commitRow);
    return commitRow;
  }

  async upsertEmbeddings(entries: readonly UpsertEmbeddingEntry[]): Promise<void> {
    const pfx = this.#memPrefix();
    const now = Date.now();
    for (const entry of entries) {
      const modelId = entry.modelId.trim();
      if (modelId === "" || entry.vector.length === 0) continue;
      if (!this.#backing.notes.has(`${pfx}${entry.noteId}`)) continue;
      this.#backing.embeddings.set(`${pfx}${entry.noteId}`, {
        modelId,
        vector: [...entry.vector],
        updatedAt: now,
      });
    }
  }

  async listNotesMissingEmbeddings(modelId: string, limit = 100): Promise<readonly MemoryNoteRow[]> {
    const pfx = this.#memPrefix();
    const target = modelId.trim();
    const active = this.#activeNotes().filter((note) => {
      const emb = this.#backing.embeddings.get(`${pfx}${note.id}`);
      return emb === undefined || emb.modelId !== target;
    });
    active.sort((a, b) => compareTocOrder(a, b));
    return active.slice(0, Math.max(1, limit));
  }

  async forgetMemoryNote(noteId: string): Promise<boolean> {
    const pfx = this.#memPrefix();
    const existing = this.#backing.notes.get(`${pfx}${noteId}`);
    if (existing === undefined || existing.invalidAt !== null) return false;
    const invalidAt = Math.max(Date.now(), this.#snapshotRevision() + 1);
    this.#backing.notes.set(`${pfx}${noteId}`, { ...existing, invalidAt });
    return true;
  }

  async memoryStatus(currentModelId?: string | null): Promise<MemoryStoreStatus> {
    const pfx = this.#memPrefix();
    let activeNotes = 0;
    let supersededNotes = 0;
    let embeddedNotes = 0;
    const modelFilter = currentModelId != null && currentModelId.trim() !== "" ? currentModelId.trim() : null;
    for (const [key, note] of this.#backing.notes.entries()) {
      if (!key.startsWith(pfx)) continue;
      if (note.invalidAt === null) {
        activeNotes += 1;
        const emb = this.#backing.embeddings.get(key);
        if (emb !== undefined && (modelFilter === null || emb.modelId === modelFilter)) {
          embeddedNotes += 1;
        }
      } else {
        supersededNotes += 1;
      }
    }
    let episodes = 0;
    for (const key of this.#backing.episodes.keys()) {
      if (key.startsWith(pfx)) episodes += 1;
    }
    return {
      activeNotes,
      supersededNotes,
      episodes,
      embeddedNotes,
      pendingEmbeddings: modelFilter === null ? 0 : Math.max(0, activeNotes - embeddedNotes),
      snapshotRevision: this.#snapshotRevision(),
    };
  }
}
