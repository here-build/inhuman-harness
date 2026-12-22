import { invariant } from "@inhuman.tools/error-with-invariant";
import type { UserAttachmentIdentity } from "@inhuman.tools/harness-model";
import { defineTool, InhumanPlugin, type ToolContext } from "@inhuman.tools/plugin-sdk";
import { z } from "zod";

import { readDocumentDigest, sliceDocumentDigest } from "./formats/document.js";
import { resolvePdfQuoteRegions } from "./formats/pdf-digest.js";
import { cropPdfRegions, renderVisualDocumentPage } from "./formats/pdf-render.js";
import { unpackZipBuffer } from "./formats/zip-unpack.js";
import type { DocumentOcrPort, SessionFilesPort } from "./port.js";
import type { DocumentDigest, FilePdfRegion } from "./types.js";

export const visualBBoxSchema = z
  .tuple([
    z.number().min(0).max(1),
    z.number().min(0).max(1),
    z.number().min(0).max(1),
    z.number().min(0).max(1),
  ])
  .refine(([x0, y0, x1, y1]) => x1 > x0 && y1 > y0, {
    message: "bbox must satisfy x1 > x0 and y1 > y0",
  });

export type CreateDocumentsPluginOptions = {
  readonly files: SessionFilesPort;
  readonly ocr?: DocumentOcrPort;
  readonly maxCacheEntries?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Always prefer the authenticated `callCtx.sessionId` (or `callCtx.turn.sessionId`) so model-supplied
 * `sessionId` arguments cannot escape the active session.
 */
function resolveSessionId(callCtx: ToolContext, inputSessionId?: string): string {
  const fromCtx = typeof callCtx.sessionId === "string" ? callCtx.sessionId.trim() : "";
  if (fromCtx !== "") return fromCtx;
  const fromTurn =
    isRecord(callCtx.turn) && typeof callCtx.turn.sessionId === "string" ? callCtx.turn.sessionId.trim() : "";
  if (fromTurn !== "") return fromTurn;
  const fromInput = typeof inputSessionId === "string" ? inputSessionId.trim() : "";
  invariant(fromInput !== "", "Unable to determine sessionId for document tool invocation.");
  return fromInput;
}

function normalizeWhitespace(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

function matchSimpleTextCitation(
  digest: DocumentDigest,
  file: UserAttachmentIdentity,
  quote: string,
): { readonly verified: boolean; readonly evidence: unknown } {
  const normQuote = normalizeWhitespace(quote);
  if (normQuote === "") return { verified: false, evidence: null };

  if (digest.sheets !== undefined) {
    for (const sheet of digest.sheets) {
      const sheetText = normalizeWhitespace(sheet.text ?? "");
      if (sheetText.includes(normQuote)) {
        return {
          verified: true,
          evidence: {
            kind: "file-sheet",
            fileId: file.id,
            fileName: file.name,
            sheet: sheet.name,
            quote,
          },
        };
      }
    }
  }

  if (digest.sections !== undefined) {
    for (const section of digest.sections) {
      const secText = normalizeWhitespace(section.text);
      if (secText.includes(normQuote)) {
        return {
          verified: true,
          evidence: {
            kind: "file-doc",
            fileId: file.id,
            fileName: file.name,
            section: section.title ?? section.section ?? "Document",
            quote,
          },
        };
      }
    }
  }

  if (normalizeWhitespace(digest.fullText).includes(normQuote)) {
    return {
      verified: true,
      evidence: {
        kind: "file-doc",
        fileId: file.id,
        fileName: file.name,
        section: "Text",
        quote,
      },
    };
  }

  return { verified: false, evidence: null };
}

/**
 * Creates the `@inhuman.tools/plugin-documents` {@link InhumanPlugin} providing `list_chat_files`,
 * `read_chat_file`, `inspect_chat_file_page`, and `cite_chat_file` over {@link SessionFilesPort}.
 */
export function createDocumentsPlugin(options: CreateDocumentsPluginOptions): InhumanPlugin {
  const maxCache = Math.max(4, options.maxCacheEntries ?? 64);
  const digestCache = new Map<string, DocumentDigest>();

  const loadFullDigest = async (file: UserAttachmentIdentity, bytes: Uint8Array): Promise<DocumentDigest> => {
    const cacheKey = `${file.id}:${file.sha256 ?? file.size}`;
    const cached = digestCache.get(cacheKey);
    if (cached !== undefined) {
      digestCache.delete(cacheKey);
      digestCache.set(cacheKey, cached);
      return cached;
    }
    const digest = await readDocumentDigest({
      name: file.name,
      mime: file.mime,
      bytes,
      fileId: file.id,
      maxChars: 200_000,
      includeHiddenSheets: true,
      allowPlainTextFallback: true,
    });
    digestCache.set(cacheKey, digest);
    if (digestCache.size > maxCache) {
      const oldest = digestCache.keys().next().value;
      if (oldest !== undefined) digestCache.delete(oldest);
    }
    return digest;
  };

  const requireFile = async (
    sessionId: string,
    fileId: string,
  ): Promise<{ readonly file: UserAttachmentIdentity; readonly bytes: Uint8Array }> => {
    const found = await options.files.readFileBytes(sessionId, fileId);
    invariant(found !== null, `File "${fileId}" was not found in session "${sessionId}".`);
    return found;
  };

  const listChatFiles = defineTool({
    name: "list_chat_files",
    description:
      "List document files (PDF, DOCX, DOC, ODT, XLSX, XLS, XLSB, ODS, ZIP, RTF, TXT/CSV/MD) attached to the current chat session with their metadata.",
    class: "read",
    representation: "both",
    input: z.object({
      sessionId: z.string().min(1).optional(),
    }),
    output: z.unknown(),
    run: async (input, callCtx) => {
      const sessionId = resolveSessionId(callCtx, input.sessionId);
      const files = await options.files.listFiles(sessionId);
      return { files };
    },
  });

  const readChatFile = defineTool({
    name: "read_chat_file",
    description:
      "Read structured text, PDF page ranges (pageStart/pageEnd), character offsets (offset/charOffset/maxChars), spreadsheet sheets (sheet), or archive entries (archiveEntry) from a file attached to the current chat session. Defaults to maxChars=8000; when hasMore is true, call again with offset=nextOffset.",
    class: "read",
    representation: "both",
    input: z.object({
      fileId: z.string().min(1),
      pageStart: z.number().int().min(1).max(500).optional(),
      pageEnd: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional(),
      charOffset: z.number().int().min(0).optional(),
      maxChars: z.number().int().min(200).max(200_000).optional(),
      sheet: z.string().min(1).optional(),
      archiveEntry: z.string().min(1).optional(),
      sessionId: z.string().min(1).optional(),
    }),
    output: z.unknown(),
    run: async (input, callCtx) => {
      const sessionId = resolveSessionId(callCtx, input.sessionId);
      const { file, bytes } = await requireFile(sessionId, input.fileId);
      const maxChars = Math.max(200, Math.min(200_000, input.maxChars ?? 8_000));
      const offset = input.offset ?? input.charOffset ?? 0;

      if (input.archiveEntry !== undefined) {
        const unpacked = await unpackZipBuffer(bytes);
        const normalizedTarget = input.archiveEntry
          .replace(/\\/g, "/")
          .replace(/^\.\/+/, "")
          .replace(/^\/+/, "")
          .normalize("NFC");
        const entry = unpacked.files.find(
          (item) => item.relativePath === normalizedTarget || item.relativePath.normalize("NFC") === normalizedTarget,
        );
        invariant(entry !== undefined, `Archive entry "${input.archiveEntry}" was not found in "${file.name}".`);
        const entryDigest = await readDocumentDigest({
          name: entry.name,
          mime: entry.mime,
          bytes: entry.bytes,
          maxChars: 200_000,
          includeHiddenSheets: true,
          allowPlainTextFallback: true,
        });
        const totalChars = entryDigest.fullText.length;
        const slicedText = entryDigest.fullText.slice(offset, offset + maxChars);
        return {
          file,
          archiveEntry: entry.relativePath,
          digest: {
            ...entryDigest,
            fullText: slicedText,
          },
          offset,
          totalChars,
          hasMore: offset + slicedText.length < totalChars,
          ...(offset + slicedText.length < totalChars ? { nextOffset: offset + slicedText.length } : {}),
        };
      }

      let fullDigest = await loadFullDigest(file, bytes);
      let ocrApplied = false;
      const scanPages = fullDigest.scanNeededPages ?? [];
      let ocrHint: string | undefined;

      if (fullDigest.kind === "pdf" && fullDigest.pages !== undefined && scanPages.length > 0) {
        const start = Math.max(1, input.pageStart ?? 1);
        const end = Math.max(start, input.pageEnd ?? (fullDigest.pageCount ?? fullDigest.pages.length));
        const overlappingScans = scanPages.filter((page) => page >= start && page <= end);

        if (overlappingScans.length > 0) {
          if (options.ocr !== undefined) {
            const updatedPages = [...fullDigest.pages];
            for (const pageNum of overlappingScans) {
              const rendered = await renderVisualDocumentPage(bytes, {
                name: file.name,
                mime: file.mime,
                page: pageNum,
                dpi: 150,
              });
              const recognized = await options.ocr.recognizePage({
                bytes: rendered.bytes,
                mime: rendered.mime,
                page: pageNum,
                fileName: file.name,
              });
              const idx = updatedPages.findIndex((p) => p.page === pageNum);
              if (idx >= 0) {
                updatedPages[idx] = {
                  ...updatedPages[idx]!,
                  mode: "vision",
                  text: recognized,
                };
              }
            }
            fullDigest = {
              ...fullDigest,
              pages: updatedPages,
              fullText: updatedPages.map((p) => p.text).join("\n\n"),
            };
            ocrApplied = true;
          } else {
            ocrHint = `Pages [${overlappingScans.join(", ")}] appear to be scans or have low text quality; call inspect_chat_file_page to view them visually.`;
          }
        }
      }

      const sliced = sliceDocumentDigest(fullDigest, {
        ...(input.pageStart !== undefined ? { pageStart: input.pageStart } : {}),
        ...(input.pageEnd !== undefined ? { pageEnd: input.pageEnd } : {}),
        ...(input.sheet !== undefined ? { sheet: input.sheet } : {}),
        maxChars: 200_000,
      });
      const totalChars = sliced.fullText.length;
      const windowText = sliced.fullText.slice(offset, offset + maxChars);
      return {
        file,
        digest: {
          ...sliced,
          fullText: windowText,
        },
        offset,
        totalChars,
        hasMore: offset + windowText.length < totalChars,
        ...(offset + windowText.length < totalChars ? { nextOffset: offset + windowText.length } : {}),
        ...(ocrApplied ? { ocrApplied: true } : {}),
        ...(ocrHint !== undefined ? { ocrHint } : {}),
      };
    },
  });

  const inspectChatFilePage = defineTool({
    name: "inspect_chat_file_page",
    description:
      "Render a PDF page (or normalized [x0, y0, x1, y1] bbox crop) or image from a chat attachment as a WebP image for visual inspection.",
    class: "read",
    representation: "both",
    input: z.object({
      fileId: z.string().min(1),
      page: z.number().int().min(1).max(500).default(1),
      dpi: z.number().int().min(72).max(240).default(150),
      bbox: visualBBoxSchema.optional(),
      sessionId: z.string().min(1).optional(),
    }),
    output: z.unknown(),
    run: async (input, callCtx) => {
      const sessionId = resolveSessionId(callCtx, input.sessionId);
      const { file, bytes } = await requireFile(sessionId, input.fileId);
      const rendered = await renderVisualDocumentPage(bytes, {
        name: file.name,
        mime: file.mime,
        page: input.page,
        dpi: input.dpi,
        ...(input.bbox !== undefined ? { bbox: input.bbox } : {}),
      });
      return [
        {
          type: "text" as const,
          text: JSON.stringify({
            ok: true,
            fileId: file.id,
            fileName: file.name,
            page: rendered.page,
            pageCount: rendered.pageCount,
            mime: rendered.mime,
            width: rendered.width,
            height: rendered.height,
          }),
        },
        {
          type: "image" as const,
          mimeType: rendered.mime,
          data: Buffer.from(rendered.bytes).toString("base64"),
        },
      ];
    },
  });

  const citeChatFile = defineTool({
    name: "cite_chat_file",
    description:
      "Verify a verbatim quote against a chat document attachment (PDF, DOCX, DOC, ODT, XLSX, XLS, XLSB, ODS, RTF, CSV, TXT) and return grounded evidence (and a cropped page image for PDF matches).",
    class: "read",
    representation: "both",
    input: z.object({
      fileId: z.string().min(1),
      quote: z.string().min(1).max(4_000),
      sessionId: z.string().min(1).optional(),
    }),
    output: z.unknown(),
    run: async (input, callCtx) => {
      const sessionId = resolveSessionId(callCtx, input.sessionId);
      const { file, bytes } = await requireFile(sessionId, input.fileId);
      const digest = await loadFullDigest(file, bytes);

      if (digest.kind === "pdf") {
        const regions: FilePdfRegion[] = resolvePdfQuoteRegions(digest, input.quote);
        if (regions.length === 0) {
          return { verified: false, evidence: null };
        }
        const cropped = await cropPdfRegions(bytes, regions, { format: "webp" });
        return [
          {
            type: "text" as const,
            text: JSON.stringify({
              verified: true,
              evidence: {
                kind: "file-pdf",
                fileId: file.id,
                fileName: file.name,
                quote: input.quote,
                regions,
              },
            }),
          },
          {
            type: "image" as const,
            mimeType: cropped.mime,
            data: Buffer.from(cropped.buffer).toString("base64"),
          },
        ];
      }

      return matchSimpleTextCitation(digest, file, input.quote);
    },
  });

  return new InhumanPlugin({
    tools: [listChatFiles, readChatFile, inspectChatFilePage, citeChatFile],
  });
}
