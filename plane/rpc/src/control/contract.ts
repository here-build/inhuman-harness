import { controlProc, flowResult } from "../index.js";
import {
  blobVacuumOutput,
  botSpecBodySchema,
  classIdSchema,
  classModeSchema,
  grantRowSchema,
  grantScopeSchema,
  grantSubjectSchema,
  mcpRegistryHitSchema,
  permissionModeSchema,
  projectKindSchema,
  reasoningEffortSchema,
  skillSpecBodySchema,
} from "../schemas.js";
import { z } from "zod";

const id = z.string().trim().min(1);
const jsonObject = z.record(z.string(), z.unknown());
const okTrue = z.object({ ok: z.literal(true) });
const emptyInput = z.object({}).strict();

export const kernelPatchConfigInput = z
  .object({
    compact: z.string().optional(),
    compactKeepTurns: z.number().int().positive().optional(),
    compactTriggers: z.object({ hard: z.string().optional(), soft: z.string().optional() }).optional(),
    contextGlowRemaining: z.string().optional(),
    autoModeClassifier: z.string().optional(),
    defaultPermissionMode: permissionModeSchema.optional(),
    approvalAskThrottleMs: z.number().finite().nonnegative().optional(),
    shellTailBytes: z.number().finite().nonnegative().optional(),
    superKey: z.enum(["ctrl", "cmd"]).optional(),
    hideFloorTools: z.boolean().optional(),
    statusline: z.string().optional(),
    statuslineRefresh: z.string().optional(),
    speculativePolicyProcessingTools: z.number().finite().nonnegative().optional(),
    textOnlyContinue: z.boolean().optional(),
    retryMaxAttempts: z.number().int().nonnegative().optional(),
    retryBackgroundMaxAttempts: z.number().int().nonnegative().optional(),
    retryMaxMs: z.number().int().nonnegative().optional(),
    authorization: jsonObject.nullable().optional(),
    defaultModel: z.string().nullable().optional(),
    defaultConnectionId: z.string().nullable().optional(),
    defaultReasoningEffort: reasoningEffortSchema.nullable().optional(),
    defaultContext: z.string().nullable().optional(),
    judgeConnectionId: z.string().nullable().optional(),
    judgeModel: z.string().nullable().optional(),
    decisionConnectionId: z.string().nullable().optional(),
    decisionModel: z.string().nullable().optional(),
    embeddingMode: z.enum(["off", "local", "api"]).nullable().optional(),
    embeddingConnectionId: z.string().nullable().optional(),
    embeddingModel: z.string().nullable().optional(),
    summaryConnectionId: z.string().nullable().optional(),
    summaryModel: z.string().nullable().optional(),
    auxiliaryOnboardingDone: z.boolean().nullable().optional(),
    webSearchConnectionId: z.string().nullable().optional(),
    webExtractConnectionId: z.string().nullable().optional(),
    webKeylessFallback: z.boolean().nullable().optional(),
  })
  .strict();

export const projectCreateInput = z
  .object({
    projectId: id.optional(),
    kind: projectKindSchema.default("local"),
    workspacePath: id.optional(),
    title: z.string().optional(),
    enabledPlugins: z.array(id).optional(),
    pluginConfigs: z.record(z.string(), jsonObject).optional(),
  })
  .strict();

export const projectPatchInput = z
  .object({
    projectId: id,
    title: z.string().optional(),
    workspacePath: id.optional(),
    enabledPlugins: z.array(id).optional(),
    pluginConfigs: z.record(z.string(), jsonObject).optional(),
    defaultPermissionMode: permissionModeSchema.nullable().optional(),
    defaultModel: z.string().nullable().optional(),
    defaultConnectionId: z.string().nullable().optional(),
    defaultReasoningEffort: reasoningEffortSchema.nullable().optional(),
    defaultContext: z.string().nullable().optional(),
  })
  .strict();

export const projectDeleteInput = z.object({ projectId: id }).strict();

export const projectSetClassModeInput = z
  .object({
    projectId: id,
    classId: classIdSchema,
    mode: classModeSchema.nullable(),
  })
  .strict();

export const projectSkillUpsertInput = skillSpecBodySchema.extend({ projectId: id, name: id });
export const projectSkillDeleteInput = z.object({ projectId: id, name: id }).strict();

