import type { ApprovalDecision, UiNode, UiStatus, UiTone } from "@inhuman.tools/harness-core";
import { z } from "zod";

import {
  DEFAULT_APPROVAL_OPTIONS,
  assertValidSlotRecord,
  type HarnessApprovalOption,
  type HarnessProtocolEvent,
  type HarnessRuntimePort,
  type RuntimeApprovalDecision,
  type RuntimeApprovalGrantInput,
  type RuntimeApprovalGrantScope,
  type UiSlotLimits,
} from "./port.js";

export const ACP_PROTOCOL_VERSION = 1;

export const JSON_RPC_ERROR_CODES = {
  INVALID_REQUEST: -32_600,
  METHOD_NOT_FOUND: -32_601,
  INVALID_PARAMS: -32_602,
  INTERNAL_ERROR: -32_603,
} as const;

const nonEmptyId = z.string().trim().min(1);

export const jsonRpcIdSchema = z.union([z.string(), z.number().int()]);
export type JsonRpcId = z.infer<typeof jsonRpcIdSchema>;

export const jsonRpcEnvelopeSchema = z.looseObject({
  jsonrpc: z.literal("2.0"),
  id: jsonRpcIdSchema.optional(),
  method: z.string().min(1),
  params: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
});

export const acpContentBlockSchema = z.union([
  z.looseObject({
    type: z.literal("text"),
    text: z.string(),
  }),
  z.looseObject({
    type: z.literal("resource_link"),
    uri: z.string().min(1),
    name: z.string().optional(),
  }),
]);

export const acpInitializeParamsSchema = z
  .looseObject({
    protocolVersion: z.number().int().positive(),
    clientCapabilities: z.record(z.string(), z.unknown()).optional(),
    clientInfo: z
      .looseObject({
        name: z.string(),
        version: z.string(),
      })
      .optional(),
  })
  .default({ protocolVersion: ACP_PROTOCOL_VERSION });

export const acpSessionNewParamsSchema = z
  .looseObject({
    cwd: z.string().min(1).optional(),
    projectId: nonEmptyId.optional(),
    bot: nonEmptyId.optional(),
    title: z.string().optional(),
    mcpServers: z.array(z.unknown()).optional(),
  })
  .default({});

export const acpSessionPromptParamsSchema = z.looseObject({
  sessionId: nonEmptyId,
  prompt: z.union([z.string(), z.array(acpContentBlockSchema).min(1)]),
  idempotencyKey: nonEmptyId.optional(),
});

export const acpSessionCancelParamsSchema = z.looseObject({
  sessionId: nonEmptyId,
  turnId: nonEmptyId,
});

export const acpPermissionModeSchema = z.enum(["manual", "auto", "yolo"]);

export const acpSessionSetModeParamsSchema = z.looseObject({
  sessionId: nonEmptyId,
  modeId: acpPermissionModeSchema,
});

export const acpPermissionGrantSchema = z.object({
  scope: z.enum(["session", "project", "bot", "global"]),
  subject: z.record(z.string(), z.unknown()).optional(),
  ttlMs: z.number().int().positive().nullable().optional(),
});

export const acpPermissionResponseParamsSchema = z.looseObject({
  sessionId: nonEmptyId,
  approvalId: nonEmptyId,
  outcome: z.union([
    z.looseObject({
      outcome: z.literal("selected"),
      optionId: nonEmptyId,
      decision: z.enum(["allow", "deny"]).optional(),
    }),
    z.looseObject({
      outcome: z.literal("cancelled"),
    }),
  ]),
  grant: acpPermissionGrantSchema.optional(),
  comment: z.string().optional(),
  widenPath: z.string().optional(),
  hideMcpTool: z.enum(["session", "always"]).optional(),
});

export const acpToolCallStatusSchema = z.enum(["pending", "in_progress", "completed", "failed"]);

export const acpPlanEntrySchema = z.object({
  content: z.string(),
  status: z.enum(["pending", "in_progress", "completed"]),
  priority: z.enum(["high", "medium", "low"]),
});
export type AcpPlanEntry = z.infer<typeof acpPlanEntrySchema>;

