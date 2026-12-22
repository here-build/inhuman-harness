import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { inflateRawSync } from "node:zlib";
import type { DocumentDigest, FileParsed } from "../types.js";
import { z } from "zod";

import { parseCfbBuffer } from "./cfb.js";
import { tryParseSpreadsheetNative } from "./doc-engine-client.js";
import { parseDocxBuffer, toDocxDocumentDigest } from "./docx.js";
import { FileFormatError, OleFormatError, ZipFormatError } from "./errors.js";
import { parseOdsBuffer, parseOdtBuffer, toOdsDocumentDigest, toOdtDocumentDigest } from "./odf.js";
import { parseDocBuffer, toDocDocumentDigest } from "./ole-doc.js";
import { extractPdfText } from "./pdf.js";
import { extractPdfDigest } from "./pdf-digest.js";
import { parseImageDigest } from "./pdf-render.js";
import { decodePlainText, extractRtfText } from "./text-extract.js";
import { parseXlsBuffer, toXlsDocumentDigest } from "./xls.js";
import { parseXlsbBuffer, toXlsbDocumentDigest } from "./xlsb.js";
import { DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES, parseXlsxBuffer, toXlsxDocumentDigest, validateZipBuffer, type BinaryInput } from "./xlsx.js";
import { toZipDocumentDigest, unpackZipBuffer } from "./zip-unpack.js";

export {
  FileFormatError,
  OleFormatError,
  ZipFormatError,
  decodePlainText,
  extractPdfText,
  extractRtfText,
  parseDocBuffer,
  parseDocxBuffer,
  parseOdsBuffer,
  parseOdtBuffer,
  parseXlsBuffer,
  parseXlsbBuffer,
  toDocDocumentDigest,
  toDocxDocumentDigest,
  toOdsDocumentDigest,
  toOdtDocumentDigest,
  toXlsDocumentDigest,
  toXlsbDocumentDigest,
  toXlsxDocumentDigest,
  validateZipBuffer,
};

export type SniffedSignature = "pdf" | "zip" | "ole" | "rtf" | "png" | "jpeg" | "webp" | "gif" | "other";

export type DocumentParseKind =
  | "pdf"
  | "docx"
  | "doc"
  | "odt"
  | "xlsx"
  | "xls"
  | "xlsb"
  | "ods"
  | "zip"
  | "rtf"
  | "txt"
  | "image";

export type DocumentWorkerLimits = {
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly memoryMb: number;
  readonly maxUnpackedBytes: number;
  readonly maxTextBytes: number;
  readonly includeHiddenSheets?: boolean;
  readonly workerScript?: URL | string;
};

export const DEFAULT_DOCUMENT_LIMITS: DocumentWorkerLimits = {
  maxBytes: 25 * 1024 * 1024,
  timeoutMs: 30_000,
  memoryMb: 512,
  maxUnpackedBytes: DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES,
  maxTextBytes: 512 * 1024,
};

export type DocumentParseJob = {
  readonly kind: DocumentParseKind;
  readonly bytes: Uint8Array;
  readonly fileId?: string;
  readonly maxUnpackedBytes: number;
  readonly maxTextBytes: number;
  readonly includeHiddenSheets?: boolean;
};

export type DocumentParseResult = {
  readonly parsed: FileParsed;
  readonly text: string | null;
  readonly reason: string | null;
  readonly digest: DocumentDigest;
};

export const WorkerDocumentJobSchema = z.object({
  kind: z.enum(["pdf", "docx", "doc", "odt", "xlsx", "xls", "xlsb", "ods", "zip", "rtf", "txt", "image"]),
  bytes: z.instanceof(Uint8Array),
  fileId: z.string().optional(),
  maxUnpackedBytes: z.number().nonnegative(),
  maxTextBytes: z.number().nonnegative(),
  includeHiddenSheets: z.boolean().optional(),
});

export const WorkerDocumentOutputSchema: z.ZodType<DocumentParseResult> = z.object({
  parsed: z.enum(["ok", "too-large", "encrypted", "broken", "unsupported"]),
  text: z.string().nullable(),
  reason: z.string().nullable(),
  digest: z.custom<DocumentDigest>((v) => typeof v === "object" && v !== null && (v as { version?: unknown }).version === 1),
});

/**
 * Inspects magic bytes to classify container/file signature independently of declared MIME or extension.
 */
