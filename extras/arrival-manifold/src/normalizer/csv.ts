// CSV/TSV strict recognizer — response-normalizer §4.1 precision tier.
//
// Design law: strict-or-refuse. A refusal costs nothing (the raw text stays available
// to the caller); a misparse is silent corruption of the model's data. Every guard here
// exists because its absence mangled a real held-out server — a permissive "the parser didn't throw" check is not the bar.
//
// Guards enforced, all must hold or the whole input is refused:
//   1. >= 2 columns, consistent column count across every row (header + data).
//   2. >= 2 DATA rows — header + 1 row is not enough evidence this is tabular at all.
//   3. Header-plausibility (the load-bearing guard, audit F5): every header cell must
//      read as an identifier-like label, never a sentence/address fragment, and header
//      names must be non-empty and unique.
//   4. RFC-4180 quoted fields (including multi-line cells, `"a, b"`, `""` escaping) and
//      BOM are handled by `csv-parse/sync` with `relax_quotes: false`.
//   5. An unclosed quote, invalid quote placement, ragged rows, or any structural
//      violation refuses outright — never a partial parse.
//
// Delimiter: if the caller doesn't pin one, both "," and "\t" are attempted. If BOTH
// parse validly, the input is ambiguous and is refused (a silent pick would be a coin
// flip presented as certainty).

import { parse } from "csv-parse/sync";

import type { ParseOutcome } from "./json.js";

const HEADER_CELL_PATTERN = /^[A-Z_][\w .%\-/()]*$/i;
const MAX_HEADER_CELL_LENGTH = 64;
const MAX_INTERIOR_SPACES = 2;

function isNumeric(cell: string): boolean {
  if (cell.length === 0) return false;
  return Number.isFinite(Number(cell));
}

/**
 * Header-plausibility predicate (§4.1, audit F5) — the load-bearing guard. Every header
 * cell must independently pass, or the whole input is refused.
 */
export function isPlausibleCsvHeaderCell(raw: string): boolean {
  const cell = raw.trim();
  if (cell.length === 0 || cell.length > MAX_HEADER_CELL_LENGTH) return false;
  if (!HEADER_CELL_PATTERN.test(cell)) return false;
  if (/^\d/.test(cell)) return false;
  if (isNumeric(cell)) return false;
  const interiorSpaces = (cell.match(/ /g) ?? []).length;
  if (interiorSpaces > MAX_INTERIOR_SPACES) return false;
  return true;
}

/** Validates that every header cell is plausible, non-empty, and unique. */
export function validateCsvHeader(header: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const cell of header) {
    if (!isPlausibleCsvHeaderCell(cell)) {
      return `header cell ${JSON.stringify(cell)} is not identifier-like`;
    }
    const normalized = cell.trim();
    if (seen.has(normalized)) {
      return `duplicate header name ${JSON.stringify(cell)}`;
    }
    seen.add(normalized);
  }
  return undefined;
}

function setRecordProperty(record: Record<string, string>, key: string, value: string): void {
  if (key === "__proto__") {
    Object.defineProperty(record, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    record[key] = value;
  }
}

type DelimiterAttemptOk = { ok: true; records: Array<Record<string, string>> };
type DelimiterAttemptFail = { ok: false; reason: string };

function tryDelimiter(s: string, delimiter: "," | "\t"): DelimiterAttemptOk | DelimiterAttemptFail {
  let parsedRows: string[][];
  try {
    parsedRows = parse(s, {
      delimiter,
      bom: true,
      relax_quotes: false,
      skip_empty_lines: true,
    });
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "malformed CSV/TSV" };
  }

  // Header + >= 2 data rows is the floor (guard 2).
  if (parsedRows.length < 3) {
    return { ok: false, reason: "fewer than 2 data rows" };
  }

  const header = parsedRows[0];
  if (header === undefined) {
    return { ok: false, reason: "missing header row" };
  }

  const columnCount = header.length;
  if (columnCount < 2) {
    return { ok: false, reason: "fewer than 2 columns" };
  }

  for (const row of parsedRows) {
    if (row.length !== columnCount) {
      return { ok: false, reason: "ragged rows: inconsistent column count" };
    }
  }

  const headerError = validateCsvHeader(header);
  if (headerError !== undefined) {
    return { ok: false, reason: headerError };
  }

  const dataRows = parsedRows.slice(1);
  if (dataRows.length < 2) {
    return { ok: false, reason: "fewer than 2 data rows" };
  }

  const records: Array<Record<string, string>> = dataRows.map((row) => {
    const record: Record<string, string> = {};
    for (const [i, key] of header.entries()) {
      const value = row[i];
      if (value !== undefined) {
        setRecordProperty(record, key, value);
      }
    }
    return record;
  });

  return { ok: true, records };
}

/**
 * Strict CSV/TSV parser (response-normalizer §4.1). Returns a refusal for anything that
 * doesn't clear every guard — never a partial or best-effort parse.
 */
export function parseCsvStrict(s: string, delimiter?: "," | "\t"): ParseOutcome {
  if (delimiter !== undefined) {
    const attempt = tryDelimiter(s, delimiter);
    if (!attempt.ok) {
      return { ok: false, reason: attempt.reason };
    }
    return { ok: true, value: attempt.records, format: delimiter === "\t" ? "tsv" : "csv" };
  }

  const commaAttempt = tryDelimiter(s, ",");
  const tabAttempt = tryDelimiter(s, "\t");

  if (commaAttempt.ok && tabAttempt.ok) {
    return { ok: false, reason: "ambiguous: both comma and tab delimiters produce a valid parse" };
  }
  if (commaAttempt.ok) {
    return { ok: true, value: commaAttempt.records, format: "csv" };
  }
  if (tabAttempt.ok) {
    return { ok: true, value: tabAttempt.records, format: "tsv" };
  }
  return { ok: false, reason: `not valid CSV or TSV: ${commaAttempt.reason}; ${tabAttempt.reason}` };
}
