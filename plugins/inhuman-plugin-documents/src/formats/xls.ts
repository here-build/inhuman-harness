import type { DocumentDigest } from "../types.js";

import { parseCfbBuffer } from "./cfb.js";
import { OleFormatError, XlsxFormatError } from "./errors.js";
import {
  buildParsedSheetFromSparseRows,
  decodeRkNumber,
  excelSerialToDate,
  isDateNumFmt,
  toNodeBuffer,
  type MergeRect,
} from "./spreadsheet-helpers.js";
import {
  toXlsxDocumentDigest,
  type BinaryInput,
  type XlsxCellScalar,
  type XlsxParsedSheet,
  type XlsxParsedWorkbook,
  type XlsxReadOptions,
  type XlsxSheetState,
} from "./xlsx.js";

const BIFF_BOF = 0x0809;
const BIFF_EOF = 0x000a;
const BIFF_FILEPASS = 0x002f;
const BIFF_CODEPAGE = 0x0042;
const BIFF_DATEMODE = 0x0022;
const BIFF_BOUNDSHEET = 0x0085;
const BIFF_XF = 0x00e0;
const BIFF_FORMAT = 0x041e;
const BIFF_SST = 0x00fc;
const BIFF_CONTINUE = 0x003c;
const BIFF_MERGECELLS = 0x00e5;

const BIFF_FORMULA = 0x0006;
const BIFF_MULRK = 0x00bd;
const BIFF_RSTRING = 0x00d6;
const BIFF_LABELSST = 0x00fd;
const BIFF_BLANK = 0x0201;
const BIFF_NUMBER = 0x0203;
const BIFF_LABEL = 0x0204;
const BIFF_BOOLERR = 0x0205;
const BIFF_STRING = 0x0207;
const BIFF_RK = 0x027e;
const BIFF_SHRFMLA = 0x04bc;
const BIFF_ARRAY = 0x0221;
const BIFF_TABLE = 0x0236;

const DEFAULT_MAX_XLS_ROWS = 100_000;
const MAX_SST_UNIQUE = 2_000_000;

const CODEPAGE_LABELS: Readonly<Record<number, string>> = {
  437: "ibm437",
  850: "ibm850",
  866: "ibm866",
  1200: "utf-16le",
  1201: "utf-16be",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
  10007: "x-mac-cyrillic",
  20866: "koi8-r",
  21866: "koi8-u",
  28591: "iso-8859-1",
  28595: "iso-8859-5",
  65001: "utf-8",
};

function createCodepageDecoder(codepage: number): InstanceType<typeof TextDecoder> {
  const label = CODEPAGE_LABELS[codepage] ?? "windows-1252";
  try {
    return new TextDecoder(label, { fatal: false });
  } catch {
    return new TextDecoder("windows-1252", { fatal: false });
  }
}

type BiffRecord = {
  readonly type: number;
  readonly payload: Buffer;
  readonly offset: number;
};

function readBiffRecord(buf: Buffer, offset: number): { readonly record: BiffRecord; readonly nextOffset: number } | null {
  if (offset + 4 > buf.length) return null;
  const type = buf.readUInt16LE(offset);
  const length = buf.readUInt16LE(offset + 2);
  const dataStart = offset + 4;
  const dataEnd = Math.min(dataStart + length, buf.length);
  return {
    record: {
      type,
      payload: buf.subarray(dataStart, dataEnd),
      offset,
    },
    nextOffset: dataEnd,
  };
}

class BiffContinueReader {
  private chunkIdx = 0;
  private pos = 0;
  private readonly chunks: readonly Buffer[];

  constructor(chunks: readonly Buffer[]) {
    this.chunks = chunks;
  }

  hasMore(): boolean {
    while (this.chunkIdx < this.chunks.length && this.pos >= this.chunks[this.chunkIdx]!.length) {
      this.chunkIdx += 1;
      this.pos = 0;
    }
    return this.chunkIdx < this.chunks.length;
  }

