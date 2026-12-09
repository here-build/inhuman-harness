import type { DocumentDigest, DocumentDigestSection } from "../types.js";
import yauzl from "yauzl";

import { XlsxFormatError, ZipFormatError } from "./errors.js";
import {
  buildParsedSheetFromSparseRows,
  decodeXmlBuffer,
  escapeHtml,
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
  type ZipPreflightOptions,
} from "./xlsx.js";
import { createXmlSaxParser } from "./xml.js";

const MAX_ODF_SPACES_REPEAT = 512;
const DEFAULT_MAX_ODS_ROWS = 100_000;

export type OdtReadOptions = {
  readonly preflight?: ZipPreflightOptions;
  readonly fileId?: string;
  readonly includeHeadersFootersInFullText?: boolean;
};

export type OdtTableCell = {
  readonly text: string;
  readonly colspan: number;
  readonly rowspan: number;
};

export type OdtParsedTable = {
  readonly rows: readonly (readonly OdtTableCell[])[];
  readonly html: string;
  readonly text: string;
};

export type OdtParsedParagraph = {
  readonly text: string;
  readonly headingLevel: number | null;
};

export type OdtParsedDocument = {
  readonly paragraphs: readonly OdtParsedParagraph[];
  readonly tables: readonly OdtParsedTable[];
  readonly headers: readonly string[];
  readonly footers: readonly string[];
  readonly footnotes: readonly string[];
  readonly sections: readonly DocumentDigestSection[];
  readonly fullText: string;
};

