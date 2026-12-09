import type { DocumentDigest } from "../types.js";
import yauzl from "yauzl";

import { OleFormatError, XlsxFormatError, ZipFormatError } from "./errors.js";
import {
  buildParsedSheetFromSparseRows,
  decodeRkNumber,
  decodeXmlBuffer,
  excelSerialToDate,
  isDateNumFmt,
  toNodeBuffer,
  type MergeRect,
} from "./spreadsheet-helpers.js";
import {
  toXlsxDocumentDigest,
  validateZipBuffer,
  type BinaryInput,
  type XlsxCellScalar,
  type XlsxParsedSheet,
  type XlsxParsedWorkbook,
  type XlsxReadOptions,
  type XlsxSheetState,
} from "./xlsx.js";
import { createXmlSaxParser } from "./xml.js";

const BRT_ROW_HDR = 0x0000;
const BRT_CELL_BLANK = 0x0001;
const BRT_CELL_RK = 0x0002;
const BRT_CELL_ERROR = 0x0003;
const BRT_CELL_BOOL = 0x0004;
const BRT_CELL_REAL = 0x0005;
const BRT_CELL_ST = 0x0006;
const BRT_CELL_ISST = 0x0007;
const BRT_FMLA_STRING = 0x0008;
const BRT_FMLA_NUM = 0x0009;
const BRT_FMLA_BOOL = 0x000a;
const BRT_FMLA_ERROR = 0x000b;
const BRT_SST_ITEM = 0x0013;
const BRT_FMT = 0x002c;
const BRT_XF = 0x002f;
const BRT_CELL_RSTRING = 0x003e;
const BRT_WB_PROP = 0x0099;
const BRT_BUNDLE_SH = 0x009c;
const BRT_MERGE_CELL = 0x00b0;
const BRT_FILE_PASS = 0x00fb;
const BRT_BEGIN_CELL_XFS = 0x0269;
const BRT_END_CELL_XFS = 0x026a;

const DEFAULT_MAX_XLSB_ROWS = 100_000;

function readBiff12VarInt(buf: Buffer, startPos: number): { readonly value: number; readonly nextPos: number } | null {
  let pos = startPos;
  let value = 0;
  for (let i = 0; i < 4; i += 1) {
    if (pos >= buf.length) return null;
    const byte = buf[pos]!;
    pos += 1;
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) {
      return { value: value >>> 0, nextPos: pos };
    }
  }
  return { value: value >>> 0, nextPos: pos };
}

function readBiff12Record(
  buf: Buffer,
  startPos: number,
): { readonly id: number; readonly payload: Buffer; readonly nextPos: number } | null {
  const idRes = readBiff12VarInt(buf, startPos);
  if (!idRes) return null;
  const lenRes = readBiff12VarInt(buf, idRes.nextPos);
  if (!lenRes) return null;
  const dataStart = lenRes.nextPos;
  const dataEnd = Math.min(dataStart + lenRes.value, buf.length);
  return {
    id: idRes.value,
    payload: buf.subarray(dataStart, dataEnd),
    nextPos: dataEnd,
  };
}

function readXlWideString(
  buf: Buffer,
  offset: number,
): { readonly value: string; readonly nextOffset: number } | null {
  if (offset + 4 > buf.length) return null;
  const cch = buf.readUInt32LE(offset);
  if (cch === 0xffffffff) return null;
  const byteLen = cch * 2;
  const start = offset + 4;
  if (byteLen > buf.length - start) {
    const safeLen = Math.max(0, (buf.length - start) & ~1);
    return { value: buf.subarray(start, start + safeLen).toString("utf16le"), nextOffset: buf.length };
  }
  return {
    value: buf.subarray(start, start + byteLen).toString("utf16le"),
    nextOffset: start + byteLen,
  };
}

function readXlNullableWideString(
  buf: Buffer,
  offset: number,
): { readonly value: string | null; readonly nextOffset: number } | null {
  if (offset + 4 > buf.length) return null;
  const cch = buf.readUInt32LE(offset);
  if (cch === 0xffffffff) {
    return { value: null, nextOffset: offset + 4 };
  }
  const str = readXlWideString(buf, offset);
  return str ? { value: str.value, nextOffset: str.nextOffset } : null;
}

