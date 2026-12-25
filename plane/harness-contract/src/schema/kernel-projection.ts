import { z } from "zod";

export const kernelDriverViewSchema = z.object({
  name: z.string(),
  description: z.string().default(""),
  importPath: z.string().default(""),
  abilityClaim: z.array(z.string()).default([]),
  multiplicity: z.enum(["add-by-default", "add-as-secondary"]).default("add-as-secondary"),
  readyState: z.string().nullable().default(null),
  error: z.string().default(""),
  offers: z.array(z.record(z.string(), z.unknown())).default([]),
  live: z.record(z.string(), z.unknown()).default({}),
});
export type KernelDriverView = z.infer<typeof kernelDriverViewSchema>;

export const kernelConnectionViewSchema = z.object({
  id: z.string().default(""),
  driverName: z.string().default(""),
  name: z.string().default(""),
  annotation: z.string().default(""),
  readyState: z.string().nullable().default(null),
  error: z.string().default(""),
  configuration: z.record(z.string(), z.unknown()).default({}),
  live: z.record(z.string(), z.unknown()).default({}),
});
export type KernelConnectionView = z.infer<typeof kernelConnectionViewSchema>;

export const kernelPluginViewSchema = z
  .object({
    pluginName: z.string().optional(),
    name: z.string().optional(),
    description: z.string().default(""),
    sourceNpm: z.string().default(""),
    sourceVersion: z.string().default(""),
    rootPath: z.string().default(""),
    enabled: z.boolean().default(true),
    foreground: z.boolean().default(true),
    hasForegroundBot: z.boolean().default(false),
    modules: z.array(z.string()).default([]),
    installedAt: z.number().default(0),
    problem: z.string().nullable().default(null),
  })
  .refine((value) => (value.pluginName ?? value.name) !== undefined, {
    message: "pluginName is required",
  })
  .transform(({ name, pluginName, ...rest }) => ({
    pluginName: pluginName ?? name ?? "",
    ...rest,
  }));
export type KernelPluginView = z.infer<typeof kernelPluginViewSchema>;

export const kernelPluginToolViewSchema = z.object({
  name: z.string(),
  question: z.string().nullable().default(null),
  effect: z.string().nullable().default(null),
  caption: z.string().nullable().default(null),
});
export type KernelPluginToolView = z.infer<typeof kernelPluginToolViewSchema>;

export const kernelCommandViewSchema = z.object({
  verb: z.string(),
  description: z.string().default(""),
  aliases: z.array(z.string()).default([]),
  source: z.string().default(""),
  body: z.string().default(""),
});
export type KernelCommandView = z.infer<typeof kernelCommandViewSchema>;

export const kernelBotViewSchema = z.object({
  name: z.string(),
  description: z.string().default(""),
  recipeScope: z.string().default("session"),
  keepAlive: z.boolean().default(false),
  instructions: z.string().default(""),
  tools: z.array(z.string()).default([]),
  invokes: z.array(z.string()).default([]),
  reasoningEffort: z.string().nullable().default(null),
  skills: z.array(z.string()).default([]),
  modelPreferences: z.array(z.string()).default([]),
  behaviorJson: z.string().nullable().default(null),
  mcpJson: z.string().default(""),
  error: z.string().nullable().default(null),
});
export type KernelBotView = z.infer<typeof kernelBotViewSchema>;

export const kernelAgentCallViewSchema = z.object({
  callId: z.string().default(""),
  callerSessionId: z.string(),
  workerSessionId: z.string(),
  spec: z.string().default(""),
  oneShot: z.boolean().default(false),
  completed: z.boolean().default(false),
});
export type KernelAgentCallView = z.infer<typeof kernelAgentCallViewSchema>;

export const kernelCompactTriggersSchema = z.object({
  soft: z.string().default("75%"),
  hard: z.string().default("95%"),
});
export type KernelCompactTriggers = z.infer<typeof kernelCompactTriggersSchema>;

export const kernelProjectionSchema = z.object({
  authorizationJson: z.string().default(""),
  compactStrategy: z.string().default("@inhuman.tools/harness/compact.scm"),
  compactTriggers: kernelCompactTriggersSchema.default({ soft: "75%", hard: "95%" }),
  compactKeepTurns: z.number().int().nonnegative().default(1),
  autoModeClassifier: z.string().default("@inhuman.tools/policy-processor/auto-mode-ask.scm"),
  contextGlowRemaining: z.string().default("75%"),
  approvalAskThrottleMs: z.number().nonnegative().default(2000),
  speculativePolicyProcessingTools: z.number().int().nonnegative().default(2),
  shellTailBytes: z.number().int().nonnegative().default(10240),
  statusline: z.string().default(""),
  statuslineRefresh: z.string().default("round"),
  superKey: z.enum(["ctrl", "cmd"]).default("ctrl"),
  hideFloorTools: z.boolean().default(false),
  reActLoopIntentDetectedEnabled: z.boolean().default(true),
  retryMaxAttempts: z.number().int().nonnegative().default(15),
  retryBackgroundMaxAttempts: z.number().int().nonnegative().default(0),
  modelsUsage: z.record(z.string(), z.number()).default({}),
  lastUsedConnectionModel: z.record(z.string(), z.string()).default({}),
  botsRoster: z.record(z.string(), z.string()).default({}),
  drivers: z.record(z.string(), kernelDriverViewSchema).default({}),
  connections: z.record(z.string(), kernelConnectionViewSchema).default({}),
  plugins: z.record(z.string(), kernelPluginViewSchema).default({}),
  pluginTools: z.record(z.string(), kernelPluginToolViewSchema).default({}),
  commands: z.record(z.string(), kernelCommandViewSchema).default({}),
  bots: z.record(z.string(), kernelBotViewSchema).default({}),
  agentCalls: z.record(z.string(), kernelAgentCallViewSchema).default({}),
  projectBots: z.record(z.string(), z.record(z.string(), kernelBotViewSchema)).default({}),
  projectCommands: z.record(z.string(), z.record(z.string(), kernelCommandViewSchema)).default({}),
});
export type KernelProjection = z.infer<typeof kernelProjectionSchema>;

function defaultKernelProjection(): KernelProjection {
  return kernelProjectionSchema.parse({});
}

/** Parse `kernel_state.projection_json` safely, returning defaults on empty or malformed input. */
export function parseKernelProjection(raw: string | null | undefined): KernelProjection {
  if (typeof raw !== "string" || raw.trim() === "") {
    return defaultKernelProjection();
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = kernelProjectionSchema.safeParse(parsed);
    return result.success ? result.data : defaultKernelProjection();
  } catch {
    return defaultKernelProjection();
  }
}
