import { z } from "zod";

const id = z.string().trim().min(1);

export const commandSourceSchema = z.enum(["builtin", "skill", "plugin"]);
export type CommandSource = z.infer<typeof commandSourceSchema>;

export const commandCatalogEntrySchema = z.object({
  verb: z.string().min(1),
  description: z.string(),
  usage: z.string().optional(),
  source: commandSourceSchema,
  plugin: z.string().optional(),
  hasSurface: z.boolean().default(false),
  aliases: z.array(z.string()).optional(),
});
export type CommandCatalogEntry = z.infer<typeof commandCatalogEntrySchema>;

export const commandChoiceSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  detail: z.string().optional(),
  badge: z.string().optional(),
  selected: z.boolean().optional(),
  disabled: z.boolean().optional(),
  actionId: z.string().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});
export type CommandChoice = z.infer<typeof commandChoiceSchema>;

export const commandSurfaceSectionSchema = z.object({
  title: z.string(),
  subtitle: z.string().optional(),
  emptyMessage: z.string().optional(),
  choices: z.array(commandChoiceSchema),
});
export type CommandSurfaceSection = z.infer<typeof commandSurfaceSectionSchema>;

export const commandSurfaceNodeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("choices"),
    title: z.string(),
    subtitle: z.string().optional(),
    emptyMessage: z.string().optional(),
    choices: z.array(commandChoiceSchema),
  }),
  z.object({
    kind: z.literal("sections"),
    title: z.string(),
    subtitle: z.string().optional(),
    sections: z.array(commandSurfaceSectionSchema),
  }),
  z.object({
    kind: z.literal("message"),
    tone: z.enum(["info", "warning", "error"]).default("info"),
    text: z.string(),
  }),
]);
export type CommandSurfaceNode = z.infer<typeof commandSurfaceNodeSchema>;

export const commandsDescribeInput = z
  .object({
    sessionId: id,
    verb: z.string().trim().min(1).optional(),
    argument: z.string().optional(),
  })
  .strict();
export type CommandsDescribeInput = z.infer<typeof commandsDescribeInput>;

export const commandsDescribeOutput = z.object({
  catalog: z.array(commandCatalogEntrySchema),
  surface: commandSurfaceNodeSchema.optional(),
});
export type CommandsDescribeOutput = z.infer<typeof commandsDescribeOutput>;

export const commandsExecuteInput = z
  .object({
    sessionId: id,
    verb: z.string().trim().min(1),
    rawArgs: z.string().optional(),
    actionId: z.string().trim().min(1).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type CommandsExecuteInput = z.infer<typeof commandsExecuteInput>;

export const commandClientEffectSchema = z.enum(["quit", "new_session", "enter_rewind"]);
export type CommandClientEffect = z.infer<typeof commandClientEffectSchema>;

export const commandExecuteResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("done"),
    notice: z.string().optional(),
    nextDraft: z.string().optional(),
    refreshVerb: z.string().optional(),
  }),
  z.object({
    status: z.literal("client_effect"),
    effect: commandClientEffectSchema,
    draft: z.string().optional(),
    notice: z.string().optional(),
  }),
  z.object({
    status: z.literal("error"),
    message: z.string(),
  }),
]);
export type CommandExecuteResult = z.infer<typeof commandExecuteResultSchema>;
