import type {
  DocumentDigest,
  DocumentDigestBBox,
  DocumentDigestBlock,
  DocumentDigestOffsetEntry,
  DocumentDigestPage,
  DocumentDigestPageMode,
  FileParsed,
  FilePdfRegion,
} from "../types.js";
import { getResolvedPDFJS, inspectPages, registerImageDecoders, type PageInspection } from "unpdf";

import { FileFormatError, PdfFormatError } from "./errors.js";
import { getPdfDocumentProxy, type PdfDocumentProxy } from "./pdf.js";
import type { BinaryInput } from "./xlsx.js";

export type PdfPageClassification = {
  readonly mode: DocumentDigestPageMode;
  readonly nonWs: number;
  readonly controlOrReplacement: number;
  readonly cyrillic: number;
  readonly latin1High: number;
  readonly modOrExtLatin: number;
  readonly suspiciousRatio: number;
  readonly mojibakeRatio: number;
};

export type PdfDigestOptions = {
  readonly fileId?: string;
  readonly stripHeadersFooters?: boolean;
};

type RawLine = {
  readonly page: number;
  readonly text: string;
  readonly bbox: DocumentDigestBBox;
  readonly baselineY: number;
  readonly fontH: number;
};

type MutableOffsetEntry = {
  page: number;
  startOffset: number;
  endOffset: number;
  bbox: DocumentDigestBBox;
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function unionBBox(a: DocumentDigestBBox, b: DocumentDigestBBox): DocumentDigestBBox {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

function isEncryptedPdfError(error: unknown): boolean {
  if (error instanceof FileFormatError && error.code === "PDF_ENCRYPTED") return true;
  if (typeof error === "object" && error !== null && "name" in error && error.name === "PasswordException") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /password|encrypt/i.test(message);
}

/**
 * Classifies a PDF page as `"digital"` vs `"scan_needed"` based on extracted text quality and page image inspection.
 */
export function classifyPdfPage(text: string, inspection: Pick<PageInspection, "imageCount" | "imageCoverage">): PdfPageClassification {
  let nonWs = 0;
  let controlOrReplacement = 0;
  let cyrillic = 0;
  let latin1High = 0;
  let modOrExtLatin = 0;

  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    nonWs += 1;
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x0000 && code <= 0x0008) ||
      code === 0x000b ||
      code === 0x000c ||
      (code >= 0x000e && code <= 0x001f) ||
      code === 0xfffd ||
      (code >= 0xe000 && code <= 0xf8ff) ||
      (code >= 0xf0000 && code <= 0xffffd) ||
      (code >= 0x100000 && code <= 0x10fffd)
    ) {
      controlOrReplacement += 1;
    } else if (code >= 0x0400 && code <= 0x04ff) {
      cyrillic += 1;
    } else if (code >= 0x00c0 && code <= 0x00ff) {
      latin1High += 1;
    } else if (code >= 0x0100 && code <= 0x02ff) {
      modOrExtLatin += 1;
    }
  }

  const denom = Math.max(1, nonWs);
  const suspiciousRatio = (controlOrReplacement * 3 + latin1High + modOrExtLatin) / denom;
  const mojibakeRatio = cyrillic === 0 ? latin1High / denom : 0;

  const isScanNeeded =
    nonWs === 0 ||
    (nonWs < 20 && inspection.imageCount >= 1 && inspection.imageCoverage >= 0.25) ||
    (controlOrReplacement >= 1 && (nonWs < 200 || controlOrReplacement / denom >= 0.02)) ||
    (mojibakeRatio >= 0.15 && latin1High >= 4) ||
    suspiciousRatio >= 0.15;

  return {
    mode: isScanNeeded ? "scan_needed" : "digital",
    nonWs,
    controlOrReplacement,
    cyrillic,
    latin1High,
    modOrExtLatin,
    suspiciousRatio,
    mojibakeRatio,
  };
}

function normalizeBandLine(text: string): string {
  return text.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

function normalizedSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshteinDistance(a, b) / maxLen;
}

