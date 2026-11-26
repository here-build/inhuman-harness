import { jsonrepair } from "jsonrepair";

import type { JsonSchema, ToolDef } from "./types.js";

function propSchema(tools: ToolDef[] | undefined, toolName: string, key: string): JsonSchema | undefined {
  const t = tools?.find((x) => x.name === toolName);
  const props = t?.parameters?.properties;
  if (!props || typeof props !== "object") return undefined;
  const p = (props as Record<string, unknown>)[key];
  return p && typeof p === "object" ? (p as JsonSchema) : undefined;
}

function typesOf(schema: JsonSchema): string[] {
  const t = schema.type;
  if (typeof t === "string") return [t];
  if (Array.isArray(t)) return t.filter((x): x is string => typeof x === "string");
  return [];
}

/** TAG_WITH_TAGGED arg coercion per design §10.1 */
export function coerceArgs(
  toolName: string,
  raw: Record<string, string>,
  tools?: ToolDef[],
): { json: string; untyped: boolean } {
  const out: Record<string, unknown> = {};
  let untyped = !tools?.some((t) => t.name === toolName);

  for (const [k, v] of Object.entries(raw)) {
    const sch = propSchema(tools, toolName, k);
    if (!sch) {
      // no schema: only exact true|false|null
      switch (v) {
        case "true": {
          out[k] = true;
          break;
        }
        case "false": {
          out[k] = false;
          break;
        }
        case "null": {
          out[k] = null;
          break;
        }
        default:
          out[k] = v;
      }
      untyped = true;
      continue;
    }
    const types = typesOf(sch);
    // Schema-typed boolean/null: accept JSON and Python literals (args-xml / tagged)
    if (types.includes("boolean") && (v === "true" || v === "false" || v === "True" || v === "False")) {
      out[k] = v === "true" || v === "True";
      continue;
    }
    if (types.includes("null") && (v === "null" || v === "None")) {
      out[k] = null;
      continue;
    }
    if (types.includes("integer") || types.includes("number")) {
      // reject leading-zero integers like 007
      if (/^[+-]?0\d/.test(v) || /^\s/.test(v) || /\s$/.test(v)) {
        out[k] = v;
        continue;
      }
      try {
        const n = JSON.parse(v);
        if (typeof n === "number" && Number.isFinite(n)) {
          out[k] = types.includes("integer") && !Number.isInteger(n) ? v : n;
          continue;
        }
      } catch {
        /* keep string */
      }
      out[k] = v;
      continue;
    }
    // object/array: keep string here — schema-repair unstringifies only at
    // failure sites (MCP JSON file body must stay a string when schema is string).
    if (types.includes("object") || types.includes("array")) {
      out[k] = v;
      continue;
    }
    out[k] = v;
  }

  return { json: JSON.stringify(out), untyped };
}

const UNPARSEABLE = Symbol("UNPARSEABLE");

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /\w/.test(ch);
}

/**
 * Detect lexically unclosed or truncated JSON before calling `jsonrepair`,
 * because `jsonrepair` automatically closes unclosed strings/brackets at EOF.
 * Detecting truncation upfront preserves `meta.partial` / drop behavior for
 * partial streaming calls instead of turning truncated JSON into complete calls.
 */
function hasUnclosedJson(raw: string): boolean {
  const s = raw.trim();
  if (!s) return true;

  const stack: Array<"{" | "["> = [];
  let inString: '"' | "'" | null = null;
  let escaped = false;
  let lastSignificant = "";

  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === inString) {
        // Keep contractions/possessives inside single-quoted strings intact
        // (e.g. 'don't') rather than treating the apostrophe as a closing quote.
        if (inString === "'" && isWordChar(s[i - 1]) && isWordChar(s[i + 1])) {
          continue;
        }
        inString = null;
      }
      continue;
    }

    if (/\s/.test(ch)) continue;
    if (ch === "/" && s[i + 1] === "/") {
      const nl = s.indexOf("\n", i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const close = s.indexOf("*/", i + 2);
      if (close === -1) return true;
      i = close + 1;
      continue;
    }

    lastSignificant = ch;
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch);
      continue;
    }
    if (ch === "}" || ch === "]") {
      const expected = ch === "}" ? "{" : "[";
      if (stack.length > 0) {
        if (stack.at(-1) !== expected) return true;
        stack.pop();
      }
    }
  }

  return (
    inString !== null ||
    stack.length > 0 ||
    lastSignificant === "," ||
    lastSignificant === ":" ||
    lastSignificant === "+"
  );
}

function repairAndParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed || hasUnclosedJson(trimmed)) return UNPARSEABLE;

  // Parse raw first — repair only on failure so valid JSON strings stay untouched
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through to jsonrepair */
  }

  try {
    const repaired = jsonrepair(trimmed);
    if (hasUnclosedJson(repaired)) return UNPARSEABLE;
    return JSON.parse(repaired);
  } catch {
    return UNPARSEABLE;
  }
}

function unwrapJsonValue(raw: string, maxStringDepth = 2): unknown {
  let cur = repairAndParseJson(raw);
  if (cur === UNPARSEABLE) return UNPARSEABLE;

  for (let depth = 0; depth < maxStringDepth && typeof cur === "string"; depth++) {
    const next = repairAndParseJson(cur);
    if (next === UNPARSEABLE) return UNPARSEABLE;
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

export function parseJsonArgsBody(bodyJson: string): {
  name: string;
  arguments: string;
} | null {
  const parsedBody = unwrapJsonValue(bodyJson);
  if (parsedBody === UNPARSEABLE || !parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return null;
  }
  const obj = parsedBody as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name) return null;

  let args: unknown = obj.arguments ?? obj.parameters ?? {};
  if (typeof args === "string") {
    const parsedArgs = unwrapJsonValue(args);
    // Design §9.1: unparseable args → drop, not a JSON string literal
    if (parsedArgs === UNPARSEABLE || !parsedArgs || typeof parsedArgs !== "object") {
      return null;
    }
    args = parsedArgs;
  } else if (!args || typeof args !== "object") {
    return null;
  }

  return { name, arguments: JSON.stringify(args) };
}
