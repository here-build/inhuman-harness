import Mustache from "mustache";
import { z } from "zod";

import type { CatalogFile, CatalogTool, JsonSchema, ToolArg } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function propertySchema(arg: ToolArg): JsonSchema {
  const spec: JsonSchema = {};
  if (arg.type === "enum") spec.type = "string";
  else if (arg.type !== "unknown") spec.type = arg.type;
  if (arg.description !== "") spec.description = arg.description;
  return spec;
}

/** Reconstruct a JSON Schema from slimmed args when the wire schema was dropped. */
export function optsSchemaFromArgs(args: readonly ToolArg[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const arg of args) {
    properties[arg.name] = propertySchema(arg);
    if (arg.required) required.push(arg.name);
  }
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: true,
  };
}

export function optsSchemaForTool(inputSchema: JsonSchema | undefined, args: readonly ToolArg[]): JsonSchema {
  if (inputSchema !== undefined) return inputSchema;
  return optsSchemaFromArgs(args);
}

const compiledSchemas = new WeakMap<JsonSchema, z.ZodType>();

function normalizeObjectJsonSchema(schema: JsonSchema): JsonSchema {
  if (schema.type !== undefined) return schema;
  if (schema.properties !== undefined || schema.required !== undefined || schema.additionalProperties !== undefined) {
    return { ...schema, type: "object" };
  }
  return schema;
}

function compileJsonSchema(schema: JsonSchema): z.ZodType | undefined {
  const cached = compiledSchemas.get(schema);
  if (cached !== undefined) return cached;
  try {
    const normalized = normalizeObjectJsonSchema(schema);
    const zodSchema = z.fromJSONSchema(normalized as Parameters<typeof z.fromJSONSchema>[0]);
    compiledSchemas.set(schema, zodSchema);
    return zodSchema;
  } catch {
    return undefined;
  }
}

function schemaAllowsNull(spec: unknown): boolean {
  if (!isRecord(spec)) return false;
  if (spec.type === "null") return true;
  if (Array.isArray(spec.type) && spec.type.includes("null")) return true;
  if (Array.isArray(spec.anyOf) && spec.anyOf.some(schemaAllowsNull)) return true;
  if (Array.isArray(spec.oneOf) && spec.oneOf.some(schemaAllowsNull)) return true;
  return false;
}

function cleanArgsForSchema(value: unknown, schema: unknown, isRequired = false): unknown {
  if (Array.isArray(value)) {
    const itemSchema = isRecord(schema) ? schema.items : undefined;
    return value.map((item) => cleanArgsForSchema(item, itemSchema, true));
  }
  if (!isRecord(value)) return value;
  const spec = isRecord(schema) ? schema : undefined;
  const properties = spec !== undefined && isRecord(spec.properties) ? spec.properties : {};
  const required =
    spec !== undefined && Array.isArray(spec.required)
      ? new Set(spec.required.filter((item): item is string => typeof item === "string"))
      : new Set<string>();
  const cleaned: Record<string, unknown> = {};
  for (const [key, fieldValue] of Object.entries(value)) {
    if (fieldValue === undefined) continue;
    const fieldSpec = properties[key];
    const fieldReq = required.has(key);
    if (fieldValue === null && !fieldReq && !isRequired && !schemaAllowsNull(fieldSpec)) {
      continue;
    }
    if (fieldValue === null && !fieldReq && !schemaAllowsNull(fieldSpec)) {
      continue;
    }
    cleaned[key] = cleanArgsForSchema(fieldValue, fieldSpec, fieldReq);
  }
  return cleaned;
}

function pushUnique(errors: string[], seen: Set<string>, message: string): void {
  if (!seen.has(message)) {
    seen.add(message);
    errors.push(message);
  }
}

function formatZodIssue(issue: z.core.$ZodIssue): string {
  const pathStr = issue.path.map(String).join(".");
  if (issue.code === "invalid_type") {
    const expected = issue.expected === "int" ? "integer" : issue.expected;
    if (pathStr !== "") return `${pathStr} should be ${expected}`;
  }
  if (issue.code === "unrecognized_keys") {
    const list = issue.keys.join(", ");
    return pathStr === "" ? `unexpected ${list}` : `${pathStr}: unexpected ${list}`;
  }
  return pathStr === "" ? issue.message : `${pathStr}: ${issue.message}`;
}

export function validateOpts(schema: JsonSchema, args: unknown): string[] {
  if (!isRecord(args)) return ["opts must be an object"];
  const errors: string[] = [];
  const seen = new Set<string>();
  const required = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === "string")
    : [];
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const missingSet = new Set<string>();

  for (const key of required) {
    const value = args[key];
    const nullable = schemaAllowsNull(properties[key]);
    if (value === undefined || value === "" || (value === null && !nullable)) {
      missingSet.add(key);
      pushUnique(errors, seen, `missing ${key}`);
    }
  }

  const zodSchema = compileJsonSchema(schema);
  if (zodSchema === undefined) {
    return errors;
  }

  const cleaned = cleanArgsForSchema(args, schema, true);
  const parsed = zodSchema.safeParse(cleaned);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      if (issue.path.length === 1 && issue.code === "invalid_type" && missingSet.has(String(issue.path[0]))) {
        continue;
      }
      if (issue.path.length === 1 && issue.code === "too_small" && missingSet.has(String(issue.path[0]))) {
        continue;
      }
      pushUnique(errors, seen, formatZodIssue(issue));
    }
  }

  return errors;
}