function normalizeWorkbookTarget(target: string): string {
  const cleaned = target.replace(/\\/g, "/");
  if (cleaned.startsWith("/")) return cleaned.replace(/^\/+/, "");
  const parts = `xl/${cleaned}`.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") out.pop();
    else if (part !== "." && part !== "") out.push(part);
  }
  return out.join("/");
}

async function readXlsbEntries(buffer: Buffer): Promise<Map<string, Buffer>> {
  const wanted = (name: string): boolean =>
    name === "xl/workbook.bin" ||
    name === "xl/_rels/workbook.bin.rels" ||
    name === "xl/sharedStrings.bin" ||
    name === "xl/styles.bin" ||
    /^xl\/worksheets\/[^/]+\.bin$/i.test(name);

  return new Promise<Map<string, Buffer>>((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(new ZipFormatError("INVALID_ZIP", "XLSB не является корректным ZIP-архивом.", { cause: openErr }));
        return;
      }

      const entries = new Map<string, Buffer>();
      let settled = false;

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(err instanceof Error ? err : new ZipFormatError("INVALID_ZIP", String(err)));
      };

      zipfile.on("error", fail);
      zipfile.on("end", () => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        resolve(entries);
      });

      zipfile.on("entry", (entry) => {
        if (settled) return;
        if (entry.fileName.endsWith("/") || !wanted(entry.fileName)) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (settled) {
            stream?.destroy();
            return;
          }
          if (streamErr || !stream) {
            fail(new ZipFormatError("INVALID_ZIP", `Не удалось прочитать ${entry.fileName} из XLSB.`, { cause: streamErr }));
            return;
          }
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", fail);
          stream.on("end", () => {
            entries.set(entry.fileName, Buffer.concat(chunks));
            zipfile.readEntry();
          });
        });
      });

      zipfile.readEntry();
    });
  });
}

function parseWorkbookRels(xml: string | undefined): Map<string, string> {
  const rels = new Map<string, string>();
  if (!xml) return rels;
  const parser = createXmlSaxParser(
    { xmlns: false },
    {
      onOpenTag(tag) {
        if (tag.name === "Relationship") {
          const id = String(tag.attributes.Id ?? "");
          const target = String(tag.attributes.Target ?? "");
          if (id && target) {
            rels.set(id, normalizeWorkbookTarget(target));
          }
        }
      },
    },
  );
  parser.write(xml).close();
  return rels;
}

type BundleSheetDef = {
  readonly name: string;
  readonly state: XlsxSheetState;
  readonly relId: string | null;
};

function parseWorkbookBin(buf: Buffer): { readonly date1904: boolean; readonly sheets: readonly BundleSheetDef[] } {
  let pos = 0;
  let date1904 = false;
  const sheets: BundleSheetDef[] = [];

  while (pos < buf.length) {
    const rec = readBiff12Record(buf, pos);
    if (!rec) break;
    pos = rec.nextPos;

    if (rec.id === BRT_FILE_PASS) {
      throw new ZipFormatError("ZIP_ENCRYPTED", "Файл Excel (.xlsb) защищён паролем (BrtFilePass).");
    }
    if (rec.id === BRT_WB_PROP && rec.payload.length >= 4) {
      date1904 = (rec.payload.readUInt32LE(0) & 0x01) !== 0;
    } else if (rec.id === BRT_BUNDLE_SH && rec.payload.length >= 12) {
      const hsState = rec.payload.readUInt32LE(0);
      const state: XlsxSheetState = hsState === 1 ? "hidden" : hsState === 2 ? "veryHidden" : "visible";
      const rel = readXlNullableWideString(rec.payload, 8);
      if (rel) {
        const nameRes = readXlWideString(rec.payload, rel.nextOffset);
        sheets.push({
          name: nameRes?.value || `Sheet${sheets.length + 1}`,
          state,
          relId: rel.value,
        });
      }
    }
  }

  return { date1904, sheets };
}

function parseSharedStringsBin(buf: Buffer | undefined): string[] {
  if (!buf) return [];
  const sst: string[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const rec = readBiff12Record(buf, pos);
    if (!rec) break;
    pos = rec.nextPos;
    if (rec.id === BRT_SST_ITEM && rec.payload.length >= 5) {
      const str = readXlWideString(rec.payload, 1);
      sst.push(str?.value ?? "");
    }
  }
  return sst;
}

