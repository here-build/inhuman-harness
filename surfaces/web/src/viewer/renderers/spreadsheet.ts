import type { ViewerAttachmentPayload, ViewerCleanup } from "../protocol.js";

const MAX_RENDERED_ROWS = 5_000;
const MAX_RENDERED_COLS = 100;

export interface ParsedSheet {
  readonly name: string;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
}

/**
 * Decodes text bytes as strict UTF-8, falling back cleanly to Windows-1251 for legacy CSVs.
 */
export function decodeTextBytes(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\ufeff/, "");
  } catch {
    try {
      return new TextDecoder("windows-1251", { fatal: false }).decode(bytes).replace(/^\ufeff/, "");
    } catch {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/^\ufeff/, "");
    }
  }
}

function detectCsvDelimiter(sample: string): string {
  const candidates = [",", ";", "\t"] as const;
  const firstLines = sample.split(/\r?\n/).slice(0, 10).filter((l) => l.trim() !== "");
  if (firstLines.length === 0) return ",";

  let bestDelim = ",";
  let bestScore = -1;
  for (const delim of candidates) {
    const counts = firstLines.map((line) => {
      let inQuotes = false;
      let count = 0;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '"') inQuotes = !inQuotes;
        else if (ch === delim && !inQuotes) count += 1;
      }
      return count;
    });
    const nonZero = counts.filter((c) => c > 0).length;
    const total = counts.reduce((a, b) => a + b, 0);
    const score = nonZero * 1000 + total;
    if (nonZero > 0 && score > bestScore) {
      bestScore = score;
      bestDelim = delim;
    }
  }
  return bestDelim;
}

/**
 * RFC 4180 CSV/TSV parser supporting auto-detected delimiter (`,`, `;`, `\t`) and quoted multiline fields.
 */
export function parseCsvText(text: string): string[][] {
  const delimiter = detectCsvDelimiter(text.slice(0, 8192));
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length > MAX_RENDERED_ROWS) break;
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length > MAX_RENDERED_ROWS) break;
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  while (rows.length > 0 && rows[rows.length - 1]!.every((c) => c === "")) {
    rows.pop();
  }
  return rows;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10);
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return String(value);
}

