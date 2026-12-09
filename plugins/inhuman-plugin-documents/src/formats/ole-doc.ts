import type { DocumentDigest, DocumentDigestSection } from "../types.js";

import { parseCfbBuffer } from "./cfb.js";
import { OleFormatError } from "./errors.js";
import { escapeHtml, toNodeBuffer } from "./spreadsheet-helpers.js";
import type { BinaryInput } from "./xlsx.js";

type WordExtractorDocument = {
  getBody(options?: { readonly filterUnicode?: boolean }): string;
  getHeaders(options?: { readonly filterUnicode?: boolean; readonly includeFooters?: boolean }): string;
  getFooters(options?: { readonly filterUnicode?: boolean }): string;
  getFootnotes(options?: { readonly filterUnicode?: boolean }): string;
  getEndnotes(options?: { readonly filterUnicode?: boolean }): string;
  getTextboxes(options?: { readonly filterUnicode?: boolean }): string;
};

type WordExtractorConstructor = new () => {
  extract(input: Buffer): Promise<WordExtractorDocument>;
};

export type OleDocReadOptions = {
  readonly fileId?: string;
  readonly maxStreamBytes?: number;
  readonly filterUnicode?: boolean;
  readonly includeHeadersFootersInFullText?: boolean;
};

export type OleDocParsedDocument = {
  readonly body: string;
  readonly headers: string;
  readonly footers: string;
  readonly footnotes: string;
  readonly endnotes: string;
  readonly textboxes: string;
  readonly sections: readonly DocumentDigestSection[];
  readonly fullText: string;
};

function cleanExtractedDocText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function buildDocSections(parts: {
  readonly body: string;
  readonly headers: string;
  readonly footers: string;
  readonly footnotes: string;
  readonly endnotes: string;
  readonly textboxes: string;
}): DocumentDigestSection[] {
  const sections: DocumentDigestSection[] = [];
  let offset = 0;

  const pushSection = (title: string, text: string, level = 1) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const startOffset = offset;
    const endOffset = startOffset + trimmed.length;
    offset = endOffset + 1;
    const html = trimmed
      .split(/\n+/)
      .filter((line) => line.length > 0)
      .map((line) => `<p>${escapeHtml(line)}</p>`)
      .join("");
    sections.push({
      section: title,
      title,
      level,
      startOffset,
      endOffset,
      html,
      text: trimmed,
    });
  };

  pushSection("Документ", parts.body, 1);
  pushSection("Текстовые блоки", parts.textboxes, 2);
  pushSection("Верхние колонтитулы", parts.headers, 2);
  pushSection("Нижние колонтитулы", parts.footers, 2);
  pushSection("Сноски", parts.footnotes, 2);
  pushSection("Концевые сноски", parts.endnotes, 2);

  if (sections.length === 0) {
    sections.push({ section: "Документ", title: "Документ", level: 1, startOffset: 0, endOffset: 0, text: "" });
  }
  return sections;
}

/**
 * Parses a legacy binary Word (`.doc`) OLE2 container after validating the CFB structure and FIB encryption flags.
 */
export async function parseDocBuffer(input: BinaryInput, options: OleDocReadOptions = {}): Promise<OleDocParsedDocument> {
  const buffer = toNodeBuffer(input);
  const cfb = parseCfbBuffer(buffer, { maxStreamBytes: options.maxStreamBytes });

  if (cfb.hasStream("EncryptedPackage")) {
    throw new OleFormatError("OLE_ENCRYPTED", "Документ DOC защищён паролем (EncryptedPackage).");
  }

  const wordDocBytes = cfb.readStream("WordDocument");
  OleFormatError.invariant(wordDocBytes !== null, "OLE_INVALID_INPUT", "В файле .doc отсутствует поток WordDocument.");
  OleFormatError.invariant(wordDocBytes.byteLength >= 0x44, "OLE_INVALID_INPUT", "Поток WordDocument в .doc слишком короток.");

  const wordView = new DataView(wordDocBytes.buffer, wordDocBytes.byteOffset, wordDocBytes.byteLength);
  const magic = wordView.getUint16(0x00, true);
  OleFormatError.invariant(
    magic === 0xa5ec || magic === 0xa5dc,
    "OLE_INVALID_INPUT",
    `Некорректная сигнатура WordDocument (0x${magic.toString(16)}).`,
  );

  const fibFlags = wordView.getUint16(0x0a, true);
  if ((fibFlags & 0x0100) !== 0) {
    throw new OleFormatError("OLE_ENCRYPTED", "Документ DOC защищён паролем (FIB fEncrypted).");
  }
  if ((fibFlags & 0x0080) !== 0) {
    throw new OleFormatError("OLE_ENCRYPTED", "Документ DOC защищён паролем (FIB fObfuscation).");
  }

  const moduleName = "word-extractor";
  const WordExtractor = ((await import(moduleName)) as { default: WordExtractorConstructor }).default;

  let extracted: WordExtractorDocument;
  try {
    extracted = await new WordExtractor().extract(buffer);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/password|encrypt/i.test(msg)) {
      throw new OleFormatError("OLE_ENCRYPTED", "Документ DOC защищён паролем.", { cause: error });
    }
    throw new OleFormatError("OLE_INVALID_INPUT", `Не удалось разобрать документ .doc: ${msg}`, { cause: error });
  }

  const extractOpts = { filterUnicode: options.filterUnicode ?? false };
  const body = cleanExtractedDocText(extracted.getBody(extractOpts));
  const headers = cleanExtractedDocText(extracted.getHeaders({ ...extractOpts, includeFooters: false }));
  const footers = cleanExtractedDocText(extracted.getFooters(extractOpts));
  const footnotes = cleanExtractedDocText(extracted.getFootnotes(extractOpts));
  const endnotes = cleanExtractedDocText(extracted.getEndnotes(extractOpts));
  const textboxes = cleanExtractedDocText(extracted.getTextboxes(extractOpts));

  const sections = buildDocSections({ body, headers, footers, footnotes, endnotes, textboxes });

  const includeHeadersFooters = options.includeHeadersFootersInFullText ?? true;
  const fullTextParts: string[] = [];
  if (includeHeadersFooters && headers) fullTextParts.push(headers);
  if (body) fullTextParts.push(body);
  if (textboxes) fullTextParts.push(textboxes);
  if (footnotes) fullTextParts.push(footnotes);
  if (endnotes) fullTextParts.push(endnotes);
  if (includeHeadersFooters && footers) fullTextParts.push(footers);

  return {
    body,
    headers,
    footers,
    footnotes,
    endnotes,
    textboxes,
    sections,
    fullText: fullTextParts.join("\n\n"),
  };
}

/** Converts a parsed `.doc` document into a `@kley/base` `DocumentDigest` (`kind: "doc"`). */
export function toDocDocumentDigest(
  parsed: OleDocParsedDocument,
  options: { readonly fileId?: string } = {},
): DocumentDigest {
  return {
    version: 1,
    ...(options.fileId ? { fileId: options.fileId } : {}),
    kind: "doc",
    status: "ok",
    parsed: "ok",
    sections: parsed.sections,
    fullText: parsed.fullText,
  };
}