export function sniffFileSignature(bytes: Uint8Array): SniffedSignature {
  const head = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value);
  if (head(0, 0x25, 0x50, 0x44, 0x46) || Buffer.from(bytes.subarray(0, 1024)).includes("%PDF-")) return "pdf";
  if (head(0, 0x50, 0x4b, 0x03, 0x04) || head(0, 0x50, 0x4b, 0x05, 0x06)) return "zip";
  if (head(0, 0xd0, 0xcf, 0x11, 0xe0)) return "ole";
  if (/^\s*\{\\rtf/.test(Buffer.from(bytes.subarray(0, 64)).toString("latin1"))) return "rtf";
  if (head(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (head(0, 0xff, 0xd8, 0xff)) return "jpeg";
  if (head(0, 0x52, 0x49, 0x46, 0x46) && head(8, 0x57, 0x45, 0x42, 0x50)) return "webp";
  if (head(0, 0x47, 0x49, 0x46, 0x38)) return "gif";
  return "other";
}

const EXT_TO_KIND: Record<string, DocumentParseKind> = {
  pdf: "pdf",
  docx: "docx",
  doc: "doc",
  odt: "odt",
  xlsx: "xlsx",
  xls: "xls",
  xlsb: "xlsb",
  ods: "ods",
  zip: "zip",
  rtf: "rtf",
  txt: "txt",
  text: "txt",
  log: "txt",
  md: "txt",
  csv: "txt",
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  gif: "image",
};

const MIME_TO_KIND: Record<string, DocumentParseKind> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/msword": "doc",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-excel.sheet.binary.macroenabled.12": "xlsb",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "application/rtf": "rtf",
  "text/rtf": "rtf",
  "text/plain": "txt",
  "text/csv": "txt",
  "text/markdown": "txt",
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
};

function inspectZipContainerKind(bytes: Uint8Array): DocumentParseKind {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 22) return "zip";

  const minSearch = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minSearch; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return "zip";

  let cdCount = buf.readUInt16LE(eocdOffset + 10);
  let cdSize = buf.readUInt32LE(eocdOffset + 12);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if ((cdCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) && eocdOffset >= 20) {
    const locOffset = eocdOffset - 20;
    if (buf.readUInt32LE(locOffset) === 0x07064b50) {
      const z64Offset = Number(buf.readBigUInt64LE(locOffset + 8));
      if (Number.isSafeInteger(z64Offset) && z64Offset >= 0 && z64Offset + 56 <= locOffset && buf.readUInt32LE(z64Offset) === 0x06064b50) {
        const zCount = Number(buf.readBigUInt64LE(z64Offset + 32));
        const zSize = Number(buf.readBigUInt64LE(z64Offset + 40));
        const zCdOff = Number(buf.readBigUInt64LE(z64Offset + 48));
        if (Number.isSafeInteger(zCount) && Number.isSafeInteger(zSize) && Number.isSafeInteger(zCdOff)) {
          cdCount = zCount;
          cdSize = zSize;
          cdOffset = zCdOff;
        }
      }
    }
  }

  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > buf.length) return "zip";

  const maxInspect = Math.min(cdCount, 10_000);
  let at = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let odfMime: string | null = null;

  for (let i = 0; i < maxInspect && at + 46 <= cdEnd; i += 1) {
    if (buf.readUInt32LE(at) !== 0x02014b50) break;
    const method = buf.readUInt16LE(at + 10);
    const compressedSize = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const localHeaderOffset = buf.readUInt32LE(at + 42);
    if (at + 46 + nameLen > cdEnd) break;

    const name = buf.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    at += 46 + nameLen + extraLen + commentLen;

    if (name === "word/document.xml") return "docx";
    if (name === "xl/workbook.xml") return "xlsx";
    if (name === "xl/workbook.bin") return "xlsb";
    if (name === "mimetype" && odfMime === null && localHeaderOffset + 30 <= buf.length && buf.readUInt32LE(localHeaderOffset) === 0x04034b50) {
      const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      if (dataStart + compressedSize <= buf.length && compressedSize <= 512) {
        const raw = buf.subarray(dataStart, dataStart + compressedSize);
        try {
          const decoded =
            method === 0
              ? raw.toString("utf8")
              : method === 8
                ? inflateRawSync(raw, { maxOutputLength: 512 }).toString("utf8")
                : "";
          odfMime = decoded.trim().toLowerCase();
        } catch {
          odfMime = "";
        }
      }
    }
  }

  if (odfMime === "application/vnd.oasis.opendocument.text") return "odt";
  if (odfMime === "application/vnd.oasis.opendocument.spreadsheet") return "ods";
  return "zip";
}

