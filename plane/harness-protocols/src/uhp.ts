import type { SlotId, UiNode } from "@inhuman.tools/harness-core";
import { z } from "zod";

import {
  DEFAULT_APPROVAL_OPTIONS,
  assertValidSlotRecord,
  type HarnessApprovalOption,
  type HarnessProtocolEvent,
  type HarnessRuntimePort,
  type HarnessToolCallStatus,
  type RuntimeApprovalDecideOutput,
  type RuntimePluginInvokeOutput,
  type UiSlotLimits,
} from "./port.js";

const nonEmptyId = z.string().trim().min(1);

export const uhpSessionScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("project"), projectId: nonEmptyId }).strict(),
  z.object({ kind: z.literal("global") }).strict(),
]);

export const uhpCreateRunRequestSchema = z
  .object({
    type: z.literal("createRun"),
    sessionId: nonEmptyId.optional(),
    scope: uhpSessionScopeSchema,
    prompt: z.string().optional(),
    bot: nonEmptyId.optional(),
    title: z.string().optional(),
    idempotencyKey: nonEmptyId.optional(),
  })
  .strict();

export const uhpContinueRunRequestSchema = z
  .object({
    type: z.literal("continueRun"),
    sessionId: nonEmptyId,
    turnId: nonEmptyId,
  })
  .strict();

export const uhpSteerRunRequestSchema = z
  .object({
    type: z.literal("steerRun"),
    sessionId: nonEmptyId,
    turnId: nonEmptyId,
    prompt: z.string(),
  })
  .strict();

export const uhpCancelRunRequestSchema = z
  .object({
    type: z.literal("cancelRun"),
    sessionId: nonEmptyId,
    turnId: nonEmptyId,
  })
  .strict();

export const uhpDecideApprovalRequestSchema = z
  .object({
    type: z.literal("decideApproval"),
    sessionId: nonEmptyId,
    approvalId: nonEmptyId,
    decision: z.enum(["allow", "deny"]),
    comment: z.string().optional(),
    widenPath: z.string().optional(),
    hideMcpTool: z.enum(["session", "always"]).optional(),
  })
  .strict();

export const uhpInvokePluginActionRequestSchema = z
  .object({
    type: z.literal("invokePluginAction"),
    sessionId: nonEmptyId,
    plugin: nonEmptyId,
    action: nonEmptyId,
    input: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const uhpRequestSchema = z.discriminatedUnion("type", [
  uhpCreateRunRequestSchema,
  uhpContinueRunRequestSchema,
  uhpSteerRunRequestSchema,
  uhpCancelRunRequestSchema,
  uhpDecideApprovalRequestSchema,
  uhpInvokePluginActionRequestSchema,
]);
export type UhpRequest = z.infer<typeof uhpRequestSchema>;

export type UhpResponse =
  | {
      readonly type: "createRun";
      readonly sessionId: string;
      readonly turnId: string | null;
    }
  | { readonly type: "continueRun"; readonly ok: true }
  | { readonly type: "steerRun"; readonly ok: true }
  | { readonly type: "cancelRun"; readonly ok: true }
  | ({ readonly type: "decideApproval" } & RuntimeApprovalDecideOutput)
  | { readonly type: "invokePluginAction"; readonly result: RuntimePluginInvokeOutput };

export const uhpSlotIdSchema = z.enum([
  "statusline_left",
  "statusline_right",
  "session_header",
  "turn_progress",
  "composer_cover",
  "approval_card",
  "sidebar_panel",
  "transcript_inline",
]);

export const uhpToolCallStatusSchema = z.enum(["pending", "in_progress", "completed", "failed"]);

export const uhpApprovalOptionSchema = z.object({
  optionId: z.string().min(1),
  label: z.string().min(1),
  decision: z.enum(["allow_once", "allow_session", "allow_always", "deny"]),
});

export const uhpStreamEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("run.started"),
    sessionId: z.string(),
    turnId: z.string(),
  }),
  z.object({
    type: z.literal("run.delta"),
    sessionId: z.string(),
    turnId: z.string(),
    text: z.string(),
  }),
  z.object({
    type: z.literal("run.tool"),
    sessionId: z.string(),
    turnId: z.string(),
    toolCallId: z.string(),
    phase: z.enum(["start", "update"]),
    title: z.string().optional(),
    kind: z.string().optional(),
    status: uhpToolCallStatusSchema.optional(),
    rawInput: z.unknown().optional(),
    rawOutput: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("run.approval_required"),
    sessionId: z.string(),
    turnId: z.string(),
    approvalId: z.string(),
    title: z.string(),
    toolCallId: z.string().optional(),
    options: z.array(uhpApprovalOptionSchema),
  }),
  z.object({
    type: z.literal("run.slot"),
    sessionId: z.string(),
    slot: uhpSlotIdSchema,
    ownerId: z.string(),
    revision: z.number().int().nonnegative(),
    node: z.custom<UiNode>((value) => typeof value === "object" && value !== null && "type" in value),
  }),
  z.object({
    type: z.literal("run.completed"),
    sessionId: z.string(),
    turnId: z.string(),
  }),
  z.object({
    type: z.literal("run.failed"),
    sessionId: z.string(),
    turnId: z.string(),
    message: z.string(),
  }),
  z.object({
    type: z.literal("run.cancelled"),
    sessionId: z.string(),
    turnId: z.string(),
    reason: z.string(),
  }),
]);

