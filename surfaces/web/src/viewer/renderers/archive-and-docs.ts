import type { ViewerAttachmentPayload, ViewerCleanup } from "../protocol.js";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function inferAttachmentKindFromName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".docx")) return "docx";
  if (lower.endsWith(".xlsx")) return "xlsx";
  if (lower.endsWith(".csv") || lower.endsWith(".tsv")) return "csv";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".json") || lower.endsWith(".jsonl")) return "json";
  if (lower.endsWith(".odt")) return "odt";
  if (lower.endsWith(".ods")) return "ods";
  if (lower.endsWith(".rtf")) return "rtf";
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".doc")) return "doc";
  if (lower.endsWith(".xls") || lower.endsWith(".xlsb")) return "xls";
  if (/\.(txt|log|ts|tsx|js|jsx|py|rs|go|java|css|yaml|yml|toml|sql)$/.test(lower)) return "text";
  return "binary";
}

function decodeWin1251Byte(byte: number): string {
  try {
    return new TextDecoder("windows-1251").decode(Uint8Array.of(byte));
  } catch {
    return String.fromCharCode(byte);
  }
}

const SKIP_RTF_DESTINATIONS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "pict",
  "object",
  "header",
  "footer",
  "headerl",
  "headerr",
  "headerf",
  "footerl",
  "footerr",
  "footerf",
  "fldinst",
]);

/**
 * Lightweight client-side RTF text extractor supporting `\par`, `\tab`, `\'xx` Win-1251 hex escapes,
 * and `\uN` Unicode escapes while skipping metadata destinations (`fonttbl`, `colortbl`, `pict`).
 */
export function extractRtfPlainText(bytes: Uint8Array): string {
  const src = new TextDecoder("latin1").decode(bytes);
  const out: string[] = [];
  const skipStack: boolean[] = [];
  let skipDepth = 0;
  let ucCount = 1;
  let i = 0;

  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "{") {
      skipStack.push(false);
      i += 1;
      continue;
    }
    if (ch === "}") {
      const wasSkipped = skipStack.pop() ?? false;
      if (wasSkipped && skipDepth > 0) skipDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === "\\" || next === "{" || next === "}") {
        if (skipDepth === 0) out.push(next);
        i += 2;
        continue;
      }
      if (next === "'" && i + 3 < src.length) {
        const hex = src.slice(i + 2, i + 4);
        const code = Number.parseInt(hex, 16);
        if (!Number.isNaN(code) && skipDepth === 0) {
          out.push(decodeWin1251Byte(code));
        }
        i += 4;
        continue;
      }
      if (next === "*") {
        if (skipStack.length > 0 && !skipStack[skipStack.length - 1]) {
          skipStack[skipStack.length - 1] = true;
          skipDepth += 1;
        }
        i += 2;
        continue;
      }
      const match = /^([a-zA-Z]+)(-?\d+)?[ ]?/.exec(src.slice(i + 1));
      if (match !== null) {
        const word = match[1]!;
        const arg = match[2] !== undefined ? Number.parseInt(match[2], 10) : undefined;
        i += 1 + match[0].length;
        if (SKIP_RTF_DESTINATIONS.has(word)) {
          if (skipStack.length > 0 && !skipStack[skipStack.length - 1]) {
            skipStack[skipStack.length - 1] = true;
            skipDepth += 1;
          }
          continue;
        }
        if (word === "uc" && arg !== undefined) {
          ucCount = Math.max(0, arg);
          continue;
        }
        if (word === "u" && arg !== undefined) {
          const codePoint = arg < 0 ? arg + 65536 : arg;
          if (skipDepth === 0) out.push(String.fromCharCode(codePoint));
          for (let s = 0; s < ucCount && i < src.length; s += 1) {
            if (src[i] === "\\" && src[i + 1] === "'") i += 4;
            else i += 1;
          }
          continue;
        }
        if (skipDepth === 0) {
          if (word === "par" || word === "line") out.push("\n");
          else if (word === "tab") out.push("\t");
        }
        continue;
      }
      i += 2;
      continue;
    }
    if (ch !== "\r" && ch !== "\n" && skipDepth === 0) {
      out.push(ch);
    }
    i += 1;
  }

  return out.join("").replace(/\n{3,}/g, "\n\n").trim();
}

export function renderRtfDocument(
  root: HTMLElement,
  _attachment: ViewerAttachmentPayload,
  bytes: Uint8Array,
): ViewerCleanup {
  const text = extractRtfPlainText(bytes);
  const scroll = document.createElement("div");
  scroll.className = "v-scroll";
  const prose = document.createElement("div");
  prose.className = "v-prose";
  for (const para of text.split(/\n{2,}/)) {
    const p = document.createElement("p");
    p.textContent = para;
    prose.append(p);
  }
  scroll.append(prose);
  root.append(scroll);
  return () => undefined;
}