export function detectDocumentKind(file: {
  readonly name?: string | null;
  readonly mime?: string;
  readonly bytes: Uint8Array;
}): { readonly kind: DocumentParseKind } | { readonly parsed: Exclude<FileParsed, "ok">; readonly reason: string } {
  if (file.bytes.length === 0) {
    return { parsed: "broken", reason: "файл пустой" };
  }

  const ext = /\.([A-Za-z0-9]+)$/.exec(file.name ?? "")?.[1]?.toLowerCase();
  const mimeNorm = file.mime?.toLowerCase().split(";")[0]?.trim() ?? "";
  const claimed = (ext && EXT_TO_KIND[ext]) ?? MIME_TO_KIND[mimeNorm] ?? null;
  const sig = sniffFileSignature(file.bytes);

  if (sig === "pdf") {
    return claimed === null || claimed === "pdf"
      ? { kind: "pdf" }
      : { parsed: "broken", reason: "содержимое PDF не совпадает с типом файла" };
  }
  if (sig === "rtf") return { kind: "rtf" };
  if (sig === "png" || sig === "jpeg" || sig === "webp" || sig === "gif") {
    return { kind: "image" };
  }
  if (sig === "zip") {
    if (claimed === "docx" || claimed === "xlsx" || claimed === "xlsb" || claimed === "odt" || claimed === "ods") {
      return { kind: claimed };
    }
    if (claimed === "zip") return { kind: "zip" };
    if (claimed === null) {
      return { kind: inspectZipContainerKind(file.bytes) };
    }
    return { parsed: "unsupported", reason: "архив данного типа не поддерживается" };
  }
  if (sig === "ole") {
    if (Buffer.from(file.bytes).includes(Buffer.from("EncryptedPackage", "utf16le"))) {
      return { parsed: "encrypted", reason: "документ защищён паролем" };
    }
    try {
      const cfb = parseCfbBuffer(file.bytes, { maxStreamBytes: 4 * 1024 * 1024 });
      if (cfb.hasStream("EncryptedPackage")) {
        return { parsed: "encrypted", reason: "документ защищён паролем" };
      }
      const hasWord = cfb.hasStream("WordDocument");
      const hasExcel = cfb.hasStream("Workbook") || cfb.hasStream("Book");

      if (claimed === "doc") {
        if (hasWord) return { kind: "doc" };
        if (hasExcel) return { parsed: "broken", reason: "содержимое XLS не совпадает с типом файла .doc" };
        return { parsed: "broken", reason: "в файле .doc отсутствует поток WordDocument" };
      }
      if (claimed === "xls") {
        if (hasExcel) return { kind: "xls" };
        if (hasWord) return { parsed: "broken", reason: "содержимое DOC не совпадает с типом файла .xls" };
        return { parsed: "broken", reason: "в файле .xls отсутствует поток Workbook/Book" };
      }
      if (claimed === null) {
        if (hasWord) return { kind: "doc" };
        if (hasExcel) return { kind: "xls" };
        return { parsed: "unsupported", reason: "формат OLE2 не поддерживается общим разборщиком" };
      }
      return { parsed: "unsupported", reason: "формат OLE2 не поддерживается общим разборщиком" };
    } catch (error) {
      if (claimed === "doc" || claimed === "xls") {
        return {
          parsed: "broken",
          reason: error instanceof Error ? error.message : "повреждённый OLE2-контейнер",
        };
      }
      return { parsed: "unsupported", reason: "формат OLE2 не поддерживается общим разборщиком" };
    }
  }
  if (claimed === "txt") return { kind: "txt" };
  if (claimed !== null) return { parsed: "broken", reason: "содержимое не совпадает с типом файла" };
  return { parsed: "unsupported", reason: "формат не разбирается" };
}

export function normalizeAndCapExtractedText(text: string, maxTextBytes: number): string {
  const tidy = text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufeff]/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const buf = Buffer.from(tidy, "utf8");
  if (buf.length <= maxTextBytes) return tidy;
  return buf.subarray(0, maxTextBytes).toString("utf8").replace(/\uFFFD+$/, "");
}

function toOwnedBytes(input: BinaryInput): Uint8Array {
  if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0));
  return input.slice();
}

function makeErrorDigest(
  kind: DocumentDigest["kind"],
  parsed: Exclude<FileParsed, "ok">,
  error: string,
  fileId?: string,
): DocumentDigest {
  const status = parsed === "too-large" ? "too-large" : parsed;
  return {
    version: 1,
    ...(fileId ? { fileId } : {}),
    kind,
    status,
    parsed,
    error,
    fullText: "",
  };
}

function digestKindFor(kind: DocumentParseKind): DocumentDigest["kind"] {
  switch (kind) {
    case "pdf":
      return "pdf";
    case "docx":
    case "doc":
    case "odt":
      return "doc";
    case "xlsx":
    case "xls":
    case "xlsb":
    case "ods":
      return "spreadsheet";
    case "zip":
      return "archive";
    case "image":
      return "image";
    case "rtf":
    case "txt":
      return "text";
  }
}

/**
 * Runs document parsing and `DocumentDigest` generation inside the current process.
 */