export type UhpStreamEvent =
  | { readonly type: "run.started"; readonly sessionId: string; readonly turnId: string }
  | {
      readonly type: "run.delta";
      readonly sessionId: string;
      readonly turnId: string;
      readonly text: string;
    }
  | {
      readonly type: "run.tool";
      readonly sessionId: string;
      readonly turnId: string;
      readonly toolCallId: string;
      readonly phase: "start" | "update";
      readonly title?: string;
      readonly kind?: string;
      readonly status?: HarnessToolCallStatus;
      readonly rawInput?: unknown;
      readonly rawOutput?: unknown;
    }
  | {
      readonly type: "run.approval_required";
      readonly sessionId: string;
      readonly turnId: string;
      readonly approvalId: string;
      readonly title: string;
      readonly toolCallId?: string;
      readonly options: readonly HarnessApprovalOption[];
    }
  | {
      readonly type: "run.slot";
      readonly sessionId: string;
      readonly slot: SlotId;
      readonly ownerId: string;
      readonly revision: number;
      readonly node: UiNode;
    }
  | { readonly type: "run.completed"; readonly sessionId: string; readonly turnId: string }
  | {
      readonly type: "run.failed";
      readonly sessionId: string;
      readonly turnId: string;
      readonly message: string;
    }
  | {
      readonly type: "run.cancelled";
      readonly sessionId: string;
      readonly turnId: string;
      readonly reason: string;
    };

export interface UhpAdapterOptions {
  readonly slotLimits?: UiSlotLimits;
}

export interface UhpAdapter {
  dispatch(request: UhpRequest): Promise<UhpResponse>;
  projectEvent(event: HarnessProtocolEvent): UhpStreamEvent | null;
}

/**
 * Create a strictly stateless UHP v1 adapter over `HarnessRuntimePort`.
 *
 * All requests map 1:1 to `port` calls and all events are pure projections of
 * `HarnessProtocolEvent`, validating `slot_updated` payloads via `validateUiSlot`.
 */
