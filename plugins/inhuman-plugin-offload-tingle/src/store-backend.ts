/**
 * Pluggable memory store backend contract and portable in-memory implementation
 * for environments without native SQLite (Workers, browser sandboxes, tests).
 */
import { createHash, randomUUID } from "node:crypto";

import {
  PACK_TOKEN_CEILING,
  citationsSupported,
  filterPromotableFacts,
  refKey,
  retainedRefKeys,
  validatePack,
} from "./extraction.js";
import type { CitedPack, CoreRow, EpisodeRow, FactRow, MemoryCommitRow, RetentionCandidate } from "./schemas/memory.js";

export interface MemoryStoreBackend {
  readonly workspaceId: string;
  find(query: string, limit: number, tokenCeiling?: number): CitedPack;
  readEpisode(episodeId: string): EpisodeRow | null;
  readCommit(requestId: string): MemoryCommitRow | null;
  getCore(scopeSessionId: string): CoreRow | null;
  commit(
    requestId: string,
    inputDigest: string,
    contributionRevision: string,
    candidate: RetentionCandidate,
  ): MemoryCommitRow;
  snapshotRevision(): number;
  close(): void;
}

export class InMemoryMemoryStore implements MemoryStoreBackend {
  readonly workspaceId: string;
  readonly #episodes = new Map<string, EpisodeRow>();
  readonly #facts: FactRow[] = [];
  readonly #commits = new Map<string, MemoryCommitRow>();
  readonly #cores = new Map<string, CoreRow>();
  #lastCommitAt = 0;

  constructor(workspaceKey = "memory:default") {
    this.workspaceId = createHash("sha256").update(workspaceKey).digest("hex");
  }

  close(): void {}

  find(query: string, limit: number, tokenCeiling = PACK_TOKEN_CEILING): CitedPack {
    const terms = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 0);
    const revision = this.snapshotRevision();
    if (terms.length === 0 || limit <= 0) {
      return { snapshotRevision: revision, items: [], tokenCount: 0 };
    }

    const items: CitedPack["items"] = [];
    let tokenCount = 0;
    for (let i = this.#facts.length - 1; i >= 0; i -= 1) {
      const fact = this.#facts[i]!;
      if (fact.invalidAt != null) continue;
      const lower = fact.body.toLowerCase();
      if (!terms.every((term) => lower.includes(term))) continue;
      const episode = this.#episodes.get(fact.episodeId);
      if (episode === undefined) continue;
      const allowed = retainedRefKeys(episode.slices);
      if (!citationsSupported(fact.citations, allowed)) continue;
      const snippet = fact.body.slice(0, 400);
      const itemTokens = Math.ceil(snippet.length / 4);
      if (tokenCount + itemTokens > tokenCeiling) break;
      tokenCount += itemTokens;
      items.push({
        factId: fact.id,
        episodeId: fact.episodeId,
        snippet,
        validAt: fact.validAt,
        invalidAt: fact.invalidAt,
        citations: fact.citations,
      });
      if (items.length >= limit) break;
    }