  private advanceChunkIfNeeded(): boolean {
    while (this.chunkIdx < this.chunks.length && this.pos >= this.chunks[this.chunkIdx]!.length) {
      this.chunkIdx += 1;
      this.pos = 0;
    }
    return this.chunkIdx < this.chunks.length;
  }

  readUInt8(): number | null {
    if (!this.advanceChunkIfNeeded()) return null;
    const val = this.chunks[this.chunkIdx]![this.pos]!;
    this.pos += 1;
    return val;
  }

  readUInt16LE(): number | null {
    const b0 = this.readUInt8();
    const b1 = this.readUInt8();
    if (b0 === null || b1 === null) return null;
    return b0 | (b1 << 8);
  }

  readUInt32LE(): number | null {
    const lo = this.readUInt16LE();
    const hi = this.readUInt16LE();
    if (lo === null || hi === null) return null;
    return (lo | (hi << 16)) >>> 0;
  }

  readBiff8StringChars(cch: number, initialHighByte: boolean): string {
    if (cch <= 0) return "";
    let isUtf16 = initialHighByte;
    let remaining = cch;
    const parts: string[] = [];

    while (remaining > 0 && this.chunkIdx < this.chunks.length) {
      const curChunk = this.chunks[this.chunkIdx]!;
      if (this.pos >= curChunk.length) {
        this.chunkIdx += 1;
        this.pos = 0;
        if (this.chunkIdx >= this.chunks.length) break;
        const nextChunk = this.chunks[this.chunkIdx]!;
        if (nextChunk.length === 0) continue;
        const grbit = nextChunk[0]!;
        isUtf16 = (grbit & 0x01) !== 0;
        this.pos = 1;
        continue;
      }

      const avail = curChunk.length - this.pos;
      const charsHere = Math.min(remaining, isUtf16 ? avail >>> 1 : avail);
      if (charsHere === 0) {
        // Odd leftover byte at boundary before UTF-16 CONTINUE: advance to next chunk
        this.pos = curChunk.length;
        continue;
      }

      const byteLen = isUtf16 ? charsHere * 2 : charsHere;
      const slice = curChunk.subarray(this.pos, this.pos + byteLen);
      parts.push(isUtf16 ? slice.toString("utf16le") : slice.toString("latin1"));
      this.pos += byteLen;
      remaining -= charsHere;
    }

    return parts.join("");
  }

  skipBytes(byteCount: number): void {
    let remaining = byteCount;
    while (remaining > 0 && this.advanceChunkIfNeeded()) {
      const curChunk = this.chunks[this.chunkIdx]!;
      const avail = curChunk.length - this.pos;
      const take = Math.min(remaining, avail);
      this.pos += take;
      remaining -= take;
    }
  }
}

function parseSstChunks(chunks: readonly Buffer[]): string[] {
  const reader = new BiffContinueReader(chunks);
  const cstTotal = reader.readUInt32LE();
  const cstUnique = reader.readUInt32LE();
  if (cstTotal === null || cstUnique === null) return [];

  const targetCount = Math.min(cstUnique, MAX_SST_UNIQUE);
  const sst: string[] = [];

  for (let i = 0; i < targetCount; i += 1) {
    if (!reader.hasMore()) break;
    const cch = reader.readUInt16LE();
    const flags = reader.readUInt8();
    if (cch === null || flags === null) break;

    const fHighByte = (flags & 0x01) !== 0;
    const fExtSt = (flags & 0x04) !== 0;
    const fRichSt = (flags & 0x08) !== 0;

    let cRun = 0;
    let cbExtRst = 0;
    if (fRichSt) {
      cRun = reader.readUInt16LE() ?? 0;
    }
    if (fExtSt) {
      cbExtRst = reader.readUInt32LE() ?? 0;
    }

    const str = reader.readBiff8StringChars(cch, fHighByte);
    sst.push(str);

    if (cRun > 0) reader.skipBytes(cRun * 4);
    if (cbExtRst > 0) reader.skipBytes(cbExtRst);
  }

  return sst;
}