const STANDALONE_PAGE_NUMBER_RE = /^[-—–]?\s*\d{1,4}\s*[-—–]?$/;

function identifyHeaderFooterLines(pageLinesList: readonly (readonly RawLine[])[], digitalPageCount: number): Set<RawLine> {
  const toStrip = new Set<RawLine>();
  type Candidate = {
    readonly band: "top" | "bottom";
    readonly page: number;
    readonly norm: string;
    readonly line: RawLine;
  };
  const candidates: Candidate[] = [];

  for (const lines of pageLinesList) {
    for (const line of lines) {
      const trimmed = line.text.trim();
      if (!trimmed) continue;
      const inTop = line.bbox[1] <= 0.12;
      const inBottom = line.bbox[3] >= 0.88;
      if (!inTop && !inBottom) continue;
      if (STANDALONE_PAGE_NUMBER_RE.test(trimmed)) {
        toStrip.add(line);
        continue;
      }
      const band: "top" | "bottom" = inTop ? "top" : "bottom";
      const norm = normalizeBandLine(trimmed);
      if (norm.length >= 3 && norm.length <= 120) {
        candidates.push({ band, page: line.page, norm, line });
      }
    }
  }

  if (digitalPageCount < 2) return toStrip;

  const MAX_BAND_CLUSTERS = 64;
  const threshold = Math.min(3, digitalPageCount);
  for (const band of ["top", "bottom"] as const) {
    const bandCandidates = candidates.filter((c) => c.band === band);
    type Cluster = { rep: string; pages: Set<number>; items: Candidate[] };
    const clusters: Cluster[] = [];
    const exactMap = new Map<string, Cluster>();

    for (const cand of bandCandidates) {
      let matched = exactMap.get(cand.norm);
      if (!matched && cand.norm.length <= 100) {
        const candLen = cand.norm.length;
        matched = clusters.find((cl) => {
          const repLen = cl.rep.length;
          if (repLen > 100) return false;
          const maxLen = Math.max(repLen, candLen);
          if (maxLen > 0 && Math.abs(repLen - candLen) / maxLen > 0.2) return false;
          return normalizedSimilarity(cl.rep, cand.norm) >= 0.8;
        });
      }
      if (matched) {
        matched.pages.add(cand.page);
        matched.items.push(cand);
      } else if (clusters.length < MAX_BAND_CLUSTERS) {
        const created: Cluster = { rep: cand.norm, pages: new Set([cand.page]), items: [cand] };
        clusters.push(created);
        exactMap.set(cand.norm, created);
      }
    }

    for (const cl of clusters) {
      if (cl.pages.size >= threshold) {
        for (const item of cl.items) toStrip.add(item.line);
      }
    }
  }

  return toStrip;
}

type TextContentItemLike = {
  readonly str?: unknown;
  readonly dir?: unknown;
  readonly width?: unknown;
  readonly height?: unknown;
  readonly transform?: unknown;
  readonly hasEOL?: unknown;
};

