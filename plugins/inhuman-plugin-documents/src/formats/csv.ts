import { Readable } from "node:stream";

import chardet from "chardet";
import { parse as createCsvParser } from "csv-parse";

import { CsvFormatError, FileFormatError } from "./errors.js";

export const CSV_HEADER_SCAN_ROWS = 30;
export const CSV_UNIQUE_CAP = 50_000;
export const CSV_CANDIDATE_CAP = 200;
export const CSV_SAMPLE_CHARS = 80;

const DELIMITER_CANDIDATES = [";", ",", "\t"] as const;
const ABOVE_LIMIT = 20;

export type CsvDelimiter = (typeof DELIMITER_CANDIDATES)[number] | string;

export type CsvRow = {
  readonly line: number;
  readonly cells: readonly string[];
};

export type CsvEncodingDetection = {
  readonly encoding: string;
  readonly bomLength: number;
};

export type CsvParseOptions = {
  readonly encoding?: string;
  readonly delimiter?: string;
  readonly skipEmptyLines?: boolean;
  readonly trimCells?: boolean;
  readonly maxRows?: number;
  readonly sniffBytes?: number;
  readonly onDetected?: (info: { readonly encoding: string; readonly delimiter: string }) => void;
};

export type CsvParsedResult = {
  readonly encoding: string;
  readonly delimiter: string;
  readonly rows: readonly CsvRow[];
};

export type CsvSerializeOptions = {
  readonly delimiter?: string;
  readonly eol?: "\n" | "\r\n";
  readonly includeBom?: boolean;
  readonly escapeFormulas?: boolean;
};

export type HeaderDetectionResult = {
  /** 1-based line number of the detected header record. */
  readonly line: number;
  readonly columns: readonly string[];
  readonly above: readonly string[];
  readonly guessed: boolean;
  /** Index of the header row inside the inspected slice (`-1` when caller provided rows beyond stream lead). */
  readonly rowIndex: number;
};

export type DetectHeaderOptions = {
  readonly headerRow?: number;
  readonly fieldNames?: readonly string[];
  readonly scanRows?: number;
};

type ChunkInput = AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string> | Uint8Array | string;

function normalizeDetectedEncoding(rawName: string): string {
  const lower = rawName.trim().toLowerCase();
  if (lower === "ascii" || lower === "utf8" || lower === "utf-8") return "utf-8";
  if (lower === "cp1251" || lower === "windows-1251") return "windows-1251";
  if (lower === "cp1252" || lower === "windows-1252") return "windows-1252";
  if (lower === "utf-16le" || lower === "utf16le") return "utf-16le";
  if (lower === "utf-16be" || lower === "utf16be") return "utf-16be";
  return lower;
}

function looksLikeCyrillicCp1251(sample: Uint8Array): boolean {
  let highCount = 0;
  let cyrillicRangeCount = 0;
  let adjacentCyrillicPairs = 0;
  let prevHigh = false;
  for (const byte of sample) {
    if (byte >= 0x80) {
      highCount += 1;
      // Windows-1251 А-я live in 0xC0..0xFF, Ё=0xA8, ё=0xB8.
      if (byte >= 0xc0 || byte === 0xa8 || byte === 0xb8) {
        cyrillicRangeCount += 1;
        if (prevHigh) adjacentCyrillicPairs += 1;
        prevHigh = true;
      } else {
        prevHigh = false;
      }
    } else {
      prevHigh = false;
    }
  }
  return highCount >= 4 && cyrillicRangeCount >= highCount * 0.85 && adjacentCyrillicPairs >= 2;
}

