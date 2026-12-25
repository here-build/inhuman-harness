/**
 * Bounded LRU cache for `unbash.parse()` results keyed by exact command string.
 * Both `prep` and `peelLeadingCd` treat the returned `ParsedScript` as immutable,
 * so sharing parsed ASTs avoids re-parsing the same command across policy / tirith / disassembler.
 */
import { parse, type ParsedScript } from "unbash";

const MAX_CACHE_ENTRIES = 256;
const MAX_CACHED_SOURCE_CHARS = 65_536;

const parseCache = new Map<string, ParsedScript>();

export function parseBashCached(source: string): ParsedScript {
  if (source.length > MAX_CACHED_SOURCE_CHARS) {
    return parse(source);
  }
  const cached = parseCache.get(source);
  if (cached !== undefined) {
    parseCache.delete(source);
    parseCache.set(source, cached);
    return cached;
  }
  const parsed = parse(source);
  if (parseCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = parseCache.keys().next().value;
    if (oldest !== undefined) parseCache.delete(oldest);
  }
  parseCache.set(source, parsed);
  return parsed;
}