function groupPageTextLines(
  pageNumber: number,
  items: readonly TextContentItemLike[],
  vp: { readonly width: number; readonly height: number; readonly transform: number[] },
  utilTransform: (m1: number[], m2: number[]) => number[],
): RawLine[] {
  const pageW = Math.max(1, vp.width);
  const pageH = Math.max(1, vp.height);
  const refSpan = Math.max(pageW, pageH);

  const lines: RawLine[] = [];
  let current: {
    parts: string[];
    bbox: DocumentDigestBBox;
    bx: number;
    by: number;
    perpCoord: number;
    fontH: number;
    firstAlongStart: number;
    lastAlongEnd: number;
  } | null = null;

  const flush = () => {
    if (!current) return;
    const text = current.parts.join("").replace(/[ \t]+/g, " ").trim();
    if (text.length > 0) {
      lines.push({
        page: pageNumber,
        text,
        bbox: current.bbox,
        baselineY: current.perpCoord,
        fontH: current.fontH,
      });
    }
    current = null;
  };

  for (const item of items) {
    if (typeof item.str !== "string") continue;
    const str = item.str;
    const hasEOL = Boolean(item.hasEOL);

    if (str.length === 0) {
      if (hasEOL) flush();
      continue;
    }

    const rawTransform =
      Array.isArray(item.transform) && item.transform.length === 6 ? (item.transform as number[]) : [1, 0, 0, 1, 0, 0];
    const tx = utilTransform(vp.transform, rawTransform);
    const baseLen = Math.hypot(tx[0] ?? 0, tx[1] ?? 0);
    const bx = baseLen > 1e-6 ? (tx[0] ?? 0) / baseLen : 1;
    const by = baseLen > 1e-6 ? (tx[1] ?? 0) / baseLen : 0;
    const ascLen = Math.hypot(tx[2] ?? 0, tx[3] ?? 0);
    const ux = ascLen > 1e-6 ? (tx[2] ?? 0) / ascLen : 0;
    const uy = ascLen > 1e-6 ? (tx[3] ?? 0) / ascLen : -1;
    const fontH = Math.max(typeof item.height === "number" ? item.height : 0, ascLen, 1);
    const w = Math.max(typeof item.width === "number" ? item.width : 0, 0);
    const te = tx[4] ?? 0;
    const tf = tx[5] ?? 0;

    const xs = [
      te - ux * fontH * 0.25,
      te + bx * w - ux * fontH * 0.25,
      te + ux * fontH * 0.9,
      te + bx * w + ux * fontH * 0.9,
    ];
    const ys = [
      tf - uy * fontH * 0.25,
      tf + by * w - uy * fontH * 0.25,
      tf + uy * fontH * 0.9,
      tf + by * w + uy * fontH * 0.9,
    ];
    const x0 = clamp01(Math.min(...xs) / pageW);
    const x1 = clamp01(Math.max(x0, Math.max(...xs) / pageW));
    const y0 = clamp01(Math.min(...ys) / pageH);
    const y1 = clamp01(Math.max(y0, Math.max(...ys) / pageH));
    const bbox: DocumentDigestBBox = [x0, y0, x1, y1];

    if (str.trim().length === 0) {
      if (current && current.parts.length > 0 && !current.parts[current.parts.length - 1]!.endsWith(" ")) {
        current.parts.push(" ");
      }
      if (hasEOL) flush();
      continue;
    }

    const perpCoord = te * ux + tf * uy;
    const alongStart = te * bx + tf * by;
    const alongEnd = alongStart + w;

    const isHeaderBand = y0 <= 0.12 || y1 >= 0.88;
    const sameDir = current !== null && bx * current.bx + by * current.by > 0.95;
    const sameBaseline =
      current !== null && sameDir && Math.abs(perpCoord - current.perpCoord) <= 0.45 * Math.max(fontH, current.fontH);
    const gapPx = current !== null ? alongStart - current.lastAlongEnd : 0;
    const reasonableX =
      current !== null && (isHeaderBand || (gapPx <= refSpan * 0.15 && alongStart >= current.firstAlongStart - refSpan * 0.05));

    if (current !== null && sameBaseline && reasonableX) {
      const prevText = current.parts[current.parts.length - 1] ?? "";
      if (gapPx > fontH * 0.18 && !prevText.endsWith(" ") && !str.startsWith(" ")) {
        current.parts.push(" ");
      }
      current.parts.push(str);
      current.bbox = unionBBox(current.bbox, bbox);
      current.fontH = Math.max(current.fontH, fontH);
      current.lastAlongEnd = Math.max(current.lastAlongEnd, alongEnd);
    } else {
      flush();
      current = {
        parts: [str],
        bbox,
        bx,
        by,
        perpCoord,
        fontH,
        firstAlongStart: alongStart,
        lastAlongEnd: alongEnd,
      };
    }

    if (hasEOL) flush();
  }

  flush();
  return lines;
}

const TRAILING_HYPHEN_RE = /[A-Za-zА-Яа-яЁё]-$/;
const LEADING_LOWERCASE_RE = /^[a-zа-яё]/;

