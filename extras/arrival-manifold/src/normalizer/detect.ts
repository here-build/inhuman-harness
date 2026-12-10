// normalizer/detect — the composition layer over the four strict recognizers
// (json.ts, csv.ts, toon.ts, python-literal.ts): whole-string format detection
// (`detectParse`) and the end-anchored prose+embedded-STRUCTURE envelope recognizer
// (`detectEnvelope`).
//
// Design law inherited from every recognizer this module composes: strict-or-refuse. A
// refusal is free (the caller still has the raw text); a misparse is silent corruption
// the model has no way to detect.

import { parse } from "csv-parse/sync";

import { parseCsvStrict, validateCsvHeader } from "./csv.js";
import { findUnsafeNumber, parseJsonStrict, parseNdjsonStrict, type ParseOutcome } from "./json.js";
import { parsePythonLiteralStrict } from "./python-literal.js";
import { isToonArrayHeaderLine, parseToonStrict } from "./toon.js";

/**
 * Whole-string format detection (the inferred zone's `detect-parse`). Pure delegation —
 * every recognizer already validates and refuses on its own terms; this function owns no
 * parsing logic, only the priority order recognizers are attempted in:
 *   1. JSON
 *   2. NDJSON
 *   3. CSV/TSV
 *   4. TOON
 *   5. Python-literal
 */
export function detectParse(s: string): ParseOutcome {
  const json = parseJsonStrict(s);
  if (json.ok) return json;

  const ndjson = parseNdjsonStrict(s);
  if (ndjson.ok) return ndjson;

  const csv = parseCsvStrict(s);
  if (csv.ok) return csv;

  const toon = parseToonStrict(s);
  if (toon.ok) return toon;

  const pythonLiteral = parsePythonLiteralStrict(s);
  if (pythonLiteral.ok) return pythonLiteral;

  return { ok: false, reason: "no recognized format" };
}

/** The `{raw,value,prefix|suffix}` envelope shell. */
export type EnvelopeValue = { raw: string; value: unknown; format: string; prefix?: string; suffix?: string };

export type EnvelopeOutcome = { ok: true; value: EnvelopeValue } | { ok: false; reason: string };

/** A validated structure or line-run candidate anchored at one end of the string. */
interface Candidate {
  spanStart: number;
  spanEnd: number;
  raw: string;
  value: unknown;
  format: string;
}

function isWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

/**
 * Single-pass O(N) forward scan for a BOF-anchored JSON `{...}` or `[...]` span,
 * tracking bracket depth and JSON string/escape state incrementally without
 * re-scanning from `start` on every closing bracket.
 */
function findBracketPrefixCandidate(s: string): Candidate | undefined {
  let start = 0;
  while (start < s.length && isWhitespaceChar(s.charAt(start))) start++;
  if (start >= s.length) return undefined;

  const open = s.charAt(start);
  if (open !== "{" && open !== "[") return undefined;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < s.length; i++) {
    const ch = s.charAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        const end = i + 1;
        const text = s.slice(start, end);
        const outcome = parseJsonStrict(text);
        if (!outcome.ok) return undefined;
        return { spanStart: start, spanEnd: end, raw: text, value: outcome.value, format: outcome.format };
      }
    }
  }
  return undefined;
}

function countTrailingBackslashes(s: string, quoteIndex: number): number {
  let bs = 0;
  while (quoteIndex - 1 - bs >= 0 && s.charAt(quoteIndex - 1 - bs) === "\\") {
    bs++;
  }
  return bs;
}

/**
 * Single-pass O(N) backward scan for an EOF-anchored JSON `{...}` or `[...]` span,
 * tracking bracket depth and JSON string/escape state incrementally. Scanning from the
 * end also isolates valid trailing JSON even when leading prose contains unbalanced
 * brackets or quotes.
 */
function findBracketSuffixCandidate(s: string): Candidate | undefined {
  let end = s.length;
  while (end > 0 && isWhitespaceChar(s.charAt(end - 1))) end--;
  if (end === 0) return undefined;

  const close = s.charAt(end - 1);
  if (close !== "}" && close !== "]") return undefined;

  let depth = 0;
  let inString = false;

  for (let i = end - 1; i >= 0; i--) {
    const ch = s.charAt(i);
    if (ch === '"') {
      const bs = countTrailingBackslashes(s, i);
      if (bs % 2 === 0) {
        inString = !inString;
      }
      i -= bs;
      continue;
    }
    if (inString) continue;

    if (ch === "}" || ch === "]") {
      depth++;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth--;
      if (depth === 0) {
        const text = s.slice(i, end);
        const outcome = parseJsonStrict(text);
        if (!outcome.ok) return undefined;
        return { spanStart: i, spanEnd: end, raw: text, value: outcome.value, format: outcome.format };
      }
    }
  }
  return undefined;
}

