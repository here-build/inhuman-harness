import type { DocumentDigest, DocumentDigestSheet } from "../types.js";
import ExcelJS from "exceljs";
import yauzl from "yauzl";

import { XlsxFormatError, ZipFormatError } from "./errors.js";
import {
  FormulaErrorValue,
  evaluateExcelFormula,
  formatCellRefCoords,
  parseCellRefCoords,
  type FormulaEvalValue,
  type FormulaWorkbookContext,
} from "./xlsx-formula.js";

export const XLSX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const EXCEL_MAX_CELL_CHARS = 32_767;
export const EXCEL_MAX_SHEET_NAME_CHARS = 31;

export const DEFAULT_MAX_ZIP_ENTRIES = 10_000;
export const DEFAULT_MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_COMPRESSION_RATIO = 100;
export const DEFAULT_MIN_RATIO_CHECK_BYTES = 16 * 1024;

export type BinaryInput = Uint8Array | ArrayBuffer;

export type ZipPreflightOptions = {
  readonly maxEntries?: number;
  readonly maxEntryBytes?: number;
  readonly maxUncompressedBytes?: number;
  readonly maxCompressionRatio?: number;
  readonly minRatioCheckBytes?: number;
};

export type ZipPreflightSummary = {
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly entryCount: number;
  readonly maxObservedRatio: number;
};

export type XlsxSheetState = "visible" | "hidden" | "veryHidden";
export type XlsxCellScalar = string | number | boolean | Date | null;

export type XlsxParsedSheet = {
  readonly name: string;
  readonly state: XlsxSheetState;
  readonly hidden: boolean;
  readonly rowCount: number;
  readonly colCount: number;
  readonly rows: readonly (readonly XlsxCellScalar[])[];
  readonly textRows: readonly (readonly string[])[];
  readonly html: string;
};

export type XlsxParsedWorkbook = {
  readonly date1904: boolean;
  readonly sheets: readonly XlsxParsedSheet[];
  readonly zip: ZipPreflightSummary;
};

export type XlsxReadOptions = {
  readonly preflight?: ZipPreflightOptions;
  readonly includeHidden?: boolean;
  readonly trimTrailingEmptyRows?: boolean;
  readonly trimTrailingEmptyCells?: boolean;
  readonly maxRowsPerSheet?: number;
  readonly maxColumnsPerSheet?: number;
  readonly maxHtmlRows?: number;
  readonly evaluateFormulas?: boolean;
};

export type XlsxWriteCellInput =
  | string
  | number
  | boolean
  | Date
  | null
  | undefined
  | {
      readonly value: string | number | boolean | Date | null | undefined;
      readonly numFmt?: string;
      readonly bold?: boolean;
    };

export type XlsxWriteColumnSpec = {
  readonly header?: string;
  readonly width?: number;
  readonly numFmt?: string;
};

export type XlsxWriteSheetInput = {
  readonly name: string;
  readonly state?: XlsxSheetState;
  readonly headers?: readonly string[];
  readonly columns?: readonly XlsxWriteColumnSpec[];
  readonly rows: readonly (readonly XlsxWriteCellInput[])[];
  readonly freezeHeader?: boolean;
  readonly styleHeader?: boolean;
};

export type XlsxBuildWorkbookOptions = {
  readonly sheets: readonly XlsxWriteSheetInput[];
  readonly creator?: string;
  readonly title?: string;
  readonly subject?: string;
  readonly created?: Date;
  readonly modified?: Date;
  readonly date1904?: boolean;
  readonly escapeFormulas?: boolean;
};

