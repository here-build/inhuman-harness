import { parse as parseYaml } from "yaml";

export type FrontmatterSplit =
  | { readonly status: "ok"; readonly head: Record<string, unknown>; readonly body: string }
  | { readonly status: "missing"; readonly body: string }
  | { readonly status: "unterminated"; readonly body: string }
  | { readonly status: "invalid-yaml"; readonly error: Error; readonly body: string }
  | { readonly status: "non-map"; readonly body: string };

const FENCE_OPEN = /^---[ \t]*(?:\r?\n|$)/;
const FENCE_CLOSE = /^---[ \t]*(?:\r?\n|$)/m;

/**
 * Split optional YAML frontmatter delimited by `---` lines from Markdown body.
 * Strips an optional UTF-8 BOM and supports both LF (`\n`) and CRLF (`\r\n`).
 */
export function splitFrontmatter(source: string): FrontmatterSplit {
  const text = source.replace(/^\uFEFF/, "");
  const open = FENCE_OPEN.exec(text);
  if (open === null) return { status: "missing", body: text };
  // A bare `---` at EOF has no newline after it and cannot close.
  if (!open[0].endsWith("\n")) return { status: "unterminated", body: text };
  const rest = text.slice(open[0].length);
  const close = FENCE_CLOSE.exec(rest);
  if (close === null) return { status: "unterminated", body: text };
  const rawHead = rest.slice(0, close.index);
  const body = rest.slice(close.index + close[0].length);
  let parsed: unknown;
  try {
    parsed = parseYaml(rawHead) ?? {};
  } catch (error) {
    return {
      status: "invalid-yaml",
      error: error instanceof Error ? error : new Error(String(error)),
      body,
    };
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "non-map", body };
  }
  return { status: "ok", head: Object.fromEntries(Object.entries(parsed)), body };
}