export async function parseDocumentInProcess(job: DocumentParseJob): Promise<DocumentParseResult> {
  const bytes = toOwnedBytes(job.bytes);
  const digestKind = digestKindFor(job.kind);

  try {
    if (job.kind === "pdf") {
      const digest = await extractPdfDigest(bytes, job.fileId ? { fileId: job.fileId } : {});
      if (digest.parsed === "encrypted" || digest.status === "encrypted") {
        return { parsed: "encrypted", text: null, reason: "PDF защищён паролем", digest };
      }
      if (digest.parsed === "broken" || digest.status === "broken") {
        return { parsed: "broken", text: null, reason: digest.error ?? "PDF не читается", digest };
      }
      const capped = normalizeAndCapExtractedText(digest.continuousText ?? digest.fullText, job.maxTextBytes);
      return { parsed: "ok", text: capped, reason: null, digest };
    }

    if (job.kind === "docx") {
      const parsedDocx = await parseDocxBuffer(bytes, {
        preflight: { maxUncompressedBytes: job.maxUnpackedBytes, maxEntryBytes: job.maxUnpackedBytes },
        ...(job.fileId ? { fileId: job.fileId } : {}),
      });
      const digest = toDocxDocumentDigest(parsedDocx, job.fileId ? { fileId: job.fileId } : {});
      const capped = normalizeAndCapExtractedText(digest.fullText, job.maxTextBytes);
      return { parsed: "ok", text: capped, reason: null, digest };
    }

    if (job.kind === "doc") {
      const parsedDoc = await parseDocBuffer(bytes, {
        ...(job.fileId ? { fileId: job.fileId } : {}),
      });
      const digest = toDocDocumentDigest(parsedDoc, job.fileId ? { fileId: job.fileId } : {});
      const capped = normalizeAndCapExtractedText(digest.fullText, job.maxTextBytes);
      return { parsed: "ok", text: capped, reason: null, digest };
    }

    if (job.kind === "odt") {
      const parsedOdt = await parseOdtBuffer(bytes, {
        preflight: { maxUncompressedBytes: job.maxUnpackedBytes, maxEntryBytes: job.maxUnpackedBytes },
        ...(job.fileId ? { fileId: job.fileId } : {}),
      });
      const digest = toOdtDocumentDigest(parsedOdt, job.fileId ? { fileId: job.fileId } : {});
      const capped = normalizeAndCapExtractedText(digest.fullText, job.maxTextBytes);
      return { parsed: "ok", text: capped, reason: null, digest };
    }

    if (job.kind === "xlsx") {
      const parsedXlsx = await parseXlsxBuffer(bytes, {
        preflight: { maxUncompressedBytes: job.maxUnpackedBytes, maxEntryBytes: job.maxUnpackedBytes },
        includeHidden: job.includeHiddenSheets ?? true,
      });
      const digest = toXlsxDocumentDigest(parsedXlsx, {
        ...(job.fileId ? { fileId: job.fileId } : {}),
        includeHidden: job.includeHiddenSheets ?? true,
      });
      const capped = normalizeAndCapExtractedText(digest.fullText, job.maxTextBytes);
      return { parsed: "ok", text: capped, reason: null, digest };
    }

    if (job.kind === "xls") {
      const parsedXls = await parseXlsBuffer(bytes, {
        includeHidden: job.includeHiddenSheets ?? true,
      });
      const digest = toXlsDocumentDigest(parsedXls, {
        ...(job.fileId ? { fileId: job.fileId } : {}),
        includeHidden: job.includeHiddenSheets ?? true,
      });
      const capped = normalizeAndCapExtractedText(digest.fullText, job.maxTextBytes);
      return { parsed: "ok", text: capped, reason: null, digest };
    }

    if (job.kind === "xlsb") {
      const parsedXlsb = await parseXlsbBuffer(bytes, {
        preflight: { maxUncompressedBytes: job.maxUnpackedBytes, maxEntryBytes: job.maxUnpackedBytes },
        includeHidden: job.includeHiddenSheets ?? true,
      });
      const digest = toXlsbDocumentDigest(parsedXlsb, {
        ...(job.fileId ? { fileId: job.fileId } : {}),
        includeHidden: job.includeHiddenSheets ?? true,
      });
      const capped = normalizeAndCapExtractedText(digest.fullText, job.maxTextBytes);
      return { parsed: "ok", text: capped, reason: null, digest };
    }

    if (job.kind === "ods") {
      const parsedOds = await parseOdsBuffer(bytes, {
        preflight: { maxUncompressedBytes: job.maxUnpackedBytes, maxEntryBytes: job.maxUnpackedBytes },
        includeHidden: job.includeHiddenSheets ?? true,
      });
      const digest = toOdsDocumentDigest(parsedOds, {
        ...(job.fileId ? { fileId: job.fileId } : {}),
        includeHidden: job.includeHiddenSheets ?? true,
      });
      const capped = normalizeAndCapExtractedText(digest.fullText, job.maxTextBytes);
      return { parsed: "ok", text: capped, reason: null, digest };
    }

    if (job.kind === "zip") {
      const unpacked = await unpackZipBuffer(bytes, {
        maxUncompressedBytes: job.maxUnpackedBytes,
        maxEntryBytes: job.maxUnpackedBytes,
      });
      const digest = toZipDocumentDigest(unpacked, job.fileId ? { fileId: job.fileId } : {});
      const capped = normalizeAndCapExtractedText(digest.fullText, job.maxTextBytes);
      return { parsed: "ok", text: capped, reason: null, digest };
    }

    if (job.kind === "image") {
      const digest = await parseImageDigest(bytes, job.fileId ? { fileId: job.fileId } : {});
      if (digest.parsed === "broken" || digest.status === "broken") {
        return { parsed: "broken", text: null, reason: digest.error ?? "изображение не читается", digest };
      }
      return { parsed: "ok", text: "", reason: null, digest };
    }

    const rawText = job.kind === "rtf" ? extractRtfText(bytes) : decodePlainText(bytes);
    const capped = normalizeAndCapExtractedText(rawText, job.maxTextBytes);
    const digest: DocumentDigest = {
      version: 1,
      ...(job.fileId ? { fileId: job.fileId } : {}),
      kind: "text",
      status: "ok",
      parsed: "ok",
      fullText: capped,
    };
    return { parsed: "ok", text: capped, reason: null, digest };
  } catch (error) {
    if (error instanceof OleFormatError) {
      if (error.code === "OLE_ENCRYPTED") {
        return { parsed: "encrypted", text: null, reason: error.message, digest: makeErrorDigest(digestKind, "encrypted", error.message, job.fileId) };
      }
      return { parsed: "broken", text: null, reason: error.message, digest: makeErrorDigest(digestKind, "broken", error.message, job.fileId) };
    }
    if (error instanceof ZipFormatError) {
      if (error.code === "ZIP_ENCRYPTED") {
        const reason = "архив зашифрован паролем";
        return { parsed: "encrypted", text: null, reason, digest: makeErrorDigest(digestKind, "encrypted", reason, job.fileId) };
      }
      if (error.code === "ZIP_BOMB" || error.code === "ZIP_ENTRY_TOO_LARGE" || error.code === "ZIP_ARCHIVE_TOO_LARGE") {
        const reason = "архив слишком велик после распаковки";
        return { parsed: "broken", text: null, reason, digest: makeErrorDigest(digestKind, "broken", reason, job.fileId) };
      }
      return { parsed: "broken", text: null, reason: error.message, digest: makeErrorDigest(digestKind, "broken", error.message, job.fileId) };
    }
    if (error instanceof FileFormatError) {
      if (error.code === "PDF_ENCRYPTED") {
        const reason = "PDF защищён паролем";
        return { parsed: "encrypted", text: null, reason, digest: makeErrorDigest(digestKind, "encrypted", reason, job.fileId) };
      }
      return { parsed: "broken", text: null, reason: error.message, digest: makeErrorDigest(digestKind, "broken", error.message, job.fileId) };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (/password|encrypt/i.test(message)) {
      const reason = "файл защищён паролем";
      return { parsed: "encrypted", text: null, reason, digest: makeErrorDigest(digestKind, "encrypted", reason, job.fileId) };
    }
    const reason = `файл не читается: ${message.slice(0, 200)}`;
    return { parsed: "broken", text: null, reason, digest: makeErrorDigest(digestKind, "broken", reason, job.fileId) };
  }
}

const MAX_PARALLEL_WORKERS = 2;
let activeWorkers = 0;
const workerWaitQueue: Array<() => void> = [];

async function acquireWorkerSlot(): Promise<void> {
  if (activeWorkers < MAX_PARALLEL_WORKERS) {
    activeWorkers += 1;
    return;
  }
  await new Promise<void>((resolve) => workerWaitQueue.push(resolve));
}

function releaseWorkerSlot(): void {
  const next = workerWaitQueue.shift();
  if (next) next();
  else activeWorkers -= 1;
}

export type WorkerRunOptions<TOutput> = {
  readonly workerScript: URL | string;
  readonly workerData: unknown;
  readonly outputSchema: z.ZodType<TOutput>;
  readonly timeoutMs: number;
  readonly memoryMb: number;
  readonly onTimeout: () => TOutput;
  readonly onOom: () => TOutput;
  readonly onError: (message: string) => TOutput;
  readonly onInvalidOutput: () => TOutput;
  readonly onExitWithoutMessage: () => TOutput;
};

/**
 * Executes a `worker_thread` task bounded by a concurrency semaphore (`MAX_PARALLEL = 2`),
 * timeout, V8 heap ceiling (`maxOldGenerationSizeMb`), and Zod output validation.
 */
export async function runWorkerWithLimits<TOutput>(options: WorkerRunOptions<TOutput>): Promise<TOutput> {
  await acquireWorkerSlot();
  try {
    return await new Promise<TOutput>((resolve) => {
      let worker: Worker | undefined;
      let settled = false;

      const finish = (result: TOutput) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void worker?.terminate();
        resolve(result);
      };

      const timer = setTimeout(() => finish(options.onTimeout()), options.timeoutMs);

      try {
        worker = new Worker(options.workerScript, {
          workerData: options.workerData,
          resourceLimits: {
            maxOldGenerationSizeMb: options.memoryMb,
            maxYoungGenerationSizeMb: 64,
            stackSizeMb: 4,
          },
          stdout: true,
          stderr: true,
        });
      } catch (error) {
        finish(options.onError(error instanceof Error ? error.message : String(error)));
        return;
      }

      worker.on("message", (message: unknown) => {
        const parsed = options.outputSchema.safeParse(message);
        if (parsed.success) finish(parsed.data);
        else finish(options.onInvalidOutput());
      });

      worker.on("error", (error: Error) => {
        if ("code" in error && error.code === "ERR_WORKER_OUT_OF_MEMORY") {
          finish(options.onOom());
        } else {
          finish(options.onError(error.message));
        }
      });

      worker.on("exit", () => finish(options.onExitWithoutMessage()));
    });
  } finally {
    releaseWorkerSlot();
  }
}