export function createUhpAdapter(port: HarnessRuntimePort, options: UhpAdapterOptions = {}): UhpAdapter {
  async function dispatch(rawRequest: UhpRequest): Promise<UhpResponse> {
    const request = uhpRequestSchema.parse(rawRequest);
    switch (request.type) {
      case "createRun": {
        const created = await port.sessions.create({
          scope: request.scope,
          ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
          ...(request.bot === undefined ? {} : { bot: request.bot }),
          ...(request.title === undefined ? {} : { title: request.title }),
        });
        if (request.prompt === undefined) {
          return { type: "createRun", sessionId: created.sessionId, turnId: null };
        }
        const started = await port.turns.start({
          sessionId: created.sessionId,
          prompt: request.prompt,
          ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
        });
        return { type: "createRun", sessionId: created.sessionId, turnId: started.turnId };
      }
      case "continueRun": {
        await port.turns.continue({
          sessionId: request.sessionId,
          turnId: request.turnId,
        });
        return { type: "continueRun", ok: true };
      }
      case "steerRun": {
        await port.turns.steer({
          sessionId: request.sessionId,
          turnId: request.turnId,
          prompt: request.prompt,
        });
        return { type: "steerRun", ok: true };
      }
      case "cancelRun": {
        await port.turns.cancel({
          sessionId: request.sessionId,
          turnId: request.turnId,
        });
        return { type: "cancelRun", ok: true };
      }
      case "decideApproval": {
        const decided = await port.approvals.decide({
          sessionId: request.sessionId,
          approvalId: request.approvalId,
          decision: request.decision,
          ...(request.comment === undefined ? {} : { comment: request.comment }),
          ...(request.widenPath === undefined ? {} : { widenPath: request.widenPath }),
          ...(request.hideMcpTool === undefined ? {} : { hideMcpTool: request.hideMcpTool }),
        });
        return { type: "decideApproval", ...decided };
      }
      case "invokePluginAction": {
        const result = await port.plugins.invoke({
          sessionId: request.sessionId,
          plugin: request.plugin,
          action: request.action,
          input: request.input ?? {},
        });
        return { type: "invokePluginAction", result };
      }
    }
  }

  function projectEvent(event: HarnessProtocolEvent): UhpStreamEvent | null {
    switch (event.type) {
      case "turn_started": {
        return {
          type: "run.started",
          sessionId: event.sessionId,
          turnId: event.turnId,
        };
      }
      case "assistant_chunk": {
        return {
          type: "run.delta",
          sessionId: event.sessionId,
          turnId: event.turnId,
          text: event.text,
        };
      }
      case "tool_call": {
        return {
          type: "run.tool",
          sessionId: event.sessionId,
          turnId: event.turnId,
          toolCallId: event.toolCallId,
          phase: "start",
          title: event.title,
          ...(event.kind === undefined ? {} : { kind: event.kind }),
          ...(event.status === undefined ? {} : { status: event.status }),
          ...(event.rawInput === undefined ? {} : { rawInput: event.rawInput }),
        };
      }
      case "tool_call_update": {
        return {
          type: "run.tool",
          sessionId: event.sessionId,
          turnId: event.turnId,
          toolCallId: event.toolCallId,
          phase: "update",
          ...(event.title === undefined ? {} : { title: event.title }),
          ...(event.status === undefined ? {} : { status: event.status }),
          ...(event.rawOutput === undefined ? {} : { rawOutput: event.rawOutput }),
        };
      }
      case "approval_requested": {
        return {
          type: "run.approval_required",
          sessionId: event.sessionId,
          turnId: event.turnId,
          approvalId: event.approvalId,
          title: event.title,
          ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
          options: [...(event.options ?? DEFAULT_APPROVAL_OPTIONS)],
        };
      }
      case "slot_updated": {
        assertValidSlotRecord(event, options.slotLimits);
        return {
          type: "run.slot",
          sessionId: event.sessionId,
          slot: event.slot,
          ownerId: event.ownerId,
          revision: event.revision,
          node: event.node,
        };
      }
      case "turn_finished": {
        switch (event.outcome.kind) {
          case "completed": {
            return {
              type: "run.completed",
              sessionId: event.sessionId,
              turnId: event.turnId,
            };
          }
          case "cancelled": {
            return {
              type: "run.cancelled",
              sessionId: event.sessionId,
              turnId: event.turnId,
              reason: event.outcome.reason,
            };
          }
          case "failed":
          case "interrupted": {
            return {
              type: "run.failed",
              sessionId: event.sessionId,
              turnId: event.turnId,
              message: event.outcome.message,
            };
          }
        }
      }
    }
  }

  return {
    dispatch,
    projectEvent,
  };
}