/** Splits `s` into physical lines, each including its trailing `\n`. */
function splitLinesKeepingNewlines(s: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charAt(i) === "\n") {
      lines.push(s.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < s.length) lines.push(s.slice(start));
  return lines;
}

function lineStartOffsets(lines: readonly string[]): number[] {
  const offsets: number[] = [0];
  let offset = 0;
  for (const line of lines) {
    offset += line.length;
    offsets.push(offset);
  }
  return offsets;
}

function lineIndexForOffset(offsets: readonly number[], pos: number): number {
  let lo = 0;
  let hi = offsets.length - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = offsets[mid] ?? 0;
    const next = offsets[mid + 1] ?? 0;
    if (pos < start) hi = mid - 1;
    else if (pos >= next) lo = mid + 1;
    else return mid;
  }
  return 0;
}

function stripLineEnd(line: string): string {
  if (line.endsWith("\r\n")) return line.slice(0, -2);
  if (line.endsWith("\n") || line.endsWith("\r")) return line.slice(0, -1);
  return line;
}

function countQuotes(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charAt(i) === '"') count++;
  }
  return count;
}

function tryJsonObjectLine(line: string): unknown {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return findUnsafeNumber(parsed) === undefined ? parsed : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function findNdjsonPrefixCandidate(
  s: string,
  lines: readonly string[],
  offsets: readonly number[],
): Candidate | undefined {
  const objects: unknown[] = [];
  let lastValidEnd = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) break;
    if (line.trim() === "") continue;
    const obj = tryJsonObjectLine(line);
    if (obj === undefined) break;
    objects.push(obj);
    lastValidEnd = offsets[i + 1] ?? s.length;
  }
  if (objects.length < 2 || lastValidEnd === 0 || lastValidEnd >= s.length) return undefined;
  return {
    spanStart: 0,
    spanEnd: lastValidEnd,
    raw: s.slice(0, lastValidEnd),
    value: objects,
    format: "jsonl",
  };
}

function findNdjsonSuffixCandidate(
  s: string,
  lines: readonly string[],
  offsets: readonly number[],
): Candidate | undefined {
  const objects: unknown[] = [];
  let firstValidLine: number | undefined;
  for (let i = lines.length - 1; i >= 1; i--) {
    const line = lines[i];
    if (line === undefined) break;
    if (line.trim() === "") continue;
    const obj = tryJsonObjectLine(line);
    if (obj === undefined) break;
    objects.push(obj);
    firstValidLine = i;
  }
  if (objects.length < 2 || firstValidLine === undefined) return undefined;
  const spanStart = offsets[firstValidLine] ?? 0;
  if (spanStart === 0) return undefined;
  objects.reverse();
  return {
    spanStart,
    spanEnd: s.length,
    raw: s.slice(spanStart),
    value: objects,
    format: "jsonl",
  };
}

function splitCsvLogicalRow(rowText: string, delimiter: "," | "\t", bom: boolean): string[] | null {
  const body = bom && rowText.startsWith("\uFEFF") ? rowText.slice(1) : rowText;
  if (!body.includes('"')) {
    return stripLineEnd(body).split(delimiter);
  }
  try {
    const rows = parse(body, {
      delimiter,
      bom: false,
      relax_quotes: false,
      skip_empty_lines: true,
    });
    return rows.length === 1 ? (rows[0] ?? null) : null;
  } catch {
    return null;
  }
}