function tryStrictUtf8(sample: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Auto-detects text encoding (`utf-8`, `windows-1251`, `utf-16le`, `utf-16be`, etc.) and BOM size from raw CSV bytes.
 * Rejects binary streams containing unexpected null bytes with `CSV_BINARY`.
 */
export function detectCsvEncoding(bytes: Uint8Array): CsvEncodingDetection {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { encoding: "utf-8", bomLength: 3 };
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { encoding: "utf-16le", bomLength: 2 };
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { encoding: "utf-16be", bomLength: 2 };
  }

  const sample = bytes.byteLength > 65_536 ? bytes.subarray(0, 65_536) : bytes;
  const matches = chardet.analyse(sample);
  const topMatch = matches[0]?.name ? normalizeDetectedEncoding(matches[0].name) : undefined;
  const hasNullByte = sample.includes(0x00);

  if (hasNullByte) {
    CsvFormatError.invariant(
      topMatch === "utf-16le" || topMatch === "utf-16be",
      "CSV_BINARY",
      "Файл содержит бинарные данные и не является текстовым CSV.",
    );
    return { encoding: topMatch, bomLength: 0 };
  }

  if (tryStrictUtf8(sample)) {
    return { encoding: "utf-8", bomLength: 0 };
  }

  const normalizedCandidates = matches.map((m) => normalizeDetectedEncoding(m.name));
  if (topMatch === "windows-1251" || topMatch === "koi8-r" || topMatch === "iso-8859-5") {
    return { encoding: topMatch, bomLength: 0 };
  }
  if (
    (topMatch === "windows-1252" || topMatch === "iso-8859-1" || topMatch === undefined) &&
    (normalizedCandidates.slice(0, 3).includes("windows-1251") || looksLikeCyrillicCp1251(sample))
  ) {
    return { encoding: "windows-1251", bomLength: 0 };
  }
  if (topMatch !== undefined) {
    try {
      new TextDecoder(topMatch);
      return { encoding: topMatch, bomLength: 0 };
    } catch {
      // Fall through to windows-1251 / windows-1252 fallback below.
    }
  }
  return { encoding: looksLikeCyrillicCp1251(sample) ? "windows-1251" : "windows-1252", bomLength: 0 };
}

/** Decodes raw CSV bytes using auto-detected or explicit charset and strips BOM / verifies non-binary text. */
export function decodeCsvBytes(bytes: Uint8Array, explicitEncoding?: string): { readonly text: string; readonly encoding: string } {
  const detected =
    explicitEncoding === undefined
      ? detectCsvEncoding(bytes)
      : { encoding: normalizeDetectedEncoding(explicitEncoding), bomLength: 0 };

  const sliced = detected.bomLength > 0 ? bytes.subarray(detected.bomLength) : bytes;
  let decoded: string;
  try {
    decoded = new TextDecoder(detected.encoding, { fatal: detected.encoding === "utf-8" }).decode(sliced);
  } catch (error) {
    throw new CsvFormatError("CSV_BINARY", `Не удалось декодировать CSV в кодировке "${detected.encoding}".`, { cause: error });
  }
  const clean = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  CsvFormatError.invariant(!clean.includes("\u0000"), "CSV_BINARY", "Файл содержит нулевые байты и не является текстовым CSV.");
  return { text: clean, encoding: detected.encoding };
}

/**
 * Auto-detects the field delimiter (`;`, `,`, `\t`) by scanning unquoted separator counts across leading lines.
 */
export function detectCsvDelimiter(text: string, candidates: readonly string[] = DELIMITER_CANDIDATES): string {
  const lineScores = new Map<string, number[]>(candidates.map((delim) => [delim, []]));
  let quoted = false;
  let currentCounts = new Map<string, number>(candidates.map((delim) => [delim, 0]));
  let nonEmptySeen = 0;

  const commitLine = () => {
    const hasAnyChars = [...currentCounts.values()].some((count) => count > 0);
    if (hasAnyChars || nonEmptySeen > 0) {
      for (const delim of candidates) {
        lineScores.get(delim)!.push(currentCounts.get(delim) ?? 0);
      }
      nonEmptySeen += 1;
    }
    currentCounts = new Map<string, number>(candidates.map((delim) => [delim, 0]));
  };

  for (let i = 0; i < text.length && nonEmptySeen < 5; i += 1) {
    const ch = text[i]!;
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') {
        i += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (!quoted && (ch === "\n" || ch === "\r")) {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      commitLine();
      continue;
    }
    if (!quoted && currentCounts.has(ch)) {
      currentCounts.set(ch, (currentCounts.get(ch) ?? 0) + 1);
    }
  }
  if (nonEmptySeen < 5) commitLine();

  let bestDelimiter = ",";
  let bestScore = -1;
  for (const delim of candidates) {
    const counts = lineScores.get(delim) ?? [];
    const positiveLines = counts.filter((c) => c > 0);
    if (positiveLines.length === 0) continue;
    const totalHits = positiveLines.reduce((sum, count) => sum + count, 0);
    // Favor delimiters that split multiple leading lines consistently over incidental characters in a title line.
    const score = positiveLines.length * 1000 + totalHits;
    if (score > bestScore) {
      bestScore = score;
      bestDelimiter = delim;
    }
  }
  return bestDelimiter;
}

async function* normalizeToByteOrStringChunks(input: ChunkInput): AsyncGenerator<Uint8Array | string, void, undefined> {
  if (typeof input === "string" || input instanceof Uint8Array) {
    if (input.length > 0) yield input;
    return;
  }
  for await (const chunk of input) {
    if (chunk.length > 0) yield chunk;
  }
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, item) => sum + item.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function isBlankCsvCells(cells: readonly string[]): boolean {
  return cells.length === 0 || (cells.length === 1 && (cells[0] ?? "").trim() === "");
}

