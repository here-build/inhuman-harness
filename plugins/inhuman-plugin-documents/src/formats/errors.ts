import { ErrorWithInvariant } from "@inhuman.tools/error-with-invariant";

export type ZipFormatErrorCode =
  | "INVALID_ZIP"
  | "ZIP_ENCRYPTED"
  | "ZIP_UNSAFE_PATH"
  | "ZIP_ENTRY_LIMIT"
  | "ZIP_ENTRY_TOO_LARGE"
  | "ZIP_ARCHIVE_TOO_LARGE"
  | "ZIP_BOMB";

export type XlsxFormatErrorCode = "INVALID_XLSX";

export type CsvFormatErrorCode = "CSV_BINARY" | "CSV_PARSE_ERROR" | "CSV_HEADER_ERROR" | "CSV_ROW_LIMIT";

export type PdfFormatErrorCode =
  | "PDF_FONT_REQUIRED"
  | "PDF_INVALID_INPUT"
  | "PDF_ENCRYPTED"
  | "PDF_PARSE_ERROR"
  | "UNSUPPORTED_VISUAL_KIND";

export type XmlFormatErrorCode = "XML_PARSE_ERROR";

export type S3BlobErrorCode = "S3_INVALID_CONFIG" | "S3_INVALID_KEY" | "S3_REQUEST_FAILED" | "S3_PRESIGN_INVALID";

export type TextFormatErrorCode = "RTF_INVALID_INPUT" | "TEXT_BINARY_INPUT";

export type OleFormatErrorCode = "OLE_INVALID_INPUT" | "OLE_ENCRYPTED";

export type FileFormatErrorCode =
  | ZipFormatErrorCode
  | XlsxFormatErrorCode
  | CsvFormatErrorCode
  | PdfFormatErrorCode
  | XmlFormatErrorCode
  | S3BlobErrorCode
  | TextFormatErrorCode
  | OleFormatErrorCode;

export type FileFormatErrorOptions = {
  readonly cause?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
};

/** Typed domain error raised across `@kley/file-formats` parsers, writers, and blob clients. */
export class FileFormatError extends ErrorWithInvariant {
  override readonly name: string = "FileFormatError";
  readonly code: FileFormatErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: FileFormatErrorCode, message: string, options?: FileFormatErrorOptions) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    if (options?.details !== undefined) this.details = options.details;
  }

  static override invariant<
    T extends new (code: never, message: string, options?: FileFormatErrorOptions) => FileFormatError,
  >(
    this: T,
    condition: unknown,
    code: ConstructorParameters<T>[0],
    message: string | (() => string),
    options?: FileFormatErrorOptions,
  ): asserts condition {
    if (condition) return;
    throw new this(code, typeof message === "function" ? message() : message, options);
  }
}

/** Domain error for ZIP container validation and decompression limits. */
export class ZipFormatError extends FileFormatError {
  declare readonly code: ZipFormatErrorCode;

  constructor(code: ZipFormatErrorCode, message: string, options?: FileFormatErrorOptions) {
    super(code, message, options);
  }
}

/** Domain error for Excel (`.xlsx`) workbook parsing and generation. */
export class XlsxFormatError extends FileFormatError {
  declare readonly code: XlsxFormatErrorCode;

  constructor(code: XlsxFormatErrorCode, message: string, options?: FileFormatErrorOptions) {
    super(code, message, options);
  }
}

/** Domain error for CSV encoding detection, streaming, and header parsing. */
export class CsvFormatError extends FileFormatError {
  declare readonly code: CsvFormatErrorCode;

  constructor(code: CsvFormatErrorCode, message: string, options?: FileFormatErrorOptions) {
    super(code, message, options);
  }
}

/** Domain error for PDF generation and text extraction. */
export class PdfFormatError extends FileFormatError {
  declare readonly code: PdfFormatErrorCode;

  constructor(code: PdfFormatErrorCode, message: string, options?: FileFormatErrorOptions) {
    super(code, message, options);
  }
}

/** Domain error for XML SAX parsing. */
export class XmlFormatError extends FileFormatError {
  declare readonly code: XmlFormatErrorCode;

  constructor(code: XmlFormatErrorCode, message: string, options?: FileFormatErrorOptions) {
    super(code, message, options);
  }
}

/** Domain error for S3 client configuration, key validation, presigning, and HTTP failures. */
export class S3BlobError extends FileFormatError {
  declare readonly code: S3BlobErrorCode;

  constructor(code: S3BlobErrorCode, message: string, options?: FileFormatErrorOptions) {
    super(code, message, options);
  }
}

/** Domain error for RTF and plain text decoding. */
export class TextFormatError extends FileFormatError {
  declare readonly code: TextFormatErrorCode;

  constructor(code: TextFormatErrorCode, message: string, options?: FileFormatErrorOptions) {
    super(code, message, options);
  }
}

/** Domain error for OLE2/CFB container and legacy `.doc`/`.xls` parsing. */
export class OleFormatError extends FileFormatError {
  declare readonly code: OleFormatErrorCode;

  constructor(code: OleFormatErrorCode, message: string, options?: FileFormatErrorOptions) {
    super(code, message, options);
  }
}
