import { REASONING_EFFORTS, type ReasoningEffort } from "@inhuman.tools/harness-commons";
import { z } from "zod";

export { REASONING_EFFORTS, type ReasoningEffort };
export const reasoningEffortSchema = z.enum(REASONING_EFFORTS);

/** Closed permission policy class vocabulary owned by the policy engine. */
export const CLASS_IDS = [
  "destroy-catastrophic",
  "destroy-local",
  "vcs-history",
  "privilege",
  "credential",
  "control-plane",
  "attack-shape",
  "policy-fault",
  "package-install",
  "publish",
  "remote-write",
  "network-egress",
  "exec-unknown",
  "unmodelled",
  "envelope-read",
  "envelope-write",
  "protected-file",
  "workspace-write",
  "mcp-lookup",
  "mcp-action",
] as const;
export type ClassId = (typeof CLASS_IDS)[number];
export const classIdSchema = z.enum(CLASS_IDS);

export const permissionModeSchema = z.enum(["manual", "auto", "yolo"]);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

export const classModeSchema = z.enum(["manual", "auto", "always"]);
export type ClassMode = z.infer<typeof classModeSchema>;

export const GRANT_SCOPES = ["session", "project", "bot", "global"] as const;
export type GrantScope = (typeof GRANT_SCOPES)[number];
export const grantScopeSchema = z.enum(GRANT_SCOPES);

const nonempty = z.string().trim().min(1);

export const grantSubjectSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("command"),
      argv0: z.string().min(1),
      spine: z.array(z.string()),
      args: z.array(z.string()),
    })
    .strict(),
  z
    .object({
      kind: z.literal("path"),
      cluster: z.enum(["read", "write"]),
      path: z.string().min(1),
      depth: z.enum(["exact", "subtree"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("mcp"),
      server: z.string().min(1),
      account: z.string().min(1).optional(),
      tool: z.string().min(1).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("tool"), name: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("class"), class: classIdSchema }).strict(),
]);
export type GrantSubject = z.infer<typeof grantSubjectSchema>;

export const grantRowSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["grant", "ack"]).optional(),
    scope: grantScopeSchema,
    scopeKey: z.string(),
    subject: grantSubjectSchema,
    createdAtMs: z.number().int(),
    expiresAtMs: z.number().int().nullable(),
    source: z.enum(["prompt", "settings"]),
    label: z.string(),
  })
  .strict();
export type GrantRow = z.infer<typeof grantRowSchema>;

export const askStoreInput = z
  .object({
    scope: grantScopeSchema,
    subject: grantSubjectSchema,
    ttlMs: z.number().int().positive().nullable().optional(),
  })
  .strict();
export type AskStoreInput = z.infer<typeof askStoreInput>;

export const policyProbeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("shell"), command: z.string().min(1), cwd: z.string().optional() }).strict(),
  z.object({ kind: z.literal("path"), cluster: z.enum(["read", "write"]), path: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal("mcp"),
      server: z.string().min(1),
      account: z.string().optional(),
      tool: z.string().min(1),
    })
    .strict(),
  z
    .object({ kind: z.literal("tool"), name: z.string().min(1), args: z.record(z.string(), z.unknown()).optional() })
    .strict(),
]);
export type PolicyProbe = z.infer<typeof policyProbeSchema>;

export const explainResolverSchema = z.object({
  kind: z.enum(["allow", "judge", "human", "deny"]),
  layer: z.enum(["dist", "managed", "user", "project", "session"]),
  onDeny: z.enum(["human", "deny"]).optional(),
  onFail: z.enum(["human", "deny"]).optional(),
});

export const policyExplainOutput = z.object({
  tier: z.enum(["block", "soft-deny", "ask", "allow"]),
  classes: z.array(z.object({ id: classIdSchema, label: z.string() })),
  votes: z.array(
    z.object({
      tier: z.enum(["block", "soft-deny", "ask", "allow"]),
      class: classIdSchema,
      ruleId: z.string(),
      lift: z.string().optional(),
    }),
  ),
  resolver: explainResolverSchema.nullable(),
  grant: grantRowSchema.nullable(),
  grantable: z.array(grantSubjectSchema),
  outcome: z.enum(["runs", "judge-ask", "judge-soft-deny", "prompts-you", "denied", "blocked"]),
  ack: z
    .object({
      flags: z.array(z.object({ label: z.string(), why: z.string().optional(), layer: z.string() })),
      satisfiedBy: grantRowSchema.nullable(),
    })
    .nullable(),
  reason: z.string(),
});
export type PolicyExplainOutput = z.infer<typeof policyExplainOutput>;

export const botMcpGrantSchema = z.strictObject({
  server: nonempty,
  tools: z.array(nonempty).optional(),
  account: nonempty.optional(),
  session: nonempty.optional(),
});
export type BotMcpGrant = z.infer<typeof botMcpGrantSchema>;

