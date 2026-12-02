/**
 * Universal filesystem-free memory storage contracts, epistemic note schemas,
 * CAS errors, and structural PostgreSQL executor port.
 */
import { z } from "zod";

import {
  episodeRowSchema,
  sourceRefSchema,
  sourceSliceSchema,
  type EpisodeRow,
  type MemoryCommitRow,
  type SourceRef,
  type SourceSlice,
} from "../schemas/memory.js";

export const NOTE_KINDS = ["correction", "dead_end", "decision", "fact", "hypothesis"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const noteKindSchema = z.enum(NOTE_KINDS);

export const NOTE_PRIORITIES = ["high", "medium", "low"] as const;
export type NotePriority = (typeof NOTE_PRIORITIES)[number];
export const notePrioritySchema = z.enum(NOTE_PRIORITIES);

export const PRIORITY_RANK: Readonly<Record<NotePriority, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

export const FRESHNESS_STATUSES = ["verified", "drifted", "missing_anchor", "unverified"] as const;
export type FreshnessStatus = (typeof FRESHNESS_STATUSES)[number];
export const freshnessStatusSchema = z.enum(FRESHNESS_STATUSES);

export const MAX_HYPOTHESIS_CONFIDENCE = 0.79;
export const DEFAULT_HYPOTHESIS_CONFIDENCE = 0.6;
export const DEFAULT_NOTE_CONFIDENCE = 0.95;
export const DEFAULT_TOC_LIMIT = 100;
export const DEFAULT_FIND_LIMIT = 10;
export const DEFAULT_SEARCH_TOKEN_CEILING = 800;

export interface MemoryPartitionScope {
  readonly tenantId: string;
  readonly kernelId: string;
  readonly workspaceId: string;
}

export interface PartialPartitionScope {
  readonly tenantId?: string;
  readonly kernelId?: string;
  readonly workspaceId: string;
}

export function resolvePartitionScope(input: PartialPartitionScope): MemoryPartitionScope {
  const tenantId = input.tenantId?.trim() || "local";
  const kernelId = input.kernelId?.trim() || "local";
  const workspaceId = input.workspaceId.trim();
  if (workspaceId === "") {
    throw new Error("MemoryPartitionScope requires a non-empty workspaceId.");
  }
  return { tenantId, kernelId, workspaceId };
}

export const codeAnchorSchema = z.object({
  path: z.string().min(1),
  symbol: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  commit: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  blobSha: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
});

export interface CodeAnchor {
  readonly path: string;
  readonly symbol?: string | null;
  readonly commit?: string | null;
  readonly blobSha?: string | null;
}

export const noteLinkSchema = z.object({
  toNoteId: z.string().min(1),
  relation: z.string().min(1),
});

export interface NoteLink {
  readonly toNoteId: string;
  readonly relation: string;
}

export interface MemoryNoteRow {
  readonly id: string;
  readonly slug: string;
  readonly episodeId: string | null;
  readonly kind: NoteKind;
  readonly priority: NotePriority;
  readonly summary: string;
  readonly body: string;
  readonly anchors: CodeAnchor[];
  readonly citations: SourceRef[];
  readonly links: Array<{ toNoteId: string; relation: string }>;
  readonly tags: string[];
  readonly revision: number;
  readonly confidence: number;
  readonly validAt: number;
  readonly invalidAt: number | null;
  readonly supersedesId: string | null;
  readonly recordedAt: number;
}

export const memoryNoteRowSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  episodeId: z.string().nullable(),
  kind: noteKindSchema,
  priority: notePrioritySchema,
  summary: z.string(),
  body: z.string(),
  anchors: z.array(codeAnchorSchema),
  citations: z.array(sourceRefSchema),
  links: z.array(noteLinkSchema),
  tags: z.array(z.string()),
  revision: z.number().int().positive(),
  confidence: z.number(),
  validAt: z.number(),
  invalidAt: z.number().nullable(),
  supersedesId: z.string().nullable(),
  recordedAt: z.number(),
});

export interface NoteEmbeddingRow {
  readonly noteId: string;
  readonly modelId: string;
  readonly dimensions: number;
  readonly vector: readonly number[];
  readonly updatedAt: number;
}

export interface UniversalEpisodeRow extends EpisodeRow {
  readonly callerSessionId?: string | null;
  readonly originTurnId?: string | null;
  readonly headCommit?: string | null;
}

export const universalEpisodeRowSchema = episodeRowSchema.extend({
  callerSessionId: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  originTurnId: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  headCommit: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
});

export interface FreshnessEvaluation {
  readonly freshness: FreshnessStatus;
  readonly driftedPaths: string[];
}

export type AnchorFreshnessProbe = (
  anchors: readonly CodeAnchor[],
) => FreshnessEvaluation | Promise<FreshnessEvaluation>;

export interface MemoryTocEntry {
  readonly id: string;
  readonly slug: string;
  readonly kind: NoteKind;
  readonly priority: NotePriority;
  readonly summary: string;
  readonly revision: number;
  readonly validAt: number;
  readonly anchorPaths: string[];
}

