import type { UserAttachmentKind, UserAttachmentMeta } from "@inhuman.tools/harness-model";

import { detectCsvEncoding } from "./formats/csv.js";
import { detectDocumentKind, parseDocumentInWorker, type DocumentParseKind } from "./formats/document.js";
import { renderVisualDocumentPage } from "./formats/pdf-render.js";
import type { DocumentDigest } from "./types.js";

export type DocumentAttachmentPreview = {
  readonly bytes: Uint8Array;
  readonly mime: "image/webp" | "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
};

export type DocumentAttachmentEnrichResult = {
  readonly kind?: UserAttachmentKind;
  readonly mime?: string;
  readonly summary?: string;
  readonly meta?: UserAttachmentMeta;
  readonly preview?: DocumentAttachmentPreview;
};

export type DocumentAttachmentEnricher = (input: {
  readonly sessionId: string;
  readonly name: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
}) => Promise<DocumentAttachmentEnrichResult | null>;

function mapParseKindToAttachmentKind(kind: DocumentParseKind, name: string): UserAttachmentKind {
  switch (kind) {
    case "pdf":
    case "docx":
    case "doc":
    case "odt":
    case "xlsx":
    case "xls":
    case "ods":
    case "zip":
    case "rtf":
      return kind;
    case "xlsb":
      return "xls";
    case "txt": {
      const lower = name.toLowerCase();
      if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
      if (lower.endsWith(".csv") || lower.endsWith(".tsv")) return "csv";
      return "text";
    }
    case "image":
      return "binary";
  }
}

function summarizeDigest(digest: DocumentDigest): { readonly summary?: string; readonly meta?: UserAttachmentMeta } {
  if (digest.parsed && digest.parsed !== "ok") {
    return {
      summary: digest.error ? `${digest.parsed}: ${digest.error}`.slice(0, 512) : digest.parsed,
    };
  }

  const meta: {
    pageCount?: number;
    scanNeededPages?: number[];
    sheets?: string[];
    sections?: string[];
    archiveEntries?: number;
  } = {};
  const parts: string[] = [];

  if (typeof digest.pageCount === "number" && digest.pageCount > 0) {
    meta.pageCount = digest.pageCount;
    const scanPages = (digest.scanNeededPages ?? []).slice(0, 500);
    if (scanPages.length > 0) {
      meta.scanNeededPages = scanPages;
      parts.push(`${digest.pageCount} pages (${scanPages.length} scan)`);
    } else {
      parts.push(`${digest.pageCount} pages`);
    }
  }

  if (digest.sheets && digest.sheets.length > 0) {
    const names = digest.sheets
      .slice(0, 100)
      .map((sheet) => sheet.name.slice(0, 120))
      .filter((name) => name !== "");
    if (names.length > 0) {
      meta.sheets = names;
      const preview = names.slice(0, 5).join(", ");
      parts.push(`sheets: ${preview}${names.length > 5 ? ` (+${names.length - 5})` : ""}`);
    }
  }

  if (digest.sections && digest.sections.length > 0) {
    const titles = digest.sections
      .map((sec) => (sec.title ?? sec.section ?? "").trim())
      .filter((title) => title !== "")
      .slice(0, 100)
      .map((title) => title.slice(0, 160));
    if (titles.length > 0) meta.sections = titles;
    parts.push(`${digest.sections.length} sections`);
  }

  if (digest.archiveEntries && digest.archiveEntries.length > 0) {
    meta.archiveEntries = digest.archiveEntries.length;
    parts.push(`${digest.archiveEntries.length} entries`);
  }

  const summary = parts.join(" · ").slice(0, 512);
  return {
    ...(summary !== "" ? { summary } : {}),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
}

async function generatePdfThumbnail(
  bytes: Uint8Array,
  name: string,
  mime: string,
  timeoutMs: number,
): Promise<DocumentAttachmentPreview | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rendered = await Promise.race([
      renderVisualDocumentPage(bytes, {
        name,
        mime,
        page: 1,
        dpi: 72,
        maxDim: 320,
        quality: 75,
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    if (rendered === null || rendered.bytes.byteLength === 0) return undefined;
    return {
      bytes: rendered.bytes,
      mime: rendered.mime,
      width: rendered.width,
      height: rendered.height,
    };
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Creates an upload-time attachment enricher compatible with `KernelDaemon`'s `enrichAttachment` option.
 * Inspects PDF, Office, ODF, Spreadsheet, RTF, ZIP, and CSV metadata synchronously during upload so
 * `UserAttachmentIdentity` remains immutable after turn start, and optionally generates a WebP
 * thumbnail of page 1 for PDF uploads.
 */
export function createDocumentAttachmentEnricher(
  options: {
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
    readonly generatePreview?: boolean;
    readonly previewTimeoutMs?: number;
  } = {},
): DocumentAttachmentEnricher {
  const generatePreview = options.generatePreview ?? true;
  const previewTimeoutMs = Math.max(500, options.previewTimeoutMs ?? 3_000);

  return async ({ name, mime, bytes }) => {
    const lower = name.toLowerCase();
    if (lower.endsWith(".csv") || lower.endsWith(".tsv") || mime.toLowerCase().includes("csv")) {
      const detectedEnc = detectCsvEncoding(bytes);
      return {
        kind: "csv",
        meta: { encoding: detectedEnc.encoding.slice(0, 40) },
      };
    }

    const detected = detectDocumentKind({ name, mime, bytes });
    if ("parsed" in detected) return null;
    if (detected.kind === "txt" || detected.kind === "image") return null;

    const result = await parseDocumentInWorker(
      { name, mime, bytes },
      {
        ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      },
    );
    const { summary, meta } = summarizeDigest(result.digest);
    const preview =
      detected.kind === "pdf" && result.parsed === "ok" && generatePreview
        ? await generatePdfThumbnail(bytes, name, mime, previewTimeoutMs)
        : undefined;
    return {
      kind: mapParseKindToAttachmentKind(detected.kind, name),
      ...(summary !== undefined ? { summary } : {}),
      ...(meta !== undefined ? { meta } : {}),
      ...(preview !== undefined ? { preview } : {}),
    };
  };
}