type MustacheToken = [string, string, number, number, MustacheToken[]?];
type ScopeMap = ReadonlyMap<string, JsonSchema | undefined> | null;

function scopeFromProperties(props: unknown, extras: readonly string[] = []): ScopeMap {
  const map = new Map<string, JsonSchema | undefined>();
  if (isRecord(props)) {
    for (const [key, value] of Object.entries(props)) {
      map.set(key, isRecord(value) ? value : undefined);
    }
  }
  for (const key of extras) {
    if (!map.has(key)) map.set(key, undefined);
  }
  return map;
}

function resolvePathInScope(scope: ScopeMap, dotted: string): { readonly known: boolean; readonly spec?: JsonSchema } {
  if (scope === null) return { known: true };
  const parts = dotted.split(".");
  const head = parts[0]!;
  if (!scope.has(head)) return { known: false };
  let cur: JsonSchema | undefined = scope.get(head);
  for (let i = 1; i < parts.length; i++) {
    if (cur === undefined || !isRecord(cur.properties)) return { known: true, spec: undefined };
    const next = cur.properties[parts[i]!];
    if (next === undefined) return { known: false };
    cur = isRecord(next) ? next : undefined;
  }
  return { known: true, spec: cur };
}

function childScopeForSection(current: ScopeMap, spec: JsonSchema | undefined): ScopeMap {
  if (current === null || spec === undefined) return null;
  if (spec.type === "array" || spec.items !== undefined) {
    const items = spec.items;
    if (isRecord(items)) {
      if (isRecord(items.properties)) return scopeFromProperties(items.properties);
      if (items.type === "object") return null;
      return current;
    }
    return null;
  }
  if (spec.type === "object" || isRecord(spec.properties)) {
    return isRecord(spec.properties) ? scopeFromProperties(spec.properties) : null;
  }
  return current;
}

function walkOptTokens(
  tokens: readonly MustacheToken[],
  scope: ScopeMap,
  contextLabel: string,
  errors: string[],
): void {
  for (const token of tokens) {
    const kind = token[0];
    const name = token[1];
    const children = token[4];
    if (kind === "text" || kind === "!") continue;
    if (name !== ".") {
      const resolved = resolvePathInScope(scope, name);
      if (!resolved.known) {
        errors.push(`${contextLabel}: placeholder {{${name}}} is not declared in opts`);
        continue;
      }
      if (children !== undefined) {
        const nextScope = kind === "^" ? scope : childScopeForSection(scope, resolved.spec);
        walkOptTokens(children, nextScope, contextLabel, errors);
      }
    } else if (children !== undefined) {
      walkOptTokens(children, scope, contextLabel, errors);
    }
  }
}

const RESULT_ROOT_FIELDS = new Set(["ok", "text", "value"]);

function walkSerializerTokens(tokens: readonly MustacheToken[], atResultRoot: boolean, errors: string[]): void {
  for (const token of tokens) {
    const kind = token[0];
    const name = token[1];
    const children = token[4];
    if (kind === "text" || kind === "!") continue;
    let nextAtRoot = atResultRoot;
    if (name !== ".") {
      const root = name.split(".")[0]!;
      if (atResultRoot && !RESULT_ROOT_FIELDS.has(root)) {
        errors.push(`result.serializer: root placeholder {{${name}}} must start with ok, text, or value`);
      }
      if (root === "value" && kind === "#") nextAtRoot = false;
    }
    if (children !== undefined) {
      walkSerializerTokens(children, nextAtRoot, errors);
    }
  }
}

export function validateTemplatePlaceholders(tool: CatalogTool): string[] {
  const errors: string[] = [];
  const topScope = scopeFromProperties(tool.opts.properties, tool.paintOpts);
  for (const kind of ["question", "effect"] as const) {
    const tpl = tool[kind];
    if (tpl === null || tpl.trim() === "") continue;
    try {
      const tokens = Mustache.parse(tpl) as MustacheToken[];
      walkOptTokens(tokens, topScope, kind, errors);
    } catch (error) {
      errors.push(`${kind}: invalid Mustache template (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const serializer = tool.result.serializer;
  if (serializer !== null && serializer.trim() !== "") {
    try {
      const tokens = Mustache.parse(serializer) as MustacheToken[];
      walkSerializerTokens(tokens, true, errors);
    } catch (error) {
      errors.push(
        `result.serializer: invalid Mustache template (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
  return errors;
}

export function validateCatalogFile(file: CatalogFile): string[] {
  const errors: string[] = [];
  for (const [toolName, tool] of Object.entries(file.tools)) {
    if (tool.stale === true) continue;
    for (const msg of validateTemplatePlaceholders(tool)) {
      errors.push(`${file.id}.${toolName}: ${msg}`);
    }
  }
  return errors;
}

export function isCovered(question: string | null, effect: string | null): boolean {
  return question !== null && question.trim() !== "" && effect !== null && effect.trim() !== "";
}

export function isSerializerCovered(serializer: string | null): boolean {
  return serializer !== null && serializer.trim() !== "";
}