function findCsvPrefixForDelimiter(
  s: string,
  lines: readonly string[],
  offsets: readonly number[],
  delimiter: "," | "\t",
): Candidate | undefined {
  let openQuotes = 0;
  let rowStartLine: number | undefined;
  let expectedCols: number | undefined;
  let rowCount = 0;
  let bestEnd: number | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) break;
    if (openQuotes === 0 && stripLineEnd(line) === "") continue;

    rowStartLine ??= i;
    openQuotes = (openQuotes + countQuotes(line)) % 2;
    if (openQuotes !== 0) continue;

    const startOffset = offsets[rowStartLine] ?? 0;
    const endOffset = offsets[i + 1] ?? s.length;
    const cells = splitCsvLogicalRow(s.slice(startOffset, endOffset), delimiter, rowStartLine === 0);
    const wasHeader = expectedCols === undefined;
    rowStartLine = undefined;

    if (cells === null) break;
    if (wasHeader) {
      if (cells.length < 2 || validateCsvHeader(cells) !== undefined) return undefined;
      expectedCols = cells.length;
      rowCount = 1;
      continue;
    }

    if (cells.length !== expectedCols) break;
    rowCount++;
    if (rowCount >= 3 && endOffset < s.length) {
      bestEnd = endOffset;
    }
  }

  if (bestEnd === undefined) return undefined;
  const raw = s.slice(0, bestEnd);
  const outcome = parseCsvStrict(raw);
  if (!outcome.ok) return undefined;
  return { spanStart: 0, spanEnd: bestEnd, raw, value: outcome.value, format: outcome.format };
}

function findCsvSuffixForDelimiter(
  s: string,
  lines: readonly string[],
  offsets: readonly number[],
  delimiter: "," | "\t",
): Candidate | undefined {
  let openQuotes = 0;
  let rowEndLine: number | undefined;
  let expectedCols: number | undefined;
  let rowCount = 0;
  let bestStart: number | undefined;

  for (let i = lines.length - 1; i >= 1; i--) {
    const line = lines[i];
    if (line === undefined) break;
    if (openQuotes === 0 && stripLineEnd(line) === "") continue;

    rowEndLine ??= i;
    openQuotes = (openQuotes + countQuotes(line)) % 2;
    if (openQuotes !== 0) continue;

    const startOffset = offsets[i] ?? 0;
    const endOffset = offsets[rowEndLine + 1] ?? s.length;
    const cells = splitCsvLogicalRow(s.slice(startOffset, endOffset), delimiter, false);
    rowEndLine = undefined;

    if (cells === null) break;
    if (expectedCols === undefined) {
      if (cells.length < 2) return undefined;
      expectedCols = cells.length;
      rowCount = 1;
      continue;
    }

    if (cells.length !== expectedCols) break;
    rowCount++;
    if (rowCount >= 3 && validateCsvHeader(cells) === undefined) {
      bestStart = startOffset;
    }
  }

  if (bestStart === undefined) return undefined;
  const raw = s.slice(bestStart);
  const outcome = parseCsvStrict(raw);
  if (!outcome.ok) return undefined;
  return { spanStart: bestStart, spanEnd: s.length, raw, value: outcome.value, format: outcome.format };
}

function leadingSpaceCount(line: string): number {
  let indent = 0;
  while (indent < line.length && line.charAt(indent) === " ") indent++;
  return indent;
}

function findUnquotedColonOutsideQuotes(text: string): number {
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (inQuotes) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inQuotes = false;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ":") {
      return i;
    }
  }
  return -1;
}

function extractRootKey(trimmed: string): string | undefined {
  const bracketIdx = trimmed.indexOf("[");
  const colonIdx = findUnquotedColonOutsideQuotes(trimmed);
  if (colonIdx === -1) return undefined;
  if (bracketIdx !== -1 && bracketIdx < colonIdx && isToonArrayHeaderLine(trimmed)) {
    return bracketIdx === 0 ? undefined : trimmed.slice(0, bracketIdx);
  }
  return trimmed.slice(0, colonIdx).trim();
}