function parseStylesBin(buf: Buffer | undefined): {
  readonly formats: Map<number, string>;
  readonly cellXfFmtIds: number[];
} {
  const formats = new Map<number, string>();
  const cellXfFmtIds: number[] = [];
  if (!buf) return { formats, cellXfFmtIds };

  let pos = 0;
  let inCellXfs = false;
  while (pos < buf.length) {
    const rec = readBiff12Record(buf, pos);
    if (!rec) break;
    pos = rec.nextPos;

    if (rec.id === BRT_FMT && rec.payload.length >= 6) {
      const ifmt = rec.payload.readUInt16LE(0);
      const fmtCode = readXlWideString(rec.payload, 2);
      if (fmtCode) formats.set(ifmt, fmtCode.value);
    } else if (rec.id === BRT_BEGIN_CELL_XFS) {
      inCellXfs = true;
    } else if (rec.id === BRT_END_CELL_XFS) {
      inCellXfs = false;
    } else if (rec.id === BRT_XF && inCellXfs && rec.payload.length >= 4) {
      cellXfFmtIds.push(rec.payload.readUInt16LE(2));
    }
  }

  return { formats, cellXfFmtIds };
}

/**
 * Parses a binary Excel (`.xlsb`, ZIP + BIFF12) workbook in pure TypeScript using `yauzl`.
 */
