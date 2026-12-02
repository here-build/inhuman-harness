/**
 * Memory row and MCP tool contracts (§4.2–4.3, §7).
 */
import { z } from "zod";

export const sourceRefSchema = z.object({
  sessionId: z.string(),
  turnId: z.string(),
  completionId: z.string(),
  entityId: z.string(),
  field: z.enum(["prompt", "response", "tool-result"]),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});

export const sourceSliceSchema = z.object({
  ref: sourceRefSchema,
  text: z.string(),
  digest: z.string(),
});

export const sourceCutSchema = z.object({
  version: z.literal(1),
  workspaceId: z.string(),
  callerSessionId: z.string(),
  originTurnId: z.string(),
  originCompletionId: z.string(),
  invocationId: z.string(),
  callIndex: z.number().int().nonnegative(),
  slices: z.array(sourceSliceSchema),
  marker: z.object({ wireName: z.string(), argsJson: z.string() }),
  truncated: z.boolean(),
  digest: z.string(),
});

export const workerInputSchema = z.object({
  version: z.literal(1),
  requestId: z.string(),
  tool: z.enum(["offload", "tingle"]),
  source: sourceCutSchema,
  task: z.union([z.object({ guidance: z.string().optional() }), z.object({ prompt: z.string() })]),
});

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

export const episodeRowSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  workspaceId: z.string(),
  sourceDigest: z.string(),
  slices: z.array(sourceSliceSchema),
  createdAt: z.number(),
});

export const factRowSchema = z.object({
  id: z.string(),
  episodeId: z.string(),
  body: z.string(),
  validAt: z.number(),
  invalidAt: z.number().nullable(),
  recordedAt: z.number(),
  supersedesId: z.string().nullable(),
  confidence: z.number(),
  citations: z.array(sourceRefSchema),
  tags: z.array(z.string()),
});

export const coreRowSchema = z.object({
  scopeSessionId: z.string(),
  revision: z.number().int().nonnegative(),
  body: z.string(),
  sourceRequestId: z.string(),
  citations: z.array(sourceRefSchema),
});

export const citedAnchorSchema = z.object({
  path: z.string(),
  symbol: z.string().nullable().optional(),
  commit: z.string().nullable().optional(),
  blobSha: z.string().nullable().optional(),
});

export const createNoteCandidateSchema = z.object({
  id: z.string().optional(),
  slug: z.string().optional(),
  kind: z.enum(["correction", "dead_end", "decision", "fact", "hypothesis"]).default("fact"),
  priority: z.enum(["high", "medium", "low"]).default("medium"),
  summary: z.string(),
  body: z.string(),
  anchors: z.array(citedAnchorSchema).default([]),
  citations: z.array(sourceRefSchema).default([]),
  links: z.array(z.object({ toNoteId: z.string(), relation: z.string() })).default([]),
  tags: z.array(z.string()).default([]),
  confidence: z.number().optional(),
  validAt: z.number().optional(),
  invalidAt: z
    .number()
    .nullish()
    .transform((v) => v ?? null),
  supersedesId: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
});

export const updateNoteCandidateSchema = z.object({
  noteId: z.string(),
  expectedRevision: z.number().int().positive(),
  slug: z.string().optional(),
  kind: z.enum(["correction", "dead_end", "decision", "fact", "hypothesis"]).optional(),
  priority: z.enum(["high", "medium", "low"]).optional(),
  summary: z.string().optional(),
  body: z.string().optional(),
  anchors: z.array(citedAnchorSchema).optional(),
  citations: z.array(sourceRefSchema).optional(),
  links: z.array(z.object({ toNoteId: z.string(), relation: z.string() })).optional(),
  tags: z.array(z.string()).optional(),
  confidence: z.number().optional(),
  validAt: z.number().optional(),
  invalidAt: z
    .number()
    .nullish()
    .transform((v) => (v === undefined ? undefined : v)),
});