const DOC_WORKER_JS = new URL("./document-worker.js", import.meta.url);
const DOC_WORKER_TS = new URL("./document-worker.ts", import.meta.url);

const WORKER_MAX_JOBS = 64;
const WORKER_IDLE_TTL_MS = 60_000;

type PooledDocWorker = {
  readonly worker: Worker;
  readonly key: string;
  jobsRun: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
};

const idleDocWorkers: PooledDocWorker[] = [];
let nextPoolJobId = 1;

function destroyPooledWorker(entry: PooledDocWorker): void {
  if (entry.idleTimer !== undefined) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  const idx = idleDocWorkers.indexOf(entry);
  if (idx !== -1) idleDocWorkers.splice(idx, 1);
  void entry.worker.terminate();
}

export async function disposeDocumentWorkerPool(): Promise<void> {
  const workers = idleDocWorkers.splice(0, idleDocWorkers.length);
  await Promise.all(
    workers.map((entry) => {
      if (entry.idleTimer !== undefined) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      return entry.worker.terminate();
    }),
  );
}

function borrowPooledWorker(workerScript: URL, memoryMb: number): PooledDocWorker {
  const key = `${workerScript.href}\0${memoryMb}`;
  const idx = idleDocWorkers.findIndex((entry) => entry.key === key);
  if (idx !== -1) {
    const entry = idleDocWorkers.splice(idx, 1)[0]!;
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.worker.ref();
    return entry;
  }
  const worker = new Worker(workerScript, {
    workerData: { pooled: true },
    resourceLimits: {
      maxOldGenerationSizeMb: memoryMb,
      maxYoungGenerationSizeMb: 64,
      stackSizeMb: 4,
    },
    stdout: true,
    stderr: true,
  });
  return { worker, key, jobsRun: 0, idleTimer: undefined };
}