export interface MemoryTocResult {
  readonly snapshotRevision: number;
  readonly totalActive: number;
  readonly entries: MemoryTocEntry[];
}

export interface MemorySearchCard {
  readonly noteId: string;
  readonly slug: string;
  readonly episodeId: string | null;
  readonly kind: NoteKind;
  readonly priority: NotePriority;
  readonly summary: string;
  readonly snippet: string;
  readonly score: number;
  readonly revision: number;
  readonly validAt: number;
  readonly invalidAt: number | null;
  readonly anchors: CodeAnchor[];
  readonly citations: SourceRef[];
  readonly freshness: FreshnessStatus;
  readonly driftedPaths: string[];
}

export interface MemorySearchPack {
  readonly snapshotRevision: number;
  readonly items: MemorySearchCard[];
  readonly tokenCount: number;
}

export interface UniversalFindInput {
  readonly query: string;
  readonly queryVector?: readonly number[] | null;
  readonly modelId?: string | null;
  readonly kinds?: readonly NoteKind[];
  readonly paths?: readonly string[];
  readonly limit?: number;
  readonly tokenCeiling?: number;
  readonly freshnessProbe?: AnchorFreshnessProbe;
}

export interface EpisodeCommitInput {
  readonly id?: string;
  readonly requestId?: string;
  readonly workspaceId?: string;
  readonly callerSessionId?: string | null;
  readonly originTurnId?: string | null;
  readonly headCommit?: string | null;
  readonly sourceDigest: string;
  readonly slices: readonly SourceSlice[];
}

export interface CreateNoteInput {
  readonly id?: string;
  readonly slug?: string;
  readonly kind: NoteKind;
  readonly priority?: NotePriority;
  readonly summary: string;
  readonly body: string;
  readonly anchors?: readonly CodeAnchor[];
  readonly citations?: readonly SourceRef[];
  readonly links?: readonly NoteLink[];
  readonly tags?: readonly string[];
  readonly confidence?: number;
  readonly validAt?: number;
  readonly invalidAt?: number | null;
  readonly supersedesId?: string | null;
}

export interface UpdateNoteInput {
  readonly noteId: string;
  readonly expectedRevision: number;
  readonly slug?: string;
  readonly kind?: NoteKind;
  readonly priority?: NotePriority;
  readonly summary?: string;
  readonly body?: string;
  readonly anchors?: readonly CodeAnchor[];
  readonly citations?: readonly SourceRef[];
  readonly links?: readonly NoteLink[];
  readonly tags?: readonly string[];
  readonly confidence?: number;
  readonly validAt?: number;
  readonly invalidAt?: number | null;
}

export interface UniversalCommitInput {
  readonly requestId: string;
  readonly inputDigest: string;
  readonly contributionRevision?: string;
  readonly episode?: EpisodeCommitInput | null;
  readonly notes?: readonly CreateNoteInput[];
  readonly updates?: readonly UpdateNoteInput[];
  readonly emptyReason?: string | null;
}

export interface UpsertEmbeddingEntry {
  readonly noteId: string;
  readonly modelId: string;
  readonly vector: readonly number[];
}

export interface MemoryStoreStatus {
  readonly activeNotes: number;
  readonly supersededNotes: number;
  readonly episodes: number;
  readonly embeddedNotes: number;
  readonly pendingEmbeddings: number;
  readonly snapshotRevision: number;
}

export interface UniversalMemoryStore {
  readonly scope: MemoryPartitionScope;
  bootstrap(): Promise<void>;
  toc(opts?: { limit?: number }): Promise<MemoryTocResult>;
  find(input: UniversalFindInput): Promise<MemorySearchPack>;
  readNote(
    noteIdOrSlug: string,
    opts?: { freshnessProbe?: AnchorFreshnessProbe },
  ): Promise<(MemoryNoteRow & { freshness: FreshnessStatus; driftedPaths: string[] }) | null>;
  readEpisode(episodeId: string): Promise<EpisodeRow | null>;
  readCommit(requestId: string): Promise<MemoryCommitRow | null>;
  commit(input: UniversalCommitInput): Promise<MemoryCommitRow>;
  upsertEmbeddings(entries: readonly UpsertEmbeddingEntry[]): Promise<void>;
  listNotesMissingEmbeddings(modelId: string, limit?: number): Promise<readonly MemoryNoteRow[]>;
  forgetNote(noteId: string, reason?: string): Promise<boolean>;
  status(currentModelId?: string | null): Promise<MemoryStoreStatus>;
  close(): Promise<void>;
}

/**
 * Structural PostgreSQL query executor port (zero runtime `pg` dependency;
 * structurally compatible with `@inhuman.tools/scope-plane-postgres` `PgDriverPort`).
 */
export interface PgQueryResultLike<TRow extends Record<string, unknown> = Record<string, unknown>> {
  readonly rows: readonly TRow[];
}