/**
 * Parses a PDF into a structured `DocumentDigest` (version 1) with per-page triage (`digital` vs `scan_needed`),
 * normalized `[x0, y0, x1, y1]` top-left `[0..1]` `bbox` coordinates, stripped running headers/footers,
 * cross-page hyphenation merging, and a continuous character offset map.
 */
export async function extractPdfDigest(input: BinaryInput | PdfDocumentProxy, options: PdfDigestOptions = {}): Promise<DocumentDigest> {
  registerImageDecoders();
  const stripHeaders = options.stripHeadersFooters ?? true;
  const isProxy = !(input instanceof Uint8Array || input instanceof ArrayBuffer);
  let proxy: PdfDocumentProxy;

  try {
    proxy = isProxy ? input : await getPdfDocumentProxy(input);
  } catch (error) {
    if (isEncryptedPdfError(error)) {
      return {
        version: 1,
        ...(options.fileId ? { fileId: options.fileId } : {}),
        kind: "pdf",
        status: "encrypted",
        parsed: "encrypted",
        error: error instanceof Error ? error.message : String(error),
        fullText: "",
      };
    }
    return {
      version: 1,
      ...(options.fileId ? { fileId: options.fileId } : {}),
      kind: "pdf",
      status: "broken",
      parsed: "broken",
      error: error instanceof Error ? error.message : String(error),
      fullText: "",
    };
  }

  try {
    const [{ Util }, inspectionResult] = await Promise.all([getResolvedPDFJS(), inspectPages(proxy)]);
    const pageCount = proxy.numPages;

    const rawPages: Array<{
      readonly pageNumber: number;
      readonly width: number;
      readonly height: number;
      readonly rawText: string;
      readonly lines: RawLine[];
      readonly classification: PdfPageClassification;
    }> = [];

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const page = await proxy.getPage(pageNumber);
      const vp = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const lines = groupPageTextLines(pageNumber, textContent.items as TextContentItemLike[], vp, Util.transform);
      const rawText = lines.map((l) => l.text).join("\n");
      const inspection = inspectionResult.pages[pageNumber - 1] ?? {
        textLength: rawText.replace(/\s+/g, "").length,
        invisibleTextLength: 0,
        imageCount: 0,
        imageCoverage: 0,
      };
      const classification = classifyPdfPage(rawText, inspection);
      rawPages.push({
        pageNumber,
        width: vp.width,
        height: vp.height,
        rawText,
        lines,
        classification,
      });
    }

    const digitalRawPages = rawPages.filter((p) => p.classification.mode === "digital");
    const strippedLines = stripHeaders
      ? identifyHeaderFooterLines(
          digitalRawPages.map((p) => p.lines),
          digitalRawPages.length,
        )
      : new Set<RawLine>();

    let continuousText = "";
    const offsetMap: MutableOffsetEntry[] = [];
    const digestPages: DocumentDigestPage[] = [];

    for (const rawPage of rawPages) {
      if (rawPage.classification.mode !== "digital") {
        digestPages.push({
          page: rawPage.pageNumber,
          width: rawPage.width,
          height: rawPage.height,
          mode: rawPage.classification.mode,
          text: "",
          blocks: [],
        });
        continue;
      }

      const keptLines = rawPage.lines.filter((line) => !strippedLines.has(line));
      const pageBlocks: DocumentDigestBlock[] = [];
      let prevLine: RawLine | null = null;

      for (const line of keptLines) {
        const lineText = line.text;
        if (!lineText) continue;

        if (continuousText.length > 0) {
          const canHyphenMerge =
            TRAILING_HYPHEN_RE.test(continuousText) &&
            !continuousText.endsWith("--") &&
            !continuousText.endsWith(" -") &&
            LEADING_LOWERCASE_RE.test(lineText);

          if (canHyphenMerge) {
            continuousText = continuousText.slice(0, -1);
            const lastEntry = offsetMap[offsetMap.length - 1];
            if (lastEntry) {
              lastEntry.endOffset = continuousText.length;
            }
            const lastPageBlock = pageBlocks[pageBlocks.length - 1];
            if (lastPageBlock && prevLine !== null) {
              pageBlocks[pageBlocks.length - 1] = {
                ...lastPageBlock,
                endOffset: continuousText.length,
              };
            }
          } else if (prevLine !== null) {
            const verticalGap = line.bbox[1] - prevLine.bbox[3];
            const normLineH = Math.max(0.008, prevLine.bbox[3] - prevLine.bbox[1]);
            continuousText += verticalGap > normLineH * 1.6 ? "\n" : " ";
          } else {
            continuousText += " ";
          }
        }

        const startOffset = continuousText.length;
        continuousText += lineText;
        const endOffset = continuousText.length;

        offsetMap.push({
          page: rawPage.pageNumber,
          startOffset,
          endOffset,
          bbox: line.bbox,
        });
        pageBlocks.push({
          kind: "paragraph",
          text: lineText,
          bbox: line.bbox,
          startOffset,
          endOffset,
        });
        prevLine = line;
      }

      digestPages.push({
        page: rawPage.pageNumber,
        width: rawPage.width,
        height: rawPage.height,
        mode: "digital",
        text: keptLines.map((l) => l.text).join("\n"),
        blocks: pageBlocks,
      });
    }

    const scanNeededPages = digestPages.filter((p) => p.mode === "scan_needed").map((p) => p.page);
    const scanCount = scanNeededPages.length;
    const digitalCount = digestPages.length - scanCount;
    const status =
      digestPages.length > 0 && scanCount === digestPages.length
        ? "needs_ocr"
        : scanCount > 0 && digitalCount > 0
          ? "partial"
          : "ok";
    const parsed: FileParsed = "ok";

    const immutableOffsetMap: DocumentDigestOffsetEntry[] = offsetMap.map((entry) => ({
      page: entry.page,
      startOffset: entry.startOffset,
      endOffset: entry.endOffset,
      bbox: entry.bbox,
    }));

    return {
      version: 1,
      ...(options.fileId ? { fileId: options.fileId } : {}),
      kind: "pdf",
      status,
      parsed,
      pageCount,
      pages: digestPages,
      ...(scanNeededPages.length > 0 ? { scanNeededPages } : {}),
      continuousText,
      offsetMap: immutableOffsetMap,
      fullText: continuousText,
    };
  } catch (error) {
    if (isEncryptedPdfError(error)) {
      return {
        version: 1,
        ...(options.fileId ? { fileId: options.fileId } : {}),
        kind: "pdf",
        status: "encrypted",
        parsed: "encrypted",
        error: error instanceof Error ? error.message : String(error),
        fullText: "",
      };
    }
    const pdfErr = error instanceof PdfFormatError ? error : new PdfFormatError("PDF_PARSE_ERROR", String(error), { cause: error });
    return {
      version: 1,
      ...(options.fileId ? { fileId: options.fileId } : {}),
      kind: "pdf",
      status: "broken",
      parsed: "broken",
      error: pdfErr.message,
      fullText: "",
    };
  }
}