function returnPooledWorker(entry: PooledDocWorker): void {
  if (entry.jobsRun >= WORKER_MAX_JOBS || idleDocWorkers.length >= MAX_PARALLEL_WORKERS) {
    void entry.worker.terminate();
    return;
  }
  entry.worker.unref();
  entry.idleTimer = setTimeout(() => destroyPooledWorker(entry), WORKER_IDLE_TTL_MS);
  entry.idleTimer.unref();
  idleDocWorkers.push(entry);
}

async function runPooledDocumentWorker(options: {
  readonly workerScript: URL;
  readonly job: DocumentParseJob;
  readonly timeoutMs: number;
  readonly memoryMb: number;
  readonly onTimeout: () => DocumentParseResult;
  readonly onOom: () => DocumentParseResult;
  readonly onError: (message: string) => DocumentParseResult;
  readonly onInvalidOutput: () => DocumentParseResult;
  readonly onExitWithoutMessage: () => DocumentParseResult;
}): Promise<DocumentParseResult> {
  await acquireWorkerSlot();
  try {
    return await new Promise<DocumentParseResult>((resolve) => {
      let entry: PooledDocWorker | undefined;
      let settled = false;
      const jobId = nextPoolJobId++;

      const cleanupListeners = (): void => {
        if (entry === undefined) return;
        entry.worker.off("message", onMessage);
        entry.worker.off("error", onError);
        entry.worker.off("exit", onExit);
      };

      const finish = (result: DocumentParseResult, reusable: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        if (entry !== undefined) {
          if (reusable) {
            entry.jobsRun += 1;
            returnPooledWorker(entry);
          } else {
            destroyPooledWorker(entry);
          }
        }
        resolve(result);
      };

      const onMessage = (envelope: unknown): void => {
        if (
          typeof envelope !== "object" ||
          envelope === null ||
          !("id" in envelope) ||
          (envelope as { id: unknown }).id !== jobId ||
          !("output" in envelope)
        ) {
          return;
        }
        const parsed = WorkerDocumentOutputSchema.safeParse((envelope as { output: unknown }).output);
        if (parsed.success) finish(parsed.data, true);
        else finish(options.onInvalidOutput(), false);
      };

      const onError = (error: Error): void => {
        if ("code" in error && error.code === "ERR_WORKER_OUT_OF_MEMORY") {
          finish(options.onOom(), false);
        } else {
          finish(options.onError(error.message), false);
        }
      };

      const onExit = (): void => finish(options.onExitWithoutMessage(), false);

      const timer = setTimeout(() => finish(options.onTimeout(), false), options.timeoutMs);

      try {
        entry = borrowPooledWorker(options.workerScript, options.memoryMb);
      } catch (error) {
        finish(options.onError(error instanceof Error ? error.message : String(error)), false);
        return;
      }

      entry.worker.on("message", onMessage);
      entry.worker.on("error", onError);
      entry.worker.on("exit", onExit);
      entry.worker.postMessage({ id: jobId, job: options.job });
    });
  } finally {
    releaseWorkerSlot();
  }
}