async function readOdfEntries(buffer: Buffer): Promise<Map<string, Buffer>> {
  const wanted = (name: string): boolean =>
    name === "mimetype" ||
    name === "META-INF/manifest.xml" ||
    name === "content.xml" ||
    name === "styles.xml";

  return new Promise<Map<string, Buffer>>((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(new ZipFormatError("INVALID_ZIP", "ODF не является корректным ZIP-архивом.", { cause: openErr }));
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
            fail(new ZipFormatError("INVALID_ZIP", `Не удалось прочитать ${entry.fileName} из ODF.`, { cause: streamErr }));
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

function assertOdfNotEncrypted(manifestXml: string | undefined): void {
  if (!manifestXml) return;
  if (/<\s*(?:[a-z0-9_-]+:)?encryption-data\b/i.test(manifestXml)) {
    throw new ZipFormatError("ZIP_ENCRYPTED", "Документ ODF защищён паролем (manifest:encryption-data).");
  }
}

function parsePositiveRepeat(raw: string | undefined, fallback = 1): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return n;
}

type OdtBodyBlock =
  | { readonly kind: "paragraph"; readonly paragraph: OdtParsedParagraph }
  | { readonly kind: "table"; readonly table: OdtParsedTable };

type OdtTableBuildCell = {
  text: string;
  colspan: number;
  rowspan: number;
  covered: boolean;
};

function finalizeOdtTable(rawRows: OdtTableBuildCell[][]): OdtParsedTable {
  const cleanRows: OdtTableCell[][] = [];
  const htmlRows: string[] = [];
  const textRows: string[] = [];

  for (const row of rawRows) {
    const outCells: OdtTableCell[] = [];
    const htmlCells: string[] = [];
    const rowTexts: string[] = [];
    for (const cell of row) {
      if (cell.covered) continue;
      outCells.push({ text: cell.text, colspan: cell.colspan, rowspan: cell.rowspan });
      const attrs = [
        ...(cell.colspan > 1 ? [`colspan="${cell.colspan}"`] : []),
        ...(cell.rowspan > 1 ? [`rowspan="${cell.rowspan}"`] : []),
      ];
      const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
      htmlCells.push(`<td${attrStr}>${escapeHtml(cell.text)}</td>`);
      rowTexts.push(cell.text);
    }
    if (outCells.length === 0) continue;
    cleanRows.push(outCells);
    htmlRows.push(`<tr>${htmlCells.join("")}</tr>`);
    textRows.push(rowTexts.join("\t"));
  }

  return {
    rows: cleanRows,
    html: `<table><tbody>${htmlRows.join("")}</tbody></table>`,
    text: textRows.join("\n"),
  };
}

function parseOdtStylesParts(stylesXml: string | undefined): {
  readonly headers: string[];
  readonly footers: string[];
  readonly listStyles: Map<string, Map<number, "bullet" | "number">>;
} {
  const headers: string[] = [];
  const footers: string[] = [];
  const listStyles = new Map<string, Map<number, "bullet" | "number">>();
  if (!stylesXml) return { headers, footers, listStyles };

  let region: "header" | "footer" | null = null;
  let regionLines: string[] = [];
  let inParagraph = false;
  let pParts: string[] = [];
  let curListStyleName: string | null = null;

  const parser = createXmlSaxParser(
    { xmlns: false },
    {
      onOpenTag(tag) {
        const name = tag.name;
        if (name === "text:list-style") {
          curListStyleName = tag.attributes["style:name"] ? String(tag.attributes["style:name"]) : null;
          if (curListStyleName && !listStyles.has(curListStyleName)) {
            listStyles.set(curListStyleName, new Map());
          }
          return;
        }
        if (curListStyleName) {
          if (name === "text:list-level-style-bullet" || name === "text:list-level-style-number") {
            const level = parsePositiveRepeat(tag.attributes["text:level"] as string | undefined, 1);
            listStyles.get(curListStyleName)?.set(level, name === "text:list-level-style-number" ? "number" : "bullet");
          }
          return;
        }

        if (name === "style:header" || name === "style:header-left" || name === "style:header-first") {
          region = "header";
          regionLines = [];
          return;
        }
        if (name === "style:footer" || name === "style:footer-left" || name === "style:footer-first") {
          region = "footer";
          regionLines = [];
          return;
        }
        if (region !== null) {
          if (name === "text:p" || name === "text:h") {
            inParagraph = true;
            pParts = [];
          } else if (inParagraph) {
            if (name === "text:s") {
              const count = Math.min(parsePositiveRepeat(tag.attributes["text:c"] as string | undefined, 1), MAX_ODF_SPACES_REPEAT);
              pParts.push(" ".repeat(count));
            } else if (name === "text:tab") {
              pParts.push("\t");
            } else if (name === "text:line-break") {
              pParts.push("\n");
            }
          }
        }
      },
      onText(text) {
        if (region !== null && inParagraph) {
          pParts.push(text);
        }
      },
      onCloseTag(tag) {
        const name = tag.name;
        if (name === "text:list-style") {
          curListStyleName = null;
          return;
        }
        if (region !== null) {
          if ((name === "text:p" || name === "text:h") && inParagraph) {
            inParagraph = false;
            const line = pParts.join("").trim();
            if (line.length > 0) regionLines.push(line);
            pParts = [];
            return;
          }
          if (
            (region === "header" && (name === "style:header" || name === "style:header-left" || name === "style:header-first")) ||
            (region === "footer" && (name === "style:footer" || name === "style:footer-left" || name === "style:footer-first"))
          ) {
            const joined = regionLines.join("\n").trim();
            if (joined.length > 0) {
              if (region === "header") headers.push(joined);
              else footers.push(joined);
            }
            region = null;
            regionLines = [];
          }
        }
      },
    },
  );
  parser.write(stylesXml).close();
  return { headers, footers, listStyles };
}

function parseOdtContentXml(
  contentXml: string,
  inheritedListStyles: Map<string, Map<number, "bullet" | "number">>,
): {
  readonly blocks: OdtBodyBlock[];
  readonly footnotes: string[];
} {
  const blocks: OdtBodyBlock[] = [];
  const footnotes: string[] = [];
  const listStyles = new Map(inheritedListStyles);

  let inBodyText = false;
  let trackedChangesDepth = 0;
  let annotationDepth = 0;
  let noteBodyDepth = 0;
  let noteCitationDepth = 0;
  let curNoteParts: string[] = [];

  let curListStyleName: string | null = null;
  type ListCtx = { styleName: string | null; itemIndex: number; firstParagraphInItem: boolean };
  const listStack: ListCtx[] = [];

  type ParagraphCtx = {
    headingLevel: number | null;
    parts: string[];
  };
  const paragraphStack: ParagraphCtx[] = [];

  type TableCtx = {
    rows: OdtTableBuildCell[][];
    curRow: OdtTableBuildCell[] | null;
    curCell: { paragraphs: string[]; colspan: number; rowspan: number; repeat: number; covered: boolean } | null;
  };
  const tableStack: TableCtx[] = [];

  const parser = createXmlSaxParser(
    { xmlns: false },
    {
      onOpenTag(tag) {
        const name = tag.name;

        if (name === "text:list-style") {
          curListStyleName = tag.attributes["style:name"] ? String(tag.attributes["style:name"]) : null;
          if (curListStyleName && !listStyles.has(curListStyleName)) {
            listStyles.set(curListStyleName, new Map());
          }
          return;
        }
        if (curListStyleName) {
          if (name === "text:list-level-style-bullet" || name === "text:list-level-style-number") {
            const level = parsePositiveRepeat(tag.attributes["text:level"] as string | undefined, 1);
            listStyles.get(curListStyleName)?.set(level, name === "text:list-level-style-number" ? "number" : "bullet");
          }
          return;
        }

        if (name === "office:text") {
          inBodyText = true;
          return;
        }
        if (!inBodyText) return;

        if (name === "text:tracked-changes") {
          trackedChangesDepth += 1;
          return;
        }
        if (trackedChangesDepth > 0) return;

        if (name === "office:annotation") {
          annotationDepth += 1;
          return;
        }
        if (annotationDepth > 0) return;

        if (name === "text:note-citation") {
          noteCitationDepth += 1;
          return;
        }
        if (noteCitationDepth > 0) return;

        if (name === "text:note-body") {
          noteBodyDepth += 1;
          if (noteBodyDepth === 1) curNoteParts = [];
          return;
        }

        if (name === "text:list") {
          const parentStyle = listStack[listStack.length - 1]?.styleName ?? null;
          const ownStyle = tag.attributes["text:style-name"] ? String(tag.attributes["text:style-name"]) : null;
          listStack.push({
            styleName: ownStyle ?? parentStyle,
            itemIndex: 0,
            firstParagraphInItem: false,
          });
          return;
        }
        if (name === "text:list-item" || name === "text:list-header") {
          const topList = listStack[listStack.length - 1];
          if (topList) {
            if (name === "text:list-item") topList.itemIndex += 1;
            topList.firstParagraphInItem = name === "text:list-item";
          }
          return;
        }

        if (name === "table:table" && noteBodyDepth === 0) {
          tableStack.push({ rows: [], curRow: null, curCell: null });
          return;
        }

        const activeTable = tableStack[tableStack.length - 1];
        if (activeTable && noteBodyDepth === 0) {
          if (name === "table:table-row") {
            activeTable.curRow = [];
            return;
          }
          if (name === "table:table-cell") {
            const colspan = Math.min(parsePositiveRepeat(tag.attributes["table:number-columns-spanned"] as string | undefined, 1), 256);
            const rowspan = Math.min(parsePositiveRepeat(tag.attributes["table:number-rows-spanned"] as string | undefined, 1), 256);
            const repeat = Math.min(parsePositiveRepeat(tag.attributes["table:number-columns-repeated"] as string | undefined, 1), 256);
            activeTable.curCell = { paragraphs: [], colspan, rowspan, repeat, covered: false };
            return;
          }
          if (name === "table:covered-table-cell") {
            const repeat = Math.min(parsePositiveRepeat(tag.attributes["table:number-columns-repeated"] as string | undefined, 1), 256);
            activeTable.curCell = { paragraphs: [], colspan: 1, rowspan: 1, repeat, covered: true };
            return;
          }
        }

        if (name === "text:h" || name === "text:p") {
          let headingLevel: number | null = null;
          if (name === "text:h") {
            const rawLvl = Number(tag.attributes["text:outline-level"] ?? 1);
            headingLevel = Number.isInteger(rawLvl) ? Math.max(1, Math.min(9, rawLvl)) : 1;
          }
          paragraphStack.push({ headingLevel, parts: [] });
          return;
        }

        const curParagraph = paragraphStack[paragraphStack.length - 1];
        if (curParagraph) {
          if (name === "text:s") {
            const count = Math.min(parsePositiveRepeat(tag.attributes["text:c"] as string | undefined, 1), MAX_ODF_SPACES_REPEAT);
            curParagraph.parts.push(" ".repeat(count));
          } else if (name === "text:tab") {
            curParagraph.parts.push("\t");
          } else if (name === "text:line-break") {
            curParagraph.parts.push("\n");
          }
        }
      },

      onText(text) {
        if (!inBodyText || trackedChangesDepth > 0 || annotationDepth > 0 || noteCitationDepth > 0) return;
        const curParagraph = paragraphStack[paragraphStack.length - 1];
        if (curParagraph) {
          curParagraph.parts.push(text);
        }
      },

      onCloseTag(tag) {
        const name = tag.name;

        if (name === "text:list-style") {
          curListStyleName = null;
          return;
        }
        if (name === "office:text") {
          inBodyText = false;
          return;
        }
        if (!inBodyText) return;

        if (name === "text:tracked-changes") {
          if (trackedChangesDepth > 0) trackedChangesDepth -= 1;
          return;
        }
        if (trackedChangesDepth > 0) return;

        if (name === "office:annotation") {
          if (annotationDepth > 0) annotationDepth -= 1;
          return;
        }
        if (annotationDepth > 0) return;

        if (name === "text:note-citation") {
          if (noteCitationDepth > 0) noteCitationDepth -= 1;
          return;
        }
        if (noteCitationDepth > 0) return;

        if (name === "text:note-body") {
          if (noteBodyDepth > 0) noteBodyDepth -= 1;
          if (noteBodyDepth === 0) {
            const joined = curNoteParts.join("\n").trim();
            if (joined.length > 0) footnotes.push(joined);
            curNoteParts = [];
          }
          return;
        }

        if ((name === "text:h" || name === "text:p") && paragraphStack.length > 0) {
          const finished = paragraphStack.pop()!;
          const rawText = finished.parts.join("");
          const headingLevel = finished.headingLevel;

          if (noteBodyDepth > 0) {
            if (rawText.trim().length > 0) curNoteParts.push(rawText);
            return;
          }

          let finalText = rawText;
          const topList = listStack[listStack.length - 1];
          if (topList && topList.firstParagraphInItem) {
            topList.firstParagraphInItem = false;
            if (rawText.trim().length > 0 && topList.styleName) {
              const kind = listStyles.get(topList.styleName)?.get(listStack.length);
              if (kind === "number") {
                finalText = `${topList.itemIndex}. ${rawText}`;
              } else if (kind === "bullet") {
                finalText = `• ${rawText}`;
              }
            }
          }

          const activeTable = tableStack[tableStack.length - 1];
          if (activeTable?.curCell) {
            if (finalText.length > 0) {
              activeTable.curCell.paragraphs.push(finalText);
            }
          } else {
            blocks.push({
              kind: "paragraph",
              paragraph: { text: finalText, headingLevel },
            });
          }
          return;
        }

        if (name === "text:list") {
          listStack.pop();
          return;
        }

        const activeTable = tableStack[tableStack.length - 1];
        if (activeTable && noteBodyDepth === 0) {
          if ((name === "table:table-cell" || name === "table:covered-table-cell") && activeTable.curCell && activeTable.curRow) {
            const cellText = activeTable.curCell.paragraphs.join("\n").trim();
            const isTrailingEmptyRepeat = cellText === "" && activeTable.curCell.repeat > 16;
            const count = isTrailingEmptyRepeat ? 0 : activeTable.curCell.repeat;
            for (let i = 0; i < count; i += 1) {
              activeTable.curRow.push({
                text: cellText,
                colspan: activeTable.curCell.colspan,
                rowspan: activeTable.curCell.rowspan,
                covered: activeTable.curCell.covered,
              });
            }
            activeTable.curCell = null;
            return;
          }
          if (name === "table:table-row" && activeTable.curRow) {
            while (
              activeTable.curRow.length > 0 &&
              activeTable.curRow[activeTable.curRow.length - 1]!.text === "" &&
              !activeTable.curRow[activeTable.curRow.length - 1]!.covered &&
              activeTable.curRow[activeTable.curRow.length - 1]!.colspan === 1
            ) {
              activeTable.curRow.pop();
            }
            if (activeTable.curRow.length > 0) {
              activeTable.rows.push(activeTable.curRow);
            }
            activeTable.curRow = null;
            return;
          }
          if (name === "table:table") {
            tableStack.pop();
            const finalized = finalizeOdtTable(activeTable.rows);
            const parentTable = tableStack[tableStack.length - 1];
            if (parentTable?.curCell) {
              if (finalized.text) parentTable.curCell.paragraphs.push(finalized.text);
            } else {
              blocks.push({ kind: "table", table: finalized });
            }
          }
        }
      },
    },
  );

  parser.write(contentXml).close();
  return { blocks, footnotes };
}

function buildOdtSections(blocks: readonly OdtBodyBlock[], footnotes: readonly string[]): DocumentDigestSection[] {
  const sections: DocumentDigestSection[] = [];
  let curTitle = "Документ";
  let curLevel = 1;
  let curParts: string[] = [];
  let curHtmlParts: string[] = [];
  let offset = 0;

  const flush = () => {
    const text = curParts.join("\n").trim();
    if (!text && curHtmlParts.length === 0) return;
    const startOffset = offset;
    const endOffset = startOffset + text.length;
    offset = endOffset + 1;
    sections.push({
      section: curTitle,
      title: curTitle,
      level: curLevel,
      startOffset,
      endOffset,
      ...(curHtmlParts.length > 0 ? { html: curHtmlParts.join("") } : {}),
      text,
    });
    curParts = [];
    curHtmlParts = [];
  };

  for (const block of blocks) {
    if (block.kind === "paragraph") {
      const p = block.paragraph;
      if (p.headingLevel !== null && p.text.trim().length > 0) {
        flush();
        curTitle = p.text.trim();
        curLevel = p.headingLevel;
      }
      if (p.text.length > 0) {
        curParts.push(p.text);
        curHtmlParts.push(`<p>${escapeHtml(p.text)}</p>`);
      }
    } else {
      if (block.table.text.length > 0) {
        curParts.push(block.table.text);
      }
      curHtmlParts.push(block.table.html);
    }
  }
  flush();

  if (footnotes.length > 0) {
    const fnText = footnotes.join("\n");
    const startOffset = offset;
    const endOffset = startOffset + fnText.length;
    sections.push({
      section: "Сноски",
      title: "Сноски",
      level: 2,
      startOffset,
      endOffset,
      html: footnotes.map((line) => `<p>${escapeHtml(line)}</p>`).join(""),
      text: fnText,
    });
  }

  if (sections.length === 0) {
    sections.push({ section: "Документ", title: "Документ", level: 1, startOffset: 0, endOffset: 0, text: "" });
  }
  return sections;
}

/**
 * Parses an OpenDocument Text (`.odt`) buffer using `yauzl` + `saxes` after ZIP preflight and encryption checks.
 */
export async function parseOdtBuffer(input: BinaryInput, options: OdtReadOptions = {}): Promise<OdtParsedDocument> {
  const buffer = toNodeBuffer(input);
  await validateZipBuffer(buffer, options.preflight);
  const rawEntries = await readOdfEntries(buffer);

  const manifestBuf = rawEntries.get("META-INF/manifest.xml");
  assertOdfNotEncrypted(manifestBuf ? decodeXmlBuffer(manifestBuf) : undefined);

  const contentBuf = rawEntries.get("content.xml");
  ZipFormatError.invariant(contentBuf !== undefined, "INVALID_ZIP", "ODT не содержит content.xml.");

  const stylesBuf = rawEntries.get("styles.xml");
  const stylesInfo = parseOdtStylesParts(stylesBuf ? decodeXmlBuffer(stylesBuf) : undefined);
  const { blocks, footnotes } = parseOdtContentXml(decodeXmlBuffer(contentBuf), stylesInfo.listStyles);

  const paragraphs = blocks
    .filter((b): b is Extract<OdtBodyBlock, { kind: "paragraph" }> => b.kind === "paragraph")
    .map((b) => b.paragraph);
  const tables = blocks
    .filter((b): b is Extract<OdtBodyBlock, { kind: "table" }> => b.kind === "table")
    .map((b) => b.table);

  const bodyLines = blocks
    .map((b) => (b.kind === "paragraph" ? b.paragraph.text : b.table.text))
    .filter((t) => t.length > 0);

  const fullTextParts: string[] = [];
  if (options.includeHeadersFootersInFullText && stylesInfo.headers.length > 0) {
    fullTextParts.push(...stylesInfo.headers);
  }
  fullTextParts.push(...bodyLines);
  if (footnotes.length > 0) {
    fullTextParts.push(...footnotes);
  }
  if (options.includeHeadersFootersInFullText && stylesInfo.footers.length > 0) {
    fullTextParts.push(...stylesInfo.footers);
  }

  const sections = buildOdtSections(blocks, footnotes);

  return {
    paragraphs,
    tables,
    headers: stylesInfo.headers,
    footers: stylesInfo.footers,
    footnotes,
    sections,
    fullText: fullTextParts.join("\n"),
  };
}

/** Converts a parsed ODT document into a `@kley/base` `DocumentDigest` (`kind: "doc"`). */
export function toOdtDocumentDigest(
  parsed: OdtParsedDocument,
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

function parseOdsDateValue(raw: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4] ?? 0);
  const minute = Number(m[5] ?? 0);
  const second = Number(m[6] ?? 0);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
}

function parseOdsTimeValue(raw: string): string | null {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1] ?? 0);
  const min = Number(m[2] ?? 0);
  const sec = Math.floor(Number(m[3] ?? 0));
  const pad = (n: number) => String(n).padStart(2, "0");
  return sec === 0 ? `${pad(h)}:${pad(min)}` : `${pad(h)}:${pad(min)}:${pad(sec)}`;
}