function parseOdsContentXml(xmlText: string): ParsedSheet[] {
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  const tables = [...doc.getElementsByTagName("table:table")];
  const sheets: ParsedSheet[] = [];

  for (const table of tables) {
    const name = table.getAttribute("table:name") ?? `Sheet ${sheets.length + 1}`;
    const rows: string[][] = [];
    const rowEls = [...table.getElementsByTagName("table:table-row")];
    for (const rowEl of rowEls) {
      if (rowEl.parentNode !== table) continue;
      const cells: string[] = [];
      for (const child of rowEl.children) {
        if (child.tagName !== "table:table-cell" && child.tagName !== "table:covered-table-cell") continue;
        const repRaw = Number(child.getAttribute("table:number-columns-repeated") ?? "1");
        const rep = Number.isFinite(repRaw) && repRaw > 0 ? Math.min(repRaw, 64) : 1;
        const val = (child.textContent ?? "").trim();
        for (let k = 0; k < rep && cells.length < MAX_RENDERED_COLS; k += 1) {
          cells.push(val);
        }
      }
      while (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
      if (cells.length > 0) rows.push(cells);
      if (rows.length > MAX_RENDERED_ROWS) break;
    }
    sheets.push({ name, rows });
  }
  return sheets;
}

function renderSheetTable(container: HTMLElement, sheet: ParsedSheet): void {
  container.textContent = "";
  const totalRows = sheet.rows.length;
  const visibleRows = sheet.rows.slice(0, MAX_RENDERED_ROWS);
  if (totalRows > MAX_RENDERED_ROWS) {
    const notice = document.createElement("p");
    notice.className = "v-sheet-notice";
    notice.textContent = `Showing first ${MAX_RENDERED_ROWS} rows of ${totalRows}. Download file to view all rows.`;
    container.append(notice);
  }
  if (visibleRows.length === 0) {
    const empty = document.createElement("div");
    empty.className = "v-empty";
    empty.textContent = `Sheet "${sheet.name}" is empty.`;
    container.append(empty);
    return;
  }

  let colCount = 0;
  for (const row of visibleRows) {
    if (row.length > colCount) colCount = Math.min(MAX_RENDERED_COLS, row.length);
  }
  colCount = Math.max(1, colCount);

  const wrap = document.createElement("div");
  wrap.className = "v-table-wrap";
  const table = document.createElement("table");
  table.className = "v-table";

  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  const idxHead = document.createElement("th");
  idxHead.className = "v-row-idx";
  idxHead.textContent = "#";
  headRow.append(idxHead);

  const headerSource = visibleRows[0] ?? [];
  for (let c = 0; c < colCount; c += 1) {
    const th = document.createElement("th");
    th.textContent = headerSource[c] ?? `Col ${c + 1}`;
    headRow.append(th);
  }
  thead.append(headRow);
  table.append(thead);

  const tbody = document.createElement("tbody");
  for (let r = 1; r < visibleRows.length; r += 1) {
    const rowData = visibleRows[r]!;
    const tr = document.createElement("tr");
    const idxCell = document.createElement("td");
    idxCell.className = "v-row-idx";
    idxCell.textContent = String(r);
    tr.append(idxCell);
    for (let c = 0; c < colCount; c += 1) {
      const td = document.createElement("td");
      td.textContent = rowData[c] ?? "";
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  container.append(wrap);
}

export async function renderSpreadsheetDocument(
  root: HTMLElement,
  attachment: ViewerAttachmentPayload,
  bytes: Uint8Array,
): Promise<ViewerCleanup> {
  let sheets: ParsedSheet[] = [];

  if (attachment.kind === "xlsx") {
    const { default: readXlsxFile } = await import("read-excel-file/browser");
    const parsed = await readXlsxFile(new Blob([Uint8Array.from(bytes)], { type: attachment.mime }));
    sheets = parsed.map((sheet) => ({
      name: sheet.sheet,
      rows: sheet.data.slice(0, MAX_RENDERED_ROWS + 1).map((row) => row.slice(0, MAX_RENDERED_COLS).map(formatCellValue)),
    }));
  } else if (attachment.kind === "csv") {
    const text = decodeTextBytes(bytes);
    sheets = [{ name: attachment.name, rows: parseCsvText(text) }];
  } else if (attachment.kind === "ods") {
    const { unzipSync } = await import("fflate");
    const entries = unzipSync(bytes);
    const contentXml = entries["content.xml"];
    if (!contentXml) {
      throw new Error("ODS file does not contain content.xml.");
    }
    sheets = parseOdsContentXml(new TextDecoder("utf-8").decode(contentXml));
  }

  if (sheets.length === 0) {
    const empty = document.createElement("div");
    empty.className = "v-empty";
    empty.textContent = "Spreadsheet contains no sheets.";
    root.append(empty);
    return () => undefined;
  }

  const toolbar = document.createElement("div");
  toolbar.className = "v-toolbar";
  const tabs = document.createElement("div");
  tabs.className = "v-toolbar-group";
  const metaLabel = document.createElement("span");
  metaLabel.className = "v-toolbar-group";

  const scroll = document.createElement("div");
  scroll.className = "v-scroll";

  let activeIndex = 0;
  const selectSheet = (index: number) => {
    activeIndex = index;
    const sheet = sheets[index]!;
    for (let i = 0; i < tabs.children.length; i += 1) {
      (tabs.children[i] as HTMLElement).dataset.active = String(i === activeIndex);
    }
    metaLabel.textContent = `${sheet.rows.length} rows`;
    renderSheetTable(scroll, sheet);
  };

  sheets.forEach((sheet, index) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "v-btn";
    btn.textContent = sheet.name;
    btn.addEventListener("click", () => selectSheet(index));
    tabs.append(btn);
  });

  toolbar.append(tabs, metaLabel);
  root.append(toolbar, scroll);
  selectSheet(0);
  return () => undefined;
}
