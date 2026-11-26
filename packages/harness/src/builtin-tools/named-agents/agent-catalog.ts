/**
 * Named-agent catalog: comms projections, computed invoke DAG.
 * General bots go through `bot/send` / `bot/ask` — not per-recipe wrappers.
 * No execute bodies — mint is the door.
 */
import { asSystemPrompt, type SystemPrompt } from "@inhuman.tools/harness-commons";
import {
  AGENT_ASK,
  AGENT_MESSAGE,
  AGENT_NOTIFY,
  AGENT_RESPOND,
  AGENT_SEND,
  AGENT_VOID,
  reasoningEffortOf,
  type ReasoningEffort,
} from "@inhuman.tools/harness-model";
import { parseJsonRecord } from "@inhuman.tools/harness-model/json-record";
import { agentCallBagSchema } from "@inhuman.tools/harness-model/schemas";
import { AGENT_BRIEF_GUIDANCE, AGENT_STATUS_GUIDANCE } from "@inhuman.tools/harness-scheme";
import dedent from "dedent";

import type { CatalogEntry, CatalogRecipe, ToolRepresentation } from "#harness/tool-catalog/index.js";

export const NAMED_AGENTS_PLUGIN_NAME = "named-agents";

const PACK = { kind: "pack" as const, pluginName: NAMED_AGENTS_PLUGIN_NAME };

function projection(
  wireName: string,
  description: string,
  parameters: Record<string, unknown>,
  representation: ToolRepresentation,
): CatalogEntry {
  return { wireName, description, parameters, class: "effect", source: PACK, representation };
}

export const AGENT_COMMS_ENTRIES: readonly CatalogEntry[] = [
  projection(
    AGENT_RESPOND,
    `Complete an open agent call with a response. ${AGENT_STATUS_GUIDANCE}`,
    {
      type: "object",
      properties: { requestId: { type: "string" }, response: { type: "string" } },
      required: ["requestId"],
    },
    "tool",
  ),
  projection(
    AGENT_VOID,
    "Complete an open agent call with no tape message.",
    {
      type: "object",
      properties: { requestId: { type: "string" } },
      required: ["requestId"],
    },
    "symbol",
  ),
  projection(
    AGENT_NOTIFY,
    `Yield a notification on an open agent call. ${AGENT_STATUS_GUIDANCE}`,
    {
      type: "object",
      properties: { requestId: { type: "string" }, message: { type: "string" } },
      required: ["requestId", "message"],
    },
    "symbol",
  ),
  projection(
    AGENT_MESSAGE,
    `Send a message to a named or id-addressed agent. ${AGENT_BRIEF_GUIDANCE}`,
    {
      type: "object",
      properties: {
        targetName: { type: "string" },
        targetId: { type: "string" },
        message: { type: "string" },
      },
      required: ["message"],
    },
    "symbol",
  ),
  projection(
    AGENT_SEND,
    `Address a named worker; void or respond settles. ${AGENT_BRIEF_GUIDANCE}`,
    {
      type: "object",
      properties: {
        spec: { type: "string" },
        message: { type: "string" },
      },
      required: ["spec", "message"],
    },
    "symbol",
  ),
  projection(
    AGENT_ASK,
    `Ask a worker and wait for a response. ${AGENT_BRIEF_GUIDANCE}`,
    {
      type: "object",
      properties: {
        spec: { type: "string" },
        message: { type: "string" },
        responseSchema: { type: "object" },
      },
      required: ["message"],
    },
    "symbol",
  ),
];

const EMPTY_PEEL = {
  voidLegal: true,
  readonly: false,
  responseSchema: null,
  oneShot: false,
  constitution: asSystemPrompt(""),
  faceName: "",
  tools: [] as const,
  inheritCallerTools: false,
  reasoningEffort: null,
};

const PEELED_KEYS = [
  "voidLegal",
  "readonly",
  "responseSchema",
  "responseSchemaJson",
  "oneShot",
  "constitution",
  "name",
  "tools",
  "inheritCallerTools",
  "reasoningEffort",
] as const;

function responseSchemaOf(rec: {
  readonly responseSchemaJson?: unknown;
  readonly responseSchema?: unknown;
}): Record<string, unknown> | null {
  const text =
    typeof rec.responseSchemaJson === "string"
      ? rec.responseSchemaJson
      : typeof rec.responseSchema === "string"
        ? rec.responseSchema
        : null;
  if (text != null) {
    const trimmed = text.trim();
    return trimmed === "" ? null : parseJsonRecord(trimmed);
  }
  if (rec.responseSchema == null || typeof rec.responseSchema !== "object" || Array.isArray(rec.responseSchema)) {
    return null;
  }
  return parseJsonRecord(JSON.stringify(rec.responseSchema));
}

/** Drop ask flags from the message bag so dumps stay message-only. */
export function peelAgentCallArgs(argsJson: string): {
  readonly argsJson: string;
  readonly voidLegal: boolean;
  readonly readonly: boolean;
  readonly responseSchema: Record<string, unknown> | null;
  readonly oneShot: boolean;
  readonly constitution: SystemPrompt;
  readonly faceName: string;
  readonly tools: readonly string[];
  readonly inheritCallerTools: boolean;
  readonly reasoningEffort: ReasoningEffort | null;
} {
  const parsed = agentCallBagSchema.safeParse(parseJsonRecord(argsJson === "" ? "{}" : argsJson));
  if (!parsed.success) return { argsJson, ...EMPTY_PEEL };
  const rec = parsed.data;
  const rest: Record<string, unknown> = { ...rec };
  for (const key of PEELED_KEYS) delete rest[key];
  return {
    argsJson: JSON.stringify(rest),
    voidLegal: rec.voidLegal !== false,
    readonly: rec.readonly === true,
    responseSchema: responseSchemaOf(rec),
    oneShot: rec.oneShot === true,
    constitution: asSystemPrompt(typeof rec.constitution === "string" ? rec.constitution : ""),
    faceName: typeof rec.name === "string" ? rec.name.trim() : "",
    tools: Array.isArray(rec.tools)
      ? rec.tools.filter((row): row is string => typeof row === "string" && row.trim() !== "").map((row) => row.trim())
      : [],
    inheritCallerTools: rec.inheritCallerTools === true,
    reasoningEffort: reasoningEffortOf(rec.reasoningEffort),
  };
}

/** Parent-facing inventory. `description` is the one-liner; skip recipes that omit it. */
export function namedAgentInventory(recipes: readonly CatalogRecipe[]): string {
  const rows = recipes.filter((recipe) => recipe.spec.description.trim() !== "");
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((recipe) => recipe.spec.name.length));
  return dedent`
    Bots — (bot/ask spec message) reuses the worker for this session; (agent/ask spec message) creates a disposable worker for that request. A schema is legal on (agent/ask spec message schema …) and on omitted-spec (bot/ask message schema), not on a standing named bot/ask.
    ${rows.map((recipe) => `${recipe.spec.name.padEnd(width)}  ${recipe.spec.description.trim()}`).join("\n")}
    (bot/ask message [schema]) omits spec for an anonymous worker this session reuses. agent/ask requires spec.
    ${AGENT_BRIEF_GUIDANCE}
  `;
}