export const acpPermissionOptionKindSchema = z.enum(["allow_once", "allow_always", "reject_once"]);
export const acpPermissionOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().min(1),
  kind: acpPermissionOptionKindSchema,
});
export type AcpPermissionOption = z.infer<typeof acpPermissionOptionSchema>;

export const acpSessionUpdateSchema = z.discriminatedUnion("sessionUpdate", [
  z.object({
    sessionUpdate: z.literal("agent_message_chunk"),
    content: z.object({
      type: z.literal("text"),
      text: z.string(),
    }),
  }),
  z.object({
    sessionUpdate: z.literal("tool_call"),
    toolCallId: z.string(),
    title: z.string(),
    kind: z.string().optional(),
    status: acpToolCallStatusSchema,
    rawInput: z.unknown().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("tool_call_update"),
    toolCallId: z.string(),
    title: z.string().optional(),
    status: acpToolCallStatusSchema.optional(),
    rawOutput: z.unknown().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("plan"),
    entries: z.array(acpPlanEntrySchema),
  }),
  z.object({
    sessionUpdate: z.literal("current_mode_update"),
    currentModeId: acpPermissionModeSchema,
  }),
]);
export type AcpSessionUpdate = z.infer<typeof acpSessionUpdateSchema>;

export const acpSessionUpdateNotificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.literal("session/update"),
  params: z.object({
    sessionId: z.string(),
    update: acpSessionUpdateSchema,
  }),
});
export type AcpSessionUpdateNotification = z.infer<typeof acpSessionUpdateNotificationSchema>;

export const acpPermissionRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.string(),
  method: z.literal("session/request_permission"),
  params: z.object({
    sessionId: z.string(),
    approvalId: z.string(),
    title: z.string(),
    toolCall: z
      .object({
        toolCallId: z.string(),
        title: z.string().optional(),
      })
      .optional(),
    options: z.array(acpPermissionOptionSchema),
  }),
});
export type AcpPermissionRequest = z.infer<typeof acpPermissionRequestSchema>;

export const acpOutboundMessageSchema = z.union([acpSessionUpdateNotificationSchema, acpPermissionRequestSchema]);
export type AcpOutboundMessage = z.infer<typeof acpOutboundMessageSchema>;

export interface AcpJsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export type AcpJsonRpcResponse =
  | { readonly jsonrpc: "2.0"; readonly id: JsonRpcId; readonly result: unknown }
  | {
      readonly jsonrpc: "2.0";
      readonly id: JsonRpcId | null;
      readonly error: AcpJsonRpcErrorObject;
    };

export interface AcpAdapterOptions {
  readonly slotLimits?: UiSlotLimits;
  readonly agentInfo?: { readonly name: string; readonly version: string };
}

export interface AcpAdapter {
  handleMessage(raw: unknown): Promise<AcpJsonRpcResponse | null>;
  projectEvent(event: HarnessProtocolEvent): AcpOutboundMessage[];
  forwardEvent(event: HarnessProtocolEvent): AcpOutboundMessage[];
}

const KNOWN_ACP_METHODS = new Set([
  "initialize",
  "session/new",
  "session/prompt",
  "session/cancel",
  "session/set_mode",
  "session/permission_response",
]);

function jsonRpcOk(id: JsonRpcId, result: unknown): AcpJsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: JsonRpcId | null, code: number, message: string, data?: unknown): AcpJsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function promptToText(prompt: z.infer<typeof acpSessionPromptParamsSchema>["prompt"]): string {
  if (typeof prompt === "string") {
    return prompt;
  }
  return prompt.map((block) => (block.type === "text" ? block.text : (block.name ?? block.uri))).join("\n");
}

function optionIdToRuntimeDecision(optionId: string): RuntimeApprovalDecision | null {
  switch (optionId) {
    case "allow":
    case "allow_once":
    case "allow_session":
    case "allow_always": {
      return "allow";
    }
    case "deny":
    case "reject":
    case "reject_once":
    case "reject_always":
    case "cancelled": {
      return "deny";
    }
    default: {
      return null;
    }
  }
}

