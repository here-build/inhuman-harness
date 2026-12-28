/**
 * Pure L0 storage contracts for `harness/plugin-storage`.
 * Zero Node FS, zero SQL/Postgres driver imports: tenant, kernel, project, and session
 * identities are sealed by the host implementation of `HarnessPluginStoragePort`.
 */
import { z } from "zod";

export const STORAGE_SCOPES = ["session", "project", "global"] as const;
export type StorageScope = (typeof STORAGE_SCOPES)[number];
export const storageScopeSchema = z.enum(STORAGE_SCOPES);

export const sourceRefSchema = z.object({
  sessionId: z.string(),
  turnId: z.string(),
  completionId: z.string(),
  entityId: z.string(),
  field: z.enum(["prompt", "response", "tool-result"]),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});
export type SourceRef = z.infer<typeof sourceRefSchema>;

export const sourceSliceSchema = z.object({
  ref: sourceRefSchema,
  text: z.string(),
  digest: z.string(),
});
export type SourceSlice = z.infer<typeof sourceSliceSchema>;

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

export interface PluginStoragePartitionScope {
  readonly tenantId: string;
  readonly kernelId: string;
  readonly workspaceId: string;
  readonly sessionId?: string | null;
  readonly pluginId?: string;
}

export interface PartialPluginStorageScope {
  readonly tenantId?: string;
  readonly kernelId?: string;
  readonly workspaceId: string;
  readonly sessionId?: string | null;
  readonly pluginId?: string;
}

export function resolvePluginStorageScope(input: PartialPluginStorageScope): PluginStoragePartitionScope {
  const tenantId = input.tenantId?.trim() || "local";
  const kernelId = input.kernelId?.trim() || "local";
  const workspaceId = input.workspaceId.trim();
  if (workspaceId === "") {
    throw new Error("PluginStoragePartitionScope requires a non-empty workspaceId.");
  }
  const sessionId = input.sessionId?.trim() ? input.sessionId.trim() : null;
  const pluginId = input.pluginId?.trim() || "default";
  return { tenantId, kernelId, workspaceId, sessionId, pluginId };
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
  readonly links: NoteLink[];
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

export const episodeRowSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  workspaceId: z.string(),
  sourceDigest: z.string(),
  slices: z.array(sourceSliceSchema),
  createdAt: z.number(),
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
export type EpisodeRow = z.infer<typeof episodeRowSchema>;

export const memoryCommitRowSchema = z.object({
  requestId: z.string(),
  inputDigest: z.string(),
  contributionRevision: z.string(),
  kind: z.enum(["retained", "empty"]),
  episodeIds: z.array(z.string()),
  factIds: z.array(z.string()),
  coreRevision: z.number().nullable(),
  reason: z.string().nullable(),
  committedAt: z.number(),
});
export type MemoryCommitRow = z.infer<typeof memoryCommitRowSchema>;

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

export interface MemoryFindInput {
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

export interface MemoryCommitInput {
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

export type EmbedQueryHook = (
  query: string,
) => Promise<{ readonly vector: readonly number[]; readonly modelId: string } | null>;

export type EmbedDocumentsHook = (
  texts: readonly string[],
) => Promise<{ readonly vectors: ReadonlyArray<readonly number[]>; readonly modelId: string } | null>;

export interface AnchorVerificationReport {
  readonly exists: boolean;
  readonly freshness: FreshnessStatus;
  readonly headCommit: string | null;
  readonly blobSha: string | null;
  readonly snippet: string;
}

export type VerifyAnchorHook = (
  relPath: string,
  symbol?: string,
) => AnchorVerificationReport | Promise<AnchorVerificationReport>;

/**
 * Host-sealed plugin storage port. Implementations enforce `(tenantId, kernelId, workspaceId, sessionId)`
 * boundaries internally and never execute DDL at runtime.
 */
export interface HarnessPluginStoragePort {
  readonly scope: PluginStoragePartitionScope;

  readScoped(scope: StorageScope, key: string): Promise<unknown>;
  writeScoped(scope: StorageScope, key: string, value: unknown): Promise<{ readonly revision: number }>;
  deleteScoped(scope: StorageScope, key: string): Promise<boolean>;
  listScopedKeys(scope: StorageScope, prefix?: string): Promise<readonly string[]>;

  tocMemory(opts?: { readonly limit?: number }): Promise<MemoryTocResult>;
  findMemory(input: MemoryFindInput): Promise<MemorySearchPack>;
  readMemoryNote(
    noteIdOrSlug: string,
    opts?: { readonly freshnessProbe?: AnchorFreshnessProbe },
  ): Promise<(MemoryNoteRow & { readonly freshness: FreshnessStatus; readonly driftedPaths: string[] }) | null>;
  readMemoryEpisode(episodeId: string): Promise<EpisodeRow | null>;
  readMemoryCommit(requestId: string): Promise<MemoryCommitRow | null>;
  commitMemory(input: MemoryCommitInput): Promise<MemoryCommitRow>;
  upsertEmbeddings(entries: readonly UpsertEmbeddingEntry[]): Promise<void>;
  listNotesMissingEmbeddings(modelId: string, limit?: number): Promise<readonly MemoryNoteRow[]>;
  forgetMemoryNote(noteId: string, reason?: string): Promise<boolean>;
  memoryStatus(currentModelId?: string | null): Promise<MemoryStoreStatus>;

  readonly verifyAnchor?: VerifyAnchorHook;
}

export class StaleNoteRevisionError extends Error {
  readonly noteId: string;
  readonly expectedRevision: number;
  readonly actualRevision: number | null;

  constructor(noteId: string, expectedRevision: number, actualRevision: number | null) {
    const actualDesc = actualRevision == null ? "missing or invalidated" : `revision ${actualRevision}`;
    super(
      `Stale note revision for "${noteId}": expected revision ${expectedRevision}, found ${actualDesc}. Re-read the note before retrying commit.`,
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
      `Commit digest conflict for request "${requestId}": a commit with this requestId already exists with a different inputDigest.`,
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

export function refKey(ref: SourceRef): string {
  return `${ref.sessionId}:${ref.turnId}:${ref.completionId}:${ref.entityId}:${ref.field}:${ref.start}:${ref.end}`;
}

export function retainedRefKeys(slices: readonly SourceSlice[]): Set<string> {
  return new Set(slices.map((slice) => refKey(slice.ref)));
}

export function citationsSupported(citations: readonly SourceRef[], allowed: ReadonlySet<string>): boolean {
  if (citations.length === 0) return false;
  return citations.every((ref) => allowed.has(refKey(ref)));
}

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
