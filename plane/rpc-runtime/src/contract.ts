import { runtimeProc } from "@inhuman.tools/rpc-core";
import {
  askStoreInput,
  classIdSchema,
  classModeSchema,
  grantRowSchema,
  permissionModeSchema,
  policyExplainOutput,
  policyProbeSchema,
  sessionSettingsPatchSchema,
  turnAttachmentRefInput,
  turnVisualInput,
  userAttachmentIdentitySchema,
} from "@inhuman.tools/rpc-core/schemas";
import { z } from "zod";

import {
  commandExecuteResultSchema,
  commandsDescribeInput,
  commandsDescribeOutput,
  commandsExecuteInput,
} from "./schemas/commands.js";

export * from "./schemas/commands.js";

const id = z.string().trim().min(1);
const okTrue = z.object({ ok: z.literal(true) });

export const runtimeSessionScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("project"), projectId: id }).strict(),
  z.object({ kind: z.literal("global") }).strict(),
]);

export const sessionCreateInput = z
  .object({
    sessionId: id.optional(),
    scope: runtimeSessionScopeSchema,
    bot: id.optional(),
    title: z.string().optional(),
    settings: sessionSettingsPatchSchema.optional(),
  })
  .strict();

export const sessionRenameInput = z.object({ sessionId: id, title: z.string() }).strict();

export const sessionPatchSettingsInput = sessionSettingsPatchSchema.extend({
  sessionId: id,
});

export const sessionCompactInput = z
  .object({
    sessionId: id,
    focus: z.string().optional(),
    upToTurnId: id.optional(),
  })
  .strict();

export const turnStartInput = z
  .object({
    sessionId: id,
    prompt: z.string(),
    visuals: z.array(turnVisualInput).max(8).optional(),
    attachments: z.array(turnAttachmentRefInput).max(16).optional(),
    idempotencyKey: id.optional(),
  })
  .strict();

export const attachmentUploadInput = z
  .object({
    sessionId: id,
    file: z.file(),
  })
  .strict();

export const turnSteerInput = z.object({ sessionId: id, turnId: id, prompt: z.string() }).strict();
export const turnByIdInput = z.object({ sessionId: id, turnId: id }).strict();

export const queueEnqueueInput = z.object({ sessionId: id, prompt: z.string() }).strict();
export const queueSteerInput = z.object({ sessionId: id, itemId: id, targetTurnId: id }).strict();
export const queueRemoveInput = z.object({ sessionId: id, itemId: id }).strict();

export const approvalDecideInput = z
  .object({
    sessionId: id,
    approvalId: id,
    decision: z.enum(["allow", "deny"]),
    comment: z.string().optional(),
    widenPath: z.string().optional(),
    grant: askStoreInput.optional(),
    ackGrant: askStoreInput.optional(),
    hideMcpTool: z.enum(["session", "always"]).optional(),
  })
  .strict();

export const approvalDecideOutput = z.object({
  settled: z.boolean(),
  reason: z
    .enum([
      "not-pending",
      "block",
      "soft-deny-not-storable",
      "subject-not-offered",
      "folder-not-allowed",
      "scope-unavailable",
    ])
    .optional(),
  grantId: z.string().optional(),
  ackId: z.string().optional(),
  grant: grantRowSchema.optional(),
  ack: grantRowSchema.optional(),
});

export const sessionPolicyModeInput = z.object({ sessionId: id, mode: permissionModeSchema }).strict();
export const sessionPolicyClassModeInput = z
  .object({
    sessionId: id,
    classId: classIdSchema,
    mode: classModeSchema.nullable(),
  })
  .strict();

export const sessionPolicyExplainInput = z
  .object({
    sessionId: id,
    probe: policyProbeSchema,
    mode: permissionModeSchema.optional(),
    unattended: z.boolean().optional(),
  })
  .strict();