function optionIdToGrantScope(optionId: string): RuntimeApprovalGrantScope | undefined {
  switch (optionId) {
    case "allow_session": {
      return "session";
    }
    case "allow_always": {
      return "project";
    }
    default: {
      return undefined;
    }
  }
}

function approvalDecisionToOptionKind(decision: ApprovalDecision): z.infer<typeof acpPermissionOptionKindSchema> {
  switch (decision) {
    case "allow_once": {
      return "allow_once";
    }
    case "allow_session":
    case "allow_always": {
      return "allow_always";
    }
    case "deny": {
      return "reject_once";
    }
  }
}

function toAcpPermissionOption(option: HarnessApprovalOption): AcpPermissionOption {
  return {
    optionId: option.optionId,
    name: option.label,
    kind: approvalDecisionToOptionKind(option.decision),
  };
}

function mapUiStatusToPlanStatus(status: UiStatus): AcpPlanEntry["status"] {
  switch (status) {
    case "completed": {
      return "completed";
    }
    case "active":
    case "limbo": {
      return "in_progress";
    }
    case "pending":
    case "dropped":
    case "blocked":
    case "exhausted":
    case "failed": {
      return "pending";
    }
  }
}

function mapUiStatusToPriority(status: UiStatus | undefined): AcpPlanEntry["priority"] {
  switch (status) {
    case "blocked":
    case "exhausted":
    case "failed": {
      return "high";
    }
    case "active":
    case "limbo": {
      return "medium";
    }
    case "pending":
    case "completed":
    case "dropped":
    case undefined: {
      return "low";
    }
  }
}

function mapUiToneToPriority(tone: UiTone | undefined): AcpPlanEntry["priority"] {
  switch (tone) {
    case "danger":
    case "warning": {
      return "high";
    }
    case "info": {
      return "medium";
    }
    case "neutral":
    case "success":
    case "muted":
    case undefined: {
      return "low";
    }
  }
}

function collectPlanEntries(node: UiNode, out: AcpPlanEntry[]): void {
  switch (node.type) {
    case "empty":
    case "diff":
    case "action": {
      return;
    }
    case "text": {
      if (node.content.trim().length > 0) {
        out.push({
          content: node.content,
          status: "pending",
          priority: mapUiToneToPriority(node.tone),
        });
      }
      return;
    }
    case "badge": {
      if (node.label.trim().length > 0) {
        out.push({
          content: node.label,
          status: "pending",
          priority: mapUiToneToPriority(node.tone),
        });
      }
      return;
    }
    case "key_value": {
      out.push({
        content: `${node.key}: ${node.value}`,
        status: "pending",
        priority: mapUiToneToPriority(node.tone),
      });
      return;
    }
    case "status_item": {
      out.push({
        content: node.detail ? `${node.label}: ${node.detail}` : node.label,
        status: mapUiStatusToPlanStatus(node.status),
        priority: mapUiStatusToPriority(node.status),
      });
      return;
    }
    case "progress": {
      const derivedStatus: UiStatus =
        node.status ??
        (node.total !== undefined && node.current >= node.total
          ? "completed"
          : node.current > 0
            ? "active"
            : "pending");
      const ratio = node.total === undefined ? `${node.current}` : `${node.current}/${node.total}`;
      out.push({
        content: `${node.label} (${ratio})`,
        status: mapUiStatusToPlanStatus(derivedStatus),
        priority: mapUiStatusToPriority(derivedStatus),
      });
      return;
    }
    case "list": {
      for (const item of node.items) {
        collectPlanEntries(item, out);
      }
      return;
    }
    case "stack": {
      for (const child of node.children) {
        collectPlanEntries(child, out);
      }
      return;
    }
  }
}

