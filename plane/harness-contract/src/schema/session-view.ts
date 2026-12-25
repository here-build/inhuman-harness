import { z } from "zod";

export const semanticTapeUserSpeechSchema = z.object({
  kind: z.literal("user_speech"),
  id: z.string(),
  text: z.string(),
  createdAtMs: z.number().int().nonnegative().optional(),
});

export const semanticTapeSteerSpeechSchema = z.object({
  kind: z.literal("steer_speech"),
  id: z.string(),
  text: z.string(),
  createdAtMs: z.number().int().nonnegative().optional(),
});

export const semanticTapeCompletionSchema = z.object({
  kind: z.literal("completion"),
  id: z.string(),
  text: z.string(),
  thinking: z.string().optional(),
  streaming: z.boolean().default(false),
  model: z.string().optional(),
  createdAtMs: z.number().int().nonnegative().optional(),
});

export const semanticTapeWorkCellStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "denied",
]);
export type SemanticTapeWorkCellStatus = z.infer<typeof semanticTapeWorkCellStatusSchema>;

export const semanticTapeWorkCellSchema = z.object({
  kind: z.literal("work_cell"),
  id: z.string(),
  tool: z.string(),
  status: semanticTapeWorkCellStatusSchema,
  summary: z.string(),
  detail: z.string().optional(),
  output: z.string().optional(),
  error: z.string().optional(),
  startedAtMs: z.number().int().nonnegative().optional(),
  endedAtMs: z.number().int().nonnegative().optional(),
});

export const semanticTapeRecallSchema = z.object({
  kind: z.literal("recall"),
  id: z.string(),
  summary: z.string(),
  source: z.string().optional(),
  detail: z.string().optional(),
  createdAtMs: z.number().int().nonnegative().optional(),
});

export const semanticTapeCompactSchema = z.object({
  kind: z.literal("compact"),
  id: z.string(),
  summary: z.string(),
  focus: z.string().optional(),
  compactedTurns: z.number().int().nonnegative().optional(),
  createdAtMs: z.number().int().nonnegative().optional(),
});

export const semanticTapeItemSchema = z.discriminatedUnion("kind", [
  semanticTapeUserSpeechSchema,
  semanticTapeSteerSpeechSchema,
  semanticTapeCompletionSchema,
  semanticTapeWorkCellSchema,
  semanticTapeRecallSchema,
  semanticTapeCompactSchema,
]);
export type SemanticTapeItem = z.infer<typeof semanticTapeItemSchema>;

export const sessionViewQueueEntrySchema = z.object({
  itemId: z.string().min(1),
  prompt: z.string(),
  createdAtMs: z.number().int().nonnegative().optional(),
});
export type SessionViewQueueEntry = z.infer<typeof sessionViewQueueEntrySchema>;

export const sessionViewSkillSummarySchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  location: z.string().optional(),
});
export type SessionViewSkillSummary = z.infer<typeof sessionViewSkillSummarySchema>;

export const sessionHeadViewRowSchema = z.object({
  /** Canonical primary key: `meta:<sessionId>`. */
  id: z.string().startsWith("meta:"),
  sessionId: z.string().min(1),
  projectId: z.string(),
  workspacePath: z.string(),
  title: z.string(),
  mode: z.enum(["assistant", "agentic"]),
  permissionMode: z.string(),
  resident: z.boolean(),
  headTurnId: z.string().nullable(),
  tipTurnId: z.string().nullable(),
  isHeadAtTip: z.boolean(),
  contextUsed: z.number().int().nonnegative(),
  contextLimit: z.number().int().nonnegative(),
  promptQueue: z.array(sessionViewQueueEntrySchema),
  steerQueue: z.array(sessionViewQueueEntrySchema),
  skills: z.array(sessionViewSkillSummarySchema),
});
export type SessionHeadViewRow = z.infer<typeof sessionHeadViewRowSchema>;

export const sessionTurnViewRowSchema = z.object({
  /** Canonical primary key: `turn:<turnId>`. */
  id: z.string().startsWith("turn:"),
  turnId: z.string().min(1),
  ordinal: z.number().int().nonnegative(),
  onHeadChain: z.boolean(),
  onTipChain: z.boolean(),
  isRewindPin: z.boolean(),
  running: z.boolean(),
  prompt: z.string(),
  startedAtMs: z.number().int().nonnegative(),
  items: z.array(semanticTapeItemSchema),
});
export type SessionTurnViewRow = z.infer<typeof sessionTurnViewRowSchema>;

export const sessionViewRowSchema = z.union([sessionHeadViewRowSchema, sessionTurnViewRowSchema]);
export type SessionViewRow = z.infer<typeof sessionViewRowSchema>;

export function sessionHeadViewRowId(sessionId: string): `meta:${string}` {
  return `meta:${sessionId}`;
}

export function sessionTurnViewRowId(turnId: string): `turn:${string}` {
  return `turn:${turnId}`;
}