function normalizeQuoteChar(ch: string): string {
  switch (ch) {
    case "\u2018":
    case "\u2019":
    case "\u201A":
    case "\u201B":
    case "\u2032":
    case "\u2035":
    case "\u02BC":
    case "\uFF07":
      return "'";
    case "\u201C":
    case "\u201D":
    case "\u201E":
    case "\u201F":
    case "\u00AB":
    case "\u00BB":
    case "\u2033":
    case "\u2036":
    case "\uFF02":
      return '"';
    case "\u2010":
    case "\u2011":
    case "\u2012":
    case "\u2013":
    case "\u2014":
    case "\u2015":
    case "\u2212":
    case "\uFE63":
    case "\uFF0D":
      return "-";
    default:
      return ch;
  }
}

function buildNormalizedTextWithMap(source: string): {
  readonly normalized: string;
  readonly origStarts: number[];
  readonly origEnds: number[];
} {
  let normalized = "";
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  let inSpace = true;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "\u00AD" || ch === "\u200B") continue;
    if (/\s/.test(ch)) {
      if (!inSpace && normalized.length > 0) {
        normalized += " ";
        origStarts.push(i);
        origEnds.push(i + 1);
        inSpace = true;
      } else if (inSpace && origEnds.length > 0) {
        origEnds[origEnds.length - 1] = i + 1;
      }
      continue;
    }
    normalized += normalizeQuoteChar(ch);
    origStarts.push(i);
    origEnds.push(i + 1);
    inSpace = false;
  }

  if (normalized.endsWith(" ")) {
    normalized = normalized.slice(0, -1);
    origStarts.pop();
    origEnds.pop();
  }

  return { normalized, origStarts, origEnds };
}

