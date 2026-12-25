/**
 * 4-stage cascading fuzzy text replacement for `edit_file` and `multi_edit`.
 *
 * Stages (tried in order; stops at the first stage that finds >= 1 match):
 * 1. Exact literal match (fast path, preserves exact semantics).
 * 2. CRLF-normalized match (`\r\n` <-> `\n`, preserving file's original EOL).
 * 3. Line-trimmed trailing-whitespace match (matches when only trailing spaces/tabs differ).
 * 4. Uniform-indentation-shifted block match (every non-empty line shifted by a constant
 *    indent delta; applies `newString` with that same indent delta).
 *
 * Uniqueness is always enforced: if multiple matches exist and `!replaceAll`,
 * returns `{ ok: false, reason: "ambiguous", occurrences }` without mutating.
 */

export type FuzzyMatchStage = "exact" | "crlf" | "trimmed" | "indent";

export type FuzzyEditResult =
  | {
      readonly ok: true;
      readonly content: string;
      readonly occurrences: number;
      readonly stage: FuzzyMatchStage;
    }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "ambiguous";
      readonly occurrences: number;
      readonly stage?: FuzzyMatchStage;
      readonly message: string;
    };

type TextSpan = {
  readonly start: number;
  readonly end: number;
};

type FileLine = {
  readonly text: string;
  readonly eol: string;
  readonly start: number;
  readonly endWithoutEol: number;
  readonly endWithEol: number;
};

type IndentDelta = {
  readonly direction: "+" | "-";
  readonly prefix: string;
};

function detectFileEol(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function formatWithEol(text: string, eol: "\r\n" | "\n"): string {
  const normalized = text.replaceAll("\r\n", "\n");
  return eol === "\r\n" ? normalized.replaceAll("\n", "\r\n") : normalized;
}

/** Literal span replacement (avoids `String.prototype.replace` `$` expansion). */
function replaceExact(haystack: string, needle: string, replacement: string, replaceAll: boolean): string {
  if (replaceAll) return haystack.split(needle).join(replacement);
  const at = haystack.indexOf(needle);
  return at === -1 ? haystack : haystack.slice(0, at) + replacement + haystack.slice(at + needle.length);
}

/** Apply non-overlapping sorted spans in `content`, each with its own replacement string. */
function applySpans(
  content: string,
  replacements: readonly { readonly span: TextSpan; readonly text: string }[],
): string {
  let out = "";
  let cursor = 0;
  for (const item of replacements) {
    out += content.slice(cursor, item.span.start) + item.text;
    cursor = item.span.end;
  }
  out += content.slice(cursor);
  return out;
}

function ambiguousResult(occurrences: number, stage: FuzzyMatchStage): FuzzyEditResult {
  return {
    ok: false,
    reason: "ambiguous",
    occurrences,
    stage,
    message: `that text appears ${occurrences} times (${stage} match). Include more surrounding lines to make it unique, or pass replace_all=true to change all ${occurrences}.`,
  };
}

/**
 * Splits `content` into line records with exact character offsets and per-line EOL.
 */
function splitFileLines(content: string): FileLine[] {
  const lines: FileLine[] = [];
  let i = 0;
  while (i < content.length) {
    const start = i;
    while (i < content.length && content[i] !== "\n" && content[i] !== "\r") {
      i++;
    }
    const endWithoutEol = i;
    let eol = "";
    if (content[i] === "\r" && content[i + 1] === "\n") {
      eol = "\r\n";
      i += 2;
    } else if (content[i] === "\n") {
      eol = "\n";
      i += 1;
    } else if (content[i] === "\r") {
      eol = "\r";
      i += 1;
    }
    lines.push({
      text: content.slice(start, endWithoutEol),
      eol,
      start,
      endWithoutEol,
      endWithEol: i,
    });
  }
  return lines;
}

function splitPatternLines(normalized: string): { readonly lines: string[]; readonly trailingNewline: boolean } {
  const trailingNewline = normalized.endsWith("\n");
  const body = trailingNewline ? normalized.slice(0, -1) : normalized;
  return { lines: body.split("\n"), trailingNewline };
}

/** Stage 2: CRLF-normalized match, mapping spans back to exact original offsets. */
function tryCrlfMatch(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): FuzzyEditResult | null {
  const normOld = oldString.replaceAll("\r\n", "\n");
  if (!content.includes("\r\n") && normOld === oldString) {
    return null;
  }

  // Build normalized string + index map (normIdx -> origIdx).
  const normToOrig: number[] = [];
  const chars: string[] = [];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\r" && content[i + 1] === "\n") {
      normToOrig.push(i);
      chars.push("\n");
      i++;
    } else {
      normToOrig.push(i);
      chars.push(content[i] ?? "");
    }
  }
  normToOrig.push(content.length);
  const normContent = chars.join("");

  const spans: TextSpan[] = [];
  let from = 0;
  while (from <= normContent.length) {
    const idx = normContent.indexOf(normOld, from);
    if (idx === -1) break;
    const origStart = normToOrig[idx]!;
    const origEnd = normToOrig[idx + normOld.length]!;
    spans.push({ start: origStart, end: origEnd });
    from = idx + normOld.length;
  }

  if (spans.length === 0) return null;
  if (spans.length > 1 && !replaceAll) return ambiguousResult(spans.length, "crlf");

  const fileEol = detectFileEol(content);
  const formattedNew = formatWithEol(newString, fileEol);
  const targetSpans = replaceAll ? spans : spans.slice(0, 1);
  const after = applySpans(
    content,
    targetSpans.map((span) => ({ span, text: formattedNew })),
  );
  return { ok: true, content: after, occurrences: targetSpans.length, stage: "crlf" };
}