export interface PgQueryExecutor {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResultLike<TRow>>;
}

export interface PgExecutorPort extends PgQueryExecutor {
  transaction<T>(fn: (tx: PgQueryExecutor) => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}

export class StaleNoteRevisionError extends Error {
  readonly noteId: string;
  readonly expectedRevision: number;
  readonly actualRevision: number | null;

  constructor(noteId: string, expectedRevision: number, actualRevision: number | null) {
    const actualDesc = actualRevision == null ? "missing or invalidated" : `revision ${actualRevision}`;
    super(
      `Stale note revision for "${noteId}": expected revision ${expectedRevision}, found ${actualDesc}. Re-read the note with readNote("${noteId}") before retrying commit.`,
    );
    this.name = "StaleNoteRevisionError";
    this.noteId = noteId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class CommitDigestConflictError extends Error {
  readonly requestId: string;

  constructor(requestId: string) {
    super(
      `Commit digest conflict for request "${requestId}": a commit with this requestId already exists with a different inputDigest. Use a distinct requestId for new retention candidates.`,
    );
    this.name = "CommitDigestConflictError";
    this.requestId = requestId;
  }
}

export class CitationIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CitationIntegrityError";
  }
}

/**
 * Enforces the epistemic confidence quarantine: `hypothesis` notes are clamped
 * strictly below `0.8` (default `0.6`), while verified kinds default to `0.95`.
 */
export function normalizeNoteConfidence(kind: NoteKind, confidence?: number | null): number {
  if (confidence == null || Number.isNaN(confidence)) {
    return kind === "hypothesis" ? DEFAULT_HYPOTHESIS_CONFIDENCE : DEFAULT_NOTE_CONFIDENCE;
  }
  const clamped = Math.max(0, Math.min(1, confidence));
  if (kind === "hypothesis" && clamped >= 0.8) {
    return MAX_HYPOTHESIS_CONFIDENCE;
  }
  return clamped;
}

export function normalizeSlug(rawSlug: string | undefined, fallbackText: string): string {
  const source = (rawSlug != null && rawSlug.trim() !== "" ? rawSlug : fallbackText).trim();
  const normalized = source
    .replaceAll(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1-$2")
    .replaceAll(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1-$2")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 64)
    .replaceAll(/-+$/g, "");
  return normalized === "" ? "note" : normalized;
}

export function normalizeAnchorPath(rawPath: string): string {
  return rawPath.trim().replaceAll("\\", "/").replace(/^\.\//, "").replaceAll(/\/+/g, "/");
}

export function normalizeCodeAnchor(anchor: CodeAnchor): CodeAnchor {
  return {
    path: normalizeAnchorPath(anchor.path),
    symbol: anchor.symbol ?? null,
    commit: anchor.commit ?? null,
    blobSha: anchor.blobSha ?? null,
  };
}

export function compareTocOrder(
  a: Pick<MemoryTocEntry, "priority" | "slug" | "id">,
  b: Pick<MemoryTocEntry, "priority" | "slug" | "id">,
): number {
  const rankDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (rankDiff !== 0) return rankDiff;
  if (a.slug < b.slug) return -1;
  if (a.slug > b.slug) return 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

export function anchorMatchesPaths(anchors: readonly CodeAnchor[], filterPaths: readonly string[]): boolean {
  if (filterPaths.length === 0) return true;
  if (anchors.length === 0) return false;
  const normalizedFilters = filterPaths.map((p) => normalizeAnchorPath(p).replace(/\/$/, "")).filter((p) => p !== "");
  if (normalizedFilters.length === 0) return true;
  return anchors.some((anchor) => {
    const p = normalizeAnchorPath(anchor.path);
    return normalizedFilters.some((f) => p === f || p.startsWith(`${f}/`));
  });
}

export function estimateCardTokens(summary: string, snippet: string, slug: string): number {
  return Math.max(1, Math.ceil((summary.length + snippet.length + slug.length + 24) / 4));
}

export function buildCardSnippet(body: string, queryTerms: readonly string[], maxChars = 220): string {
  const clean = body.trim();
  if (clean.length <= maxChars) return clean;
  const lower = clean.toLowerCase();
  for (const term of queryTerms) {
    if (term.length < 2) continue;
    const idx = lower.indexOf(term.toLowerCase());
    if (idx > maxChars / 2) {
      const start = Math.max(0, idx - 60);
      const slice = clean.slice(start, start + maxChars);
      return `${start > 0 ? "..." : ""}${slice}${start + maxChars < clean.length ? "..." : ""}`;
    }
  }
  return `${clean.slice(0, maxChars)}...`;
}

export const sourceSliceListSchema = z.array(sourceSliceSchema);
export const sourceRefListSchema = z.array(sourceRefSchema);
export const codeAnchorListSchema = z.array(codeAnchorSchema);
export const noteLinkListSchema = z.array(noteLinkSchema);
export const stringListSchema = z.array(z.string());