/**
 * Streams parsed CSV rows powered by `csv-parse` with chunked encoding auto-detection (`chardet`) and delimiter inference.
 */
export async function* streamCsvRows(input: ChunkInput, options?: CsvParseOptions): AsyncGenerator<CsvRow, void, undefined> {
  const sniffLimit = options?.sniffBytes ?? 32_768;
  const skipEmpty = options?.skipEmptyLines ?? true;
  const iterator = normalizeToByteOrStringChunks(input)[Symbol.asyncIterator]();

  const byteLead: Uint8Array[] = [];
  const textLead: string[] = [];
  let leadMode: "bytes" | "text" | undefined;
  let collected = 0;
  let exhausted = false;

  while (collected < sniffLimit) {
    const next = await iterator.next();
    if (next.done) {
      exhausted = true;
      break;
    }
    const chunk = next.value;
    if (typeof chunk === "string") {
      if (leadMode === "bytes") {
        byteLead.push(Buffer.from(chunk, "utf8"));
        collected += Buffer.byteLength(chunk, "utf8");
      } else {
        leadMode = "text";
        textLead.push(chunk);
        collected += chunk.length;
      }
    } else {
      if (leadMode === "text") {
        // Mixed text then bytes: flush buffered text as UTF-8 bytes so decoding stays uniform.
        byteLead.push(Buffer.from(textLead.splice(0).join(""), "utf8"));
        collected = byteLead.reduce((sum, item) => sum + item.byteLength, 0);
      }
      leadMode = "bytes";
      byteLead.push(chunk);
      collected += chunk.byteLength;
    }
  }

  let detectedEncoding = options?.encoding ? normalizeDetectedEncoding(options.encoding) : "utf-8";
  let initialText = "";
  let decoder: InstanceType<typeof TextDecoder> | undefined;

  if (leadMode === "bytes") {
    const rawLead = concatUint8Arrays(byteLead);
    const encInfo = options?.encoding
      ? { encoding: detectedEncoding, bomLength: rawLead[0] === 0xef && rawLead[1] === 0xbb && rawLead[2] === 0xbf ? 3 : 0 }
      : detectCsvEncoding(rawLead);
    detectedEncoding = encInfo.encoding;
    const afterBom = encInfo.bomLength > 0 ? rawLead.subarray(encInfo.bomLength) : rawLead;
    try {
      decoder = new TextDecoder(detectedEncoding, { fatal: detectedEncoding === "utf-8" });
      initialText = decoder.decode(afterBom, { stream: !exhausted });
    } catch (error) {
      throw new CsvFormatError("CSV_BINARY", `Не удалось декодировать CSV в кодировке "${detectedEncoding}".`, { cause: error });
    }
  } else {
    initialText = textLead.join("");
  }

  if (initialText.charCodeAt(0) === 0xfeff) initialText = initialText.slice(1);
  CsvFormatError.invariant(!initialText.includes("\u0000"), "CSV_BINARY", "Файл содержит нулевые байты и не является текстовым CSV.");

  const delimiter = options?.delimiter ?? detectCsvDelimiter(initialText);
  options?.onDetected?.({ encoding: detectedEncoding, delimiter });

  if (initialText.length === 0 && exhausted) return;

  async function* decodedChunks(): AsyncGenerator<string, void, undefined> {
    if (initialText.length > 0) yield initialText;
    if (!exhausted) {
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        const chunk = next.value;
        let textChunk: string;
        if (typeof chunk === "string") {
          textChunk = chunk;
        } else {
          if (!decoder) decoder = new TextDecoder(detectedEncoding, { fatal: detectedEncoding === "utf-8" });
          try {
            textChunk = decoder.decode(chunk, { stream: true });
          } catch (error) {
            throw new CsvFormatError("CSV_BINARY", `Некорректная байтовая последовательность для "${detectedEncoding}".`, { cause: error });
          }
        }
        CsvFormatError.invariant(!textChunk.includes("\u0000"), "CSV_BINARY", "Файл содержит нулевые байты и не является текстовым CSV.");
        if (textChunk.length > 0) yield textChunk;
      }
    }
    if (decoder) {
      const tail = decoder.decode();
      if (tail.length > 0) yield tail;
    }
  }

  const parser = createCsvParser({
    delimiter,
    relax_column_count: true,
    skip_empty_lines: false,
    trim: options?.trimCells ?? false,
    quote: '"',
    escape: '"',
    bom: true,
  });

  const sourceStream = Readable.from(decodedChunks(), { encoding: "utf8" });
  sourceStream.on("error", (err) => {
    parser.destroy(err);
  });
  sourceStream.pipe(parser);

  let recordLine = 0;
  try {
    for await (const rawRecord of parser) {
      recordLine += 1;
      const cells = Array.isArray(rawRecord) ? rawRecord.map(String) : [];
      if (skipEmpty && isBlankCsvCells(cells)) continue;
      CsvFormatError.invariant(
        options?.maxRows === undefined || recordLine <= options.maxRows,
        "CSV_ROW_LIMIT",
        () => `Превышен предел числа строк CSV (${options?.maxRows}).`,
        options?.maxRows === undefined ? undefined : { details: { maxRows: options.maxRows } },
      );
      yield { line: recordLine, cells };
    }
  } catch (error) {
    if (error instanceof FileFormatError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new CsvFormatError("CSV_PARSE_ERROR", `Ошибка разбора CSV: ${message}`, { cause: error });
  } finally {
    sourceStream.destroy();
    parser.destroy();
  }
}