function toNodeBuffer(input: BinaryInput): Buffer {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

function toArrayBuffer(bytes: Buffer): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function hasUnsafeZipPath(fileName: string): boolean {
  if (fileName.includes("\0")) return true;
  if (fileName.startsWith("/") || fileName.startsWith("\\")) return true;
  if (/^[A-Za-z]:/.test(fileName)) return true;
  return fileName.split(/[\\/]/).some((segment) => segment === "..");
}

function resolvePreflightBounds(options?: ZipPreflightOptions) {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxEntryBytes = options?.maxEntryBytes ?? DEFAULT_MAX_ZIP_ENTRY_BYTES;
  const maxUncompressedBytes = options?.maxUncompressedBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;
  const maxCompressionRatio = options?.maxCompressionRatio ?? DEFAULT_MAX_ZIP_COMPRESSION_RATIO;
  const minRatioCheckBytes = options?.minRatioCheckBytes ?? DEFAULT_MIN_RATIO_CHECK_BYTES;
  return { maxEntries, maxEntryBytes, maxUncompressedBytes, maxCompressionRatio, minRatioCheckBytes };
}

/**
 * Inspects and stream-validates a ZIP buffer with `yauzl` before handing bytes to `exceljs`.
 * Tracks both header metadata and actual inflated byte counts to stop zip bombs mid-stream.
 */
export async function validateZipBuffer(input: BinaryInput, options?: ZipPreflightOptions): Promise<ZipPreflightSummary> {
  const buffer = toNodeBuffer(input);
  ZipFormatError.invariant(buffer.byteLength >= 22, "INVALID_ZIP", "Архив ZIP пуст или повреждён.");
  const bounds = resolvePreflightBounds(options);

  return new Promise<ZipPreflightSummary>((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(new ZipFormatError("INVALID_ZIP", "Файл не является корректным ZIP-архивом.", { cause: openErr }));
        return;
      }

      let settled = false;
      let entryCount = 0;
      let totalUncompressed = 0;
      let maxObservedRatio = 0;

      const fail = (error: ZipFormatError) => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // Ignore close errors after failure.
        }
        reject(error);
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // Ignore close errors on completion.
        }
        resolve({
          compressedBytes: buffer.byteLength,
          uncompressedBytes: totalUncompressed,
          entryCount,
          maxObservedRatio,
        });
      };

      if (zipfile.entryCount > bounds.maxEntries) {
        fail(
          new ZipFormatError("ZIP_ENTRY_LIMIT", `Архив содержит слишком много записей (${zipfile.entryCount} > ${bounds.maxEntries}).`, {
            details: { entryCount: zipfile.entryCount, maxEntries: bounds.maxEntries },
          }),
        );
        return;
      }

      zipfile.on("error", (err) => {
        const unsafePath = /(?:invalid relative path|absolute path|cannot contain|\\0)/i.test(err.message);
        fail(
          new ZipFormatError(
            unsafePath ? "ZIP_UNSAFE_PATH" : "INVALID_ZIP",
            unsafePath ? `Небезопасный путь внутри ZIP-архива: ${err.message}` : `Ошибка чтения ZIP-архива: ${err.message}`,
            { cause: err },
          ),
        );
      });

      zipfile.on("end", () => {
        const archiveRatio = totalUncompressed / Math.max(buffer.byteLength, 1);
        maxObservedRatio = Math.max(maxObservedRatio, archiveRatio);
        if (totalUncompressed >= bounds.minRatioCheckBytes && archiveRatio > bounds.maxCompressionRatio) {
          fail(
            new ZipFormatError("ZIP_BOMB", `Превышен допустимый коэффициент сжатия архива (${archiveRatio.toFixed(1)}x > ${bounds.maxCompressionRatio}x).`, {
              details: { archiveRatio, maxCompressionRatio: bounds.maxCompressionRatio },
            }),
          );
          return;
        }
        finish();
      });

      zipfile.on("entry", (entry) => {
        if (settled) return;
        entryCount += 1;
        if (entryCount > bounds.maxEntries) {
          fail(
            new ZipFormatError("ZIP_ENTRY_LIMIT", `Превышено максимальное число записей архива (${bounds.maxEntries}).`, {
              details: { entryCount, maxEntries: bounds.maxEntries },
            }),
          );
          return;
        }
        if ((entry.generalPurposeBitFlag & 0x1) !== 0) {
          fail(new ZipFormatError("ZIP_ENCRYPTED", "Архив защищён паролем или шифрованием."));
          return;
        }
        if (hasUnsafeZipPath(entry.fileName)) {
          fail(
            new ZipFormatError("ZIP_UNSAFE_PATH", `Небезопасный путь внутри ZIP-архива: ${entry.fileName}.`, {
              details: { fileName: entry.fileName },
            }),
          );
          return;
        }
        if (entry.uncompressedSize > bounds.maxEntryBytes) {
          fail(
            new ZipFormatError("ZIP_ENTRY_TOO_LARGE", `Запись "${entry.fileName}" превышает предел размера (${bounds.maxEntryBytes} байт).`, {
              details: { fileName: entry.fileName, uncompressedSize: entry.uncompressedSize, maxEntryBytes: bounds.maxEntryBytes },
            }),
          );
          return;
        }
        if (entry.uncompressedSize >= bounds.minRatioCheckBytes) {
          const headerRatio = entry.uncompressedSize / Math.max(entry.compressedSize, 1);
          if (headerRatio > bounds.maxCompressionRatio) {
            fail(
              new ZipFormatError(
                "ZIP_BOMB",
                `Запись "${entry.fileName}" имеет подозрительный коэффициент сжатия (${headerRatio.toFixed(1)}x > ${bounds.maxCompressionRatio}x).`,
                { details: { fileName: entry.fileName, ratio: headerRatio, maxCompressionRatio: bounds.maxCompressionRatio } },
              ),
            );
            return;
          }
        }
        if (entry.fileName.endsWith("/")) {
          zipfile.readEntry();
          return;
        }

        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (settled) {
            stream?.destroy();
            return;
          }
          if (streamErr || !stream) {
            fail(new ZipFormatError("INVALID_ZIP", `Не удалось распаковать "${entry.fileName}".`, { cause: streamErr }));
            return;
          }

          let entryBytes = 0;
          let streamAborted = false;

          const abortStream = (error: ZipFormatError) => {
            if (streamAborted) return;
            streamAborted = true;
            stream.destroy();
            fail(error);
          };

          stream.on("data", (chunk: Buffer) => {
            if (settled || streamAborted) return;
            entryBytes += chunk.length;
            totalUncompressed += chunk.length;

            if (entryBytes > bounds.maxEntryBytes) {
              abortStream(
                new ZipFormatError("ZIP_ENTRY_TOO_LARGE", `Распакованная запись "${entry.fileName}" превышает ${bounds.maxEntryBytes} байт.`, {
                  details: { fileName: entry.fileName, bytes: entryBytes, maxEntryBytes: bounds.maxEntryBytes },
                }),
              );
              return;
            }
            if (totalUncompressed > bounds.maxUncompressedBytes) {
              abortStream(
                new ZipFormatError("ZIP_ARCHIVE_TOO_LARGE", `Суммарный распакованный объём архива превышает ${bounds.maxUncompressedBytes} байт.`, {
                  details: { totalUncompressed, maxUncompressedBytes: bounds.maxUncompressedBytes },
                }),
              );
              return;
            }
            if (entryBytes >= bounds.minRatioCheckBytes) {
              const effectiveCompressed = Math.max(1, Math.min(entry.compressedSize || buffer.byteLength, buffer.byteLength));
              const liveRatio = entryBytes / effectiveCompressed;
              const archiveLiveRatio = totalUncompressed / Math.max(buffer.byteLength, 1);
              maxObservedRatio = Math.max(maxObservedRatio, liveRatio, archiveLiveRatio);
              if (liveRatio > bounds.maxCompressionRatio || archiveLiveRatio > bounds.maxCompressionRatio) {
                const worst = Math.max(liveRatio, archiveLiveRatio);
                abortStream(
                  new ZipFormatError(
                    "ZIP_BOMB",
                    `Обнаружена zip-бомба в "${entry.fileName}" (коэффициент ${worst.toFixed(1)}x > ${bounds.maxCompressionRatio}x).`,
                    { details: { fileName: entry.fileName, ratio: worst, maxCompressionRatio: bounds.maxCompressionRatio } },
                  ),
                );
              }
            }
          });

          stream.on("error", (err) => {
            if (streamAborted || settled) return;
            fail(new ZipFormatError("INVALID_ZIP", `Ошибка потока распаковки "${entry.fileName}": ${err.message}`, { cause: err }));
          });

          stream.on("end", () => {
            if (streamAborted || settled) return;
            if (entryBytes > 0) {
              const finalRatio = entryBytes / Math.max(entry.compressedSize, 1);
              maxObservedRatio = Math.max(maxObservedRatio, finalRatio);
            }
            zipfile.readEntry();
          });
        });
      });

      zipfile.readEntry();
    });
  });
}