function extractErrorLine(reason: string): number | undefined {
  const m = /\bline (\d+)\b/i.exec(reason);
  if (!m?.[1]) return undefined;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

function parseArrayHeaderMeta(trimmed: string): { length: number; restEmpty: boolean } | undefined {
  if (!isToonArrayHeaderLine(trimmed)) return undefined;
  const bracketStart = trimmed.indexOf("[");
  const bracketEnd = trimmed.indexOf("]", bracketStart + 1);
  if (bracketStart === -1 || bracketEnd === -1) return undefined;
  let seg = trimmed.slice(bracketStart + 1, bracketEnd);
  if (seg.endsWith("\t") || seg.endsWith("|")) seg = seg.slice(0, -1);
  if (seg.endsWith(":")) seg = seg.slice(0, -1);
  const length = Number.parseInt(seg, 10);
  const colonIdx = findUnquotedColonOutsideQuotes(trimmed);
  const restEmpty = colonIdx !== -1 && trimmed.slice(colonIdx + 1).trim() === "";
  return { length, restEmpty };
}

function findToonPrefixCandidate(
  s: string,
  lines: readonly string[],
  offsets: readonly number[],
): Candidate | undefined {
  const seenKeys = new Set<string>();
  let hasArray = false;
  let endLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (rawLine === undefined) break;
    const line = i === 0 && rawLine.startsWith("\uFEFF") ? rawLine.slice(1) : rawLine;
    const stripped = stripLineEnd(line);
    const indent = leadingSpaceCount(stripped);
    if (stripped.charAt(indent) === "\t") break;
    const trimmed = stripped.slice(indent).trimEnd();
    if (trimmed === "") continue;
    if (trimmed.startsWith("#")) break;

    if (indent === 0) {
      if (trimmed.startsWith("{")) break;
      const isHeader = isToonArrayHeaderLine(trimmed);
      if (trimmed.startsWith("[") && !isHeader) break;
      if (!isHeader && findUnquotedColonOutsideQuotes(trimmed) === -1) break;
      const rootKey = extractRootKey(trimmed);
      if (rootKey !== undefined) {
        if (seenKeys.has(rootKey)) break;
        seenKeys.add(rootKey);
      }
      if (isHeader) hasArray = true;
    } else {
      if (i === 0 || indent % 2 !== 0) break;
      if (isToonArrayHeaderLine(trimmed)) hasArray = true;
    }

    if (hasArray) {
      endLine = i + 1;
    }
  }

  if (!hasArray || endLine === 0) return undefined;
  if (endLine === lines.length) endLine = lines.length - 1;

  for (let attempt = 0; attempt < 8 && endLine >= 1; attempt++) {
    const endOffset = offsets[endLine] ?? s.length;
    if (endOffset >= s.length) {
      endLine--;
      continue;
    }
    const raw = s.slice(0, endOffset);
    const outcome = parseToonStrict(raw);
    if (outcome.ok) {
      return { spanStart: 0, spanEnd: endOffset, raw, value: outcome.value, format: outcome.format };
    }
    const errLine = extractErrorLine(outcome.reason);
    if (errLine === undefined || errLine > endLine) break;
    let cutLine = errLine - 1;
    // If the failure is inside an indented block, step back past its indent-0 parent header.
    while (cutLine > 0 && leadingSpaceCount(lines[cutLine] ?? "") > 0) {
      cutLine--;
    }
    endLine = Math.min(endLine - 1, cutLine);
  }
  return undefined;
}

function findToonSuffixCandidate(
  s: string,
  lines: readonly string[],
  offsets: readonly number[],
): Candidate | undefined {
  if (!lines.some((line) => isToonArrayHeaderLine(line.trim()))) return undefined;

  const seenKeys = new Set<string>();
  let indentedBelow = 0;
  let hasArray = false;
  let startLine: number | undefined;

  for (let i = lines.length - 1; i >= 1; i--) {
    const rawLine = lines[i];
    if (rawLine === undefined) break;
    const stripped = stripLineEnd(rawLine);
    const indent = leadingSpaceCount(stripped);
    if (stripped.charAt(indent) === "\t") break;
    const trimmed = stripped.slice(indent).trimEnd();
    if (trimmed === "") continue;
    if (trimmed.startsWith("#")) break;

    if (indent > 0) {
      if (indent % 2 !== 0) break;
      indentedBelow++;
      if (isToonArrayHeaderLine(trimmed)) hasArray = true;
      continue;
    }

    if (trimmed.startsWith("{")) break;
    const headerMeta = parseArrayHeaderMeta(trimmed);
    if (trimmed.startsWith("[") && headerMeta === undefined) break;

    if (headerMeta !== undefined) {
      if (headerMeta.length > 0 && headerMeta.restEmpty && indentedBelow < headerMeta.length) {
        break;
      }
      hasArray = true;
    } else {
      const colonIdx = findUnquotedColonOutsideQuotes(trimmed);
      if (colonIdx === -1) break;
      // An indent-0 `label:` with no value and no indented children above a TOON block
      // is a prose label (mirroring `"Results:\n{...}"`), not an empty TOON object.
      if (trimmed.slice(colonIdx + 1).trim() === "" && indentedBelow === 0) {
        break;
      }
    }

    const rootKey = extractRootKey(trimmed);
    if (rootKey !== undefined) {
      if (seenKeys.has(rootKey)) break;
      seenKeys.add(rootKey);
    }

    indentedBelow = 0;
    if (hasArray) {
      startLine = i;
    }
  }

  if (startLine === undefined) return undefined;

  for (let attempt = 0; attempt < 8 && startLine < lines.length; attempt++) {
    const startOffset = offsets[startLine] ?? 0;
    const raw = s.slice(startOffset);
    const outcome = parseToonStrict(raw);
    if (outcome.ok) {
      return { spanStart: startOffset, spanEnd: s.length, raw, value: outcome.value, format: outcome.format };
    }
    const errRel = extractErrorLine(outcome.reason);
    const failAbs = errRel !== undefined ? startLine + errRel - 1 : startLine;
    // Advance past the failing indent-0 block toward EOF.
    let nextStart = Math.max(startLine + 1, failAbs + 1);
    while (nextStart < lines.length && leadingSpaceCount(lines[nextStart] ?? "") > 0) {
      nextStart++;
    }
    startLine = nextStart;
  }
  return undefined;
}

