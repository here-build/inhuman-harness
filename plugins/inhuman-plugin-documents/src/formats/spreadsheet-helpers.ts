import { XlsxFormatError } from "./errors.js";
import type { BinaryInput, XlsxCellScalar, XlsxParsedSheet, XlsxSheetState } from "./xlsx.js";
import { formatCellRefCoords } from "./xlsx-formula.js";

export type MergeRect = {
  readonly r1: number;
  readonly c1: number;
  readonly r2: number;
  readonly c2: number;
};

export const BUILTIN_DATE_FORMAT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47,
  50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

export function toNodeBuffer(input: BinaryInput): Buffer {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

export function decodeXmlBuffer(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  if (
    (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) ||
    (buf.length >= 4 && buf[0] === 0x3c && buf[1] === 0x00 && buf[2] === 0x3f && buf[3] === 0x00)
  ) {
    return new TextDecoder("utf-16le").decode(buf).replace(/^\uFEFF/, "");
  }
  if (
    (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) ||
    (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x3c && buf[2] === 0x00 && buf[3] === 0x3f)
  ) {
    return new TextDecoder("utf-16be").decode(buf).replace(/^\uFEFF/, "");
  }
  const head = buf.subarray(0, 512).toString("latin1");
  const encMatch = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(head);
  const label = encMatch?.[1]?.trim();
  if (label && !/^utf-?8$/i.test(label)) {
    try {
      return new TextDecoder(label).decode(buf).replace(/^\uFEFF/, "");
    } catch {
      // Fall back to UTF-8 if TextDecoder does not recognize the declared encoding label
    }
  }
  return buf.toString("utf8").replace(/^\uFEFF/, "");
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Formats a UTC spreadsheet Date scalar (`YYYY-MM-DD` for pure dates, `YYYY-MM-DD HH:mm[:ss]` when timed). */
export function formatSpreadsheetDateUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const y = date.getUTCFullYear();
  const m = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  const hh = date.getUTCHours();
  const mm = date.getUTCMinutes();
  const ss = date.getUTCSeconds();
  if (hh === 0 && mm === 0 && ss === 0) return `${y}-${m}-${d}`;
  return ss === 0 ? `${y}-${m}-${d} ${pad(hh)}:${pad(mm)}` : `${y}-${m}-${d} ${pad(hh)}:${pad(mm)}:${pad(ss)}`;
}

/** Converts a scalar cell value to plain text. */
export function formatSpreadsheetCellText(value: XlsxCellScalar): string {
  if (value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  return formatSpreadsheetDateUtc(value);
}

/** Checks whether a spreadsheet number format ID or format code represents a date/time. */
export function isDateNumFmt(numFmtId: number, formatCode?: string): boolean {
  if (formatCode !== undefined) {
    const bare = formatCode
      .replace(/"[^"]*"/g, "")
      .replace(/\\./g, "")
      .replace(/\[(?:h+|m+|s+)\]/gi, (match) => match.slice(1, -1))
      .replace(/\[[^\]]*\]/g, "")
      .replace(/General/gi, "")
      .replace(/_./g, "")
      .replace(/\*./g, "");
    const firstSection = bare.split(";")[0] ?? "";
    if (/[hsdy]/i.test(firstSection) || /гг|дд/i.test(firstSection)) return true;
    return /m/i.test(firstSection);
  }
  return BUILTIN_DATE_FORMAT_IDS.has(numFmtId);
}

/** Converts an Excel serial date number (1900 or 1904 epoch) to a UTC Date. */
export function excelSerialToDate(serial: number, date1904: boolean): Date | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return null;
  let whole = Math.floor(serial);
  let seconds = Math.round((serial - whole) * 86_400);
  if (seconds >= 86_400) {
    whole += 1;
    seconds -= 86_400;
  }
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : whole < 61 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
  return new Date(epoch + whole * 86_400_000 + seconds * 1000);
}

/** Decodes an Excel BIFF8/BIFF12 32-bit RK compressed number. */
export function decodeRkNumber(rk: number): number {
  const isInt = (rk & 0x02) !== 0;
  const div100 = (rk & 0x01) !== 0;
  let value: number;
  if (isInt) {
    value = rk >> 2;
  } else {
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    view.setUint32(4, rk & 0xfffffffc, true);
    view.setUint32(0, 0, true);
    value = view.getFloat64(0, true);
  }
  if (div100) value /= 100;
  return Object.is(value, -0) ? 0 : value;
}

