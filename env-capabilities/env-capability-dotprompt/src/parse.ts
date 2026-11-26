/**
 * Parsed `.prompt` file. Frontmatter `output:` and `input.schema:` are lowered to
 * JSON Schema by `picoschema` from the `dotprompt` package and stored as
 * `responseSchema` and `inputSchema`. JSON text is produced where a job or
 * completion request is written. Own fields remain readable through Arrival's object membrane.
 */
import { REASONING_EFFORTS, type ReasoningEffort } from "@inhuman.tools/harness-contract";
import { picoschema } from "dotprompt";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export { REASONING_EFFORTS, type ReasoningEffort };

export type PromptRole = "system" | "user" | "assistant";

export type PromptSection = {
  readonly role: PromptRole;
  readonly source: string;
};

/** Named capture groups and `:meta` records. Not an array, not null. */
export const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Same enum for frontmatter `reasoningEffort:` and a call-site `:meta`. */
export const reasoningEffortSchema = z.enum(REASONING_EFFORTS, {
  error: ".prompt: reasoningEffort must be none, minimal, low, medium, high, xhigh, or max",
});

const FENCE_OPEN = /^---[ \t]*(?:\r?\n|$)/;
const FENCE_CLOSE = /^---[ \t]*(?:\r?\n|$)/m;

/**
 * Split optional YAML frontmatter (`---` fences) from the template body.
 * Supports LF (`\n`), CRLF (`\r\n`), and an optional UTF-8 BOM, while never
 * swallowing invalid YAML (unlike `Dotprompt.parse()`).
 */
export function splitPromptFrontmatter(contents: string): { readonly fm: unknown; readonly body: string } {
  const text = contents.replace(/^\uFEFF/, "");
  const open = FENCE_OPEN.exec(text);
  if (open === null) return { fm: {}, body: text };
  if (!open[0].endsWith("\n")) throw new Error(".prompt: unterminated frontmatter");
  const rest = text.slice(open[0].length);
  const close = FENCE_CLOSE.exec(rest);
  if (close === null) throw new Error(".prompt: unterminated frontmatter");
  const rawHead = rest.slice(0, close.index);
  const body = rest.slice(close.index + close[0].length);
  return { fm: parseYaml(rawHead) ?? {}, body };
}

/** Lower a Picoschema or JSON Schema fragment via `dotprompt`'s `picoschema`. */
export async function lowerPicoschema(schema: unknown): Promise<Record<string, unknown> | null> {
  if (schema === undefined || schema === null) return null;
  const lowered: unknown = await picoschema(schema);
  if (lowered == null) return null;
  if (!isPlainRecord(lowered)) {
    throw new Error(".prompt: schema must compile to a JSON Schema object");
  }
  return lowered;
}

export class ParsedPrompt {
  constructor(
    public readonly mode: "instruct" | "chat",
    public readonly model: string | null,
    public readonly reasoningEffort: ReasoningEffort | null,
    /** Frontmatter key is `output:`. Null returns text; a schema returns parsed JSON. */
    public readonly responseSchema: Record<string, unknown> | null,
    public readonly faceName: string,
    /** Null inherits the caller catalog; an empty list is an explicit empty overlay. */
    public readonly tools: readonly string[] | null,
    public readonly sections: readonly PromptSection[],
    /** Frontmatter key is `input.schema:`. Null when omitted. */
    public readonly inputSchema: Record<string, unknown> | null = null,
  ) {}
}