function findPythonPrefixCandidate(
  s: string,
  lines: readonly string[],
  offsets: readonly number[],
): Candidate | undefined {
  let start = 0;
  while (start < s.length && isWhitespaceChar(s.charAt(start))) start++;
  if (start >= s.length) return undefined;
  const open = s.charAt(start);
  if (open !== "{" && open !== "[") return undefined;

  let depth = 0;
  let activeQuote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = start; i < s.length; i++) {
    const ch = s.charAt(i);
    if (activeQuote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === activeQuote) {
        activeQuote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      activeQuote = ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        const lineIdx = lineIndexForOffset(offsets, i);
        const lineEnd = offsets[lineIdx + 1] ?? s.length;
        if (lineEnd >= s.length || lineIdx >= lines.length - 1) return undefined;
        if (s.slice(i + 1, lineEnd).trim() !== "") return undefined;
        const raw = s.slice(0, lineEnd);
        const outcome = parsePythonLiteralStrict(raw);
        if (!outcome.ok) return undefined;
        return { spanStart: 0, spanEnd: lineEnd, raw, value: outcome.value, format: outcome.format };
      }
    }
  }
  return undefined;
}

function findPythonSuffixCandidate(s: string, offsets: readonly number[]): Candidate | undefined {
  let end = s.length;
  while (end > 0 && isWhitespaceChar(s.charAt(end - 1))) end--;
  if (end === 0) return undefined;
  const close = s.charAt(end - 1);
  if (close !== "}" && close !== "]") return undefined;

  let depth = 0;
  let activeQuote: "'" | '"' | null = null;

  for (let i = end - 1; i >= 0; i--) {
    const ch = s.charAt(i);
    if (ch === "'" || ch === '"') {
      const bs = countTrailingBackslashes(s, i);
      if (bs % 2 === 0) {
        if (activeQuote === null) activeQuote = ch;
        else if (activeQuote === ch) activeQuote = null;
      }
      i -= bs;
      continue;
    }
    if (activeQuote !== null) continue;

    if (ch === "}" || ch === "]") {
      depth++;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth--;
      if (depth === 0) {
        const startLine = lineIndexForOffset(offsets, i);
        if (startLine === 0) return undefined;
        const lineStart = offsets[startLine] ?? 0;
        if (s.slice(lineStart, i).trim() !== "") return undefined;
        const raw = s.slice(lineStart);
        const outcome = parsePythonLiteralStrict(raw);
        if (!outcome.ok) return undefined;
        return { spanStart: lineStart, spanEnd: s.length, raw, value: outcome.value, format: outcome.format };
      }
    }
  }
  return undefined;
}

function pickLongestPrefix(candidates: ReadonlyArray<Candidate | undefined>): Candidate | undefined {
  let best: Candidate | undefined;
  for (const c of candidates) {
    if (c === undefined) continue;
    if (best === undefined || c.spanEnd > best.spanEnd) {
      best = c;
    }
  }
  return best;
}

function pickLongestSuffix(candidates: ReadonlyArray<Candidate | undefined>): Candidate | undefined {
  let best: Candidate | undefined;
  for (const c of candidates) {
    if (c === undefined) continue;
    if (best === undefined || c.spanStart < best.spanStart) {
      best = c;
    }
  }
  return best;
}

function findPrefixLineRunCandidate(
  s: string,
  lines: readonly string[],
  offsets: readonly number[],
): Candidate | undefined {
  if (lines.length < 2) return undefined;
  return pickLongestPrefix([
    findNdjsonPrefixCandidate(s, lines, offsets),
    findCsvPrefixForDelimiter(s, lines, offsets, ","),
    findCsvPrefixForDelimiter(s, lines, offsets, "\t"),
    findToonPrefixCandidate(s, lines, offsets),
    findPythonPrefixCandidate(s, lines, offsets),
  ]);
}