function collectHiddenOdsTableStyles(xml: string | undefined, hiddenStyles: Set<string>): void {
  if (!xml) return;
  let currentStyleName: string | null = null;
  let currentFamily: string | null = null;

  const parser = createXmlSaxParser(
    { xmlns: false },
    {
      onOpenTag(tag) {
        if (tag.name === "style:style") {
          currentStyleName = tag.attributes["style:name"] ? String(tag.attributes["style:name"]) : null;
          currentFamily = tag.attributes["style:family"] ? String(tag.attributes["style:family"]) : null;
          return;
        }
        if (tag.name === "style:table-properties" && currentStyleName && currentFamily === "table") {
          if (tag.attributes["table:display"] === "false") {
            hiddenStyles.add(currentStyleName);
          }
        }
      },
      onCloseTag(tag) {
        if (tag.name === "style:style") {
          currentStyleName = null;
          currentFamily = null;
        }
      },
    },
  );
  parser.write(xml).close();
}

/**
 * Parses an OpenDocument Spreadsheet (`.ods`) buffer using `yauzl` + `saxes`,
 * trimming trailing repeated empty rows/columns (`table:number-rows-repeated="1048576"`) without allocating them.
 */
export async function parseOdsBuffer(input: BinaryInput, options: OdxReadOptions = {}): Promise<XlsxParsedWorkbook> {
  const buffer = toNodeBuffer(input);
  const zip = await validateZipBuffer(buffer, options.preflight);
  const rawEntries = await readOdfEntries(buffer);

  const manifestBuf = rawEntries.get("META-INF/manifest.xml");
  assertOdfNotEncrypted(manifestBuf ? decodeXmlBuffer(manifestBuf) : undefined);

  const contentBuf = rawEntries.get("content.xml");
  ZipFormatError.invariant(contentBuf !== undefined, "INVALID_ZIP", "ODS не содержит content.xml.");

  const includeHidden = options.includeHidden ?? true;
  const trimTrailingEmptyRows = options.trimTrailingEmptyRows ?? true;
  const trimTrailingEmptyCells = options.trimTrailingEmptyCells ?? true;
  const maxColumnsPerSheet = options.maxColumnsPerSheet ?? 10_000;
  const maxRowsPerSheet = options.maxRowsPerSheet ?? DEFAULT_MAX_ODS_ROWS;
  const maxHtmlRows = options.maxHtmlRows ?? 500;

  const hiddenStyles = new Set<string>();
  const stylesBuf = rawEntries.get("styles.xml");
  if (stylesBuf) collectHiddenOdsTableStyles(decodeXmlBuffer(stylesBuf), hiddenStyles);

  const contentXml = decodeXmlBuffer(contentBuf);
  collectHiddenOdsTableStyles(contentXml, hiddenStyles);

  const sheets: XlsxParsedSheet[] = [];
  let inSpreadsheet = false;
  let tableDepth = 0;

  type ActiveSheet = {
    name: string;
    state: XlsxSheetState;
    sparseRows: Map<number, Map<number, XlsxCellScalar>>;
    merges: MergeRect[];
    rowCursor: number;
  };
  let activeSheet: ActiveSheet | null = null;

  type ActiveRow = {
    repeat: number;
    colCursor: number;
    cells: Map<number, XlsxCellScalar>;
    merges: Array<{ col: number; colspan: number; rowspan: number }>;
    hasValue: boolean;
  };
  let activeRow: ActiveRow | null = null;

  type ActiveCell = {
    repeat: number;
    colspan: number;
    rowspan: number;
    valueType: string | undefined;
    rawValue: string | undefined;
    booleanValue: string | undefined;
    dateValue: string | undefined;
    timeValue: string | undefined;
    stringValue: string | undefined;
    covered: boolean;
    paragraphs: string[];
    curParagraphParts: string[] | null;
  };
  let activeCell: ActiveCell | null = null;
  let annotationDepth = 0;

  const parser = createXmlSaxParser(
    { xmlns: false },
    {
      onOpenTag(tag) {
        const name = tag.name;
        if (name === "office:spreadsheet") {
          inSpreadsheet = true;
          return;
        }
        if (!inSpreadsheet) return;

        if (name === "office:annotation") {
          annotationDepth += 1;
          return;
        }
        if (annotationDepth > 0) return;

        if (name === "table:table") {
          tableDepth += 1;
          if (tableDepth === 1) {
            const sheetName = String(tag.attributes["table:name"] ?? `Sheet${sheets.length + 1}`);
            const styleName = tag.attributes["table:style-name"] ? String(tag.attributes["table:style-name"]) : "";
            const vis = tag.attributes["table:visibility"];
            const isHidden = hiddenStyles.has(styleName) || vis === "hidden" || vis === "filter";
            const state: XlsxSheetState = isHidden ? "hidden" : "visible";
            if (!includeHidden && state !== "visible") {
              activeSheet = null;
            } else {
              activeSheet = {
                name: sheetName,
                state,
                sparseRows: new Map(),
                merges: [],
                rowCursor: 1,
              };
            }
          }
          return;
        }

        if (!activeSheet || tableDepth !== 1) return;

        if (name === "table:table-row") {
          const repeat = parsePositiveRepeat(tag.attributes["table:number-rows-repeated"] as string | undefined, 1);
          activeRow = {
            repeat,
            colCursor: 1,
            cells: new Map(),
            merges: [],
            hasValue: false,
          };
          return;
        }

        if (!activeRow) return;

        if (name === "table:table-cell" || name === "table:covered-table-cell") {
          const repeat = parsePositiveRepeat(tag.attributes["table:number-columns-repeated"] as string | undefined, 1);
          const colspan = parsePositiveRepeat(tag.attributes["table:number-columns-spanned"] as string | undefined, 1);
          const rowspan = parsePositiveRepeat(tag.attributes["table:number-rows-spanned"] as string | undefined, 1);
          activeCell = {
            repeat,
            colspan,
            rowspan,
            valueType: tag.attributes["office:value-type"] as string | undefined,
            rawValue: tag.attributes["office:value"] as string | undefined,
            booleanValue: tag.attributes["office:boolean-value"] as string | undefined,
            dateValue: tag.attributes["office:date-value"] as string | undefined,
            timeValue: tag.attributes["office:time-value"] as string | undefined,
            stringValue: tag.attributes["office:string-value"] as string | undefined,
            covered: name === "table:covered-table-cell",
            paragraphs: [],
            curParagraphParts: null,
          };
          return;
        }

        if (activeCell) {
          if (name === "text:p" || name === "text:h") {
            activeCell.curParagraphParts = [];
          } else if (activeCell.curParagraphParts) {
            if (name === "text:s") {
              const count = Math.min(parsePositiveRepeat(tag.attributes["text:c"] as string | undefined, 1), MAX_ODF_SPACES_REPEAT);
              activeCell.curParagraphParts.push(" ".repeat(count));
            } else if (name === "text:tab") {
              activeCell.curParagraphParts.push("\t");
            } else if (name === "text:line-break") {
              activeCell.curParagraphParts.push("\n");
            }
          }
        }
      },

      onText(text) {
        if (annotationDepth > 0 || !activeCell?.curParagraphParts) return;
        activeCell.curParagraphParts.push(text);
      },

      onCloseTag(tag) {
        const name = tag.name;
        if (name === "office:spreadsheet") {
          inSpreadsheet = false;
          return;
        }
        if (!inSpreadsheet) return;

        if (name === "office:annotation") {
          if (annotationDepth > 0) annotationDepth -= 1;
          return;
        }
        if (annotationDepth > 0) return;

        if (activeCell) {
          if ((name === "text:p" || name === "text:h") && activeCell.curParagraphParts) {
            activeCell.paragraphs.push(activeCell.curParagraphParts.join(""));
            activeCell.curParagraphParts = null;
            return;
          }
          if ((name === "table:table-cell" || name === "table:covered-table-cell") && activeRow) {
            if (!activeCell.covered) {
              const textVal = activeCell.paragraphs.join("\n");
              let scalar: XlsxCellScalar = null;
              const vt = activeCell.valueType;

              if ((vt === "float" || vt === "currency" || vt === "percentage") && activeCell.rawValue !== undefined) {
                const num = Number(activeCell.rawValue);
                scalar = Number.isFinite(num) ? num : (textVal !== "" ? textVal : null);
              } else if (vt === "boolean" && activeCell.booleanValue !== undefined) {
                scalar = activeCell.booleanValue === "true";
              } else if (vt === "date" && activeCell.dateValue !== undefined) {
                scalar = parseOdsDateValue(activeCell.dateValue) ?? (textVal !== "" ? textVal : null);
              } else if (vt === "time" && activeCell.timeValue !== undefined) {
                scalar = parseOdsTimeValue(activeCell.timeValue) ?? (textVal !== "" ? textVal : null);
              } else if (vt === "string" && activeCell.stringValue !== undefined) {
                scalar = activeCell.stringValue !== "" ? activeCell.stringValue : (textVal !== "" ? textVal : null);
              } else if (textVal !== "") {
                scalar = textVal;
              }

              if (scalar !== null && scalar !== "") {
                const endCol = activeRow.colCursor + activeCell.repeat - 1;
                XlsxFormatError.invariant(
                  endCol <= maxColumnsPerSheet,
                  "INVALID_XLSX",
                  () => `Лист "${activeSheet?.name ?? ""}" превышает предел колонок (${maxColumnsPerSheet}).`,
                );
                for (let i = 0; i < activeCell.repeat; i += 1) {
                  activeRow.cells.set(activeRow.colCursor + i, scalar);
                }
                activeRow.hasValue = true;
              }

              if ((activeCell.colspan > 1 || activeCell.rowspan > 1) && activeRow.colCursor <= maxColumnsPerSheet) {
                activeRow.merges.push({
                  col: activeRow.colCursor,
                  colspan: Math.min(activeCell.colspan, maxColumnsPerSheet - activeRow.colCursor + 1),
                  rowspan: activeCell.rowspan,
                });
              }
            }

            activeRow.colCursor += activeCell.repeat;
            activeCell = null;
            return;
          }
        }

        if (name === "table:table-row" && activeRow && activeSheet) {
          if (activeRow.hasValue || activeRow.merges.length > 0) {
            const endRow = activeSheet.rowCursor + activeRow.repeat - 1;
            XlsxFormatError.invariant(
              endRow <= maxRowsPerSheet,
              "INVALID_XLSX",
              () => `Лист "${activeSheet?.name ?? ""}" содержит больше ${maxRowsPerSheet} строк.`,
            );
            for (let r = 0; r < activeRow.repeat; r += 1) {
              const targetRow = activeSheet.rowCursor + r;
              if (activeRow.cells.size > 0) {
                activeSheet.sparseRows.set(targetRow, new Map(activeRow.cells));
              }
              for (const m of activeRow.merges) {
                activeSheet.merges.push({
                  r1: targetRow,
                  c1: m.col,
                  r2: targetRow + m.rowspan - 1,
                  c2: m.col + m.colspan - 1,
                });
              }
            }
          }
          // Empty repeated rows (e.g., table:number-rows-repeated="1048576") only advance the cursor with zero allocation.
          activeSheet.rowCursor += activeRow.repeat;
          activeRow = null;
          return;
        }

        if (name === "table:table") {
          if (tableDepth === 1 && activeSheet) {
            sheets.push(
              buildParsedSheetFromSparseRows(activeSheet.name, activeSheet.state, activeSheet.sparseRows, activeSheet.merges, {
                trimTrailingEmptyRows,
                trimTrailingEmptyCells,
                maxColumnsPerSheet,
                maxRowsPerSheet,
                maxHtmlRows,
              }),
            );
            activeSheet = null;
          }
          if (tableDepth > 0) tableDepth -= 1;
        }
      },
    },
  );

  parser.write(contentXml).close();

  XlsxFormatError.invariant(sheets.length > 0, "INVALID_XLSX", "Книга ODS не содержит ни одного подходящего листа.");

  return {
    date1904: false,
    sheets,
    zip,
  };
}

type OdxReadOptions = XlsxReadOptions;

/** Converts a parsed ODS workbook into a `@kley/base` `DocumentDigest` (`kind: "spreadsheet"`). */
export function toOdsDocumentDigest(
  parsed: XlsxParsedWorkbook,
  options: { readonly fileId?: string; readonly includeHidden?: boolean; readonly maxPreviewRows?: number } = {},
): DocumentDigest {
  return toXlsxDocumentDigest(parsed, options);
}
