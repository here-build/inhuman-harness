/**
 * Teaching projection of the catalog, and the invoke allowlist when `readonly`.
 * Connection rows carry slug+tool; pack rows carry pluginName + wire name.
 * scheme_repl is not a nested symbol.
 */
import {
  AGENT_ASK,
  AGENT_MESSAGE,
  AGENT_NOTIFY,
  AGENT_SEND,
  AGENT_VOID,
  UPDATE_METADATA_TOOL_NAME,
} from "@inhuman.tools/harness-model";
import type { BoundTool } from "@inhuman.tools/substrate/bound-tool";
import { orderedFields, type JsonSchemaProperty, type ToolJsonSchema } from "@inhuman.tools/substrate/tool-schema";
import { isToolAllowedInReadonly, type KernelToolCatalog } from "@inhuman.tools/turn/catalog";

const INLINE_ENUM_MAX_ITEMS = 8;
const INLINE_ENUM_MAX_CHARS = 80;

function typeTokenOf(prop: JsonSchemaProperty): string {
  if (
    Array.isArray(prop.enum) &&
    prop.enum.length > 0 &&
    prop.enum.length <= INLINE_ENUM_MAX_ITEMS &&
    prop.enum.every((value) => typeof value === "string" || typeof value === "number" || typeof value === "boolean")
  ) {
    const union = prop.enum.map((value) => JSON.stringify(value)).join("|");
    if (union.length <= INLINE_ENUM_MAX_CHARS) return union;
  }
  if (typeof prop.type === "string") return prop.type;
  if (Array.isArray(prop.type)) {
    const strings = prop.type.filter((item): item is string => typeof item === "string");
    if (strings.length === 0) return "any";
    return strings.length <= 3 ? strings.join("|") : strings[0]!;
  }
  return "any";
}

const POSITIONAL_HOST_SLUGS = new Set(["toolkit", "shell", "machine-runtime", "web-search"]);
const BUILTIN_POSITIONAL_TOOLS = new Set([
  "read_file",
  "list_dir",
  "grep",
  "glob",
  "fff_search",
  "write_file",
  "edit_file",
  "shell",
  "web_search",
  "web_extract",
]);

function kwargsSignature(
  name: string,
  params: readonly { readonly name: string; readonly optional: boolean; readonly typeToken: string }[],
): string {
  const args = params.map(({ name: paramName, optional, typeToken }) => {
    const pair = typeToken === "any" ? `:${paramName}` : `:${paramName} ${typeToken}`;
    return optional ? `[${pair}]` : pair;
  });
  return args.length === 0 ? `(${name})` : `(${name} ${args.join(" ")})`;
}

export function boundToolsOf(
  catalog: KernelToolCatalog,
  desk?: { readonly readonly?: boolean },
): ReadonlyMap<string, BoundTool> {
  const tools = new Map<string, BoundTool>();
  for (const entry of catalog.catalogEntries()) {
    if (entry.representation === "tool") continue;
    if (desk?.readonly === true && !isToolAllowedInReadonly(entry.wireName, entry)) {
      continue;
    }
    const schema =
      entry.parameters.type !== undefined && entry.parameters.type !== "object"
        ? undefined
        : (entry.parameters as ToolJsonSchema);
    const slug = entry.source.kind === "connection" ? entry.source.connectionKey : entry.source.pluginName;
    const tool = entry.source.kind === "connection" ? entry.source.serverToolName : entry.wireName;
    tools.set(entry.wireName, {
      qualifiedName: entry.wireName,
      slug,
      tool,
      schema,
      signature: () => {
        const fields = orderedFields(schema);
        const params = fields.map((field) => ({
          name: field.name,
          optional: field.optional,
          typeToken: typeTokenOf(field.prop),
          schema: field.prop,
        }));
        let signatureText: string;
        if (entry.source.kind === "connection") {
          signatureText =
            entry.wireName === entry.source.serverToolName
              ? kwargsSignature(tool, params)
              : `(mcp/call '${slug} '${tool} args)`;
        } else
          switch (entry.wireName) {
            case AGENT_VOID: {
              signatureText = "(agent/void request-id)";

              break;
            }
            case AGENT_NOTIFY: {
              signatureText = "(agent/notify request-id message)";

              break;
            }
            case AGENT_MESSAGE: {
              signatureText = "(agent/message target message)";

              break;
            }
            case AGENT_SEND: {
              signatureText = "(bot/send spec message) | (agent/call spec message :model :description)";

              break;
            }
            case AGENT_ASK: {
              signatureText =
                "(bot/ask spec message :readonly) | (bot/ask message [schema] :readonly) | (agent/ask spec message [schema] :readonly :model :description) | (agent/continue target [message] [schema] :readonly :model :description)";

              break;
            }
            case "context_recall": {
              signatureText = "(context_recall ref :offset :length) | (agent/log target :offset :length)";

              break;
            }
            case UPDATE_METADATA_TOOL_NAME: {
              signatureText = "(update_metadata current_turn_title [current_turn_description])";

              break;
            }
            default: {
              if (BUILTIN_POSITIONAL_TOOLS.has(entry.wireName) && POSITIONAL_HOST_SLUGS.has(entry.source.pluginName)) {
                const required = fields.filter((field) => !field.optional).map((field) => field.name);
                const optional = fields.filter((field) => field.optional).map((field) => field.name);
                // glob / fff_search take a trailing dict (optional positional).
                // Closed toolkit verbs take `:name` kwargs after the positionals.
                const dictOpts = entry.wireName === "glob" || entry.wireName === "fff_search";
                const kw = dictOpts ? (optional.length > 0 ? ["…opts"] : []) : optional.map((name) => `:${name}`);
                const tail = [...required, ...kw].join(" ");
                signatureText = tail === "" ? `(${entry.wireName})` : `(${entry.wireName} ${tail})`;
              } else {
                signatureText = kwargsSignature(entry.wireName, params);
              }
            }
          }
        return { params, signatureText };
      },
    });
  }
  return tools;
}