function findSuffixLineRunCandidate(
  s: string,
  lines: readonly string[],
  offsets: readonly number[],
): Candidate | undefined {
  if (lines.length < 2) return undefined;
  return pickLongestSuffix([
    findNdjsonSuffixCandidate(s, lines, offsets),
    findCsvSuffixForDelimiter(s, lines, offsets, ","),
    findCsvSuffixForDelimiter(s, lines, offsets, "\t"),
    findToonSuffixCandidate(s, lines, offsets),
    findPythonSuffixCandidate(s, offsets),
  ]);
}

/**
 * The end-anchored prose+embedded-STRUCTURE recognizer
 * ("Prose + end-anchored embedded STRUCTURE").
 */
export function detectEnvelope(s: string): EnvelopeOutcome {
  const whole = detectParse(s);
  if (whole.ok) {
    return { ok: true, value: { raw: s, value: whole.value, format: whole.format } };
  }

  const bracketPrefix = findBracketPrefixCandidate(s);
  const bracketSuffix = findBracketSuffixCandidate(s);

  let prefixCandidate = bracketPrefix;
  let suffixCandidate = bracketSuffix;

  if (prefixCandidate === undefined || suffixCandidate === undefined) {
    const lines = splitLinesKeepingNewlines(s);
    if (lines.length >= 2) {
      const offsets = lineStartOffsets(lines);
      prefixCandidate ??= findPrefixLineRunCandidate(s, lines, offsets);
      suffixCandidate ??= findSuffixLineRunCandidate(s, lines, offsets);
    }
  }

  if (prefixCandidate !== undefined && suffixCandidate !== undefined) {
    return {
      ok: false,
      reason:
        "ambiguous: both a BOF-anchored and an EOF-anchored structure exist — a mid-string span would " +
        "need two fuzzy boundaries, so neither is trusted (response-normalizer.md §4.2)",
    };
  }

  if (prefixCandidate !== undefined) {
    const suffixText = s.slice(prefixCandidate.spanEnd);
    const value: EnvelopeValue = {
      raw: prefixCandidate.raw,
      value: prefixCandidate.value,
      format: prefixCandidate.format,
    };
    if (suffixText.trim() !== "") value.suffix = suffixText;
    return { ok: true, value };
  }

  if (suffixCandidate !== undefined) {
    const prefixText = s.slice(0, suffixCandidate.spanStart);
    const value: EnvelopeValue = {
      raw: suffixCandidate.raw,
      value: suffixCandidate.value,
      format: suffixCandidate.format,
    };
    if (prefixText.trim() !== "") value.prefix = prefixText;
    return { ok: true, value };
  }

  return { ok: false, reason: "no recognized format and no end-anchored embedded structure found" };
}

export type BlockEnvelopeOutcome =
  { kind: "envelope"; value: EnvelopeValue } | { kind: "vector"; format: string; value: unknown[] } | { kind: "raw" };

function topLevelKind(value: unknown): "array" | "object" {
  return Array.isArray(value) ? "array" : "object";
}

export function detectBlockEnvelope(texts: readonly string[]): BlockEnvelopeOutcome {
  const structuralBlocks: Array<{ index: number; text: string; value: unknown; format: string }> = [];
  for (const [index, text] of texts.entries()) {
    const outcome = detectParse(text);
    if (outcome.ok) {
      structuralBlocks.push({ index, text, value: outcome.value, format: outcome.format });
    }
  }

  if (structuralBlocks.length === 1) {
    const only = structuralBlocks[0];
    if (only !== undefined) {
      const prefix = texts.slice(0, only.index).join("\n");
      const suffix = texts.slice(only.index + 1).join("\n");
      const value: EnvelopeValue = { raw: only.text, value: only.value, format: only.format };
      if (prefix.trim() !== "") value.prefix = prefix;
      if (suffix.trim() !== "") value.suffix = suffix;
      return { kind: "envelope", value };
    }
  }

  if (structuralBlocks.length > 1 && structuralBlocks.length === texts.length) {
    const values = structuralBlocks.map((b) => b.value);
    const kinds = new Set(values.map(topLevelKind));
    if (kinds.size === 1) {
      const format = structuralBlocks[0]?.format ?? "json";
      return { kind: "vector", format, value: values };
    }
    return { kind: "raw" };
  }

  return { kind: "raw" };
}