    const pack: CitedPack = { snapshotRevision: revision, items, tokenCount };
    return (
      validatePack(pack, new Set(items.flatMap((item) => item.citations.map((ref) => refKey(ref)))), tokenCeiling) ?? {
        snapshotRevision: revision,
        items: [],
        tokenCount: 0,
      }
    );
  }

  readEpisode(episodeId: string): EpisodeRow | null {
    return this.#episodes.get(episodeId) ?? null;
  }

  readCommit(requestId: string): MemoryCommitRow | null {
    return this.#commits.get(requestId) ?? null;
  }

  getCore(scopeSessionId: string): CoreRow | null {
    return this.#cores.get(scopeSessionId) ?? null;
  }

  commit(
    requestId: string,
    inputDigest: string,
    contributionRevision: string,
    candidate: RetentionCandidate,
  ): MemoryCommitRow {
    const existing = this.#commits.get(requestId);
    if (existing !== undefined) {
      if (existing.inputDigest !== inputDigest) {
        throw new Error(`commit digest conflict for request ${requestId}`);
      }
      return existing;
    }
    if (candidate.emptyReason != null && (candidate.facts.length > 0 || candidate.core != null)) {
      throw new Error("empty candidate cannot contain facts or core update");
    }

    const sanitized: RetentionCandidate =
      candidate.episode == null
        ? candidate.emptyReason != null
          ? { ...candidate, facts: [], core: null }
          : candidate.core != null
            ? { ...candidate, facts: [] }
            : candidate
        : (() => {
            const allowed = retainedRefKeys(candidate.episode.slices);
            return {
              episode: candidate.episode,
              facts: filterPromotableFacts(candidate.facts, allowed),
              core:
                candidate.core != null && citationsSupported(candidate.core.next.citations, allowed)
                  ? candidate.core
                  : null,
              emptyReason: candidate.emptyReason,
            };
          })();

    const episodeIds: string[] = [];
    const factIds: string[] = [];
    let coreRevision: number | null = null;
    let kind: "retained" | "empty";
    let reason: string | null = sanitized.emptyReason;

    if (sanitized.episode != null) {
      const episodeId = randomUUID();
      const createdAt = Date.now();
      const allowed = retainedRefKeys(sanitized.episode.slices);
      const promotableFacts = filterPromotableFacts(sanitized.facts, allowed);
      this.#episodes.set(episodeId, {
        id: episodeId,
        requestId: sanitized.episode.requestId,
        workspaceId: sanitized.episode.workspaceId,
        sourceDigest: sanitized.episode.sourceDigest,
        slices: sanitized.episode.slices,
        createdAt,
      });
      episodeIds.push(episodeId);
      for (const fact of promotableFacts) {
        if (fact.supersedesId != null) {
          const prior = this.#facts.find((row) => row.id === fact.supersedesId && row.invalidAt == null);
          if (prior !== undefined) {
            (prior as { invalidAt: number | null }).invalidAt = fact.validAt;
          }
        }
        const factId = randomUUID();
        this.#facts.push({
          id: factId,
          episodeId,
          body: fact.body,
          validAt: fact.validAt,
          invalidAt: fact.invalidAt,
          recordedAt: Date.now(),
          supersedesId: fact.supersedesId,
          confidence: fact.confidence,
          citations: fact.citations,
          tags: fact.tags,
        });
        factIds.push(factId);
      }
      kind = factIds.length > 0 || episodeIds.length > 0 ? "retained" : "empty";
      if (kind === "empty" && reason == null) reason = "episode_without_facts";
    } else if (sanitized.emptyReason != null) {
      kind = "empty";
    } else if (sanitized.core == null) {
      throw new Error("commit requires episode, emptyReason, or core");
    } else {
      kind = "retained";
    }

    if (sanitized.core != null) {
      const allowed = sanitized.episode == null ? new Set<string>() : retainedRefKeys(sanitized.episode.slices);
      if (sanitized.core.next.citations.length > 0 && !citationsSupported(sanitized.core.next.citations, allowed)) {
        throw new Error("core citations must resolve against retained source refs");
      }
      const current = this.#cores.get(sanitized.core.next.scopeSessionId);
      if (current != null && current.revision !== sanitized.core.expectedRevision) {
        throw new Error(`stale core revision for ${sanitized.core.next.scopeSessionId}`);
      }
      const nextRevision = (current?.revision ?? 0) + 1;
      if (current == null && sanitized.core.expectedRevision !== 0) {
        throw new Error(`stale core revision for ${sanitized.core.next.scopeSessionId}`);
      }
      this.#cores.set(sanitized.core.next.scopeSessionId, {
        scopeSessionId: sanitized.core.next.scopeSessionId,
        revision: nextRevision,
        body: sanitized.core.next.body,
        sourceRequestId: sanitized.core.next.sourceRequestId,
        citations: sanitized.core.next.citations,
      });
      coreRevision = nextRevision;
    }

    this.#lastCommitAt = Math.max(Date.now(), this.#lastCommitAt + 1);
    const row: MemoryCommitRow = {
      requestId,
      inputDigest,
      contributionRevision,
      kind,
      episodeIds,
      factIds,
      coreRevision,
      reason,
      committedAt: this.#lastCommitAt,
    };
    this.#commits.set(requestId, row);
    return row;
  }

  snapshotRevision(): number {
    return this.#lastCommitAt;
  }
}