export const projectBotUpsertInput = botSpecBodySchema.extend({ projectId: id, name: id });
export const projectBotDeleteInput = z.object({ projectId: id, name: id }).strict();

export const projectPluginInvokeInput = z
  .object({
    projectId: id,
    plugin: id,
    action: id,
    input: jsonObject.default({}),
  })
  .strict();

export const sessionEvalInput = z
  .object({
    sessionId: id,
    requestId: id,
    expr: z.string(),
    source: z.string().optional(),
    sourcePath: id.optional(),
    policy: z.string().trim().optional().default("auto"),
  })
  .refine((value) => value.source === undefined || value.sourcePath !== undefined, {
    message: "source requires sourcePath",
  });

export const sessionEvalOutput = z.union([
  z.object({ ok: z.literal(true), turnId: z.string(), programId: z.string() }),
  z.object({ ok: z.literal(false), code: z.literal("policy_unavailable"), text: z.string() }),
]);

export const sessionCancelEvalInput = z.object({ sessionId: id, requestId: id }).strict();
export const sessionSetResidentInput = z.object({ sessionId: id, resident: z.boolean() }).strict();
export const sessionVacuumBlobsInput = z.object({ sessionId: id, dryRun: z.boolean().optional() }).strict();

export const connectionCreateInput = z
  .object({
    source: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("driver"), driver: id }).strict(),
      z.object({ kind: z.literal("mcp"), input: z.string().optional() }).strict(),
    ]),
    name: z.string().optional(),
    settings: jsonObject.optional(),
    secrets: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const connectionPatchInput = z
  .object({
    connectionId: id,
    name: id.optional(),
    enabled: z.boolean().optional(),
    settings: jsonObject.optional(),
    excludedTools: z.array(id).optional(),
  })
  .strict();

export const connectionByIdInput = z.object({ connectionId: id }).strict();

export const grantCreateInput = z
  .object({
    kind: z.enum(["grant", "ack"]).default("grant"),
    scope: grantScopeSchema,
    scopeKey: z.string().optional(),
    subject: grantSubjectSchema,
    ttlMs: z.number().int().positive().optional(),
  })
  .strict();

export const grantCreateOutput = z.union([
  z.object({ ok: z.literal(true), grantId: z.string(), row: grantRowSchema }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(["fenced-path", "invalid-scope", "unknown-session", "subject-not-allowed"]),
  }),
]);

export const grantRevokeInput = z.object({ grantId: id }).strict();

export const pluginPatchInput = z
  .object({
    plugin: id,
    enabled: z.boolean().optional(),
    foreground: z.boolean().optional(),
  })
  .refine((row) => row.enabled !== undefined || row.foreground !== undefined, {
    message: "enabled or foreground is required",
  });

export const kernelPluginInvokeInput = z
  .object({
    plugin: id,
    action: id,
    input: jsonObject.default({}),
  })
  .strict();

