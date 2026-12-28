import {
  validateUiSlot,
  type ApprovalDecision,
  type SlotId,
  type TurnEndOutcome,
  type UiNode,
  type UiSlotValidationResult,
  type UiValidationError,
} from "@inhuman.tools/harness-core";

export interface UiSlotLimits {
  readonly maxDepth: number;
  readonly maxNodes: number;
}

export const DEFAULT_UI_SLOT_LIMITS: UiSlotLimits = {
  maxDepth: 8,
  maxNodes: 256,
};

export interface HarnessSlotRecord {
  readonly sessionId: string;
  readonly slot: SlotId;
  readonly ownerId: string;
  readonly revision: number;
  readonly node: UiNode;
}

export type HarnessToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export interface HarnessApprovalOption {
  readonly optionId: string;
  readonly label: string;
  readonly decision: ApprovalDecision;
}

export const DEFAULT_APPROVAL_OPTIONS: readonly HarnessApprovalOption[] = [
  { optionId: "allow_once", label: "Allow once", decision: "allow_once" },
  { optionId: "allow_session", label: "Allow for session", decision: "allow_session" },
  { optionId: "allow_always", label: "Allow always", decision: "allow_always" },
  { optionId: "deny", label: "Deny", decision: "deny" },
];

export type HarnessProtocolEvent =
  | {
      readonly type: "turn_started";
      readonly sessionId: string;
      readonly turnId: string;
    }
  | {
      readonly type: "turn_finished";
      readonly sessionId: string;
      readonly turnId: string;
      readonly outcome: TurnEndOutcome;
    }
  | {
      readonly type: "assistant_chunk";
      readonly sessionId: string;
      readonly turnId: string;
      readonly text: string;
    }
  | {
      readonly type: "tool_call";
      readonly sessionId: string;
      readonly turnId: string;
      readonly toolCallId: string;
      readonly title: string;
      readonly kind?: string;
      readonly status?: HarnessToolCallStatus;
      readonly rawInput?: unknown;
    }
  | {
      readonly type: "tool_call_update";
      readonly sessionId: string;
      readonly turnId: string;
      readonly toolCallId: string;
      readonly title?: string;
      readonly status?: HarnessToolCallStatus;
      readonly rawOutput?: unknown;
    }
  | {
      readonly type: "approval_requested";
      readonly sessionId: string;
      readonly turnId: string;
      readonly approvalId: string;
      readonly title: string;
      readonly toolCallId?: string;
      readonly options?: readonly HarnessApprovalOption[];
    }
  | ({
      readonly type: "slot_updated";
    } & HarnessSlotRecord);

export type RuntimeSessionScope =
  { readonly kind: "project"; readonly projectId: string } | { readonly kind: "global" };

export type RuntimePermissionMode = "manual" | "auto" | "yolo";

export type RuntimeApprovalDecision = "allow" | "deny";

export type RuntimeApprovalGrantScope = "session" | "project" | "bot" | "global";

export interface RuntimeApprovalGrantInput {
  readonly scope: RuntimeApprovalGrantScope;
  readonly subject?: Record<string, unknown>;
  readonly ttlMs?: number | null;
}

export interface RuntimeSessionCreateInput {
  readonly sessionId?: string;
  readonly scope: RuntimeSessionScope;
  readonly cwd?: string;
  readonly bot?: string;
  readonly title?: string;
}

export interface RuntimeTurnStartInput {
  readonly sessionId: string;
  readonly prompt: string;
  readonly idempotencyKey?: string;
}

export interface RuntimeTurnSteerInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly prompt: string;
}

export interface RuntimeTurnByIdInput {
  readonly sessionId: string;
  readonly turnId: string;
}

export interface RuntimeApprovalDecideInput {
  readonly sessionId: string;
  readonly approvalId: string;
  readonly decision: RuntimeApprovalDecision;
  readonly grant?: RuntimeApprovalGrantInput;
  readonly comment?: string;
  readonly widenPath?: string;
  readonly hideMcpTool?: "session" | "always";
}