/**
 * Parses a file inside an isolated `worker_thread` with memory/time limits and returns a `DocumentDigest` + extracted text.
 */
export async function parseDocumentInWorker(
  file: { readonly name?: string | null; readonly mime?: string; readonly bytes: Uint8Array; readonly fileId?: string },
  limits: Partial<DocumentWorkerLimits> = {},
): Promise<DocumentParseResult> {
  const effective: DocumentWorkerLimits = { ...DEFAULT_DOCUMENT_LIMITS, ...limits };
  if (file.bytes.length > effective.maxBytes) {
    const reason = `файл больше ${Math.round(effective.maxBytes / (1024 * 1024))} МБ: сохранён без разбора`;
    return {
      parsed: "too-large",
      text: null,
      reason,
      digest: makeErrorDigest("other", "too-large", reason, file.fileId),
    };
  }

  const detected = detectDocumentKind(file);
  if ("parsed" in detected) {
    return {
      parsed: detected.parsed,
      text: null,
      reason: detected.reason,
      digest: makeErrorDigest("other", detected.parsed, detected.reason, file.fileId),
    };
  }

  const digestKind = digestKindFor(detected.kind);
  const workerScript = effective.workerScript ?? (existsSync(DOC_WORKER_JS) ? DOC_WORKER_JS : DOC_WORKER_TS);
  const broken = (reason: string): DocumentParseResult => ({
    parsed: "broken",
    text: null,
    reason,
    digest: makeErrorDigest(digestKind, "broken", reason, file.fileId),
  });

  const job: DocumentParseJob = {
    kind: detected.kind,
    bytes: file.bytes,
    ...(file.fileId ? { fileId: file.fileId } : {}),
    maxUnpackedBytes: effective.maxUnpackedBytes,
    maxTextBytes: effective.maxTextBytes,
    ...(effective.includeHiddenSheets !== undefined ? { includeHiddenSheets: effective.includeHiddenSheets } : {}),
  };

  if (
    effective.workerScript === undefined &&
    (detected.kind === "xlsx" || detected.kind === "xls" || detected.kind === "xlsb" || detected.kind === "ods")
  ) {
    const native = await tryParseSpreadsheetNative({
      kind: detected.kind,
      bytes: file.bytes,
      ...(file.fileId ? { fileId: file.fileId } : {}),
      maxUnpackedBytes: effective.maxUnpackedBytes,
      includeHidden: effective.includeHiddenSheets ?? true,
      timeoutMs: effective.timeoutMs,
    });
    if (native.status === "ok") {
      const capped = normalizeAndCapExtractedText(native.digest.fullText, effective.maxTextBytes);
      return { parsed: "ok", text: capped, reason: null, digest: native.digest };
    }
    if (native.status === "error") {
      if (native.code === "ZIP_ENCRYPTED" || native.code === "ENCRYPTED") {
        return {
          parsed: "encrypted",
          text: null,
          reason: native.error,
          digest: makeErrorDigest(digestKind, "encrypted", native.error, file.fileId),
        };
      }
      return broken(native.error);
    }
  }

  if (effective.workerScript === undefined && workerScript instanceof URL) {
    return runPooledDocumentWorker({
      workerScript,
      job,
      timeoutMs: effective.timeoutMs,
      memoryMb: effective.memoryMb,
      onTimeout: () => broken(`разбор не уложился в ${Math.round(effective.timeoutMs / 1000)} с и прерван`),
      onOom: () => broken("разбору не хватило памяти"),
      onError: (msg) => broken(`разбор упал: ${msg}`),
      onInvalidOutput: () => broken("разбор вернул непонятный ответ"),
      onExitWithoutMessage: () => broken("разбор завершился без ответа"),
    });
  }

  return runWorkerWithLimits({
    workerScript,
    workerData: job,
    outputSchema: WorkerDocumentOutputSchema,
    timeoutMs: effective.timeoutMs,
    memoryMb: effective.memoryMb,
    onTimeout: () => broken(`разбор не уложился в ${Math.round(effective.timeoutMs / 1000)} с и прерван`),
    onOom: () => broken("разбору не хватило памяти"),
    onError: (msg) => broken(`разбор упал: ${msg}`),
    onInvalidOutput: () => broken("разбор вернул непонятный ответ"),
    onExitWithoutMessage: () => broken("разбор завершился без ответа"),
  });
}

export type SliceDocumentDigestOptions = {
  readonly pageStart?: number;
  readonly pageEnd?: number;
  readonly sheet?: string;
  readonly charOffset?: number;
  readonly maxChars: number;
};

/**
 * Slices a `DocumentDigest` by page range, spreadsheet sheet name, or character offset and caps `fullText` to `maxChars`.
 * Always preserves `scanNeededPages` computed from the full unsliced `digest.pages` and strips `continuousText`
 * whenever any page, sheet, or offset slice is active.
 */
