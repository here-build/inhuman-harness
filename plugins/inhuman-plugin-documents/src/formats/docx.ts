import type { DocumentDigest, DocumentDigestSection } from "../types.js";
import yauzl from "yauzl";

import { ZipFormatError } from "./errors.js";
import { validateZipBuffer, type BinaryInput, type ZipPreflightOptions } from "./xlsx.js";
import { createXmlSaxParser } from "./xml.js";

export type DocxReadOptions = {
  readonly preflight?: ZipPreflightOptions;
  readonly fileId?: string;
  readonly includeHeadersFootersInFullText?: boolean;
};

export type DocxTableCell = {
  readonly text: string;
  readonly colspan: number;
  readonly rowspan: number;
};

export type DocxParsedTable = {
  readonly rows: readonly (readonly DocxTableCell[])[];
  readonly html: string;
  readonly text: string;
};

export type DocxParsedParagraph = {
  readonly text: string;
  readonly prefix: string | null;
  readonly styleId: string | null;
  readonly headingLevel: number | null;
  readonly numId: string | null;
  readonly ilvl: number | null;
};

export type DocxParsedDocument = {
  readonly paragraphs: readonly DocxParsedParagraph[];
  readonly tables: readonly DocxParsedTable[];
  readonly headers: readonly string[];
  readonly footers: readonly string[];
  readonly deletedTexts: readonly string[];
  readonly sections: readonly DocumentDigestSection[];
  readonly fullText: string;
  readonly stats: {
    readonly numPrCount: number;
    readonly tableCount: number;
    readonly gridSpanCount: number;
    readonly vMergeCount: number;
    readonly delCount: number;
    readonly insCount: number;
  };
};

type NumberingLevelDef = {
  readonly start: number;
  readonly numFmt: string;
  readonly lvlText: string;
  readonly lvlRestart: number | null;
};

type NumberingModel = {
  readonly abstractNums: Map<string, Map<number, NumberingLevelDef>>;
  readonly nums: Map<string, { readonly abstractNumId: string; readonly startOverrides: Map<number, number> }>;
};

type StyleDef = {
  readonly name: string | null;
  readonly basedOn: string | null;
  readonly outlineLvl: number | null;
  readonly numId: string | null;
  readonly ilvl: number | null;
};

type RawStyleDef = StyleDef & {
  readonly outlineLvlReset: boolean;
};

function decodeXmlBuffer(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  if (
    (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) ||
    (buf.length >= 4 && buf[0] === 0x3c && buf[1] === 0x00 && buf[2] === 0x3f && buf[3] === 0x00)
  ) {
    return new TextDecoder("utf-16le").decode(buf).replace(/^\uFEFF/, "");
  }
  if (
    (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) ||
    (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x3c && buf[2] === 0x00 && buf[3] === 0x3f)
  ) {
    return new TextDecoder("utf-16be").decode(buf).replace(/^\uFEFF/, "");
  }
  const head = buf.subarray(0, 512).toString("latin1");
  const encMatch = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(head);
  const label = encMatch?.[1]?.trim();
  if (label && !/^utf-?8$/i.test(label)) {
    try {
      return new TextDecoder(label).decode(buf).replace(/^\uFEFF/, "");
    } catch {
      // Fall back to UTF-8 if TextDecoder does not recognize the declared encoding label
    }
  }
  return buf.toString("utf8").replace(/^\uFEFF/, "");
}