export const controlPluginInvokeOutput = z.union([
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export const kernelSkillUpsertInput = skillSpecBodySchema.extend({ name: id });
export const kernelSkillDeleteInput = z.object({ name: id }).strict();

export const kernelBotUpsertInput = botSpecBodySchema.extend({ name: id });
export const kernelBotDeleteInput = z.object({ name: id }).strict();

export const registrySearchMcpInput = z
  .object({
    query: id,
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

export const controlContract = {
  kernel: {
    patchConfig: controlProc({
      target: "kernel",
      method: "PATCH",
      path: "/control/kernel/config",
      summary: "Update kernel configuration and kernel-wide defaults",
      tag: "control.kernel",
    })
      .input(kernelPatchConfigInput)
      .output(okTrue),
  },

  projects: {
    create: controlProc({
      target: "kernel",
      method: "POST",
      path: "/control/projects",
      summary: "Register or provision a project workspace explicitly",
      tag: "control.projects",
    })
      .input(projectCreateInput)
      .output(z.object({ projectId: z.string() })),

    patch: controlProc({
      target: "project",
      method: "PATCH",
      path: "/control/projects/{projectId}",
      summary: "Update a project's overlay, enabled plugins, plugin configs, and defaults",
      tag: "control.projects",
    })
      .input(projectPatchInput)
      .output(okTrue),

    delete: controlProc({
      target: "project",
      method: "DELETE",
      path: "/control/projects/{projectId}",
      summary: "Remove a project registration",
      tag: "control.projects",
    })
      .input(projectDeleteInput)
      .output(z.object({ deleted: z.boolean() })),

    setClassMode: controlProc({
      target: "project",
      method: "PUT",
      path: "/control/projects/{projectId}/policy/classes/{classId}",
      summary: "Set or clear a policy class override for a specific project",
      tag: "control.projects",
      idempotent: true,
    })
      .input(projectSetClassModeInput)
      .output(z.object({ effectiveMode: classModeSchema.nullable() })),

    skills: {
      upsert: controlProc({
        target: "project",
        method: "PUT",
        path: "/control/projects/{projectId}/skills/{name}",
        summary: "Create or update a project skill",
        tag: "control.projects.skills",
        idempotent: true,
      })
        .input(projectSkillUpsertInput)
        .output(z.object({ skillId: z.string() })),

      delete: controlProc({
        target: "project",
        method: "DELETE",
        path: "/control/projects/{projectId}/skills/{name}",
        summary: "Delete a project skill",
        tag: "control.projects.skills",
      })
        .input(projectSkillDeleteInput)
        .output(z.object({ deleted: z.boolean() })),
    },

    bots: {
      upsert: controlProc({
        target: "project",
        method: "PUT",
        path: "/control/projects/{projectId}/bots/{name}",
        summary: "Create or replace a project bot definition",
        tag: "control.projects.bots",
        idempotent: true,
      })
        .input(projectBotUpsertInput)
        .output(z.object({ botId: z.string() })),

      delete: controlProc({
        target: "project",
        method: "DELETE",
        path: "/control/projects/{projectId}/bots/{name}",
        summary: "Delete a project bot definition",
        tag: "control.projects.bots",
      })
        .input(projectBotDeleteInput)
        .output(z.object({ deleted: z.boolean() })),
    },

    plugins: {
      invoke: controlProc({
        target: "project",
        method: "POST",
        path: "/control/projects/{projectId}/plugins/{plugin}/actions/{action}",
        summary: "Invoke a project-scoped plugin action",
        tag: "control.projects.plugins",
      })
        .input(projectPluginInvokeInput)
        .output(controlPluginInvokeOutput),
    },
  },

  sessions: {
    eval: controlProc({
      target: "session",
      method: "POST",
      path: "/control/sessions/{sessionId}/evals",
      summary: "Admit an unattended Scheme eval program into the session",
      tag: "control.sessions",
      idempotent: true,
    })
      .input(sessionEvalInput)
      .output(sessionEvalOutput),

    cancelEval: controlProc({
      target: "session",
      method: "POST",
      path: "/control/sessions/{sessionId}/evals/{requestId}/cancel",
      summary: "Cancel a specific unattended eval request by requestId",
      tag: "control.sessions",
    })
      .input(sessionCancelEvalInput)
      .output(z.object({ cancelled: z.boolean() })),

    setResident: controlProc({
      target: "session",
      method: "PUT",
      path: "/control/sessions/{sessionId}/resident",
      summary: "Mark whether a session should remain resident in memory",
      tag: "control.sessions",
      idempotent: true,
    })
      .input(sessionSetResidentInput)
      .output(z.object({ resident: z.boolean() })),

    vacuumBlobs: controlProc({
      target: "session",
      method: "POST",
      path: "/control/sessions/{sessionId}/blobs/vacuum",
      summary: "Move large inline session texts into the kernel blob bucket",
      tag: "control.sessions",
    })
      .input(sessionVacuumBlobsInput)
      .output(blobVacuumOutput),
  },

  connections: {
    create: controlProc({
      target: "kernel",
      method: "POST",
      path: "/control/connections",
      summary: "Adopt a provider driver or MCP server as a connection (may initiate a Flow)",
      tag: "control.connections",
      mayFlow: true,
      clientCapability: "connections",
    })
      .input(connectionCreateInput)
      .output(flowResult(z.object({ connectionId: z.string() }))),

    patch: controlProc({
      target: "kernel",
      method: "PATCH",
      path: "/control/connections/{connectionId}",
      summary: "Update a connection's name, enabled flag, non-secret settings, or excludedTools",
      tag: "control.connections",
      clientCapability: "connections",
    })
      .input(connectionPatchInput)
      .output(okTrue),

    delete: controlProc({
      target: "kernel",
      method: "DELETE",
      path: "/control/connections/{connectionId}",
      summary: "Remove a connection and delete its secrets",
      tag: "control.connections",
      clientCapability: "connections",
    })
      .input(connectionByIdInput)
      .output(z.object({ deleted: z.boolean() })),

    startAuth: controlProc({
      target: "kernel",
      method: "POST",
      path: "/control/connections/{connectionId}/auth",
      summary: "Start or refresh connection authentication (may initiate a Flow)",
      tag: "control.connections",
      mayFlow: true,
      clientCapability: "connections",
    })
      .input(connectionByIdInput)
      .output(flowResult(z.object({ authenticated: z.literal(true) }))),

    logout: controlProc({
      target: "kernel",
      method: "DELETE",
      path: "/control/connections/{connectionId}/auth",
      summary: "Clear stored authentication tokens for a connection",
      tag: "control.connections",
      clientCapability: "connections",
    })
      .input(connectionByIdInput)
      .output(okTrue),

    refreshModels: controlProc({
      target: "kernel",
      method: "POST",
      path: "/control/connections/{connectionId}/models/refresh",
      summary: "Trigger live model discovery for one connection (results sync via Electric)",
      tag: "control.connections",
      clientCapability: "connections",
    })
      .input(connectionByIdInput)
      .output(z.object({ probed: z.boolean() })),

    refreshAllModels: controlProc({
      target: "kernel",
      method: "POST",
      path: "/control/connections/models/refresh",
      summary: "Trigger live model discovery for all completion connections (results sync via Electric)",
      tag: "control.connections",
    })
      .input(emptyInput)
      .output(z.object({ probedIds: z.array(z.string()) })),
  },

  grants: {
    create: controlProc({
      target: "kernel",
      method: "POST",
      path: "/control/grants",
      summary: "Create a persistent grant or stored acknowledgement",
      tag: "control.grants",
    })
      .input(grantCreateInput)
      .output(grantCreateOutput),

    revoke: controlProc({
      target: "kernel",
      method: "DELETE",
      path: "/control/grants/{grantId}",
      summary: "Revoke a stored grant or acknowledgement by grantId",
      tag: "control.grants",
    })
      .input(grantRevokeInput)
      .output(z.object({ revoked: z.boolean() })),
  },

  plugins: {
    patch: controlProc({
      target: "kernel",
      method: "PATCH",
      path: "/control/plugins/{plugin}",
      summary: "Enable, disable, or foreground a kernel plugin",
      tag: "control.plugins",
    })
      .input(pluginPatchInput)
      .output(okTrue),

    invoke: controlProc({
      target: "kernel",
      method: "POST",
      path: "/control/plugins/{plugin}/actions/{action}",
      summary: "Invoke a global plugin action",
      tag: "control.plugins",
    })
      .input(kernelPluginInvokeInput)
      .output(controlPluginInvokeOutput),
  },

  skills: {
    upsert: controlProc({
      target: "kernel",
      method: "PUT",
      path: "/control/skills/{name}",
      summary: "Create or update a kernel/home skill",
      tag: "control.skills",
      idempotent: true,
    })
      .input(kernelSkillUpsertInput)
      .output(z.object({ skillId: z.string() })),

    delete: controlProc({
      target: "kernel",
      method: "DELETE",
      path: "/control/skills/{name}",
      summary: "Delete a kernel/home skill",
      tag: "control.skills",
    })
      .input(kernelSkillDeleteInput)
      .output(z.object({ deleted: z.boolean() })),
  },

  bots: {
    upsert: controlProc({
      target: "kernel",
      method: "PUT",
      path: "/control/bots/{name}",
      summary: "Create or replace a kernel/home bot definition",
      tag: "control.bots",
      idempotent: true,
    })
      .input(kernelBotUpsertInput)
      .output(z.object({ botId: z.string() })),

    delete: controlProc({
      target: "kernel",
      method: "DELETE",
      path: "/control/bots/{name}",
      summary: "Delete a kernel/home bot definition",
      tag: "control.bots",
    })
      .input(kernelBotDeleteInput)
      .output(z.object({ deleted: z.boolean() })),
  },

  registries: {
    searchMcp: controlProc({
      target: "kernel",
      method: "POST",
      path: "/control/registries/mcp/search",
      summary: "Search the external official MCP registry",
      tag: "control.registries",
    })
      .input(registrySearchMcpInput)
      .output(z.object({ servers: z.array(mcpRegistryHitSchema) })),
  },
};

export type ControlContract = typeof controlContract;
