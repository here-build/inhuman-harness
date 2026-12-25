import type {
  SlotId as CoreSlotId,
  UiNode as CoreUiNode,
} from "@inhuman.tools/harness-core";
import { z } from "zod";

export const SLOT_IDS = [
  "statusline_left",
  "statusline_right",
  "session_header",
  "turn_progress",
  "composer_cover",
  "approval_card",
  "sidebar_panel",
  "transcript_inline",
] as const satisfies readonly CoreSlotId[];

export const slotIdSchema = z.enum(SLOT_IDS);
export type SlotId = z.infer<typeof slotIdSchema>;

export const uiToneSchema = z.enum(["neutral", "info", "success", "warning", "danger", "muted"]);
export type UiTone = z.infer<typeof uiToneSchema>;

export const uiStatusSchema = z.enum([
  "pending",
  "active",
  "limbo",
  "completed",
  "dropped",
  "blocked",
  "exhausted",
  "failed",
]);
export type UiStatus = z.infer<typeof uiStatusSchema>;

export const stackDirectionSchema = z.enum(["vertical", "horizontal"]);
export type StackDirection = z.infer<typeof stackDirectionSchema>;

export const uiGapSchema = z.enum(["none", "tight", "normal"]);
export type UiGap = z.infer<typeof uiGapSchema>;

export const approvalDecisionSchema = z.enum(["allow_once", "allow_session", "allow_always", "deny"]);
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

export const uiActionTargetSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("plugin_invoke"),
    plugin: z.string(),
    action: z.string(),
    args_json: z.string().optional(),
  }),
  z.object({
    type: z.literal("approval_decide"),
    approval_id: z.string(),
    decision: approvalDecisionSchema,
  }),
]);
export type UiActionTarget = z.infer<typeof uiActionTargetSchema>;

export const uiNodeSchema: z.ZodType<CoreUiNode> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("empty") }),
    z.object({
      type: z.literal("text"),
      content: z.string(),
      tone: uiToneSchema.optional(),
    }),
    z.object({
      type: z.literal("badge"),
      label: z.string(),
      tone: uiToneSchema.optional(),
    }),
    z.object({
      type: z.literal("status_item"),
      label: z.string(),
      status: uiStatusSchema,
      detail: z.string().optional(),
    }),
    z.object({
      type: z.literal("key_value"),
      key: z.string(),
      value: z.string(),
      tone: uiToneSchema.optional(),
    }),
    z.object({
      type: z.literal("progress"),
      label: z.string(),
      current: z.number(),
      total: z.number().optional(),
      status: uiStatusSchema.optional(),
    }),
    z.object({
      type: z.literal("list"),
      items: z.array(uiNodeSchema),
      ordered: z.boolean().optional(),
    }),
    z.object({
      type: z.literal("diff"),
      before: z.string(),
      after: z.string(),
      label: z.string().optional(),
    }),
    z.object({
      type: z.literal("action"),
      label: z.string(),
      target: uiActionTargetSchema,
      tone: uiToneSchema.optional(),
      disabled: z.boolean().optional(),
    }),
    z.object({
      type: z.literal("stack"),
      direction: stackDirectionSchema,
      gap: uiGapSchema.optional(),
      children: z.array(uiNodeSchema),
    }),
  ]),
);
export type UiNode = z.infer<typeof uiNodeSchema>;

export const uiSlotRowSchema = z.object({
  id: z.string(),
  kernelId: z.string(),
  sessionId: z.string(),
  slotId: slotIdSchema,
  ownerId: z.string(),
  revision: z.number().int(),
  nodeJson: z.string(),
  updatedAtMs: z.number().int(),
});