function toNodeBuffer(input: BinaryInput): Buffer {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizeWordTarget(target: string): string {
  const cleaned = target.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleaned.startsWith("word/")) return cleaned;
  if (cleaned.startsWith("../")) return cleaned.replace(/^\.\.\//, "");
  return `word/${cleaned}`;
}

function toRoman(num: number): string {
  if (num <= 0 || num >= 4000) return String(num);
  const table: ReadonlyArray<readonly [number, string]> = [
    [1000, "M"],
    [900, "CM"],
    [500, "D"],
    [400, "CD"],
    [100, "C"],
    [90, "XC"],
    [50, "L"],
    [40, "XL"],
    [10, "X"],
    [9, "IX"],
    [5, "V"],
    [4, "IV"],
    [1, "I"],
  ];
  let n = num;
  let out = "";
  for (const [val, sym] of table) {
    while (n >= val) {
      out += sym;
      n -= val;
    }
  }
  return out;
}

function toAlpha(num: number): string {
  if (num <= 0) return String(num);
  let n = num;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function formatNumberValue(value: number, numFmt: string): string {
  switch (numFmt) {
    case "lowerLetter":
      return toAlpha(value).toLowerCase();
    case "upperLetter":
      return toAlpha(value);
    case "lowerRoman":
      return toRoman(value).toLowerCase();
    case "upperRoman":
      return toRoman(value);
    case "bullet":
      return "•";
    case "none":
      return "";
    case "decimal":
    default:
      return String(value);
  }
}

async function readDocxXmlEntries(buffer: Buffer): Promise<Map<string, string>> {
  const wanted = (name: string): boolean =>
    name === "word/document.xml" ||
    name === "word/_rels/document.xml.rels" ||
    name === "word/numbering.xml" ||
    name === "word/styles.xml" ||
    /^word\/(?:header|footer)\d*\.xml$/i.test(name);

  return new Promise<Map<string, string>>((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(new ZipFormatError("INVALID_ZIP", "DOCX не является корректным ZIP-архивом.", { cause: openErr }));
        return;
      }

      const entries = new Map<string, string>();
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
            fail(new ZipFormatError("INVALID_ZIP", `Не удалось прочитать ${entry.fileName} из DOCX.`, { cause: streamErr }));
            return;
          }
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", fail);
          stream.on("end", () => {
            entries.set(entry.fileName, decodeXmlBuffer(Buffer.concat(chunks)));
            zipfile.readEntry();
          });
        });
      });

      zipfile.readEntry();
    });
  });
}

function parseRelsXml(xml: string | undefined): Map<string, { readonly type: string; readonly target: string }> {
  const rels = new Map<string, { readonly type: string; readonly target: string }>();
  if (!xml) return rels;
  const parser = createXmlSaxParser({ xmlns: false }, {
    onOpenTag(tag) {
      if (tag.name === "Relationship") {
        const id = String(tag.attributes.Id ?? "");
        const type = String(tag.attributes.Type ?? "");
        const target = String(tag.attributes.Target ?? "");
        if (id && target) rels.set(id, { type, target: normalizeWordTarget(target) });
      }
    },
  });
  parser.write(xml).close();
  return rels;
}

