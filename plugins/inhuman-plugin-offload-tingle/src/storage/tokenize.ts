/**
 * Code-aware subword tokenization and safe FTS5 / PostgreSQL tsquery builders.
 */
import type { CodeAnchor } from "./types.js";

/**
 * Splits camelCase, PascalCase, acronyms, kebab-case, snake_case, and file paths
 * into lowercase space-separated subwords while preserving numbers, versions, and ports.
 */
export function splitCodeSubwords(text: string): string {
  if (text.trim() === "") return "";
  return text
    .replaceAll(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replaceAll(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .toLowerCase()
    .trim()
    .replaceAll(/\s+/g, " ");
}

export function extractSubwordTerms(text: string): string[] {
  const split = splitCodeSubwords(text);
  if (split === "") return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of split.split(" ")) {
    if (token !== "" && !seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

/**
 * Extracts exact code/identifier tokens preserving `_.:/-` punctuation
 * matching SQLite `unicode61 tokenchars '_.:/-'` and PostgreSQL `'simple'`.
 */
export function extractExactCodeTokens(text: string): string[] {
  if (text.trim() === "") return [];
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_][\p{L}\p{N}_.:/-]*[\p{L}\p{N}_]|[\p{L}\p{N}_]+/gu);
  if (matches == null) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of matches) {
    if (token !== "" && !seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

/**
 * Escapes and wraps each token as a quoted phrase for SQLite FTS5 `MATCH`
 * so `-`, `:`, `/`, `.`, and FTS5 keywords (`NOT`, `AND`, `OR`, `NEAR`) never fail syntax parsing.
 */
export function buildFts5MatchQuery(tokens: readonly string[]): string | null {
  const escaped = tokens
    .map((t) => t.trim())
    .filter((t) => t !== "")
    .map((t) => `"${t.replaceAll('"', '""')}"`);
  if (escaped.length === 0) return null;
  return escaped.join(" OR ");
}

/**
 * Formats safe `'simple'` dictionary lexemes joined by `|` for PostgreSQL `to_tsquery('simple', $n)`.
 */
export function buildPostgresTsQuery(tokens: readonly string[]): string | null {
  const cleaned = tokens
    .map((t) =>
      t
        .trim()
        .toLowerCase()
        .replaceAll(/['\\&|!():*<>]/g, ""),
    )
    .filter((t) => t !== "");
  if (cleaned.length === 0) return null;
  const unique = [...new Set(cleaned)];
  return unique.map((t) => `'${t}'`).join(" | ");
}

export function buildNoteIdentifiersRaw(input: {
  readonly slug: string;
  readonly anchors: readonly CodeAnchor[];
  readonly tags: readonly string[];
}): string {
  const parts: string[] = [input.slug];
  for (const anchor of input.anchors) {
    parts.push(anchor.path);
    if (anchor.symbol != null && anchor.symbol.trim() !== "") {
      parts.push(anchor.symbol.trim());
    }
  }
  for (const tag of input.tags) {
    if (tag.trim() !== "") {
      parts.push(tag.trim());
    }
  }
  return parts.join(" ");
}

export function buildNoteSubwordsText(input: {
  readonly slug: string;
  readonly summary: string;
  readonly body: string;
  readonly anchors: readonly CodeAnchor[];
  readonly tags: readonly string[];
}): string {
  const raw = [
    input.slug,
    buildNoteIdentifiersRaw({ slug: input.slug, anchors: input.anchors, tags: input.tags }),
    input.summary,
    input.body,
  ].join(" ");
  return splitCodeSubwords(raw);
}