export async function parseXlsbBuffer(input: BinaryInput, options: XlsxReadOptions = {}): Promise<XlsxParsedWorkbook> {
  const buffer = toNodeBuffer(input);
  if (buffer.length >= 4 && buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0) {
    if (buffer.includes(Buffer.from("EncryptedPackage", "utf16le"))) {
      throw new OleFormatError("OLE_ENCRYPTED", "Файл Excel (.xlsb) защищён паролем (EncryptedPackage).");
    }
  }

  const zip = await validateZipBuffer(buffer, options.preflight);
  const entries = await readXlsbEntries(buffer);

  const workbookBin = entries.get("xl/workbook.bin");
  XlsxFormatError.invariant(workbookBin !== undefined, "INVALID_XLSX", "XLSB не содержит xl/workbook.bin.");

  const { date1904, sheets: sheetDefs } = parseWorkbookBin(workbookBin);
  const rels = parseWorkbookRels(
    entries.get("xl/_rels/workbook.bin.rels") ? decodeXmlBuffer(entries.get("xl/_rels/workbook.bin.rels")!) : undefined,
  );
  const sst = parseSharedStringsBin(entries.get("xl/sharedStrings.bin"));
  const { formats, cellXfFmtIds } = parseStylesBin(entries.get("xl/styles.bin"));

  const dateStyleCache = new Map<number, boolean>();
  const isDateStyle = (styleRef: number): boolean => {
    const cached = dateStyleCache.get(styleRef);
    if (cached !== undefined) return cached;
    const fmtId = cellXfFmtIds[styleRef];
    if (fmtId === undefined) {
      dateStyleCache.set(styleRef, false);
      return false;
    }
    const result = isDateNumFmt(fmtId, formats.get(fmtId));
    dateStyleCache.set(styleRef, result);
    return result;
  };

  const toNumericOrDate = (num: number, styleRef: number): XlsxCellScalar => {
    if (!Number.isFinite(num)) return null;
    if (isDateStyle(styleRef)) {
      return excelSerialToDate(num, date1904) ?? num;
    }
    return num;
  };

  const includeHidden = options.includeHidden ?? true;
  const trimTrailingEmptyRows = options.trimTrailingEmptyRows ?? true;
  const trimTrailingEmptyCells = options.trimTrailingEmptyCells ?? true;
  const maxColumnsPerSheet = options.maxColumnsPerSheet ?? 10_000;
  const maxRowsPerSheet = options.maxRowsPerSheet ?? DEFAULT_MAX_XLSB_ROWS;
  const maxHtmlRows = options.maxHtmlRows ?? 500;

  const sheets: XlsxParsedSheet[] = [];

  for (let idx = 0; idx < sheetDefs.length; idx += 1) {
    const def = sheetDefs[idx]!;
    if (!includeHidden && def.state !== "visible") continue;

    const targetPath = (def.relId ? rels.get(def.relId) : undefined) ?? `xl/worksheets/sheet${idx + 1}.bin`;
    const sheetBin = entries.get(targetPath);
    if (!sheetBin) continue;

    const sparseRows = new Map<number, Map<number, XlsxCellScalar>>();
    const merges: MergeRect[] = [];
    let currentRow = 1;

    const setCell = (rw1: number, col1: number, value: XlsxCellScalar) => {
      if (value === null || value === "") return;
      XlsxFormatError.invariant(
        rw1 <= maxRowsPerSheet,
        "INVALID_XLSX",
        () => `Лист "${def.name}" содержит больше ${maxRowsPerSheet} строк.`,
      );
      XlsxFormatError.invariant(
        col1 <= maxColumnsPerSheet,
        "INVALID_XLSX",
        () => `Лист "${def.name}" превышает предел колонок (${maxColumnsPerSheet}).`,
      );
      let rowMap = sparseRows.get(rw1);
      if (!rowMap) {
        rowMap = new Map();
        sparseRows.set(rw1, rowMap);
      }
      rowMap.set(col1, value);
    };

    let pos = 0;
    while (pos < sheetBin.length) {
      const rec = readBiff12Record(sheetBin, pos);
      if (!rec) break;
      pos = rec.nextPos;

      const p = rec.payload;
      if (rec.id === BRT_ROW_HDR && p.length >= 4) {
        currentRow = p.readUInt32LE(0) + 1;
        continue;
      }

      if (rec.id === BRT_MERGE_CELL && p.length >= 16) {
        const r1 = p.readUInt32LE(0) + 1;
        const r2 = p.readUInt32LE(4) + 1;
        const c1 = p.readUInt32LE(8) + 1;
        const c2 = p.readUInt32LE(12) + 1;
        merges.push({
          r1: Math.min(r1, r2),
          c1: Math.min(c1, c2),
          r2: Math.max(r1, r2),
          c2: Math.max(c1, c2),
        });
        continue;
      }

      if (p.length < 8) continue;
      const col = p.readUInt32LE(0) + 1;
      const styleRef = p.readUInt32LE(4) & 0x00ffffff;

      if (rec.id === BRT_CELL_BLANK || rec.id === BRT_CELL_ERROR || rec.id === BRT_FMLA_ERROR) {
        continue;
      }
      if (rec.id === BRT_CELL_RK && p.length >= 12) {
        setCell(currentRow, col, toNumericOrDate(decodeRkNumber(p.readUInt32LE(8)), styleRef));
      } else if ((rec.id === BRT_CELL_BOOL || rec.id === BRT_FMLA_BOOL) && p.length >= 9) {
        setCell(currentRow, col, p[8] !== 0);
      } else if ((rec.id === BRT_CELL_REAL || rec.id === BRT_FMLA_NUM) && p.length >= 16) {
        setCell(currentRow, col, toNumericOrDate(p.readDoubleLE(8), styleRef));
      } else if ((rec.id === BRT_CELL_ST || rec.id === BRT_FMLA_STRING) && p.length >= 12) {
        const str = readXlWideString(p, 8);
        setCell(currentRow, col, str?.value ?? null);
      } else if (rec.id === BRT_CELL_RSTRING && p.length >= 13) {
        const str = readXlWideString(p, 9);
        setCell(currentRow, col, str?.value ?? null);
      } else if (rec.id === BRT_CELL_ISST && p.length >= 12) {
        const isst = p.readUInt32LE(8);
        setCell(currentRow, col, sst[isst] ?? null);
      }
    }

    sheets.push(
      buildParsedSheetFromSparseRows(def.name, def.state, sparseRows, merges, {
        trimTrailingEmptyRows,
        trimTrailingEmptyCells,
        maxColumnsPerSheet,
        maxRowsPerSheet,
        maxHtmlRows,
      }),
    );
  }

  XlsxFormatError.invariant(sheets.length > 0, "INVALID_XLSX", "Книга Excel (.xlsb) не содержит ни одного листа.");

  return {
    date1904,
    sheets,
    zip,
  };
}

/** Converts a parsed `.xlsb` workbook into a `@kley/base` `DocumentDigest` (`kind: "spreadsheet"`). */
export function toXlsbDocumentDigest(
  parsed: XlsxParsedWorkbook,
  options: { readonly fileId?: string; readonly includeHidden?: boolean; readonly maxPreviewRows?: number } = {},
): DocumentDigest {
  return toXlsxDocumentDigest(parsed, options);
}