function parseStylesXml(xml: string | undefined): Map<string, StyleDef> {
  const rawStyles = new Map<string, RawStyleDef>();
  if (!xml) return new Map();

  let currentId: string | null = null;
  let currentName: string | null = null;
  let currentBasedOn: string | null = null;
  let currentOutline: number | null = null;
  let currentOutlineReset = false;
  let currentNumId: string | null = null;
  let currentIlvl: number | null = null;
  let inPPr = false;
  let inNumPr = false;

  const parser = createXmlSaxParser({ xmlns: false }, {
    onOpenTag(tag) {
      if (tag.name === "w:style") {
        currentId = tag.attributes["w:styleId"] ? String(tag.attributes["w:styleId"]) : null;
        currentName = null;
        currentBasedOn = null;
        currentOutline = null;
        currentOutlineReset = false;
        currentNumId = null;
        currentIlvl = null;
        inPPr = false;
        inNumPr = false;
      } else if (currentId !== null) {
        if (!inPPr && tag.name === "w:name") {
          currentName = tag.attributes["w:val"] ? String(tag.attributes["w:val"]) : null;
        } else if (!inPPr && tag.name === "w:basedOn") {
          currentBasedOn = tag.attributes["w:val"] ? String(tag.attributes["w:val"]) : null;
        } else if (tag.name === "w:pPr") {
          inPPr = true;
        } else if (inPPr && tag.name === "w:outlineLvl") {
          const val = Number(tag.attributes["w:val"]);
          if (Number.isInteger(val)) {
            if (val >= 0 && val <= 8) {
              currentOutline = val + 1;
              currentOutlineReset = false;
            } else if (val === 9) {
              currentOutline = null;
              currentOutlineReset = true;
            }
          }
        } else if (inPPr && tag.name === "w:numPr") {
          inNumPr = true;
        } else if (inNumPr && tag.name === "w:numId") {
          currentNumId = tag.attributes["w:val"] ? String(tag.attributes["w:val"]) : null;
        } else if (inNumPr && tag.name === "w:ilvl") {
          const val = Number(tag.attributes["w:val"]);
          if (Number.isInteger(val) && val >= 0) currentIlvl = val;
        }
      }
    },
    onCloseTag(tag) {
      if (tag.name === "w:numPr") inNumPr = false;
      else if (tag.name === "w:pPr") inPPr = false;
      else if (tag.name === "w:style" && currentId !== null) {
        rawStyles.set(currentId, {
          name: currentName,
          basedOn: currentBasedOn,
          outlineLvl: currentOutline,
          outlineLvlReset: currentOutlineReset,
          numId: currentNumId,
          ilvl: currentIlvl,
        });
        currentId = null;
      }
    },
  });
  parser.write(xml).close();

  const resolved = new Map<string, StyleDef>();
  const resolveStyle = (id: string, visiting: Set<string>): StyleDef | undefined => {
    const existing = resolved.get(id);
    if (existing) return existing;
    const raw = rawStyles.get(id);
    if (!raw) return undefined;
    if (visiting.has(id)) {
      return {
        name: raw.name,
        basedOn: raw.basedOn,
        outlineLvl: raw.outlineLvlReset ? null : raw.outlineLvl,
        numId: raw.numId,
        ilvl: raw.ilvl,
      };
    }
    visiting.add(id);
    const parent = raw.basedOn ? resolveStyle(raw.basedOn, visiting) : undefined;
    visiting.delete(id);
    const merged: StyleDef = {
      name: raw.name,
      basedOn: raw.basedOn,
      outlineLvl: raw.outlineLvlReset ? null : (raw.outlineLvl ?? parent?.outlineLvl ?? null),
      numId: raw.numId ?? parent?.numId ?? null,
      ilvl: raw.ilvl ?? parent?.ilvl ?? null,
    };
    resolved.set(id, merged);
    return merged;
  };

  for (const id of rawStyles.keys()) {
    resolveStyle(id, new Set());
  }
  return resolved;
}

function parseNumberingXml(xml: string | undefined): NumberingModel {
  const abstractNums = new Map<string, Map<number, NumberingLevelDef>>();
  const nums = new Map<string, { readonly abstractNumId: string; readonly startOverrides: Map<number, number> }>();
  if (!xml) return { abstractNums, nums };

  let curAbstractId: string | null = null;
  let curAbstractMap: Map<number, NumberingLevelDef> | null = null;
  let curIlvl: number | null = null;
  let lvlStart = 1;
  let lvlFmt = "decimal";
  let lvlText = "%1.";
  let lvlRestart: number | null = null;

  let curNumId: string | null = null;
  let curNumAbstractId = "";
  let curOverrides = new Map<number, number>();
  let curOverrideIlvl: number | null = null;

  const parser = createXmlSaxParser({ xmlns: false }, {
    onOpenTag(tag) {
      if (tag.name === "w:abstractNum") {
        curAbstractId = tag.attributes["w:abstractNumId"] ? String(tag.attributes["w:abstractNumId"]) : null;
        curAbstractMap = new Map();
      } else if (curAbstractId !== null && tag.name === "w:lvl") {
        const ilvl = Number(tag.attributes["w:ilvl"] ?? 0);
        curIlvl = Number.isInteger(ilvl) && ilvl >= 0 ? ilvl : 0;
        lvlStart = 1;
        lvlFmt = "decimal";
        lvlText = `%${curIlvl + 1}.`;
        lvlRestart = null;
      } else if (curIlvl !== null) {
        if (tag.name === "w:start") {
          const val = Number(tag.attributes["w:val"]);
          if (Number.isInteger(val)) lvlStart = val;
        } else if (tag.name === "w:numFmt") {
          lvlFmt = String(tag.attributes["w:val"] ?? "decimal");
        } else if (tag.name === "w:lvlText") {
          lvlText = String(tag.attributes["w:val"] ?? "");
        } else if (tag.name === "w:lvlRestart") {
          const val = Number(tag.attributes["w:val"]);
          if (Number.isInteger(val)) lvlRestart = val;
        }
      } else if (tag.name === "w:num") {
        curNumId = tag.attributes["w:numId"] ? String(tag.attributes["w:val"] ?? tag.attributes["w:numId"]) : null;
        curNumAbstractId = "";
        curOverrides = new Map();
      } else if (curNumId !== null) {
        if (tag.name === "w:abstractNumId") {
          curNumAbstractId = String(tag.attributes["w:val"] ?? "");
        } else if (tag.name === "w:lvlOverride") {
          const ilvl = Number(tag.attributes["w:ilvl"]);
          curOverrideIlvl = Number.isInteger(ilvl) ? ilvl : null;
        } else if (curOverrideIlvl !== null && tag.name === "w:startOverride") {
          const val = Number(tag.attributes["w:val"]);
          if (Number.isInteger(val)) curOverrides.set(curOverrideIlvl, val);
        }
      }
    },
    onCloseTag(tag) {
      if (tag.name === "w:lvl" && curAbstractMap && curIlvl !== null) {
        curAbstractMap.set(curIlvl, { start: lvlStart, numFmt: lvlFmt, lvlText, lvlRestart });
        curIlvl = null;
      } else if (tag.name === "w:abstractNum" && curAbstractId !== null && curAbstractMap) {
        abstractNums.set(curAbstractId, curAbstractMap);
        curAbstractId = null;
        curAbstractMap = null;
      } else if (tag.name === "w:lvlOverride") {
        curOverrideIlvl = null;
      } else if (tag.name === "w:num" && curNumId !== null) {
        nums.set(curNumId, { abstractNumId: curNumAbstractId, startOverrides: curOverrides });
        curNumId = null;
      }
    },
  });
  parser.write(xml).close();
  return { abstractNums, nums };
}