export interface RuntimeApprovalDecideOutput {
  readonly settled: boolean;
  readonly reason?:
    | "not-pending"
    | "block"
    | "soft-deny-not-storable"
    | "subject-not-offered"
    | "folder-not-allowed"
    | "scope-unavailable";
  readonly grantId?: string;
  readonly ackId?: string;
}

export interface RuntimePolicySetModeInput {
  readonly sessionId: string;
  readonly mode: RuntimePermissionMode;
}

export interface RuntimePluginInvokeInput {
  readonly sessionId: string;
  readonly plugin: string;
  readonly action: string;
  readonly input: Record<string, unknown>;
}

export type RuntimePluginInvokeOutput =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string };

/**
 * Stateless transport port matching the daemon's `runtime.*` oRPC v2 procedures.
 *
 * Implementations forward commands directly to the authoritative runtime;
 * protocol adapters never maintain a mirror of session or approval state.
 */
export interface HarnessRuntimePort {
  readonly projects?: {
    resolve(input: { readonly cwd: string }): Promise<{ readonly projectId: string }>;
  };
  readonly sessions: {
    create(input: RuntimeSessionCreateInput): Promise<{ sessionId: string }>;
  };
  readonly turns: {
    start(input: RuntimeTurnStartInput): Promise<{ turnId: string }>;
    steer(input: RuntimeTurnSteerInput): Promise<{ ok: true }>;
    continue(input: RuntimeTurnByIdInput): Promise<{ ok: true }>;
    cancel(input: RuntimeTurnByIdInput): Promise<{ ok: true }>;
    rewind(input: RuntimeTurnByIdInput): Promise<{ turnId: string }>;
  };
  readonly approvals: {
    decide(input: RuntimeApprovalDecideInput): Promise<RuntimeApprovalDecideOutput>;
  };
  readonly policy: {
    setMode(input: RuntimePolicySetModeInput): Promise<{ mode: RuntimePermissionMode }>;
  };
  readonly plugins: {
    invoke(input: RuntimePluginInvokeInput): Promise<RuntimePluginInvokeOutput>;
  };
  subscribe?(sessionId: string, onEvent: (event: HarnessProtocolEvent) => void): () => void;
}

export class UiSlotValidationError extends Error {
  readonly slot: SlotId;
  readonly validationError: UiValidationError;

  constructor(slot: SlotId, validationError: UiValidationError) {
    super(`Invalid UI slot "${slot}": ${formatUiValidationError(validationError)}`);
    this.name = "UiSlotValidationError";
    this.slot = slot;
    this.validationError = validationError;
  }
}

function formatUiValidationError(error: UiValidationError): string {
  switch (error.code) {
    case "max_depth_exceeded": {
      return `depth ${error.depth} exceeds maxDepth ${error.max_depth}`;
    }
    case "max_nodes_exceeded": {
      return `node count ${error.nodes} exceeds maxNodes ${error.max_nodes}`;
    }
    case "empty_action_field": {
      return `action target field "${error.field}" must not be blank`;
    }
    case "invalid_action_args_json": {
      return `action args_json is invalid JSON (${error.detail})`;
    }
  }
}

/** Validate a slot record against `@inhuman.tools/harness-core`'s closed UI AST rules. */
export function validateSlotRecord(
  record: HarnessSlotRecord,
  limits: UiSlotLimits = DEFAULT_UI_SLOT_LIMITS,
): UiSlotValidationResult {
  return validateUiSlot({
    slot: record.slot,
    node: record.node,
    maxDepth: limits.maxDepth,
    maxNodes: limits.maxNodes,
  });
}

/** Validate a slot record and throw `UiSlotValidationError` on trust-boundary violations. */
export function assertValidSlotRecord(record: HarnessSlotRecord, limits: UiSlotLimits = DEFAULT_UI_SLOT_LIMITS): void {
  const result = validateSlotRecord(record, limits);
  if (!result.ok) {
    throw new UiSlotValidationError(record.slot, result.error);
  }
}