/** Stage 3: Line-trimmed trailing-whitespace match. */
function tryTrimmedLineMatch(
  content: string,
  fileLines: readonly FileLine[],
  oldString: string,
  newString: string,
  replaceAll: boolean,
): FuzzyEditResult | null {
  const normOld = oldString.replaceAll("\r\n", "\n");
  const { lines: oldLines, trailingNewline } = splitPatternLines(normOld);
  const windowSize = oldLines.length;
  if (windowSize === 0 || windowSize > fileLines.length) return null;

  const trimmedOld = oldLines.map((line) => line.trimEnd());
  const spans: TextSpan[] = [];

  for (let i = 0; i <= fileLines.length - windowSize; i++) {
    let matched = true;
    for (let k = 0; k < windowSize; k++) {
      if (fileLines[i + k]!.text.trimEnd() !== trimmedOld[k]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    const first = fileLines[i]!;
    const last = fileLines[i + windowSize - 1]!;
    if (trailingNewline && last.eol === "") continue;
    spans.push({
      start: first.start,
      end: trailingNewline ? last.endWithEol : last.endWithoutEol,
    });
    i += windowSize - 1;
  }

  if (spans.length === 0) return null;
  if (spans.length > 1 && !replaceAll) return ambiguousResult(spans.length, "trimmed");

  const fileEol = detectFileEol(content);
  const formattedNew = formatWithEol(newString, fileEol);
  const targetSpans = replaceAll ? spans : spans.slice(0, 1);
  const after = applySpans(
    content,
    targetSpans.map((span) => ({ span, text: formattedNew })),
  );
  return { ok: true, content: after, occurrences: targetSpans.length, stage: "trimmed" };
}

function leadingWhitespace(line: string): string {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) {
    i++;
  }
  return line.slice(0, i);
}

function computeLineIndentDelta(fileWs: string, oldWs: string): IndentDelta | null {
  if (fileWs.length >= oldWs.length) {
    if (!fileWs.endsWith(oldWs)) return null;
    return { direction: "+", prefix: fileWs.slice(0, fileWs.length - oldWs.length) };
  }
  if (!oldWs.endsWith(fileWs)) return null;
  return { direction: "-", prefix: oldWs.slice(0, oldWs.length - fileWs.length) };
}

function applyIndentDelta(newString: string, delta: IndentDelta, fileEol: "\r\n" | "\n"): string {
  const normNew = newString.replaceAll("\r\n", "\n");
  if (normNew === "") return "";
  const { lines, trailingNewline } = splitPatternLines(normNew);
  const shifted = lines.map((line) => {
    if (line.trim() === "") return "";
    if (delta.direction === "+") {
      return `${delta.prefix}${line}`;
    }
    if (line.startsWith(delta.prefix)) {
      return line.slice(delta.prefix.length);
    }
    const ws = leadingWhitespace(line);
    const stripLen = Math.min(ws.length, delta.prefix.length);
    return line.slice(stripLen);
  });
  const joined = shifted.join(fileEol);
  return trailingNewline ? `${joined}${fileEol}` : joined;
}

/** Stage 4: Uniform-indentation-shifted block match. */
function tryUniformIndentMatch(
  content: string,
  fileLines: readonly FileLine[],
  oldString: string,
  newString: string,
  replaceAll: boolean,
): FuzzyEditResult | null {
  const normOld = oldString.replaceAll("\r\n", "\n");
  const { lines: oldLines, trailingNewline } = splitPatternLines(normOld);
  const windowSize = oldLines.length;
  if (windowSize === 0 || windowSize > fileLines.length) return null;

  // Require at least one non-empty line in `oldString` to anchor an indent delta.
  const hasNonEmptyOld = oldLines.some((line) => line.trim() !== "");
  if (!hasNonEmptyOld) return null;

  const oldInfo = oldLines.map((line) => {
    const ws = leadingWhitespace(line);
    return {
      isBlank: line.trim() === "",
      ws,
      core: line.slice(ws.length).trimEnd(),
    };
  });

  const matches: Array<{ readonly span: TextSpan; readonly delta: IndentDelta }> = [];

  for (let i = 0; i <= fileLines.length - windowSize; i++) {
    let matched = true;
    let uniformDelta: IndentDelta | null = null;

    for (let k = 0; k < windowSize; k++) {
      const fileLineText = fileLines[i + k]!.text;
      const expected = oldInfo[k]!;
      if (expected.isBlank) {
        if (fileLineText.trim() !== "") {
          matched = false;
          break;
        }
        continue;
      }

      const fileWs = leadingWhitespace(fileLineText);
      const fileCore = fileLineText.slice(fileWs.length).trimEnd();
      if (fileCore !== expected.core) {
        matched = false;
        break;
      }

      const lineDelta = computeLineIndentDelta(fileWs, expected.ws);
      if (lineDelta === null) {
        matched = false;
        break;
      }

      if (uniformDelta === null) {
        uniformDelta = lineDelta;
      } else if (uniformDelta.direction !== lineDelta.direction || uniformDelta.prefix !== lineDelta.prefix) {
        matched = false;
        break;
      }
    }

    if (!matched || uniformDelta === null) continue;
    const first = fileLines[i]!;
    const last = fileLines[i + windowSize - 1]!;
    if (trailingNewline && last.eol === "") continue;
    matches.push({
      span: {
        start: first.start,
        end: trailingNewline ? last.endWithEol : last.endWithoutEol,
      },
      delta: uniformDelta,
    });
    i += windowSize - 1;
  }

  if (matches.length === 0) return null;
  if (matches.length > 1 && !replaceAll) return ambiguousResult(matches.length, "indent");

  const fileEol = detectFileEol(content);
  const targetMatches = replaceAll ? matches : matches.slice(0, 1);
  const after = applySpans(
    content,
    targetMatches.map((m) => ({
      span: m.span,
      text: applyIndentDelta(newString, m.delta, fileEol),
    })),
  );
  return { ok: true, content: after, occurrences: targetMatches.length, stage: "indent" };
}

/**
 * Applies a 4-stage cascading fuzzy edit to `content`.
 */
export function applyFuzzyEdit(
  content: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): FuzzyEditResult {
  if (oldString === "") {
    return {
      ok: false,
      reason: "not_found",
      occurrences: 0,
      message: '"old_string" must not be empty',
    };
  }

  // Stage 1: Exact literal match (fast path).
  const exactOccurrences = content.split(oldString).length - 1;
  if (exactOccurrences > 0) {
    if (exactOccurrences > 1 && !replaceAll) {
      return ambiguousResult(exactOccurrences, "exact");
    }
    const after = replaceExact(content, oldString, newString, replaceAll);
    return {
      ok: true,
      content: after,
      occurrences: replaceAll ? exactOccurrences : 1,
      stage: "exact",
    };
  }

  // Stage 2: CRLF-normalized match.
  const crlfResult = tryCrlfMatch(content, oldString, newString, replaceAll);
  if (crlfResult !== null) return crlfResult;

  // Stage 3 & 4 share parsed file lines.
  const fileLines = splitFileLines(content);

  // Stage 3: Line-trimmed trailing-whitespace match.
  const trimmedResult = tryTrimmedLineMatch(content, fileLines, oldString, newString, replaceAll);
  if (trimmedResult !== null) return trimmedResult;

  // Stage 4: Uniform-indentation-shifted block match.
  const indentResult = tryUniformIndentMatch(content, fileLines, oldString, newString, replaceAll);
  if (indentResult !== null) return indentResult;

  return {
    ok: false,
    reason: "not_found",
    occurrences: 0,
    message:
      "that text does not appear in the file (tried exact, CRLF-normalized, trailing-whitespace-trimmed, and uniform-indent-shifted matching).",
  };
}