class NumberingCounterState {
  private readonly model: NumberingModel;
  private readonly countersByNumId = new Map<string, number[]>();

  constructor(model: NumberingModel) {
    this.model = model;
  }

  nextPrefix(numId: string, ilvl: number): string {
    const numDef = this.model.nums.get(numId);
    const levels = numDef ? this.model.abstractNums.get(numDef.abstractNumId) : undefined;
    if (!numDef || !levels) return "";

    let counters = this.countersByNumId.get(numId);
    if (!counters) {
      counters = [];
      this.countersByNumId.set(numId, counters);
    }

    const levelDef = levels.get(ilvl) ?? { start: 1, numFmt: "decimal", lvlText: `%${ilvl + 1}.`, lvlRestart: null };
    const startVal = numDef.startOverrides.get(ilvl) ?? levelDef.start;

    for (let lvl = 0; lvl < ilvl; lvl += 1) {
      if (counters[lvl] === undefined) {
        const parentDef = levels.get(lvl);
        counters[lvl] = numDef.startOverrides.get(lvl) ?? parentDef?.start ?? 1;
      }
    }

    if (counters[ilvl] === undefined) {
      counters[ilvl] = startVal;
    } else {
      counters[ilvl] = counters[ilvl]! + 1;
    }

    // Reset deeper levels
    for (let lvl = ilvl + 1; lvl <= 9; lvl += 1) {
      const deeperDef = levels.get(lvl);
      if (deeperDef?.lvlRestart === 0) continue;
      delete counters[lvl];
    }

    if (levelDef.numFmt === "bullet") return "•";
    if (levelDef.numFmt === "none") return "";

    let formatted = levelDef.lvlText || `%${ilvl + 1}.`;
    formatted = formatted.replace(/%(\d+)/g, (_m, group: string) => {
      const targetLvl = Number(group) - 1;
      const targetDef = levels.get(targetLvl);
      const countVal = counters![targetLvl] ?? numDef.startOverrides.get(targetLvl) ?? targetDef?.start ?? 1;
      return formatNumberValue(countVal, targetDef?.numFmt ?? "decimal");
    });

    return formatted.trim();
  }
}

type MutableTableCell = {
  text: string;
  gridSpan: number;
  vMerge: "restart" | "continue" | null;
  rowspan: number;
  skipped: boolean;
};