/** Parses raw CSV bytes into detected encoding, delimiter, and normalized rows. */
export async function parseCsvBytes(bytes: Uint8Array, options?: CsvParseOptions): Promise<CsvParsedResult> {
  let detected = { encoding: options?.encoding ?? "utf-8", delimiter: options?.delimiter ?? "," };
  const rows: CsvRow[] = [];
  for await (const row of streamCsvRows(bytes, {
    ...options,
    onDetected: (info) => {
      detected = info;
      options?.onDetected?.(info);
    },
  })) {
    rows.push(row);
  }
  return { encoding: detected.encoding, delimiter: detected.delimiter, rows };
}

/** Parses a decoded CSV string with optional delimiter override. */
export async function parseCsvText(text: string, options?: Omit<CsvParseOptions, "encoding">): Promise<CsvParsedResult> {
  let detected = { encoding: "utf-8", delimiter: options?.delimiter ?? "," };
  const rows: CsvRow[] = [];
  for await (const row of streamCsvRows(text, {
    ...options,
    onDetected: (info) => {
      detected = info;
      options?.onDetected?.(info);
    },
  })) {
    rows.push(row);
  }
  return { encoding: detected.encoding, delimiter: detected.delimiter, rows };
}

function serializeCsvCell(
  value: string | number | boolean | null | undefined,
  delimiter: string,
  escapeFormulas: boolean,
): string {
  if (value === null || value === undefined) return "";
  let text = typeof value === "boolean" ? (value ? "true" : "false") : String(value);
  if (escapeFormulas && /^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  const mustQuote = text.includes(delimiter) || text.includes('"') || text.includes("\n") || text.includes("\r");
  return mustQuote ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Serializes optional headers and rows into an RFC 4180 CSV string. */
export function serializeCsv(
  rows: readonly (readonly (string | number | boolean | null | undefined)[])[],
  options?: CsvSerializeOptions & { readonly headers?: readonly string[] },
): string {
  const delimiter = options?.delimiter ?? ",";
  const eol = options?.eol ?? "\n";
  const escapeFormulas = options?.escapeFormulas ?? false;
  const allRows = options?.headers ? [options.headers, ...rows] : rows;
  const body = allRows
    .map((row) => row.map((cell) => serializeCsvCell(cell, delimiter, escapeFormulas)).join(delimiter))
    .join(eol);
  return options?.includeBom ? `\ufeff${body}` : body;
}

/** Normalizes a column name for fuzzy matching: lowercase, ё -> е, punctuation/whitespace collapsed. */
export function looseHeaderName(value: string): string {
  return value
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const filledCellCount = (row: CsvRow): number => row.cells.filter((cell) => cell.trim() !== "").length;
const numericHeaderPattern = /^[-+\d\s.,%:/]+$/u;

function columnsOfHeaderRow(row: CsvRow): string[] {
  const cells = row.cells.map((cell) => cell.trim());
  const named = cells.filter((cell) => cell !== "");
  const repeated = named.find((cell, index) => named.indexOf(cell) !== index);
  CsvFormatError.invariant(
    repeated === undefined,
    "CSV_HEADER_ERROR",
    () => `Колонка «${repeated}» повторяется в заголовке.`,
    { details: { line: row.line, column: repeated } },
  );
  const taken = new Set(named);
  return cells.map((cell, index) => {
    if (cell !== "") return cell;
    let name = `Колонка ${index + 1}`;
    for (let n = 2; taken.has(name); n += 1) name = `Колонка ${index + 1} (${n})`;
    taken.add(name);
    return name;
  });
}

const rowSummaryText = (row: CsvRow): string =>
  row.cells
    .filter((cell) => cell.trim() !== "")
    .map((cell) => cell.trim())
    .join(" · ");

function guessHeaderRowIndex(lead: readonly CsvRow[], fieldNames: readonly string[]): number {
  const names = new Set(fieldNames.map(looseHeaderName).filter((name) => name !== ""));
  if (names.size > 0) {
    let best = -1;
    let bestHits = 0;
    lead.forEach((row, index) => {
      const hits = new Set(row.cells.map(looseHeaderName).filter((cell) => names.has(cell))).size;
      if (hits * 2 >= names.size && hits > bestHits) {
        best = index;
        bestHits = hits;
      }
    });
    if (best >= 0) return best;
  }

  const widest = Math.max(0, ...lead.map(filledCellCount));
  const isDense = (row: CsvRow): boolean => filledCellCount(row) >= widest * 0.6;
  for (let index = 0; index < lead.length; index += 1) {
    const row = lead[index]!;
    if (!isDense(row)) continue;
    const nonEmpty = row.cells.map((cell) => cell.trim()).filter((cell) => cell !== "");
    if (nonEmpty.length === 0) continue;
    if (nonEmpty.some((cell) => numericHeaderPattern.test(cell)) || new Set(nonEmpty).size !== nonEmpty.length) continue;
    const next = lead[index + 1];
    if (next !== undefined && !isDense(next)) continue;
    return index;
  }
  return 0;
}

function toCsvRow(entry: CsvRow | readonly string[], fallbackLine: number): CsvRow {
  return Array.isArray(entry) ? { line: fallbackLine, cells: entry } : (entry as CsvRow);
}

/**
 * Detects the header row (`строка заголовка`) either by explicit 1-based `headerRow` line or heuristic scan
 * over leading non-empty rows, collecting report title/subtitle rows above it in `above`.
 */
export function detectHeaderRowFromRows(
  rows: readonly (CsvRow | readonly string[])[],
  options: DetectHeaderOptions = {},
): HeaderDetectionResult {
  const normalized = rows.map((entry, idx) => toCsvRow(entry, idx + 1));
  const wanted = options.headerRow;
  if (wanted !== undefined) {
    const above: string[] = [];
    for (let index = 0; index < normalized.length; index += 1) {
      const row = normalized[index]!;
      if (row.line > wanted) break;
      if (row.line === wanted) {
        return { line: row.line, columns: columnsOfHeaderRow(row), above, guessed: false, rowIndex: index };
      }
      if (above.length < ABOVE_LIMIT) above.push(rowSummaryText(row));
    }
    throw new CsvFormatError("CSV_HEADER_ERROR", `Строка ${wanted} пуста или отсутствует: не найден заголовок.`);
  }

  const scanCap = options.scanRows ?? CSV_HEADER_SCAN_ROWS;
  const lead = normalized.slice(0, scanCap);
  CsvFormatError.invariant(lead.length > 0, "CSV_HEADER_ERROR", "В файле нет строки заголовка.");
  const at = guessHeaderRowIndex(lead, options.fieldNames ?? []);
  const chosen = lead[at]!;
  return {
    line: chosen.line,
    columns: columnsOfHeaderRow(chosen),
    above: lead.slice(0, at).map(rowSummaryText),
    guessed: true,
    rowIndex: at,
  };
}

/** Streaming/async variant of `detectHeaderRowFromRows` reading only the leading scan window. */
export async function detectHeaderRow(
  rows: AsyncIterable<CsvRow> | Iterable<CsvRow>,
  options: DetectHeaderOptions = {},
): Promise<HeaderDetectionResult> {
  const wanted = options.headerRow;
  if (wanted !== undefined) {
    const above: string[] = [];
    let index = 0;
    for await (const row of rows) {
      if (row.line > wanted) break;
      if (row.line === wanted) {
        return { line: row.line, columns: columnsOfHeaderRow(row), above, guessed: false, rowIndex: index };
      }
      if (above.length < ABOVE_LIMIT) above.push(rowSummaryText(row));
      index += 1;
    }
    throw new CsvFormatError("CSV_HEADER_ERROR", `Строка ${wanted} пуста или отсутствует: не найден заголовок.`);
  }

  const scanCap = options.scanRows ?? CSV_HEADER_SCAN_ROWS;
  const lead: CsvRow[] = [];
  for await (const row of rows) {
    lead.push(row);
    if (lead.length >= scanCap) break;
  }
  return detectHeaderRowFromRows(lead, { ...options, scanRows: scanCap });
}