export const runtimePluginInvokeInput = z
  .object({
    sessionId: id,
    plugin: id,
    action: id,
    input: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

export const runtimePluginInvokeOutput = z.union([
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export const runtimeContract = {
  sessions: {
    create: runtimeProc({
      target: "kernel",
      method: "POST",
      path: "/runtime/sessions",
      summary: "Create a new session explicitly in project or global scope",
      tag: "runtime.sessions",
    })
      .input(sessionCreateInput)
      .output(z.object({ sessionId: z.string() })),

    rename: runtimeProc({
      target: "session",
      method: "PUT",
      path: "/runtime/sessions/{sessionId}/title",
      summary: "Set the session title",
      tag: "runtime.sessions",
      idempotent: true,
    })
      .input(sessionRenameInput)
      .output(z.object({ title: z.string() })),

    patchSettings: runtimeProc({
      target: "session",
      method: "PATCH",
      path: "/runtime/sessions/{sessionId}/settings",
      summary: "Update session-scoped settings (model, connection, reasoning effort, context, mode, MCP toggles)",
      tag: "runtime.sessions",
    })
      .input(sessionPatchSettingsInput)
      .output(okTrue),

    compact: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/compact",
      summary: "Compact the session context, optionally around a focus or turn boundary",
      tag: "runtime.sessions",
    })
      .input(sessionCompactInput)
      .output(z.object({ accepted: z.boolean(), reason: z.string().optional() })),
  },

  turns: {
    start: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/turns",
      summary: "Start a new turn in the session (conflicts if a turn is already running)",
      tag: "runtime.turns",
    })
      .input(turnStartInput)
      .output(z.object({ turnId: z.string() })),

    steer: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/turns/{turnId}/steer",
      summary: "Steer a specific running turn with an immediate message",
      tag: "runtime.turns",
    })
      .input(turnSteerInput)
      .output(okTrue),

    continue: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/turns/{turnId}/continue",
      summary: "Continue execution from a specific paused or interrupted turn",
      tag: "runtime.turns",
    })
      .input(turnByIdInput)
      .output(okTrue),

    cancel: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/turns/{turnId}/cancel",
      summary: "Cancel a specific running turn",
      tag: "runtime.turns",
    })
      .input(turnByIdInput)
      .output(okTrue),

    rewind: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/turns/{turnId}/rewind",
      summary: "Rewind the session back to before a specific turn",
      tag: "runtime.turns",
    })
      .input(turnByIdInput)
      .output(z.object({ turnId: z.string() })),

    retry: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/turns/{turnId}/retry",
      summary: "Retry a specific terminal turn (conflicts if not the head turn)",
      tag: "runtime.turns",
    })
      .input(turnByIdInput)
      .output(z.object({ turnId: z.string() })),
  },

  attachments: {
    upload: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/attachments",
      summary: "Upload a file attachment into the session for use in subsequent turns",
      tag: "runtime.attachments",
    })
      .input(attachmentUploadInput)
      .output(userAttachmentIdentitySchema),
  },

  queue: {
    enqueue: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/queue",
      summary: "Enqueue a follow-up prompt into the session queue",
      tag: "runtime.queue",
    })
      .input(queueEnqueueInput)
      .output(z.object({ itemId: z.string() })),

    steer: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/queue/{itemId}/steer",
      summary: "Promote a specific queued prompt item to steer an active turn",
      tag: "runtime.queue",
    })
      .input(queueSteerInput)
      .output(z.object({ promoted: z.boolean() })),

    remove: runtimeProc({
      target: "session",
      method: "DELETE",
      path: "/runtime/sessions/{sessionId}/queue/{itemId}",
      summary: "Remove a specific queued prompt item by itemId",
      tag: "runtime.queue",
    })
      .input(queueRemoveInput)
      .output(z.object({ removed: z.boolean() })),
  },

  approvals: {
    decide: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/approvals/{approvalId}/decide",
      summary: "Settle a pending ask, ack, or combined human approval by approvalId",
      tag: "runtime.approvals",
    })
      .input(approvalDecideInput)
      .output(approvalDecideOutput),
  },

  policy: {
    setMode: runtimeProc({
      target: "session",
      method: "PUT",
      path: "/runtime/sessions/{sessionId}/policy/mode",
      summary: "Set this session's standing permission mode",
      tag: "runtime.policy",
      idempotent: true,
    })
      .input(sessionPolicyModeInput)
      .output(z.object({ mode: permissionModeSchema })),

    setClassMode: runtimeProc({
      target: "session",
      method: "PUT",
      path: "/runtime/sessions/{sessionId}/policy/classes/{classId}",
      summary: "Set or clear one policy class override strictly for this session",
      tag: "runtime.policy",
      idempotent: true,
    })
      .input(sessionPolicyClassModeInput)
      .output(z.object({ effectiveMode: classModeSchema.nullable() })),

    explain: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/policy/explain",
      summary: "Dry-run policy evaluation explaining the outcome of a hypothetical call",
      tag: "runtime.policy",
    })
      .input(sessionPolicyExplainInput)
      .output(policyExplainOutput),
  },

  plugins: {
    invoke: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/plugins/{plugin}/actions/{action}",
      summary: "Invoke a session-scoped plugin action",
      tag: "runtime.plugins",
    })
      .input(runtimePluginInvokeInput)
      .output(runtimePluginInvokeOutput),
  },

  commands: {
    describe: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/commands/describe",
      summary: "List the merged command catalog for a session and optionally describe one command surface",
      tag: "runtime.commands",
    })
      .input(commandsDescribeInput)
      .output(commandsDescribeOutput),

    execute: runtimeProc({
      target: "session",
      method: "POST",
      path: "/runtime/sessions/{sessionId}/commands/execute",
      summary: "Execute a session slash command or surface action",
      tag: "runtime.commands",
    })
      .input(commandsExecuteInput)
      .output(commandExecuteResultSchema),
  },
};

export type RuntimeContract = typeof runtimeContract;