function collectUiText(node: UiNode, out: string[]): void {
  switch (node.type) {
    case "empty":
    case "action": {
      return;
    }
    case "text": {
      if (node.content.trim().length > 0) out.push(node.content);
      return;
    }
    case "badge": {
      if (node.label.trim().length > 0) out.push(node.label);
      return;
    }
    case "key_value": {
      out.push(`${node.key}: ${node.value}`);
      return;
    }
    case "status_item": {
      out.push(node.detail ? `${node.label} [${node.status}]: ${node.detail}` : `${node.label} [${node.status}]`);
      return;
    }
    case "progress": {
      const ratio = node.total === undefined ? `${node.current}` : `${node.current}/${node.total}`;
      out.push(`${node.label} (${ratio})`);
      return;
    }
    case "diff": {
      out.push(node.label ? `diff ${node.label}` : "diff");
      return;
    }
    case "list": {
      for (const item of node.items) {
        collectUiText(item, out);
      }
      return;
    }
    case "stack": {
      for (const child of node.children) {
        collectUiText(child, out);
      }
      return;
    }
  }
}

function collectApprovalGroups(node: UiNode, groups: Map<string, AcpPermissionOption[]>, descriptions: string[]): void {
  switch (node.type) {
    case "action": {
      if (node.target.type !== "approval_decide") return;
      const existing = groups.get(node.target.approval_id);
      const option: AcpPermissionOption = {
        optionId: node.target.decision,
        name: node.label,
        kind: approvalDecisionToOptionKind(node.target.decision),
      };
      if (existing) {
        existing.push(option);
      } else {
        groups.set(node.target.approval_id, [option]);
      }
      return;
    }
    case "list": {
      for (const item of node.items) {
        collectApprovalGroups(item, groups, descriptions);
      }
      return;
    }
    case "stack": {
      for (const child of node.children) {
        collectApprovalGroups(child, groups, descriptions);
      }
      return;
    }
    case "empty":
    case "text":
    case "badge":
    case "status_item":
    case "key_value":
    case "progress":
    case "diff": {
      collectUiText(node, descriptions);
      return;
    }
  }
}

function sessionUpdateMessage(sessionId: string, update: AcpSessionUpdate): AcpOutboundMessage {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  };
}

function permissionRequestMessage(params: {
  sessionId: string;
  approvalId: string;
  title: string;
  toolCallId?: string;
  options: AcpPermissionOption[];
}): AcpPermissionRequest {
  return {
    jsonrpc: "2.0",
    id: `perm:${params.approvalId}`,
    method: "session/request_permission",
    params: {
      sessionId: params.sessionId,
      approvalId: params.approvalId,
      title: params.title,
      ...(params.toolCallId === undefined ? {} : { toolCall: { toolCallId: params.toolCallId } }),
      options: params.options,
    },
  };
}

/**
 * Create a strictly stateless ACP JSON-RPC 2.0 adapter over `HarnessRuntimePort`.
 *
 * Incoming messages dispatch 1:1 to `port`; outgoing notifications are pure
 * deterministic projections of `HarnessProtocolEvent` and validated `UiNode` slots.
 */