export const retentionCandidateSchema = z.object({
  episode: z
    .object({
      id: z.string().optional(),
      requestId: z.string(),
      workspaceId: z.string(),
      callerSessionId: z.string().optional(),
      originTurnId: z.string().optional(),
      headCommit: z.string().optional(),
      sourceDigest: z.string(),
      slices: z.array(sourceSliceSchema),
    })
    .nullish()
    .transform((v) => v ?? null),
  notes: z.array(createNoteCandidateSchema).optional(),
  updates: z.array(updateNoteCandidateSchema).optional(),
  facts: z
    .array(
      z.object({
        body: z.string(),
        validAt: z.number().default(() => Date.now()),
        invalidAt: z
          .number()
          .nullish()
          .transform((v) => v ?? null),
        supersedesId: z
          .string()
          .nullish()
          .transform((v) => v ?? null),
        confidence: z.number().default(1),
        citations: z.array(sourceRefSchema),
        tags: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  core: z
    .object({
      expectedRevision: z.number().int().nonnegative(),
      next: z.object({
        scopeSessionId: z.string(),
        body: z.string(),
        sourceRequestId: z.string(),
        citations: z.array(sourceRefSchema),
      }),
    })
    .nullish()
    .transform((v) => v ?? null),
  emptyReason: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
});

export const citedPackSchema = z.object({
  snapshotRevision: z.number(),
  items: z.array(
    z.object({
      factId: z.string().optional(),
      noteId: z.string().optional(),
      slug: z.string().optional(),
      kind: z.enum(["correction", "dead_end", "decision", "fact", "hypothesis"]).optional(),
      priority: z.enum(["high", "medium", "low"]).optional(),
      summary: z.string().optional(),
      episodeId: z.string(),
      snippet: z.string(),
      score: z.number().optional(),
      revision: z.number().optional(),
      validAt: z.number(),
      invalidAt: z.number().nullable(),
      anchors: z.array(citedAnchorSchema).optional(),
      freshness: z.enum(["verified", "drifted", "missing_anchor", "unverified"]).optional(),
      driftedPaths: z.array(z.string()).optional(),
      citations: z.array(sourceRefSchema),
    }),
  ),
  tokenCount: z.number(),
});

export const findInputSchema = z.object({
  query: z.string(),
  kinds: z.array(z.enum(["correction", "dead_end", "decision", "fact", "hypothesis"])).optional(),
  paths: z.array(z.string()).optional(),
  limit: z.number().int().positive().max(50).default(10),
  tokenCeiling: z.number().int().positive().max(8000).optional(),
});

export const readInputSchema = z.object({
  episodeId: z.string().optional(),
  noteId: z.string().optional(),
  toc: z.boolean().optional(),
  limit: z.number().int().positive().max(200).optional(),
  verifyAnchorPath: z.string().optional(),
  verifySymbol: z.string().optional(),
});

export const commitInputSchema = z.object({
  requestId: z.string(),
  inputDigest: z.string(),
  contributionRevision: z.string().optional(),
  candidate: retentionCandidateSchema,
});

export const readCommitInputSchema = z.object({
  requestId: z.string(),
});

export const getCoreInputSchema = z.object({
  scopeSessionId: z.string(),
});

export type SourceRef = z.infer<typeof sourceRefSchema>;
export type SourceSlice = z.infer<typeof sourceSliceSchema>;
export type SourceCut = z.infer<typeof sourceCutSchema>;
export type WorkerInput = z.infer<typeof workerInputSchema>;
export type MemoryCommitRow = z.infer<typeof memoryCommitRowSchema>;
export type EpisodeRow = z.infer<typeof episodeRowSchema>;
export type FactRow = z.infer<typeof factRowSchema>;
export type CoreRow = z.infer<typeof coreRowSchema>;
export type RetentionCandidate = z.infer<typeof retentionCandidateSchema>;
export type CitedPack = z.infer<typeof citedPackSchema>;

export const offloadInputSchema = z.object({
  guidance: z.string().max(2000).optional(),
});

export const tingleInputSchema = z.object({
  prompt: z.string().max(2000),
});

export const retentionResultSchema = z.union([
  z.object({ kind: z.literal("retained"), commit: memoryCommitRowSchema }),
  z.object({ kind: z.literal("empty"), commit: memoryCommitRowSchema }),
]);

export const recallResultSchema = z.union([
  z.object({ kind: z.literal("hit"), pack: citedPackSchema }),
  z.object({ kind: z.literal("miss"), reason: z.string() }),
]);
