import type { ViewerAttachmentPayload, ViewerCleanup } from "../protocol.js";

const MAX_RENDERED_CHARS = 500_000;
const MAX_LINE_NUMBERS = 10_000;

export function decodeUtf8Text(bytes: Uint8Array): { readonly text: string; readonly truncated: boolean } {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const raw = decoder.decode(bytes).replace(/^\ufeff/, "");
  if (raw.length <= MAX_RENDERED_CHARS) {
    return { text: raw, truncated: false };
  }
  return { text: raw.slice(0, MAX_RENDERED_CHARS), truncated: true };
}

function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (part === "") continue;
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      const code = document.createElement("code");
      code.textContent = part.slice(1, -1);
      parent.append(code);
    } else if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
      const strong = document.createElement("strong");
      strong.textContent = part.slice(2, -2);
      parent.append(strong);
    } else {
      parent.append(document.createTextNode(part));
    }
  }
}

/**
 * Renders safe Markdown DOM strictly with `textContent` (no `innerHTML` injection).
 */
export function buildSafeMarkdownElement(markdown: string): HTMLElement {
  const root = document.createElement("article");
  root.className = "v-markdown";
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (line.trimStart().startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = codeLines.join("\n");
      pre.append(code);
      root.append(pre);
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch !== null) {
      const level = headingMatch[1]!.length;
      const h = document.createElement(`h${level}`);
      appendInlineMarkdown(h, headingMatch[2] ?? "");
      root.append(h);
      i += 1;
      continue;
    }

    if (line.startsWith("> ")) {
      const bq = document.createElement("blockquote");
      const p = document.createElement("p");
      appendInlineMarkdown(p, line.slice(2));
      bq.append(p);
      root.append(bq);
      i += 1;
      continue;
    }

    if (/^[-*+]\s+/.test(line.trimStart())) {
      const ul = document.createElement("ul");
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? "").trimStart())) {
        const li = document.createElement("li");
        appendInlineMarkdown(li, (lines[i] ?? "").trimStart().replace(/^[-*+]\s+/, ""));
        ul.append(li);
        i += 1;
      }
      root.append(ul);
      continue;
    }

    if (/^\d+\.\s+/.test(line.trimStart())) {
      const ol = document.createElement("ol");
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trimStart())) {
        const li = document.createElement("li");
        appendInlineMarkdown(li, (lines[i] ?? "").trimStart().replace(/^\d+\.\s+/, ""));
        ol.append(li);
        i += 1;
      }
      root.append(ol);
      continue;
    }

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !/^#{1,6}\s+/.test(lines[i] ?? "") &&
      !(lines[i] ?? "").trimStart().startsWith("```") &&
      !/^[-*+]\s+/.test((lines[i] ?? "").trimStart()) &&
      !/^\d+\.\s+/.test((lines[i] ?? "").trimStart()) &&
      !(lines[i] ?? "").startsWith("> ")
    ) {
      paraLines.push(lines[i] ?? "");
      i += 1;
    }
    const p = document.createElement("p");
    appendInlineMarkdown(p, paraLines.join(" "));
    root.append(p);
  }

  return root;
}

export function renderTextDocument(
  root: HTMLElement,
  attachment: ViewerAttachmentPayload,
  bytes: Uint8Array,
): ViewerCleanup {
  const { text, truncated } = decodeUtf8Text(bytes);
  let displayText = text;
  if (attachment.kind === "json") {
    try {
      displayText = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      displayText = text;
    }
  }

  const toolbar = document.createElement("div");
  toolbar.className = "v-toolbar";
  const left = document.createElement("div");
  left.className = "v-toolbar-group";
  const label = document.createElement("span");
  const lineCount = displayText.split(/\r?\n/).length;
  label.textContent = `${attachment.kind.toUpperCase()} · ${lineCount} lines${truncated ? " (truncated at 500 KB)" : ""}`;
  left.append(label);

  const right = document.createElement("div");
  right.className = "v-toolbar-group";

  const scroll = document.createElement("div");
  scroll.className = "v-scroll";

  if (attachment.kind === "markdown") {
    let rawMode = false;
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "v-btn";
    toggleBtn.textContent = "Source";
    const renderView = () => {
      scroll.textContent = "";
      if (rawMode) {
        const wrap = document.createElement("div");
        wrap.className = "v-text-wrap";
        const pre = document.createElement("pre");
        pre.className = "v-pre";
        pre.textContent = displayText;
        wrap.append(pre);
        scroll.append(wrap);
      } else {
        scroll.append(buildSafeMarkdownElement(displayText));
      }
      toggleBtn.dataset.active = String(rawMode);
    };
    toggleBtn.addEventListener("click", () => {
      rawMode = !rawMode;
      renderView();
    });
    right.append(toggleBtn);
    renderView();
  } else {
    let wrapLines = false;
    const wrapBtn = document.createElement("button");
    wrapBtn.type = "button";
    wrapBtn.className = "v-btn";
    wrapBtn.textContent = "Wrap";

    const box = document.createElement("div");
    box.className = "v-text-wrap";
    const pre = document.createElement("pre");
    pre.className = "v-pre";

    const lines = displayText.split(/\r?\n/);
    if (lines.length <= MAX_LINE_NUMBERS) {
      const table = document.createElement("div");
      table.className = "v-lines";
      for (let i = 0; i < lines.length; i += 1) {
        const row = document.createElement("div");
        row.className = "v-line";
        const num = document.createElement("span");
        num.className = "v-line-num";
        num.textContent = String(i + 1);
        const code = document.createElement("span");
        code.className = "v-line-code";
        code.textContent = lines[i] === "" ? " " : lines[i]!;
        row.append(num, code);
        table.append(row);
      }
      pre.append(table);
    } else {
      pre.textContent = displayText;
    }

    wrapBtn.addEventListener("click", () => {
      wrapLines = !wrapLines;
      pre.dataset.wrap = String(wrapLines);
      wrapBtn.dataset.active = String(wrapLines);
    });
    right.append(wrapBtn);
    box.append(pre);
    scroll.append(box);
  }

  toolbar.append(left, right);
  root.append(toolbar, scroll);
  return () => undefined;
}