function decodeInlineString(
  payload: Buffer,
  offset: number,
  isBiff8: boolean,
  decoder: InstanceType<typeof TextDecoder>,
  extraContinueChunks: readonly Buffer[] = [],
): string {
  if (offset + 2 > payload.length) return "";
  const cch = payload.readUInt16LE(offset);
  if (cch === 0) return "";
  if (isBiff8) {
    if (offset + 3 > payload.length) return "";
    const flags = payload[offset + 2]!;
    const isUtf16 = (flags & 0x01) !== 0;
    if (extraContinueChunks.length === 0) {
      const byteLen = isUtf16 ? cch * 2 : cch;
      const slice = payload.subarray(offset + 3, Math.min(offset + 3 + byteLen, payload.length));
      return isUtf16 ? slice.toString("utf16le") : slice.toString("latin1");
    }
    const reader = new BiffContinueReader([payload.subarray(offset + 3), ...extraContinueChunks]);
    return reader.readBiff8StringChars(cch, isUtf16);
  }
  const slice = payload.subarray(offset + 2, Math.min(offset + 2 + cch, payload.length));
  return decoder.decode(slice);
}

function decodeShortSheetName(
  payload: Buffer,
  isBiff8: boolean,
  decoder: InstanceType<typeof TextDecoder>,
): string {
  if (payload.length < 7) return "";
  const cch = payload[6]!;
  if (cch === 0) return "";
  if (isBiff8) {
    if (payload.length < 8) return "";
    const flags = payload[7]!;
    const isUtf16 = (flags & 0x01) !== 0;
    const slice = payload.subarray(8, Math.min(8 + cch * (isUtf16 ? 2 : 1), payload.length));
    return isUtf16 ? slice.toString("utf16le") : slice.toString("latin1");
  }
  const slice = payload.subarray(7, Math.min(7 + cch, payload.length));
  return decoder.decode(slice);
}

type RawBoundSheet = {
  readonly lbPlyPos: number;
  readonly state: XlsxSheetState;
  readonly sheetType: number;
  readonly payload: Buffer;
};

/**
 * Parses a legacy binary Excel (`.xls`, BIFF8 / BIFF5) OLE2 workbook in pure TypeScript.
 */