function finalizeTable(rawRows: MutableTableCell[][]): DocxParsedTable {
  const activeVMerge = new Map<number, MutableTableCell>();

  for (const row of rawRows) {
    const extendedThisRow = new Set<MutableTableCell>();
    let gridCol = 0;
    for (const cell of row) {
      const span = Math.max(1, cell.gridSpan);
      if (cell.vMerge === "restart") {
        cell.rowspan = 1;
        for (let c = gridCol; c < gridCol + span; c += 1) {
          activeVMerge.set(c, cell);
        }
      } else if (cell.vMerge === "continue") {
        const master = activeVMerge.get(gridCol);
        if (master) {
          if (!extendedThisRow.has(master)) {
            master.rowspan += 1;
            extendedThisRow.add(master);
          }
          cell.skipped = true;
        }
      } else {
        for (let c = gridCol; c < gridCol + span; c += 1) {
          activeVMerge.delete(c);
        }
      }
      gridCol += span;
    }
  }

  const cleanRows: DocxTableCell[][] = [];
  const htmlRows: string[] = [];
  const textRows: string[] = [];

  for (const row of rawRows) {
    const outCells: DocxTableCell[] = [];
    const htmlCells: string[] = [];
    const rowTexts: string[] = [];
    for (const cell of row) {
      if (cell.skipped) continue;
      outCells.push({
        text: cell.text,
        colspan: cell.gridSpan,
        rowspan: cell.rowspan,
      });
      const attrs = [
        ...(cell.gridSpan > 1 ? [`colspan="${cell.gridSpan}"`] : []),
        ...(cell.rowspan > 1 ? [`rowspan="${cell.rowspan}"`] : []),
      ];
      const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
      htmlCells.push(`<td${attrStr}>${escapeHtml(cell.text)}</td>`);
      rowTexts.push(cell.text);
    }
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

type BodyBlock =
  | { readonly kind: "paragraph"; readonly paragraph: DocxParsedParagraph }
  | { readonly kind: "table"; readonly table: DocxParsedTable };

function parseWordXmlPart(
  xml: string,
  styles: Map<string, StyleDef>,
  numbering: NumberingCounterState,
): {
  readonly blocks: BodyBlock[];
  readonly deletedTexts: string[];
  readonly headerRelIds: string[];
  readonly footerRelIds: string[];
  readonly stats: {
    numPrCount: number;
    tableCount: number;
    gridSpanCount: number;
    vMergeCount: number;
    delCount: number;
    insCount: number;
  };
} {
  const blocks: BodyBlock[] = [];
  const deletedTexts: string[] = [];
  const headerRelIds: string[] = [];
  const footerRelIds: string[] = [];
  const stats = {
    numPrCount: 0,
    tableCount: 0,
    gridSpanCount: 0,
    vMergeCount: 0,
    delCount: 0,
    insCount: 0,
  };

  let fallbackDepth = 0;
  let instrDepth = 0;
  let delDepth = 0;
  let inTextTag = false;
  let inDelTextTag = false;
  let curDelParts: string[] = [];

  // Paragraph state
  let inParagraph = false;
  let inPPr = false;
  let inNumPr = false;
  let pParts: string[] = [];
  let pStyleId: string | null = null;
  let pOutlineLvl: number | null = null;
  let pOutlineLvlReset = false;
  let pNumId: string | null = null;
  let pIlvl: number | null = null;
  let pHadNumPr = false;

  // Table state (supports nested tables via stack)
  type TableCtx = {
    rows: MutableTableCell[][];
    curRow: MutableTableCell[] | null;
    curCell: MutableTableCell | null;
    cellParagraphs: string[];
    inTcPr: boolean;
  };
  const tableStack: TableCtx[] = [];

  const parser = createXmlSaxParser({ xmlns: false }, {
    onOpenTag(tag) {
      const name = tag.name;

      if (name === "mc:Fallback") {
        fallbackDepth += 1;
        return;
      }
      if (fallbackDepth > 0) return;

      if (name === "w:instrText") {
        instrDepth += 1;
        return;
      }

      if (name === "w:del" || name === "w:moveFrom") {
        if (name === "w:del") stats.delCount += 1;
        if (delDepth === 0) curDelParts = [];
        delDepth += 1;
        return;
      }
      if (name === "w:ins" || name === "w:moveTo") {
        if (name === "w:ins") stats.insCount += 1;
        return;
      }

      if (delDepth > 0) {
        if (name === "w:delText" || name === "w:t") inDelTextTag = true;
        return;
      }

      if (name === "w:tbl") {
        stats.tableCount += 1;
        tableStack.push({ rows: [], curRow: null, curCell: null, cellParagraphs: [], inTcPr: false });
        return;
      }

      const activeTable = tableStack[tableStack.length - 1];
      if (activeTable) {
        if (name === "w:tr") {
          activeTable.curRow = [];
          return;
        }
        if (name === "w:tc") {
          activeTable.curCell = { text: "", gridSpan: 1, vMerge: null, rowspan: 1, skipped: false };
          activeTable.cellParagraphs = [];
          return;
        }
        if (name === "w:tcPr" && activeTable.curCell) {
          activeTable.inTcPr = true;
          return;
        }
        if (activeTable.inTcPr && activeTable.curCell) {
          if (name === "w:gridSpan") {
            const val = Number(tag.attributes["w:val"] ?? 1);
            if (Number.isInteger(val) && val > 1) {
              activeTable.curCell.gridSpan = val;
              stats.gridSpanCount += 1;
            }
          } else if (name === "w:vMerge") {
            const val = tag.attributes["w:val"];
            activeTable.curCell.vMerge = val === "restart" ? "restart" : "continue";
            stats.vMergeCount += 1;
          }
        }
      }

      if (name === "w:p") {
        inParagraph = true;
        inPPr = false;
        inNumPr = false;
        pParts = [];
        pStyleId = null;
        pOutlineLvl = null;
        pOutlineLvlReset = false;
        pNumId = null;
        pIlvl = null;
        pHadNumPr = false;
        return;
      }

      if (inParagraph) {
        if (name === "w:pPr") {
          inPPr = true;
          return;
        }
        if (inPPr) {
          if (name === "w:pStyle") {
            pStyleId = tag.attributes["w:val"] ? String(tag.attributes["w:val"]) : null;
          } else if (name === "w:outlineLvl") {
            const val = Number(tag.attributes["w:val"]);
            if (Number.isInteger(val)) {
              if (val >= 0 && val <= 8) {
                pOutlineLvl = val + 1;
                pOutlineLvlReset = false;
              } else if (val === 9) {
                pOutlineLvl = null;
                pOutlineLvlReset = true;
              }
            }
          } else if (name === "w:numPr") {
            inNumPr = true;
            pHadNumPr = true;
          } else if (inNumPr && name === "w:numId") {
            pNumId = tag.attributes["w:val"] ? String(tag.attributes["w:val"]) : null;
          } else if (inNumPr && name === "w:ilvl") {
            const val = Number(tag.attributes["w:val"]);
            if (Number.isInteger(val) && val >= 0) pIlvl = val;
          }
          return;
        }

        if (name === "w:t" && instrDepth === 0) {
          inTextTag = true;
        } else if (name === "w:tab" && instrDepth === 0) {
          pParts.push("\t");
        } else if ((name === "w:br" || name === "w:cr") && instrDepth === 0) {
          pParts.push("\n");
        }
      }

      if (name === "w:headerReference") {
        const rId = String(tag.attributes["r:id"] ?? "");
        if (rId) headerRelIds.push(rId);
      } else if (name === "w:footerReference") {
        const rId = String(tag.attributes["r:id"] ?? "");
        if (rId) footerRelIds.push(rId);
      }
    },

    onText(text) {
      if (fallbackDepth > 0 || instrDepth > 0) return;
      if (inDelTextTag && delDepth > 0) {
        curDelParts.push(text);
        return;
      }
      if (inTextTag && inParagraph && delDepth === 0) {
        pParts.push(text);
      }
    },

    onCloseTag(tag) {
      const name = tag.name;

      if (name === "mc:Fallback") {
        if (fallbackDepth > 0) fallbackDepth -= 1;
        return;
      }
      if (fallbackDepth > 0) return;

      if (name === "w:instrText") {
        if (instrDepth > 0) instrDepth -= 1;
        return;
      }

      if (name === "w:delText" || name === "w:t") {
        inDelTextTag = false;
        inTextTag = false;
      }

      if (name === "w:del" || name === "w:moveFrom") {
        if (delDepth > 0) delDepth -= 1;
        if (delDepth === 0) {
          const delStr = curDelParts.join("").trim();
          if (delStr) deletedTexts.push(delStr);
          curDelParts = [];
        }
        return;
      }

      if (delDepth > 0) return;

      if (name === "w:numPr") {
        inNumPr = false;
        return;
      }
      if (name === "w:pPr") {
        inPPr = false;
        return;
      }

      if (name === "w:p" && inParagraph) {
        inParagraph = false;
        const styleDef = pStyleId ? styles.get(pStyleId) : undefined;
        const rawText = pParts.join("");
        const resolvedNumId = pNumId ?? styleDef?.numId ?? null;
        const resolvedIlvl = pIlvl ?? styleDef?.ilvl ?? (resolvedNumId !== null ? 0 : null);

        if (pHadNumPr) stats.numPrCount += 1;

        let prefix: string | null = null;
        if (resolvedNumId && resolvedNumId !== "0" && rawText.trim().length > 0) {
          const formatted = numbering.nextPrefix(resolvedNumId, resolvedIlvl ?? 0);
          if (formatted) prefix = formatted;
        }

        let headingLevel = pOutlineLvlReset ? null : (pOutlineLvl ?? styleDef?.outlineLvl ?? null);
        if (headingLevel === null && !pOutlineLvlReset && pStyleId) {
          const hMatch = /^(?:Heading|Заголовок)\s*(\d+)$/i.exec(pStyleId) ?? /^(?:heading|заголовок)\s*(\d+)$/i.exec(styleDef?.name ?? "");
          if (hMatch) headingLevel = Number(hMatch[1]);
        }

        const fullParagraphText = prefix ? `${prefix} ${rawText}` : rawText;
        const activeTable = tableStack[tableStack.length - 1];
        if (activeTable?.curCell) {
          if (fullParagraphText.length > 0) {
            activeTable.cellParagraphs.push(fullParagraphText);
          }
        } else {
          blocks.push({
            kind: "paragraph",
            paragraph: {
              text: fullParagraphText,
              prefix,
              styleId: pStyleId,
              headingLevel,
              numId: resolvedNumId,
              ilvl: resolvedIlvl,
            },
          });
        }
        return;
      }

      const activeTable = tableStack[tableStack.length - 1];
      if (activeTable) {
        if (name === "w:tcPr") {
          activeTable.inTcPr = false;
          return;
        }
        if (name === "w:tc" && activeTable.curCell && activeTable.curRow) {
          activeTable.curCell.text = activeTable.cellParagraphs.join("\n").trim();
          activeTable.curRow.push(activeTable.curCell);
          activeTable.curCell = null;
          activeTable.cellParagraphs = [];
          return;
        }
        if (name === "w:tr" && activeTable.curRow) {
          activeTable.rows.push(activeTable.curRow);
          activeTable.curRow = null;
          return;
        }
        if (name === "w:tbl") {
          tableStack.pop();
          const finalized = finalizeTable(activeTable.rows);
          const parentTable = tableStack[tableStack.length - 1];
          if (parentTable?.curCell) {
            if (finalized.text) parentTable.cellParagraphs.push(finalized.text);
          } else {
            blocks.push({ kind: "table", table: finalized });
          }
        }
      }
    },
  });

  parser.write(xml).close();
  return { blocks, deletedTexts, headerRelIds, footerRelIds, stats };
}

function buildSectionsFromBlocks(blocks: readonly BodyBlock[]): DocumentDigestSection[] {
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
      const isSectionHeading =
        p.headingLevel !== null || (p.ilvl === 0 && p.prefix !== null && /^\d+\.?$/.test(p.prefix));
      if (isSectionHeading && p.text.trim().length > 0) {
        flush();
        curTitle = p.text.trim();
        curLevel = p.headingLevel ?? 1;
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

  if (sections.length === 0) {
    sections.push({ section: "Документ", title: "Документ", level: 1, startOffset: 0, endOffset: 0, text: "" });
  }
  return sections;
}

/**
 * Parses a `.docx` buffer in pure TypeScript using `yauzl` + `saxes`, preserving `w:numPr` list numbering,
 * headers/footers, HTML `<table>` spans (`w:gridSpan` / `w:vMerge`), and separating `<w:del>` tracked deletions.
 */
export async function parseDocxBuffer(input: BinaryInput, options: DocxReadOptions = {}): Promise<DocxParsedDocument> {
  const buffer = toNodeBuffer(input);
  if (buffer.length >= 4 && buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0) {
    if (buffer.includes(Buffer.from("EncryptedPackage", "utf16le"))) {
      throw new ZipFormatError("ZIP_ENCRYPTED", "Документ DOCX защищён паролем (EncryptedPackage).");
    }
  }

  await validateZipBuffer(buffer, options.preflight);
  const xmlEntries = await readDocxXmlEntries(buffer);
  const documentXml = xmlEntries.get("word/document.xml");
  ZipFormatError.invariant(documentXml !== undefined, "INVALID_ZIP", "DOCX не содержит word/document.xml.");

  const rels = parseRelsXml(xmlEntries.get("word/_rels/document.xml.rels"));
  const styles = parseStylesXml(xmlEntries.get("word/styles.xml"));
  const numberingModel = parseNumberingXml(xmlEntries.get("word/numbering.xml"));
  const numberingState = new NumberingCounterState(numberingModel);

  const mainParsed = parseWordXmlPart(documentXml, styles, numberingState);

  const resolvePartTargets = (relIds: readonly string[], prefixRegex: RegExp): string[] => {
    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const id of relIds) {
      const target = rels.get(id)?.target;
      if (target && xmlEntries.has(target) && !seen.has(target)) {
        seen.add(target);
        resolved.push(target);
      }
    }
    for (const name of [...xmlEntries.keys()].sort()) {
      if (prefixRegex.test(name) && !seen.has(name)) {
        seen.add(name);
        resolved.push(name);
      }
    }
    return resolved;
  };

  const headerTargets = resolvePartTargets(mainParsed.headerRelIds, /^word\/header\d*\.xml$/i);
  const footerTargets = resolvePartTargets(mainParsed.footerRelIds, /^word\/footer\d*\.xml$/i);

  const extractPartText = (target: string): string => {
    const xml = xmlEntries.get(target);
    if (!xml) return "";
    const parsed = parseWordXmlPart(xml, styles, new NumberingCounterState(numberingModel));
    return parsed.blocks
      .map((b) => (b.kind === "paragraph" ? b.paragraph.text : b.table.text))
      .filter((t) => t.trim().length > 0)
      .join("\n")
      .trim();
  };

  const headers = headerTargets.map(extractPartText).filter((t) => t.length > 0);
  const footers = footerTargets.map(extractPartText).filter((t) => t.length > 0);

  const paragraphs = mainParsed.blocks
    .filter((b): b is Extract<BodyBlock, { kind: "paragraph" }> => b.kind === "paragraph")
    .map((b) => b.paragraph);
  const tables = mainParsed.blocks
    .filter((b): b is Extract<BodyBlock, { kind: "table" }> => b.kind === "table")
    .map((b) => b.table);

  const bodyLines = mainParsed.blocks
    .map((b) => (b.kind === "paragraph" ? b.paragraph.text : b.table.text))
    .filter((t) => t.length > 0);

  const fullTextParts: string[] = [];
  if (options.includeHeadersFootersInFullText && headers.length > 0) {
    fullTextParts.push(...headers);
  }
  fullTextParts.push(...bodyLines);
  if (options.includeHeadersFootersInFullText && footers.length > 0) {
    fullTextParts.push(...footers);
  }

  const sections = buildSectionsFromBlocks(mainParsed.blocks);

  return {
    paragraphs,
    tables,
    headers,
    footers,
    deletedTexts: mainParsed.deletedTexts,
    sections,
    fullText: fullTextParts.join("\n"),
    stats: mainParsed.stats,
  };
}

/**
 * Converts a parsed DOCX document into a `@kley/base` `DocumentDigest` (version 1).
 */
export function toDocxDocumentDigest(
  parsed: DocxParsedDocument,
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