export const recipeScopeSchema = z.enum(["session", "project", "global"]);
export type RecipeScope = z.infer<typeof recipeScopeSchema>;

export const projectKindSchema = z.enum(["local", "remote", "virtual"]);
export type ProjectKindSchema = z.infer<typeof projectKindSchema>;

export const turnVisualInput = z.object({
  mime: nonempty,
  bytesBase64: nonempty.max(20_000_000),
  sourcePath: z.string().optional(),
});
export type TurnVisualInput = z.infer<typeof turnVisualInput>;

export const userAttachmentKindSchema = z.enum([
  "text",
  "markdown",
  "csv",
  "json",
  "pdf",
  "docx",
  "doc",
  "xlsx",
  "xls",
  "rtf",
  "odt",
  "ods",
  "zip",
  "code",
  "binary",
]);
export type UserAttachmentKindSchema = z.infer<typeof userAttachmentKindSchema>;

export const userAttachmentPreviewSchema = z
  .object({
    blobId: z.string().regex(/^[0-9a-f]{64}$/),
    mime: z.enum(["image/webp", "image/png", "image/jpeg"]),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .strict();
export type UserAttachmentPreviewSchema = z.infer<typeof userAttachmentPreviewSchema>;

export const userAttachmentMetaSchema = z
  .object({
    pageCount: z.number().int().nonnegative().optional(),
    scanNeededPages: z.array(z.number().int().positive()).max(500).optional(),
    sheets: z.array(z.string().max(120)).max(100).optional(),
    sections: z.array(z.string().max(160)).max(100).optional(),
    archiveEntries: z.number().int().nonnegative().optional(),
    encoding: z.string().max(40).optional(),
    inlined: z.boolean().optional(),
    preview: userAttachmentPreviewSchema.optional(),
    previewText: z.string().max(240).optional(),
  })
  .strict();
export type UserAttachmentMetaSchema = z.infer<typeof userAttachmentMetaSchema>;

export const userAttachmentIdentitySchema = z
  .object({
    id: nonempty.max(200),
    name: nonempty.max(512),
    mime: nonempty.max(200),
    size: z.number().int().nonnegative(),
    kind: userAttachmentKindSchema,
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    summary: z.string().max(512).optional(),
    meta: userAttachmentMetaSchema.optional(),
  })
  .strict();
export type UserAttachmentIdentitySchema = z.infer<typeof userAttachmentIdentitySchema>;

export const turnAttachmentRefInput = z
  .object({
    id: nonempty.max(200),
  })
  .strict();
export type TurnAttachmentRefInput = z.infer<typeof turnAttachmentRefInput>;

export const blobVacuumOutput = z.object({
  dryRun: z.boolean(),
  fileMutates: z.number().int().min(0),
  promptMessages: z.number().int().min(0),
  promptTexts: z.number().int().min(0),
  bytesMoved: z.number().int().min(0),
  imageBytesBefore: z.number().int().min(0),
  imageBytesAfter: z.number().int().min(0),
});
export type BlobVacuumOutput = z.infer<typeof blobVacuumOutput>;

export const mcpRegistryHitSchema = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string(),
  install: z.string(),
});
export type McpRegistryHit = z.infer<typeof mcpRegistryHitSchema>;

export const connectionStatusSchema = z.enum(["idle", "connecting", "ready", "needs-auth", "failed", "disabled"]);
export type ConnectionStatus = z.infer<typeof connectionStatusSchema>;

export const sessionSettingsPatchSchema = z
  .object({
    model: z.string().nullable().optional(),
    connectionId: z.string().nullable().optional(),
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
    context: z.string().nullable().optional(),
    mode: z.string().nullable().optional(),
    disabledMcpConnections: z.record(z.string(), z.boolean()).optional(),
  })
  .strict();
export type SessionSettingsPatch = z.infer<typeof sessionSettingsPatchSchema>;

export const botSpecBodySchema = z
  .object({
    description: z.string().default(""),
    instructions: z.string().default(""),
    recipeScope: recipeScopeSchema.default("session"),
    tools: z.array(z.string()).default([]),
    skills: z.array(z.string()).default([]),
    keepAlive: z.boolean().default(false),
    invokes: z.array(nonempty).optional(),
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
    modelPreferences: z.array(nonempty).optional(),
    mcp: z.array(botMcpGrantSchema).optional(),
  })
  .strict();
export type BotSpecBody = z.infer<typeof botSpecBodySchema>;

export const skillSpecBodySchema = z
  .object({
    description: z.string().default(""),
    body: z.string().default(""),
  })
  .strict();
export type SkillSpecBody = z.infer<typeof skillSpecBodySchema>;