export async function parseXlsBuffer(input: BinaryInput, options: XlsxReadOptions = {}): Promise<XlsxParsedWorkbook> {
  const buffer = toNodeBuffer(input);
  const cfb = parseCfbBuffer(buffer);

  if (cfb.hasStream("EncryptedPackage")) {
    throw new OleFormatError("OLE_ENCRYPTED", "Файл Excel (.xls) защищён паролем (EncryptedPackage).");
  }

  const workbookRaw = cfb.readStream("Workbook") ?? cfb.readStream("Book");
  XlsxFormatError.invariant(
    workbookRaw !== null && workbookRaw.byteLength >= 4,
    "INVALID_XLSX",
    "В файле .xls отсутствует поток Workbook/Book.",
  );

  const wbBuf = Buffer.from(workbookRaw.buffer, workbookRaw.byteOffset, workbookRaw.byteLength);

  // 1. Parse Workbook Globals substream
  let pos = 0;
  let biffVersion = 0x0600;
  let codepage = 1252;
  let date1904 = false;
  const formats = new Map<number, string>();
  const xfNumFmtIds: number[] = [];
  const rawBoundSheets: RawBoundSheet[] = [];
  let sst: string[] = [];
  let inGlobals = false;

  while (pos < wbBuf.length) {
    const step = readBiffRecord(wbBuf, pos);
    if (!step) break;
    const { record, nextOffset } = step;
    pos = nextOffset;

    if (record.type === BIFF_FILEPASS) {
      throw new OleFormatError("OLE_ENCRYPTED", "Файл Excel (.xls) защищён паролем (FILEPASS).");
    }

    if (record.type === BIFF_BOF) {
      if (record.payload.length >= 4) {
        const ver = record.payload.readUInt16LE(0);
        const dt = record.payload.readUInt16LE(2);
        if (!inGlobals && (dt === 0x0005 || ver === 0x0600 || ver === 0x0500)) {
          biffVersion = ver >= 0x0600 ? 0x0600 : 0x0500;
          inGlobals = true;
          continue;
        }
      }
      if (!inGlobals) {
        inGlobals = true;
      }
      continue;
    }

    if (record.type === BIFF_EOF && inGlobals) {
      break;
    }

    if (!inGlobals) continue;

    if (record.type === BIFF_CODEPAGE && record.payload.length >= 2) {
      codepage = record.payload.readUInt16LE(0);
    } else if (record.type === BIFF_DATEMODE && record.payload.length >= 2) {
      date1904 = record.payload.readUInt16LE(0) === 1;
    } else if (record.type === BIFF_FORMAT && record.payload.length >= 4) {
      const numFmtId = record.payload.readUInt16LE(0);
      const isBiff8 = biffVersion >= 0x0600;
      let fmtCode = "";
      if (isBiff8 && record.payload.length >= 5) {
        const cch = record.payload.readUInt16LE(2);
        const flags = record.payload[4]!;
        const isUtf16 = (flags & 0x01) !== 0;
        const slice = record.payload.subarray(5, Math.min(5 + cch * (isUtf16 ? 2 : 1), record.payload.length));
        fmtCode = isUtf16 ? slice.toString("utf16le") : slice.toString("latin1");
      } else if (!isBiff8 && record.payload.length >= 3) {
        const cch = record.payload[2]!;
        const slice = record.payload.subarray(3, Math.min(3 + cch, record.payload.length));
        fmtCode = createCodepageDecoder(codepage).decode(slice);
      }
      formats.set(numFmtId, fmtCode);
    } else if (record.type === BIFF_XF && record.payload.length >= 4) {
      xfNumFmtIds.push(record.payload.readUInt16LE(2));
    } else if (record.type === BIFF_BOUNDSHEET && record.payload.length >= 7) {
      const lbPlyPos = record.payload.readUInt32LE(0);
      const hsBits = record.payload[4]! & 0x03;
      const state: XlsxSheetState = hsBits === 1 ? "hidden" : hsBits === 2 ? "veryHidden" : "visible";
      const sheetType = record.payload[5]!;
      rawBoundSheets.push({ lbPlyPos, state, sheetType, payload: record.payload });
    } else if (record.type === BIFF_SST) {
      const sstChunks: Buffer[] = [record.payload];
      while (pos < wbBuf.length) {
        const peek = readBiffRecord(wbBuf, pos);
        if (!peek || peek.record.type !== BIFF_CONTINUE) break;
        sstChunks.push(peek.record.payload);
        pos = peek.nextOffset;
      }
      sst = parseSstChunks(sstChunks);
    }
  }

  const isBiff8 = biffVersion >= 0x0600;
  const codepageDecoder = createCodepageDecoder(codepage);
  const dateXfCache = new Map<number, boolean>();
  const isDateStyle = (ixfe: number): boolean => {
    const cached = dateXfCache.get(ixfe);
    if (cached !== undefined) return cached;
    const fmtId = xfNumFmtIds[ixfe];
    if (fmtId === undefined) {
      dateXfCache.set(ixfe, false);
      return false;
    }
    const result = isDateNumFmt(fmtId, formats.get(fmtId));
    dateXfCache.set(ixfe, result);
    return result;
  };

  const toNumericOrDate = (num: number, ixfe: number): XlsxCellScalar => {
    if (!Number.isFinite(num)) return null;
    if (isDateStyle(ixfe)) {
      return excelSerialToDate(num, date1904) ?? num;
    }
    return num;
  };

  const includeHidden = options.includeHidden ?? true;
  const trimTrailingEmptyRows = options.trimTrailingEmptyRows ?? true;
  const trimTrailingEmptyCells = options.trimTrailingEmptyCells ?? true;
  const maxColumnsPerSheet = options.maxColumnsPerSheet ?? 10_000;
  const maxRowsPerSheet = options.maxRowsPerSheet ?? DEFAULT_MAX_XLS_ROWS;
  const maxHtmlRows = options.maxHtmlRows ?? 500;

  const worksheets = rawBoundSheets.filter((s) => s.sheetType === 0x00);
  const sheets: XlsxParsedSheet[] = [];

  for (let sIdx = 0; sIdx < worksheets.length; sIdx += 1) {
    const bs = worksheets[sIdx]!;
    if (!includeHidden && bs.state !== "visible") continue;

    const sheetName = decodeShortSheetName(bs.payload, isBiff8, codepageDecoder) || `Sheet${sIdx + 1}`;
    const sparseRows = new Map<number, Map<number, XlsxCellScalar>>();
    const merges: MergeRect[] = [];

    const setCell = (rw1: number, col1: number, value: XlsxCellScalar) => {
      if (value === null || value === "") return;
      XlsxFormatError.invariant(
        rw1 <= maxRowsPerSheet,
        "INVALID_XLSX",
        () => `Лист "${sheetName}" содержит больше ${maxRowsPerSheet} строк.`,
      );
      XlsxFormatError.invariant(
        col1 <= maxColumnsPerSheet,
        "INVALID_XLSX",
        () => `Лист "${sheetName}" превышает предел колонок (${maxColumnsPerSheet}).`,
      );
      let rowMap = sparseRows.get(rw1);
      if (!rowMap) {
        rowMap = new Map();
        sparseRows.set(rw1, rowMap);
      }
      rowMap.set(col1, value);
    };

    let sPos = bs.lbPlyPos;
    let bofDepth = 0;
    let pendingFormula: { readonly rw: number; readonly col: number } | null = null;

    while (sPos < wbBuf.length) {
      const step = readBiffRecord(wbBuf, sPos);
      if (!step) break;
      const { record, nextOffset } = step;
      sPos = nextOffset;

      if (record.type === BIFF_FILEPASS) {
        throw new OleFormatError("OLE_ENCRYPTED", "Лист Excel (.xls) защищён паролем (FILEPASS).");
      }

      if (record.type === BIFF_BOF) {
        bofDepth += 1;
        continue;
      }

      if (record.type === BIFF_EOF) {
        bofDepth -= 1;
        if (bofDepth <= 0) break;
        continue;
      }

      if (bofDepth !== 1) continue;

      if (record.type === BIFF_STRING && pendingFormula) {
        const extraChunks: Buffer[] = [];
        while (sPos < wbBuf.length) {
          const peek = readBiffRecord(wbBuf, sPos);
          if (!peek || peek.record.type !== BIFF_CONTINUE) break;
          extraChunks.push(peek.record.payload);
          sPos = peek.nextOffset;
        }
        const text = decodeInlineString(record.payload, 0, isBiff8, codepageDecoder, extraChunks);
        setCell(pendingFormula.rw, pendingFormula.col, text);
        pendingFormula = null;
        continue;
      }

      if (record.type !== BIFF_SHRFMLA && record.type !== BIFF_ARRAY && record.type !== BIFF_TABLE) {
        pendingFormula = null;
      }

      const p = record.payload;
      if (record.type === BIFF_BLANK) continue;

      if (record.type === BIFF_LABELSST && p.length >= 10) {
        const rw = p.readUInt16LE(0) + 1;
        const col = p.readUInt16LE(2) + 1;
        const isst = p.readUInt32LE(6);
        setCell(rw, col, sst[isst] ?? null);
      } else if ((record.type === BIFF_LABEL || record.type === BIFF_RSTRING) && p.length >= 8) {
        const rw = p.readUInt16LE(0) + 1;
        const col = p.readUInt16LE(2) + 1;
        setCell(rw, col, decodeInlineString(p, 6, isBiff8, codepageDecoder));
      } else if (record.type === BIFF_NUMBER && p.length >= 14) {
        const rw = p.readUInt16LE(0) + 1;
        const col = p.readUInt16LE(2) + 1;
        const ixfe = p.readUInt16LE(4);
        const val = p.readDoubleLE(6);
        setCell(rw, col, toNumericOrDate(val, ixfe));
      } else if (record.type === BIFF_RK && p.length >= 10) {
        const rw = p.readUInt16LE(0) + 1;
        const col = p.readUInt16LE(2) + 1;
        const ixfe = p.readUInt16LE(4);
        const val = decodeRkNumber(p.readUInt32LE(6));
        setCell(rw, col, toNumericOrDate(val, ixfe));
      } else if (record.type === BIFF_MULRK && p.length >= 12) {
        const rw = p.readUInt16LE(0) + 1;
        const colFirst = p.readUInt16LE(2);
        const colLast = p.readUInt16LE(p.length - 2);
        const count = Math.min(colLast - colFirst + 1, Math.floor((p.length - 6) / 6));
        for (let k = 0; k < count; k += 1) {
          const entryOff = 4 + k * 6;
          const ixfe = p.readUInt16LE(entryOff);
          const rk = p.readUInt32LE(entryOff + 2);
          setCell(rw, colFirst + k + 1, toNumericOrDate(decodeRkNumber(rk), ixfe));
        }
      } else if (record.type === BIFF_BOOLERR && p.length >= 8) {
        const rw = p.readUInt16LE(0) + 1;
        const col = p.readUInt16LE(2) + 1;
        const bBoolErr = p[6]!;
        const fError = p[7]!;
        if (fError === 0) {
          setCell(rw, col, bBoolErr !== 0);
        }
      } else if (record.type === BIFF_FORMULA && p.length >= 14) {
        const rw = p.readUInt16LE(0) + 1;
        const col = p.readUInt16LE(2) + 1;
        const ixfe = p.readUInt16LE(4);
        if (p[12] === 0xff && p[13] === 0xff) {
          const kindByte = p[6]!;
          if (kindByte === 0x00) {
            pendingFormula = { rw, col };
          } else if (kindByte === 0x01) {
            setCell(rw, col, p[8] !== 0);
          } else if (kindByte === 0x03) {
            setCell(rw, col, "");
          }
        } else {
          const val = p.readDoubleLE(6);
          setCell(rw, col, toNumericOrDate(val, ixfe));
        }
      } else if (record.type === BIFF_MERGECELLS && p.length >= 2) {
        const cmcs = p.readUInt16LE(0);
        for (let i = 0; i < cmcs && 2 + (i + 1) * 8 <= p.length; i += 1) {
          const off = 2 + i * 8;
          const r1 = p.readUInt16LE(off) + 1;
          const r2 = p.readUInt16LE(off + 2) + 1;
          const c1 = p.readUInt16LE(off + 4) + 1;
          const c2 = p.readUInt16LE(off + 6) + 1;
          merges.push({
            r1: Math.min(r1, r2),
            c1: Math.min(c1, c2),
            r2: Math.max(r1, r2),
            c2: Math.max(c1, c2),
          });
        }
      }
    }

    sheets.push(
      buildParsedSheetFromSparseRows(sheetName, bs.state, sparseRows, merges, {
        trimTrailingEmptyRows,
        trimTrailingEmptyCells,
        maxColumnsPerSheet,
        maxRowsPerSheet,
        maxHtmlRows,
      }),
    );
  }

  XlsxFormatError.invariant(sheets.length > 0, "INVALID_XLSX", "Книга Excel (.xls) не содержит ни одного листа.");

  return {
    date1904,
    sheets,
    zip: {
      compressedBytes: buffer.byteLength,
      uncompressedBytes: wbBuf.byteLength,
      entryCount: cfb.entries.length,
      maxObservedRatio: 1,
    },
  };
}

/** Converts a parsed `.xls` workbook into a `@kley/base` `DocumentDigest` (`kind: "spreadsheet"`). */
export function toXlsDocumentDigest(
  parsed: XlsxParsedWorkbook,
  options: { readonly fileId?: string; readonly includeHidden?: boolean; readonly maxPreviewRows?: number } = {},
): DocumentDigest {
  return toXlsxDocumentDigest(parsed, options);
}
