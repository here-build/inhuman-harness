/**
 * Lexical brace expansion (`.e{nv,x}`, `a{1..3}`, `{a,b}{c,d}`, `{a,{b,c}}`), the way bash
 * does it before globbing. Used to judge a shell word as every word it could become. Bounded:
 * past `limit` words (or depth/length/rewrite bounds) the caller falls back to a wildcard superset.
 */

import { EXPANSION_MAX, EXPANSION_MAX_LENGTH, expand } from "brace-expansion";

const DEFAULT_LIMIT = 256;
const MAX_DEPTH = 64;
const MAX_REWRITES = 64;

export function expandBraces(
  word: string,
  limit: number = DEFAULT_LIMIT,
): { readonly words: readonly string[]; readonly overflow: boolean } {
  if (Number.isNaN(limit) || limit < 1) return { words: [], overflow: true };
  if (word === "" || !word.includes("{")) return { words: [word], overflow: false };
  const cap = Math.min(Math.floor(limit), EXPANSION_MAX);
  if (exceedsBraceShape(word, MAX_DEPTH, MAX_REWRITES)) return { words: [], overflow: true };
  const words = expand(word, {
    max: cap + 1,
    maxLength: EXPANSION_MAX_LENGTH,
    maxDepth: MAX_DEPTH,
    maxRewrites: MAX_REWRITES,
  });
  if (words.length > cap || truncatedByLength(words, word.length, EXPANSION_MAX_LENGTH)) {
    return { words: [], overflow: true };
  }
  return { words, overflow: false };
}

function exceedsBraceShape(word: string, maxDepth: number, maxRewrites: number): boolean {
  let depth = 0;
  let unmatchedCloses = 0;
  for (let i = 0; i < word.length; i += 1) {
    const ch = word[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      if (depth > maxDepth) return true;
    } else if (ch === "}") {
      if (depth > 0) depth -= 1;
      else {
        unmatchedCloses += 1;
        if (unmatchedCloses > maxRewrites) return true;
      }
    }
  }
  return false;
}

function truncatedByLength(words: readonly string[], wordLength: number, maxLength: number): boolean {
  if (words.length === 0) return wordLength > maxLength;
  let total = 0;
  let widest = 0;
  for (const item of words) {
    total += item.length;
    if (item.length > widest) widest = item.length;
  }
  return total + widest + wordLength > maxLength;
}