function normalizeQuoteText(quote: string): string {
  return buildNormalizedTextWithMap(quote).normalized;
}

function findQuoteOffsetSpan(continuousText: string, quote: string): { readonly start: number; readonly end: number } | null {
  const normQuote = normalizeQuoteText(quote);
  if (!normQuote || !continuousText) return null;

  const { normalized, origStarts, origEnds } = buildNormalizedTextWithMap(continuousText);
  if (!normalized) return null;

  const exactIdx = normalized.indexOf(normQuote);
  if (exactIdx !== -1) {
    const start = origStarts[exactIdx] ?? 0;
    const end = origEnds[exactIdx + normQuote.length - 1] ?? continuousText.length;
    return { start, end };
  }

  // Case-insensitive fallback
  const lowerNorm = normalized.toLowerCase();
  const lowerQuote = normQuote.toLowerCase();
  const ciIdx = lowerNorm.indexOf(lowerQuote);
  if (ciIdx !== -1) {
    const start = origStarts[ciIdx] ?? 0;
    const end = origEnds[ciIdx + lowerQuote.length - 1] ?? continuousText.length;
    return { start, end };
  }

  // Anchor fallback for minor OCR/punctuation variance across page boundaries
  if (lowerQuote.length >= 16) {
    const anchorLen = Math.min(36, Math.max(10, Math.floor(lowerQuote.length * 0.35)));
    const headAnchor = lowerQuote.slice(0, anchorLen).trim();
    const tailAnchor = lowerQuote.slice(-anchorLen).trim();
    let searchFrom = 0;
    while (searchFrom < lowerNorm.length) {
      const headIdx = lowerNorm.indexOf(headAnchor, searchFrom);
      if (headIdx === -1) break;
      const maxSpanEnd = Math.min(lowerNorm.length, headIdx + Math.ceil(lowerQuote.length * 1.6) + 20);
      const tailSearchRegion = lowerNorm.slice(headIdx, maxSpanEnd);
      const relTail = tailSearchRegion.lastIndexOf(tailAnchor);
      if (relTail !== -1) {
        const endIdx = headIdx + relTail + tailAnchor.length - 1;
        const start = origStarts[headIdx] ?? 0;
        const end = origEnds[endIdx] ?? continuousText.length;
        return { start, end };
      }
      searchFrom = headIdx + 1;
    }
  }

  return null;
}

/**
 * Resolves a quote (including quotes spanning across a page break) against `digest.continuousText` and `digest.offsetMap`,
 * returning per-page unioned `FilePdfRegion[]` (`[{ page, bbox }]`) in reading order.
 */
export function resolvePdfQuoteRegions(digest: DocumentDigest, quote: string): FilePdfRegion[] {
  const continuousText = digest.continuousText ?? digest.fullText;
  const offsetMap = digest.offsetMap ?? [];
  if (!continuousText || offsetMap.length === 0) return [];

  const span = findQuoteOffsetSpan(continuousText, quote);
  if (!span) return [];

  const byPage = new Map<number, DocumentDigestBBox>();
  for (const entry of offsetMap) {
    if (entry.endOffset <= span.start || entry.startOffset >= span.end) continue;
    if (!entry.bbox) continue;
    const existing = byPage.get(entry.page);
    byPage.set(entry.page, existing ? unionBBox(existing, entry.bbox) : entry.bbox);
  }

  return [...byPage.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([page, bbox]) => ({ page, bbox }));
}