function normalizeSheetState(state: string | undefined): XlsxSheetState {
  if (state === "hidden" || state === "veryHidden") return state;
  return "visible";
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function extractExcelCellValue(raw: ExcelJS.CellValue): XlsxCellScalar {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") return raw;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (!isObjectRecord(raw)) return String(raw);

  if ("error" in raw) return null;
  if ("result" in raw) {
    const result = raw.result;
    if (result === undefined) return null;
    if (isObjectRecord(result) && "error" in result) return null;
    return extractExcelCellValue(result as ExcelJS.CellValue);
  }
  if ("richText" in raw && Array.isArray(raw.richText)) {
    return raw.richText
      .map((part) => (isObjectRecord(part) && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  if ("text" in raw) {
    const inner = raw.text;
    if (typeof inner === "string") return inner;
    if (isObjectRecord(inner) && "richText" in inner && Array.isArray(inner.richText)) {
      return inner.richText
        .map((part) => (isObjectRecord(part) && typeof part.text === "string" ? part.text : ""))
        .join("");
    }
  }
  if ("sharedFormula" in raw) return null;
  return String(raw);
}

/** Formats a UTC Excel date cell without local-timezone shift (`YYYY-MM-DD` for pure dates, `YYYY-MM-DD HH:mm` when timed). */
export function formatXlsxDateUtc(date: Date): string {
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

/** Converts a parsed scalar cell value to plain text. */
export function formatXlsxCellText(value: XlsxCellScalar): string {
  if (value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  return formatXlsxDateUtc(value);
}

type MergeRect = {
  readonly r1: number;
  readonly c1: number;
  readonly r2: number;
  readonly c2: number;
};

function parseMergeRects(worksheet: ExcelJS.Worksheet): MergeRect[] {
  const modelMerges = (worksheet.model as { readonly merges?: readonly string[] } | undefined)?.merges;
  if (!Array.isArray(modelMerges)) return [];
  const rects: MergeRect[] = [];
  for (const range of modelMerges) {
    if (typeof range !== "string") continue;
    const parts = range.split(":");
    if (parts.length !== 2) continue;
    const start = parseCellRefCoords(parts[0]!);
    const end = parseCellRefCoords(parts[1]!);
    if (!start || !end) continue;
    rects.push({
      r1: Math.min(start.row, end.row),
      c1: Math.min(start.col, end.col),
      r2: Math.max(start.row, end.row),
      c2: Math.max(start.col, end.col),
    });
  }
  return rects;
}

function escapeHtmlAttrAndText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getFormulaString(
  cell: ExcelJS.Cell,
  raw: ExcelJS.CellFormulaValue | ExcelJS.CellSharedFormulaValue,
): string | null {
  if ("formula" in raw && typeof raw.formula === "string" && raw.formula.trim().length > 0) return raw.formula;
  try {
    const f = cell.formula;
    if (typeof f === "string" && f.trim().length > 0) return f;
  } catch {
    return null;
  }
  return null;
}

function isUncachedFormulaValue(raw: ExcelJS.CellValue): raw is ExcelJS.CellFormulaValue | ExcelJS.CellSharedFormulaValue {
  if (!isObjectRecord(raw)) return false;
  if ("error" in raw) return false;
  if ("result" in raw) return raw.result === undefined;
  return "formula" in raw || "sharedFormula" in raw;
}

function buildWorkbookFormulaEvaluator(workbook: ExcelJS.Workbook): {
  readonly resolveForOutput: (worksheet: ExcelJS.Worksheet, row: number, col: number) => XlsxCellScalar;
} {
  const sheetByLowerName = new Map<string, ExcelJS.Worksheet>();
  for (const ws of workbook.worksheets) {
    sheetByLowerName.set(ws.name.toLowerCase(), ws);
  }
  const cache = new Map<string, FormulaEvalValue>();
  const visiting = new Set<string>();

  const resolveEvalValue = (sheetName: string, row: number, col: number, depth = 0): FormulaEvalValue => {
    if (depth > 64) return new FormulaErrorValue("#REF!");
    const ws = sheetByLowerName.get(sheetName.toLowerCase());
    if (!ws) return new FormulaErrorValue("#REF!");
    const key = `${ws.name}\0${row}\0${col}`;
    if (cache.has(key)) return cache.get(key)!;
    if (visiting.has(key)) return new FormulaErrorValue("#REF!");

    if (row < 1 || col < 1 || row > ws.rowCount) return null;
    const cell = ws.getRow(row).getCell(col);
    const raw = cell.value;

    if (raw === null || raw === undefined) {
      cache.set(key, null);
      return null;
    }

    if (isObjectRecord(raw) && "error" in raw) {
      const errVal = new FormulaErrorValue(typeof raw.error === "string" ? raw.error : "#VALUE!");
      cache.set(key, errVal);
      return errVal;
    }

    if (isUncachedFormulaValue(raw)) {
      const formulaText = getFormulaString(cell, raw);
      if (formulaText) {
        visiting.add(key);
        let evaluated: FormulaEvalValue;
        try {
          evaluated = evaluateExcelFormula(formulaText, ws.name, ctx, depth);
        } catch {
          evaluated = new FormulaErrorValue("#VALUE!");
        } finally {
          visiting.delete(key);
        }
        if (!(depth > 0 && evaluated instanceof FormulaErrorValue && evaluated.code === "#REF!")) {
          cache.set(key, evaluated);
        }
        return evaluated;
      }
      cache.set(key, null);
      return null;
    }

    const scalar = extractExcelCellValue(raw);
    const evalScalar: FormulaEvalValue = scalar instanceof Date ? formatXlsxDateUtc(scalar) : scalar;
    cache.set(key, evalScalar);
    return evalScalar;
  };

  const ctx: FormulaWorkbookContext = {
    resolveCell: resolveEvalValue,
  };

  const resolveForOutput = (worksheet: ExcelJS.Worksheet, row: number, col: number): XlsxCellScalar => {
    const cell = worksheet.getRow(row).getCell(col);
    const raw = cell.value;
    if (isUncachedFormulaValue(raw)) {
      const evaluated = resolveEvalValue(worksheet.name, row, col);
      return evaluated instanceof FormulaErrorValue ? null : evaluated;
    }
    return extractExcelCellValue(raw);
  };

  return { resolveForOutput };
}

function buildSheetHtml(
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

  const parts: string[] = [`<table data-sheet="${escapeHtmlAttrAndText(sheetName)}"><tbody>`];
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
      parts.push(`<td ${attrs.join(" ")}>${escapeHtmlAttrAndText(row[cIdx] ?? "")}</td>`);
    }
    parts.push("</tr>");
  }
  parts.push("</tbody></table>");
  return parts.join("");
}

function extractSheetRows(
  worksheet: ExcelJS.Worksheet,
  merges: readonly MergeRect[],
  options: Required<Pick<XlsxReadOptions, "trimTrailingEmptyRows" | "trimTrailingEmptyCells" | "maxColumnsPerSheet">> & {
    readonly maxRowsPerSheet?: number;
    readonly maxHtmlRows: number;
    readonly resolveCell?: (worksheet: ExcelJS.Worksheet, row: number, col: number) => XlsxCellScalar;
  },
): { readonly rows: XlsxCellScalar[][]; readonly textRows: string[][]; readonly colCount: number; readonly html: string } {
  const rowCount = worksheet.rowCount;
  XlsxFormatError.invariant(
    options.maxRowsPerSheet === undefined || rowCount <= options.maxRowsPerSheet,
    "INVALID_XLSX",
    () => `Лист "${worksheet.name}" содержит больше ${options.maxRowsPerSheet} строк.`,
    options.maxRowsPerSheet === undefined
      ? undefined
      : { details: { sheet: worksheet.name, rowCount, maxRowsPerSheet: options.maxRowsPerSheet } },
  );

  const rowCellMaps: Map<number, XlsxCellScalar>[] = [];
  const rowDeclaredCounts: number[] = [];

  for (let rowIndex = 1; rowIndex <= rowCount; rowIndex += 1) {
    const row = worksheet.getRow(rowIndex);
    const cellsByCol = new Map<number, XlsxCellScalar>();
    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      XlsxFormatError.invariant(
        colNumber <= options.maxColumnsPerSheet,
        "INVALID_XLSX",
        () => `Лист "${worksheet.name}" превышает предел колонок (${options.maxColumnsPerSheet}).`,
        { details: { sheet: worksheet.name, colNumber, maxColumnsPerSheet: options.maxColumnsPerSheet } },
      );
      const value = options.resolveCell
        ? options.resolveCell(worksheet, rowIndex, colNumber)
        : extractExcelCellValue(cell.value);
      if (value !== null && value !== "") {
        cellsByCol.set(colNumber, value);
      }
    });
    rowCellMaps.push(cellsByCol);
    rowDeclaredCounts.push(row.cellCount);
  }

  // Forward-fill merged ranges after formula evaluation
  for (const m of merges) {
    if (m.r1 < 1 || m.r1 > rowCellMaps.length) continue;
    const masterVal = rowCellMaps[m.r1 - 1]?.get(m.c1) ?? null;
    if (masterVal === null || masterVal === "") continue;
    const maxR = Math.min(m.r2, options.maxRowsPerSheet ?? m.r2);
    while (rowCellMaps.length < maxR) {
      rowCellMaps.push(new Map<number, XlsxCellScalar>());
      rowDeclaredCounts.push(0);
    }
    for (let r = m.r1; r <= maxR; r += 1) {
      const targetMap = rowCellMaps[r - 1]!;
      for (let c = m.c1; c <= m.c2; c += 1) {
        if (c > options.maxColumnsPerSheet) continue;
        if (!targetMap.has(c)) {
          targetMap.set(c, masterVal);
        }
      }
    }
  }

  const parsedRows: XlsxCellScalar[][] = [];
  const textRows: string[][] = [];

  for (let idx = 0; idx < rowCellMaps.length; idx += 1) {
    const cellsByCol = rowCellMaps[idx]!;
    let maxCol = 0;
    for (const col of cellsByCol.keys()) {
      if (col > maxCol) maxCol = col;
    }

    if (maxCol === 0 && !options.trimTrailingEmptyRows) {
      parsedRows.push([]);
      textRows.push([]);
      continue;
    }

    const rowValues: XlsxCellScalar[] = [];
    const rowTexts: string[] = [];
    const targetWidth = options.trimTrailingEmptyCells ? maxCol : Math.max(maxCol, rowDeclaredCounts[idx] ?? 0);
    for (let col = 1; col <= targetWidth; col += 1) {
      const value = cellsByCol.get(col) ?? null;
      rowValues.push(value);
      rowTexts.push(formatXlsxCellText(value));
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
  const html = buildSheetHtml(worksheet.name, textRows, merges, options.maxHtmlRows);

  return { rows: parsedRows, textRows, colCount, html };
}

/**
 * Parses a multi-sheet XLSX workbook after running strict `yauzl` ZIP preflight validation.
 */
export async function parseXlsxBuffer(input: BinaryInput, options?: XlsxReadOptions): Promise<XlsxParsedWorkbook> {
  const zip = await validateZipBuffer(input, options?.preflight);
  const workbook = new ExcelJS.Workbook();
  const buffer = toNodeBuffer(input);
  try {
    await workbook.xlsx.load(toArrayBuffer(buffer));
  } catch (error) {
    throw new XlsxFormatError("INVALID_XLSX", "Не удалось разобрать книгу Excel (.xlsx).", { cause: error });
  }

  XlsxFormatError.invariant(workbook.worksheets.length > 0, "INVALID_XLSX", "Книга Excel не содержит ни одного листа.");

  const includeHidden = options?.includeHidden ?? true;
  const evaluateFormulas = options?.evaluateFormulas ?? true;
  const formulaEvaluator = evaluateFormulas ? buildWorkbookFormulaEvaluator(workbook) : null;
  const extractOptions = {
    trimTrailingEmptyRows: options?.trimTrailingEmptyRows ?? true,
    trimTrailingEmptyCells: options?.trimTrailingEmptyCells ?? true,
    maxColumnsPerSheet: options?.maxColumnsPerSheet ?? 10_000,
    maxHtmlRows: options?.maxHtmlRows ?? 500,
    ...(options?.maxRowsPerSheet === undefined ? {} : { maxRowsPerSheet: options.maxRowsPerSheet }),
    ...(formulaEvaluator ? { resolveCell: formulaEvaluator.resolveForOutput } : {}),
  };

  const sheets: XlsxParsedSheet[] = [];
  for (const worksheet of workbook.worksheets) {
    const state = normalizeSheetState(worksheet.state);
    if (!includeHidden && state !== "visible") continue;
    const merges = parseMergeRects(worksheet);
    const { rows, textRows, colCount, html } = extractSheetRows(worksheet, merges, extractOptions);
    sheets.push({
      name: worksheet.name,
      state,
      hidden: state !== "visible",
      rowCount: rows.length,
      colCount,
      rows,
      textRows,
      html,
    });
  }

  return {
    date1904: Boolean(workbook.properties?.date1904),
    sheets,
    zip,
  };
}

/**
 * Converts a parsed XLSX workbook into a `@kley/base` `DocumentDigest` (version 1).
 */
export function toXlsxDocumentDigest(
  parsed: XlsxParsedWorkbook,
  options: { readonly fileId?: string; readonly includeHidden?: boolean; readonly maxPreviewRows?: number } = {},
): DocumentDigest {
  const includeHidden = options.includeHidden ?? true;
  const maxPreviewRows = options.maxPreviewRows ?? 50;
  const targetSheets = includeHidden ? parsed.sheets : parsed.sheets.filter((s) => !s.hidden);

  const digestSheets: DocumentDigestSheet[] = targetSheets.map((sheet) => {
    const nonEmptyHeaderRow = sheet.textRows.find((r) => r.some((c) => c.trim().length > 0)) ?? [];
    const previewRows = sheet.rows.slice(0, maxPreviewRows).map((row) =>
      row.map((cell) => (cell instanceof Date ? formatXlsxDateUtc(cell) : cell)),
    );
    const text = sheet.textRows
      .map((row) => row.map((cell) => cell.replace(/[\r\n\t]+/g, " ")).join("\t"))
      .join("\n");
    return {
      name: sheet.name,
      hidden: sheet.hidden,
      html: sheet.html,
      rowCount: sheet.rowCount,
      colCount: sheet.colCount,
      headers: nonEmptyHeaderRow,
      previewRows,
      text,
    };
  });

  const fullText = digestSheets
    .filter((s) => !s.hidden && s.text && s.text.trim().length > 0)
    .map((s) => `=== ${s.name} ===\n${s.text}`)
    .join("\n\n");

  return {
    version: 1,
    ...(options.fileId ? { fileId: options.fileId } : {}),
    kind: "spreadsheet",
    status: "ok",
    parsed: "ok",
    sheets: digestSheets,
    fullText,
  };
}

/** Normalizes a worksheet name to Excel limits (max 31 chars, forbidden chars replaced, case-insensitive deduplication). */
export function sanitizeSheetName(name: string, taken: Set<string>, fallback = "Sheet"): string {
  const clean =
    name
      .replace(/[:\\/?*[\]\u0000-\u001f]/g, "_")
      .trim()
      .replace(/^'+|'+$/g, "") || fallback;

  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? "" : ` (${n})`;
    const candidate = `${Array.from(clean)
      .slice(0, EXCEL_MAX_SHEET_NAME_CHARS - suffix.length)
      .join("")}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

/** Strips XML 1.0 illegal control characters and truncates strings to Excel's 32,767-character cell ceiling. */
export function sanitizeXlsxText(text: string, escapeFormulas = false): string {
  const withoutControls = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "");
  const safe = escapeFormulas && /^[=+\-@\t\r]/.test(withoutControls) ? `'${withoutControls}` : withoutControls;
  return safe.length > EXCEL_MAX_CELL_CHARS ? safe.slice(0, EXCEL_MAX_CELL_CHARS) : safe;
}

function normalizeWriteCell(
  input: XlsxWriteCellInput,
  escapeFormulas: boolean,
): { readonly value: ExcelJS.CellValue; readonly numFmt?: string; readonly bold?: boolean } {
  if (input === null || input === undefined) return { value: null };
  if (typeof input === "object" && !(input instanceof Date)) {
    const inner = normalizeWriteCell(input.value, escapeFormulas);
    return {
      value: inner.value,
      ...(input.numFmt === undefined ? {} : { numFmt: input.numFmt }),
      ...(input.bold === undefined ? {} : { bold: input.bold }),
    };
  }
  if (typeof input === "string") return { value: sanitizeXlsxText(input, escapeFormulas) };
  if (typeof input === "number") return { value: Number.isFinite(input) ? input : null };
  if (typeof input === "boolean") return { value: input };
  if (input instanceof Date) return { value: Number.isNaN(input.getTime()) ? null : input };
  return { value: sanitizeXlsxText(String(input), escapeFormulas) };
}

/** Builds a multi-sheet `.xlsx` workbook buffer using `exceljs`. */
export async function buildXlsxWorkbook(options: XlsxBuildWorkbookOptions): Promise<Uint8Array> {
  XlsxFormatError.invariant(
    options.sheets.length > 0,
    "INVALID_XLSX",
    "Невозможно создать книгу Excel без единого листа.",
  );

  const workbook = new ExcelJS.Workbook();
  if (options.creator !== undefined) workbook.creator = options.creator;
  if (options.title !== undefined) workbook.title = options.title;
  if (options.subject !== undefined) workbook.subject = options.subject;
  if (options.created !== undefined) workbook.created = options.created;
  if (options.modified !== undefined) workbook.modified = options.modified;
  if (options.date1904 !== undefined) {
    workbook.properties.date1904 = options.date1904;
  }

  const takenNames = new Set<string>();
  const escapeFormulas = options.escapeFormulas ?? false;

  for (const sheetSpec of options.sheets) {
    const safeName = sanitizeSheetName(sheetSpec.name, takenNames);
    const worksheet = workbook.addWorksheet(safeName, {
      ...(sheetSpec.state === undefined ? {} : { state: sheetSpec.state }),
      ...(sheetSpec.freezeHeader ? { views: [{ state: "frozen", ySplit: 1 }] } : {}),
    });

    const headerList =
      sheetSpec.headers ??
      (sheetSpec.columns && sheetSpec.columns.some((col) => col.header !== undefined)
        ? sheetSpec.columns.map((col) => col.header ?? "")
        : undefined);

    if (sheetSpec.columns) {
      sheetSpec.columns.forEach((col, index) => {
        const excelCol = worksheet.getColumn(index + 1);
        if (col.width !== undefined) excelCol.width = col.width;
        if (col.numFmt !== undefined) excelCol.numFmt = col.numFmt;
      });
    }

    if (headerList && headerList.length > 0) {
      const headerRow = worksheet.addRow(headerList.map((cell) => sanitizeXlsxText(cell, escapeFormulas)));
      if (sheetSpec.styleHeader ?? true) {
        headerRow.font = { bold: true };
        headerRow.eachCell((cell) => {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F4F7" } };
        });
      }
    }

    for (const sourceRow of sheetSpec.rows) {
      const normalized = sourceRow.map((cell) => normalizeWriteCell(cell, escapeFormulas));
      const row = worksheet.addRow(normalized.map((item) => item.value));
      normalized.forEach((item, index) => {
        const colSpec = sheetSpec.columns?.[index];
        const cell = row.getCell(index + 1);
        const fmt = item.numFmt ?? colSpec?.numFmt;
        if (fmt !== undefined) cell.numFmt = fmt;
        if (item.bold) cell.font = { bold: true };
      });
    }
  }

  const out = await workbook.xlsx.writeBuffer();
  return new Uint8Array(out);
}