/** Builds an HTML `<table>` preview with `colspan`/`rowspan` and cell coordinate attributes. */
export function buildSpreadsheetHtml(
  sheetName: string,
  textRows: readonly (readonly string[])[],
  merges: readonly MergeRect[],
  maxHtmlRows: number,
): string {
  const rowCap = Math.min(textRows.length, maxHtmlRows);
  const masterMap = new Map<string, { readonly colspan: number; readonly rowspan: number }>();
  const coveredSet = new Set<string>();

  for (const m of merges) {
    if (m.r1 > rowCap) continue;
    const clippedR2 = Math.min(m.r2, rowCap);
    const colspan = m.c2 - m.c1 + 1;
    const rowspan = clippedR2 - m.r1 + 1;
    masterMap.set(`${m.r1}:${m.c1}`, { colspan, rowspan });
    for (let r = m.r1; r <= clippedR2; r += 1) {
      for (let c = m.c1; c <= m.c2; c += 1) {
        if (r === m.r1 && c === m.c1) continue;
        coveredSet.add(`${r}:${c}`);
      }
    }
  }

  const parts: string[] = [`<table data-sheet="${escapeHtml(sheetName)}"><tbody>`];
  for (let rIdx = 0; rIdx < rowCap; rIdx += 1) {
    const rNum = rIdx + 1;
    const row = textRows[rIdx] ?? [];
    parts.push(`<tr data-row="${rNum}">`);
    for (let cIdx = 0; cIdx < row.length; cIdx += 1) {
      const cNum = cIdx + 1;
      const coordKey = `${rNum}:${cNum}`;
      if (coveredSet.has(coordKey)) continue;
      const span = masterMap.get(coordKey);
      const attrs = [
        `data-col="${cNum}"`,
        `data-cell="${formatCellRefCoords(rNum, cNum)}"`,
        ...(span && span.colspan > 1 ? [`colspan="${span.colspan}"`] : []),
        ...(span && span.rowspan > 1 ? [`rowspan="${span.rowspan}"`] : []),
      ];
      parts.push(`<td ${attrs.join(" ")}>${escapeHtml(row[cIdx] ?? "")}</td>`);
    }
    parts.push("</tr>");
  }
  parts.push("</tbody></table>");
  return parts.join("");
}

export type BuildSparseSheetOptions = {
  readonly trimTrailingEmptyRows: boolean;
  readonly trimTrailingEmptyCells: boolean;
  readonly maxColumnsPerSheet: number;
  readonly maxRowsPerSheet?: number;
  readonly maxHtmlRows: number;
};

/**
 * Materializes a sparse `1-based row -> (1-based col -> scalar)` grid into a dense `XlsxParsedSheet`,
 * forward-filling merged regions, trimming trailing empty cells/rows, and rendering HTML.
 */
export function buildParsedSheetFromSparseRows(
  name: string,
  state: XlsxSheetState,
  sparseRows: Map<number, Map<number, XlsxCellScalar>>,
  merges: readonly MergeRect[],
  options: BuildSparseSheetOptions,
): XlsxParsedSheet {
  let maxRow = 0;
  for (const rowNum of sparseRows.keys()) {
    if (rowNum > maxRow) maxRow = rowNum;
  }

  for (const m of merges) {
    const masterVal = sparseRows.get(m.r1)?.get(m.c1) ?? null;
    if (masterVal === null || masterVal === "") continue;
    const maxR = Math.min(m.r2, options.maxRowsPerSheet ?? m.r2);
    if (maxR > maxRow) maxRow = maxR;
    for (let r = m.r1; r <= maxR; r += 1) {
      let targetMap = sparseRows.get(r);
      if (!targetMap) {
        targetMap = new Map<number, XlsxCellScalar>();
        sparseRows.set(r, targetMap);
      }
      for (let c = m.c1; c <= m.c2; c += 1) {
        if (c > options.maxColumnsPerSheet) continue;
        if (!targetMap.has(c)) {
          targetMap.set(c, masterVal);
        }
      }
    }
  }

  XlsxFormatError.invariant(
    options.maxRowsPerSheet === undefined || maxRow <= options.maxRowsPerSheet,
    "INVALID_XLSX",
    () => `Лист "${name}" содержит больше ${options.maxRowsPerSheet} строк.`,
    options.maxRowsPerSheet === undefined
      ? undefined
      : { details: { sheet: name, rowCount: maxRow, maxRowsPerSheet: options.maxRowsPerSheet } },
  );

  const parsedRows: XlsxCellScalar[][] = [];
  const textRows: string[][] = [];

  for (let rowIndex = 1; rowIndex <= maxRow; rowIndex += 1) {
    const cellsByCol = sparseRows.get(rowIndex);
    if (!cellsByCol || cellsByCol.size === 0) {
      parsedRows.push([]);
      textRows.push([]);
      continue;
    }

    let maxCol = 0;
    for (const col of cellsByCol.keys()) {
      if (col > maxCol) maxCol = col;
    }

    XlsxFormatError.invariant(
      maxCol <= options.maxColumnsPerSheet,
      "INVALID_XLSX",
      () => `Лист "${name}" превышает предел колонок (${options.maxColumnsPerSheet}).`,
      { details: { sheet: name, colNumber: maxCol, maxColumnsPerSheet: options.maxColumnsPerSheet } },
    );

    const rowValues: XlsxCellScalar[] = [];
    const rowTexts: string[] = [];
    for (let col = 1; col <= maxCol; col += 1) {
      const value = cellsByCol.get(col) ?? null;
      rowValues.push(value);
      rowTexts.push(formatSpreadsheetCellText(value));
    }

    if (options.trimTrailingEmptyCells) {
      while (rowTexts.length > 0 && rowTexts[rowTexts.length - 1] === "") {
        rowTexts.pop();
        rowValues.pop();
      }
    }

    parsedRows.push(rowValues);
    textRows.push(rowTexts);
  }

  if (options.trimTrailingEmptyRows) {
    while (textRows.length > 0 && textRows[textRows.length - 1]!.every((cell) => cell === "")) {
      textRows.pop();
      parsedRows.pop();
    }
  }

  const colCount = parsedRows.reduce((max, row) => Math.max(max, row.length), 0);
  const html = buildSpreadsheetHtml(name, textRows, merges, options.maxHtmlRows);

  return {
    name,
    state,
    hidden: state !== "visible",
    rowCount: parsedRows.length,
    colCount,
    rows: parsedRows,
    textRows,
    html,
  };
}
