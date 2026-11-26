import { z } from "zod";

/**
 * Ephemeral Presence WS wire frame definitions and transport keepalive (`ping` / `pong`).
 * Separated cleanly from durable Electric / LiveShape table lanes.
 */

export const presenceEntryTupleSchema = z.union([
  z.tuple([z.number().int(), z.record(z.string(), z.unknown()).nullable()]),
  z.tuple([z.number().int(), z.record(z.string(), z.unknown()).nullable(), z.number().int().nonnegative()]),
]);
export type PresenceEntryTuple = z.infer<typeof presenceEntryTupleSchema>;

export const presenceUpdateFrameSchema = z.object({
  kind: z.literal("presence/update"),
  room: z.string().trim().min(1).optional(),
  entries: z.array(presenceEntryTupleSchema),
});
export type PresenceUpdateFrame = z.infer<typeof presenceUpdateFrameSchema>;

export const presenceStateFrameSchema = z.object({
  kind: z.literal("presence/state"),
  room: z.string().trim().min(1).optional(),
  entries: z.array(presenceEntryTupleSchema),
});
export type PresenceStateFrame = z.infer<typeof presenceStateFrameSchema>;

export const presenceQueryFrameSchema = z.object({
  kind: z.literal("presence/query"),
  room: z.string().trim().min(1).optional(),
});
export type PresenceQueryFrame = z.infer<typeof presenceQueryFrameSchema>;

export const presenceFrameSchema = z.discriminatedUnion("kind", [
  presenceUpdateFrameSchema,
  presenceStateFrameSchema,
  presenceQueryFrameSchema,
]);
export type PresenceFrame = z.infer<typeof presenceFrameSchema>;

export const pingFrameSchema = z.object({
  kind: z.literal("ping"),
  ts: z.number().optional(),
});
export type PingFrame = z.infer<typeof pingFrameSchema>;

export const pongFrameSchema = z.object({
  kind: z.literal("pong"),
  ts: z.number().optional(),
});
export type PongFrame = z.infer<typeof pongFrameSchema>;