export function createAcpAdapter(
  port: HarnessRuntimePort,
  emit: (message: AcpOutboundMessage) => void,
  options: AcpAdapterOptions = {},
): AcpAdapter {
  const agentInfo = options.agentInfo ?? { name: "inhuman-harness", version: "0.1.0" };

  function projectEvent(event: HarnessProtocolEvent): AcpOutboundMessage[] {
    switch (event.type) {
      case "turn_started":
      case "turn_finished": {
        return [];
      }
      case "assistant_chunk": {
        return [
          sessionUpdateMessage(event.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: event.text },
          }),
        ];
      }
      case "tool_call": {
        return [
          sessionUpdateMessage(event.sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: event.toolCallId,
            title: event.title,
            ...(event.kind === undefined ? {} : { kind: event.kind }),
            status: event.status ?? "pending",
            ...(event.rawInput === undefined ? {} : { rawInput: event.rawInput }),
          }),
        ];
      }
      case "tool_call_update": {
        return [
          sessionUpdateMessage(event.sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: event.toolCallId,
            ...(event.title === undefined ? {} : { title: event.title }),
            ...(event.status === undefined ? {} : { status: event.status }),
            ...(event.rawOutput === undefined ? {} : { rawOutput: event.rawOutput }),
          }),
        ];
      }
      case "approval_requested": {
        const mappedOptions = (event.options ?? DEFAULT_APPROVAL_OPTIONS).map((option) =>
          toAcpPermissionOption(option),
        );
        return [
          permissionRequestMessage({
            sessionId: event.sessionId,
            approvalId: event.approvalId,
            title: event.title,
            toolCallId: event.toolCallId,
            options: mappedOptions,
          }),
        ];
      }
      case "slot_updated": {
        assertValidSlotRecord(event, options.slotLimits);
        switch (event.slot) {
          case "turn_progress": {
            const entries: AcpPlanEntry[] = [];
            collectPlanEntries(event.node, entries);
            return [sessionUpdateMessage(event.sessionId, { sessionUpdate: "plan", entries })];
          }
          case "approval_card": {
            const groups = new Map<string, AcpPermissionOption[]>();
            const descriptions: string[] = [];
            collectApprovalGroups(event.node, groups, descriptions);
            if (groups.size === 0) {
              return [];
            }
            const title = descriptions.length > 0 ? descriptions.join(" — ") : "Approval required";
            const messages: AcpOutboundMessage[] = [];
            for (const [approvalId, approvalOptions] of groups) {
              messages.push(
                permissionRequestMessage({
                  sessionId: event.sessionId,
                  approvalId,
                  title,
                  options: approvalOptions,
                }),
              );
            }
            return messages;
          }
          case "transcript_inline": {
            const parts: string[] = [];
            collectUiText(event.node, parts);
            if (parts.length === 0) {
              return [];
            }
            return [
              sessionUpdateMessage(event.sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: parts.join("\n") },
              }),
            ];
          }
          case "statusline_left":
          case "statusline_right":
          case "session_header":
          case "composer_cover":
          case "sidebar_panel": {
            return [];
          }
        }
      }
    }
  }

  function forwardEvent(event: HarnessProtocolEvent): AcpOutboundMessage[] {
    const messages = projectEvent(event);
    for (const message of messages) {
      emit(message);
    }
    return messages;
  }

  async function dispatchMethod(
    method: string,
    rawParams: unknown,
  ): Promise<{ ok: true; result: unknown } | { ok: false; code: number; message: string; data?: unknown }> {
    switch (method) {
      case "initialize": {
        const parsed = acpInitializeParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          return {
            ok: false,
            code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            message: "Invalid params for initialize",
            data: parsed.error.issues,
          };
        }
        return {
          ok: true,
          result: {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentCapabilities: {
              loadSession: false,
              promptCapabilities: {
                image: false,
                audio: false,
                embeddedContext: false,
              },
            },
            agentInfo,
          },
        };
      }
      case "session/new": {
        const parsed = acpSessionNewParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          return {
            ok: false,
            code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            message: "Invalid params for session/new",
            data: parsed.error.issues,
          };
        }
        let scope: { readonly kind: "project"; readonly projectId: string } | { readonly kind: "global" };
        let cwdPassthrough: string | undefined;
        if (parsed.data.projectId !== undefined) {
          scope = { kind: "project", projectId: parsed.data.projectId };
        } else if (parsed.data.cwd !== undefined) {
          if (port.projects !== undefined) {
            const resolved = await port.projects.resolve({ cwd: parsed.data.cwd });
            scope = { kind: "project", projectId: resolved.projectId };
          } else {
            scope = { kind: "global" };
            cwdPassthrough = parsed.data.cwd;
          }
        } else {
          scope = { kind: "global" };
        }
        const created = await port.sessions.create({
          scope,
          ...(cwdPassthrough === undefined ? {} : { cwd: cwdPassthrough }),
          ...(parsed.data.bot === undefined ? {} : { bot: parsed.data.bot }),
          ...(parsed.data.title === undefined ? {} : { title: parsed.data.title }),
        });
        return { ok: true, result: { sessionId: created.sessionId } };
      }
      case "session/prompt": {
        const parsed = acpSessionPromptParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          return {
            ok: false,
            code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            message: "Invalid params for session/prompt",
            data: parsed.error.issues,
          };
        }
        const started = await port.turns.start({
          sessionId: parsed.data.sessionId,
          prompt: promptToText(parsed.data.prompt),
          ...(parsed.data.idempotencyKey === undefined ? {} : { idempotencyKey: parsed.data.idempotencyKey }),
        });
        return { ok: true, result: { turnId: started.turnId } };
      }
      case "session/cancel": {
        const parsed = acpSessionCancelParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          return {
            ok: false,
            code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            message: "Invalid params for session/cancel",
            data: parsed.error.issues,
          };
        }
        await port.turns.cancel({
          sessionId: parsed.data.sessionId,
          turnId: parsed.data.turnId,
        });
        return { ok: true, result: {} };
      }
      case "session/set_mode": {
        const parsed = acpSessionSetModeParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          return {
            ok: false,
            code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            message: "Invalid params for session/set_mode",
            data: parsed.error.issues,
          };
        }
        const updated = await port.policy.setMode({
          sessionId: parsed.data.sessionId,
          mode: parsed.data.modeId,
        });
        emit(
          sessionUpdateMessage(parsed.data.sessionId, {
            sessionUpdate: "current_mode_update",
            currentModeId: updated.mode,
          }),
        );
        return { ok: true, result: { modeId: updated.mode } };
      }
      case "session/permission_response": {
        const parsed = acpPermissionResponseParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          return {
            ok: false,
            code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            message: "Invalid params for session/permission_response",
            data: parsed.error.issues,
          };
        }
        const decision =
          parsed.data.outcome.outcome === "cancelled"
            ? "deny"
            : (parsed.data.outcome.decision ?? optionIdToRuntimeDecision(parsed.data.outcome.optionId));
        if (decision === null) {
          return {
            ok: false,
            code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            message: `Unrecognized permission optionId "${parsed.data.outcome.outcome === "selected" ? parsed.data.outcome.optionId : "cancelled"}"`,
          };
        }
        let grant: RuntimeApprovalGrantInput | undefined = parsed.data.grant;
        if (grant === undefined && decision === "allow" && parsed.data.outcome.outcome === "selected") {
          const scope = optionIdToGrantScope(parsed.data.outcome.optionId);
          if (scope !== undefined) {
            grant = { scope };
          }
        }
        const decided = await port.approvals.decide({
          sessionId: parsed.data.sessionId,
          approvalId: parsed.data.approvalId,
          decision,
          ...(grant === undefined ? {} : { grant }),
          ...(parsed.data.comment === undefined ? {} : { comment: parsed.data.comment }),
          ...(parsed.data.widenPath === undefined ? {} : { widenPath: parsed.data.widenPath }),
          ...(parsed.data.hideMcpTool === undefined ? {} : { hideMcpTool: parsed.data.hideMcpTool }),
        });
        return { ok: true, result: decided };
      }
      default: {
        return {
          ok: false,
          code: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
          message: `Method not found: ${method}`,
        };
      }
    }
  }

  async function handleMessage(raw: unknown): Promise<AcpJsonRpcResponse | null> {
    const envelope = jsonRpcEnvelopeSchema.safeParse(raw);
    if (!envelope.success) {
      const candidateId =
        typeof raw === "object" && raw !== null && "id" in raw
          ? jsonRpcIdSchema.safeParse((raw as { id: unknown }).id)
          : null;
      return jsonRpcError(
        candidateId?.success ? candidateId.data : null,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        "Invalid JSON-RPC 2.0 request envelope",
        envelope.error.issues,
      );
    }

    const { id, method, params } = envelope.data;
    const isNotification = id === undefined;

    if (!KNOWN_ACP_METHODS.has(method)) {
      if (isNotification) return null;
      return jsonRpcError(id, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }

    try {
      const outcome = await dispatchMethod(method, params);
      if (isNotification) return null;
      if (!outcome.ok) {
        return jsonRpcError(id, outcome.code, outcome.message, outcome.data);
      }
      return jsonRpcOk(id, outcome.result);
    } catch (error) {
      if (isNotification) return null;
      const message = error instanceof Error ? error.message : String(error);
      return jsonRpcError(id, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, message);
    }
  }

  return {
    handleMessage,
    projectEvent,
    forwardEvent,
  };
}