export async function renderOdtDocument(
  root: HTMLElement,
  _attachment: ViewerAttachmentPayload,
  bytes: Uint8Array,
): Promise<ViewerCleanup> {
  const { unzipSync } = await import("fflate");
  const entries = unzipSync(bytes);
  const contentXml = entries["content.xml"];
  if (!contentXml) {
    throw new Error("ODT file does not contain content.xml.");
  }
  const xmlText = new TextDecoder("utf-8").decode(contentXml);
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  const body = doc.getElementsByTagName("office:text")[0];

  const scroll = document.createElement("div");
  scroll.className = "v-scroll";
  const prose = document.createElement("div");
  prose.className = "v-prose";

  if (body) {
    for (const el of body.children) {
      if (el.tagName === "text:h") {
        const levelRaw = Number(el.getAttribute("text:outline-level") ?? "2");
        const level = Math.max(1, Math.min(4, Number.isFinite(levelRaw) ? levelRaw : 2));
        const h = document.createElement(`h${level}`);
        h.textContent = el.textContent ?? "";
        prose.append(h);
      } else if (el.tagName === "text:p") {
        const p = document.createElement("p");
        p.textContent = el.textContent ?? "";
        if (p.textContent !== "") prose.append(p);
      } else if (el.tagName === "text:list") {
        const ul = document.createElement("ul");
        for (const item of el.getElementsByTagName("text:list-item")) {
          const li = document.createElement("li");
          li.textContent = (item.textContent ?? "").trim();
          if (li.textContent !== "") ul.append(li);
        }
        prose.append(ul);
      } else if (el.tagName === "table:table") {
        const table = document.createElement("table");
        table.className = "v-table";
        for (const rowEl of el.getElementsByTagName("table:table-row")) {
          const tr = document.createElement("tr");
          for (const cell of rowEl.getElementsByTagName("table:table-cell")) {
            const td = document.createElement("td");
            td.textContent = (cell.textContent ?? "").trim();
            tr.append(td);
          }
          table.append(tr);
        }
        prose.append(table);
      }
    }
  }

  scroll.append(prose);
  root.append(scroll);
  return () => undefined;
}

export async function renderZipDocument(
  root: HTMLElement,
  attachment: ViewerAttachmentPayload,
  bytes: Uint8Array,
  openSubfile: (entryAttachment: ViewerAttachmentPayload, entryBytes: Uint8Array, onBack: () => void) => Promise<void>,
): Promise<ViewerCleanup> {
  const { unzipSync } = await import("fflate");
  const files = unzipSync(bytes);
  const names = Object.keys(files).filter((name) => !name.endsWith("/"));

  const renderListing = (): void => {
    root.textContent = "";
    const toolbar = document.createElement("div");
    toolbar.className = "v-toolbar";
    const title = document.createElement("span");
    title.textContent = `${attachment.name} · ${names.length} files`;
    toolbar.append(title);

    const scroll = document.createElement("div");
    scroll.className = "v-scroll";

    if (names.length === 0) {
      const empty = document.createElement("div");
      empty.className = "v-empty";
      empty.textContent = "Archive is empty.";
      scroll.append(empty);
    } else {
      const list = document.createElement("div");
      list.className = "v-zip-list";
      for (const path of names) {
        const entryBytes = files[path]!;
        const rowBtn = document.createElement("button");
        rowBtn.type = "button";
        rowBtn.className = "v-zip-row";

        const pathSpan = document.createElement("span");
        pathSpan.className = "v-zip-path";
        pathSpan.textContent = path;
        const sizeSpan = document.createElement("span");
        sizeSpan.className = "v-zip-size";
        sizeSpan.textContent = formatSize(entryBytes.byteLength);
        rowBtn.append(pathSpan, sizeSpan);

        rowBtn.addEventListener("click", () => {
          const baseName = path.split("/").pop() || path;
          const subAttachment: ViewerAttachmentPayload = {
            id: `${attachment.id}:${path}`,
            name: baseName,
            mime: "application/octet-stream",
            size: entryBytes.byteLength,
            kind: inferAttachmentKindFromName(baseName),
          };
          void openSubfile(subAttachment, entryBytes, renderListing);
        });
        list.append(rowBtn);
      }
      scroll.append(list);
    }

    root.append(toolbar, scroll);
  };

  renderListing();
  return () => undefined;
}