export function sliceDocumentDigest(digest: DocumentDigest, options: SliceDocumentDigestOptions): DocumentDigest {
  let pages = digest.pages;
  let sheets = digest.sheets;
  let fullText = digest.fullText;
  const scanNeededFromPages = (digest.pages ?? []).filter((p) => p.mode === "scan_needed").map((p) => p.page);
  const scanNeededPages =
    scanNeededFromPages.length > 0 ? scanNeededFromPages : (digest.scanNeededPages ?? []);
  const hasPageSlice = options.pageStart !== undefined || options.pageEnd !== undefined;

  if (pages !== undefined && hasPageSlice) {
    const start = Math.max(1, options.pageStart ?? 1);
    const end = Math.max(start, options.pageEnd ?? (digest.pageCount ?? pages.length));
    pages = pages.filter((p) => p.page >= start && p.page <= end);
    fullText = pages.map((p) => p.text).join("\n\n");
  }

  if (sheets !== undefined && options.sheet !== undefined) {
    sheets = sheets.filter((s) => s.name === options.sheet);
    fullText = sheets.map((s) => (s.text ? `=== ${s.name} ===\n${s.text}` : s.name)).join("\n\n");
  }

  const totalChars = fullText.length;
  const charOffset = Math.max(0, Math.min(totalChars, Math.trunc(options.charOffset ?? 0)));
  const trimmed = fullText.slice(charOffset, charOffset + options.maxChars);
  const truncated = charOffset + trimmed.length < totalChars;
  const { continuousText, ...rest } = digest;
  return {
    ...rest,
    ...(pages !== undefined ? { pages } : {}),
    ...(scanNeededPages.length > 0 ? { scanNeededPages } : {}),
    ...(sheets !== undefined ? { sheets } : {}),
    ...(continuousText !== undefined && !hasPageSlice && options.sheet === undefined && charOffset === 0
      ? { continuousText: continuousText.slice(0, options.maxChars) }
      : {}),
    fullText: trimmed,
    ...(truncated || charOffset > 0
      ? {
          totalChars,
          charOffset,
          truncated,
          ...(truncated ? { nextCharOffset: charOffset + trimmed.length } : {}),
        }
      : {}),
  };
}

export type ReadDocumentDigestInput = {
  readonly name: string;
  readonly mime?: string;
  readonly bytes: Uint8Array;
  readonly fileId?: string;
  readonly pageStart?: number;
  readonly pageEnd?: number;
  readonly sheet?: string;
  readonly charOffset?: number;
  readonly maxChars?: number;
  readonly includeHiddenSheets?: boolean;
  readonly allowPlainTextFallback?: boolean;
};

function extensionOfName(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

/**
 * Unified document reader: detects document kind, parses inside an isolated worker (or decodes UTF-8 plain text
 * when `allowPlainTextFallback` is enabled), and applies `sliceDocumentDigest`.
 */
export async function readDocumentDigest(input: ReadDocumentDigestInput): Promise<DocumentDigest> {
  const ext = extensionOfName(input.name);
  const mime = (input.mime ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  const maxChars = Math.max(200, Math.min(200_000, input.maxChars ?? 60_000));
  const charOffset = input.charOffset !== undefined ? Math.max(0, Math.trunc(input.charOffset)) : 0;
  const detected = detectDocumentKind({ name: input.name, mime, bytes: input.bytes });

  if ("kind" in detected) {
    const result = await parseDocumentInWorker(
      {
        name: input.name,
        mime,
        bytes: input.bytes,
        ...(input.fileId ? { fileId: input.fileId } : {}),
      },
      {
        maxUnpackedBytes: DEFAULT_DOCUMENT_LIMITS.maxUnpackedBytes,
        maxTextBytes: DEFAULT_DOCUMENT_LIMITS.maxTextBytes,
        includeHiddenSheets: input.includeHiddenSheets ?? true,
      },
    );
    return sliceDocumentDigest(result.digest, {
      ...(input.pageStart !== undefined ? { pageStart: input.pageStart } : {}),
      ...(input.pageEnd !== undefined ? { pageEnd: input.pageEnd } : {}),
      ...(input.sheet !== undefined ? { sheet: input.sheet } : {}),
      ...(charOffset > 0 ? { charOffset } : {}),
      maxChars,
    });
  }

  if (
    (input.allowPlainTextFallback ?? true) &&
    detected.parsed === "unsupported" &&
    (mime.startsWith("text/") ||
      mime === "application/json" ||
      ext === ".json" ||
      ext === ".csv" ||
      ext === ".txt" ||
      ext === ".md")
  ) {
    const fullText = new TextDecoder("utf-8", { fatal: false }).decode(input.bytes);
    return sliceDocumentDigest(
      {
        version: 1,
        ...(input.fileId ? { fileId: input.fileId } : {}),
        kind: "text",
        status: "ok",
        parsed: "ok",
        fullText,
      },
      {
        ...(charOffset > 0 ? { charOffset } : {}),
        maxChars,
      },
    );
  }

  return makeErrorDigest("other", detected.parsed, detected.reason, input.fileId);
}
