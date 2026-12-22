/** Parsing outcome codes shared across format extractors and digest builders. */
export const fileParsedCodes = ["ok", "too-large", "encrypted", "broken", "unsupported"] as const;
export type FileParsed = (typeof fileParsedCodes)[number];

export function isFileParsed(value: unknown): value is FileParsed {
  return typeof value === "string" && (fileParsedCodes as readonly string[]).includes(value);
}

export type DocumentDigestKind = "pdf" | "office" | "doc" | "spreadsheet" | "image" | "archive" | "text" | "other";
export type DocumentDigestStatus =
  | "ok"
  | "needs_ocr"
  | "encrypted"
  | "too-large"
  | "broken"
  | "unsupported"
  | "ready"
  | "partial"
  | "failed";
export type DocumentDigestPageMode = "digital" | "vision" | "scan_needed";

/** Normalized page region `[x0, y0, x1, y1]` in `[0..1]` coordinates (or page points). */
export type DocumentDigestBBox = readonly [number, number, number, number];

export type DocumentDigestBlock = {
  readonly id?: string;
  readonly kind?: "heading" | "paragraph" | "table" | "caption" | "other";
  readonly text: string;
  readonly bbox?: DocumentDigestBBox;
  readonly startOffset: number;
  readonly endOffset: number;
};

export type DocumentDigestPage = {
  readonly page: number;
  readonly width?: number;
  readonly height?: number;
  readonly mode: DocumentDigestPageMode;
  readonly text: string;
  readonly blocks?: readonly DocumentDigestBlock[];
};

export type DocumentDigestOffsetEntry = {
  readonly page: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly bbox?: DocumentDigestBBox;
};

export type DocumentDigestSheet = {
  readonly name: string;
  readonly hidden?: boolean;
  readonly html?: string;
  readonly rowCount: number;
  readonly colCount: number;
  readonly headers?: readonly string[];
  readonly previewRows?: readonly (readonly (string | number | boolean | null)[])[];
  readonly text?: string;
};

export type DocumentDigestSection = {
  readonly section?: string;
  readonly title?: string;
  readonly level?: number;
  readonly startOffset?: number;
  readonly endOffset?: number;
  readonly html?: string;
  readonly text: string;
};

export type DocumentDigestArchiveEntry = {
  readonly relativePath: string;
  readonly name: string;
  readonly size: number;
  readonly sha256?: string;
  readonly mime?: string;
  readonly format?: string;
  readonly nestedFileId?: string;
};

/** Unified structured representation of a parsed document for reading, inspection, and quote grounding. */
export type DocumentDigest = {
  readonly version: 1;
  readonly fileId?: string;
  readonly kind: DocumentDigestKind;
  readonly status: DocumentDigestStatus;
  readonly parsed?: FileParsed;
  readonly error?: string;
  readonly pageCount?: number;
  readonly pages?: readonly DocumentDigestPage[];
  readonly scanNeededPages?: readonly number[];
  readonly continuousText?: string;
  readonly offsetMap?: readonly DocumentDigestOffsetEntry[];
  readonly sheets?: readonly DocumentDigestSheet[];
  readonly sections?: readonly DocumentDigestSection[];
  readonly archiveEntries?: readonly DocumentDigestArchiveEntry[];
  readonly fullText: string;
  readonly totalChars?: number;
  readonly charOffset?: number;
  readonly truncated?: boolean;
  readonly nextCharOffset?: number;
};

/** Page region reference for PDF quote crops. */
export type FilePdfRegion = {
  readonly page: number;
  readonly bbox: DocumentDigestBBox;
  readonly cropBlobId?: string;
};
