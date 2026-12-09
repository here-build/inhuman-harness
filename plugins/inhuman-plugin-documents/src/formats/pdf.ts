import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from "pdf-lib";
import { extractText as extractUnpdfText, getDocumentProxy as getUnpdfDocumentProxy } from "unpdf";

import { FileFormatError, PdfFormatError } from "./errors.js";
import type { BinaryInput } from "./xlsx.js";

export { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB };

/** Creates a `pdf-lib` document with `@pdf-lib/fontkit` registered so custom TrueType fonts can be embedded with `{ subset: true }`. */
export async function createPdfDocument(): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit as unknown as Parameters<PDFDocument["registerFontkit"]>[0]);
  return doc;
}

export type PdfDocumentProxy = Awaited<ReturnType<typeof getUnpdfDocumentProxy>>;

export type PdfTextResult = {
  readonly text: string;
  readonly totalPages: number;
};

function toOwnedPdfBytes(input: BinaryInput): Uint8Array {
  return input instanceof ArrayBuffer ? new Uint8Array(input.slice(0)) : new Uint8Array(input);
}

function isBinaryInput(input: BinaryInput | PdfDocumentProxy): input is BinaryInput {
  return input instanceof Uint8Array || input instanceof ArrayBuffer;
}

function isEncryptedPdfError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "name" in error && error.name === "PasswordException") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /password|encrypt/i.test(message);
}

function toPdfParseError(error: unknown): FileFormatError {
  if (error instanceof FileFormatError) return error;
  if (isEncryptedPdfError(error)) {
    return new PdfFormatError("PDF_ENCRYPTED", "PDF защищён паролем.", { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new PdfFormatError("PDF_PARSE_ERROR", `Не удалось разобрать PDF: ${message}`, { cause: error });
}

/** Opens a `unpdf` document proxy from binary PDF bytes, translating password/parse errors into `FileFormatError`. */
export async function getPdfDocumentProxy(input: BinaryInput): Promise<PdfDocumentProxy> {
  const bytes = toOwnedPdfBytes(input);
  PdfFormatError.invariant(bytes.byteLength > 0, "PDF_PARSE_ERROR", "Файл PDF пуст.");
  try {
    return await getUnpdfDocumentProxy(bytes);
  } catch (error) {
    throw toPdfParseError(error);
  }
}

/**
 * Extracts merged plain text and page count from a PDF buffer or opened `PdfDocumentProxy` via `unpdf`.
 * Raises `FileFormatError` (`PDF_ENCRYPTED` or `PDF_PARSE_ERROR`) on password-protected or malformed PDFs.
 */
export async function extractPdfText(input: BinaryInput | PdfDocumentProxy): Promise<PdfTextResult> {
  try {
    if (isBinaryInput(input)) {
      const bytes = toOwnedPdfBytes(input);
      PdfFormatError.invariant(bytes.byteLength > 0, "PDF_PARSE_ERROR", "Файл PDF пуст.");
      const { text, totalPages } = await extractUnpdfText(bytes, { mergePages: true });
      return { text, totalPages };
    }
    const { text, totalPages } = await extractUnpdfText(input, { mergePages: true });
    return { text, totalPages };
  } catch (error) {
    throw toPdfParseError(error);
  }
}
