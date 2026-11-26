/**
 * Catalog row from an InhumanTool. Host plugins and user packs all go through
 * this — parameters from the input zod, work through tool.execute.
 */
import type { InhumanTool, ToolDefinition } from "@inhuman.tools/plugin-sdk";
import { z } from "zod";

import type { CatalogEntry, CatalogSource } from "#harness/tool-catalog/index.js";

export type EntryToolInput = InhumanTool<any, any> | ToolDefinition;

export function parametersFromZod(input: z.ZodType): Record<string, unknown> {
  try {
    const schema = z.toJSONSchema(input) as Record<string, unknown>;
    const { $schema: _drop, ...rest } = schema;
    if (rest.type === undefined && rest.properties === undefined) {
      return { type: "object", properties: {} };
    }
    return rest;
  } catch {
    return { type: "object", properties: {} };
  }
}

export function catalogEntryFromTool(tool: EntryToolInput, source: CatalogSource): CatalogEntry {
  if (tool.type === "bot-call") {
    return {
      wireName: tool.name,
      description: tool.description ?? tool.name,
      parameters: parametersFromZod(tool.input),
      class: tool.class ?? "effect",
      representation: tool.representation,
      source,
      packMeta: {
        kind: "bot-call",
        pluginName: source.kind === "pack" ? source.pluginName : "",
        target: tool.target ?? tool.name,
        background: tool.background === true,
        lifetime: tool.lifetime ?? "turn",
        show: tool.show ?? "result",
        deadlineMs: tool.deadlineMs,
        supportsNotify: tool.supportsNotify === true,
      },
      continuation: tool.continuation,
      triggersReactLoop: tool.triggersReactLoop,
      isSideChannel: tool.isSideChannel,
      tapeHidden: tool.tapeHidden,
    };
  }
  const execute: CatalogEntry["execute"] =
    "execute" in tool && typeof tool.execute === "function"
      ? (raw, ctx) => tool.execute(raw, ctx)
      : "run" in tool && typeof tool.run === "function"
        ? async (raw, ctx) => tool.output.parse(await tool.run(tool.input.parse(raw), ctx))
        : undefined;
  return {
    wireName: tool.name,
    description: tool.description ?? tool.name,
    parameters: parametersFromZod(tool.input),
    class: tool.class ?? "effect",
    representation: tool.representation,
    source,
    execute,
    continuation: tool.continuation,
    triggersReactLoop: tool.triggersReactLoop,
    isSideChannel: tool.isSideChannel,
    tapeHidden: tool.tapeHidden,
    exam: tool.exam,
  };
}

/** Wire/schema row without an execute door — orchestration, not catalog work. */
export function catalogProjectionFromTool(tool: EntryToolInput, source: CatalogSource): CatalogEntry {
  const { execute: _drop, ...row } = catalogEntryFromTool(tool, source);
  return row;
}
