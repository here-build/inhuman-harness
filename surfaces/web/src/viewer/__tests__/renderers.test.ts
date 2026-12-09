// @vitest-environment happy-dom

import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";

import { renderUnsupportedCard } from "../main.js";
import { extractRtfPlainText, renderZipDocument } from "../renderers/archive-and-docs.js";
import { decodeTextBytes, parseCsvText } from "../renderers/spreadsheet.js";
import { renderTextDocument } from "../renderers/text.js";

describe("client viewer renderers", () => {
  it("parses CSV with commas, semicolons, quoted newlines, and Windows-1251 fallback", () => {
    expect(parseCsvText('a,b,c\n"hello, ""world""",2,"line1\nline2"\n')).toEqual([
      ["a", "b", "c"],
      ['hello, "world"', "2", "line1\nline2"],
    ]);
    expect(parseCsvText("Компания;Сумма\nООО Ромашка;1000\n")).toEqual([
      ["Компания", "Сумма"],
      ["ООО Ромашка", "1000"],
    ]);

    // Windows-1251 "Привет" = cf f0 e8 e2 e5 f2
    const cp1251 = Uint8Array.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
    expect(decodeTextBytes(cp1251)).toBe("Привет");
  });

  it("renders JSON, safe Markdown (no script injection), and line-numbered text", () => {
    const root = document.createElement("div");

    renderTextDocument(
      root,
      { id: "j1", name: "data.json", mime: "application/json", size: 12, kind: "json" },
      strToU8('{"a":1,"b":"hi"}'),
    );
    expect(root.textContent).toContain('"a": 1');
    expect(root.querySelectorAll(".v-line")).toHaveLength(4);

    root.textContent = "";
    renderTextDocument(
      root,
      { id: "m1", name: "doc.md", mime: "text/markdown", size: 64, kind: "markdown" },
      strToU8("# Title\n\n<script>alert(1)</script> and **bold** `code`\n\n- item 1\n- item 2"),
    );
    expect(root.querySelector("h1")?.textContent).toBe("Title");
    expect(root.querySelector("strong")?.textContent).toBe("bold");
    expect(root.querySelector("code")?.textContent).toBe("code");
    expect(root.querySelectorAll("li")).toHaveLength(2);
    expect(root.querySelector("script")).toBeNull();
    expect(root.textContent).toContain("<script>alert(1)</script>");
  });

  it("extracts RTF text with Unicode and paragraph breaks", () => {
    const rtf = String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}}\pard\u1055?\u1088?\u1080?\u1074?\u1077?\u1090?\par Second line}`;
    expect(extractRtfPlainText(strToU8(rtf))).toBe("Привет\nSecond line");
  });

  it("lists ZIP archive entries, opens nested files, and returns to archive listing", async () => {
    const zipped = zipSync({
      "docs/readme.txt": strToU8("nested hello world"),
      "empty/": new Uint8Array(0),
    });
    const root = document.createElement("div");
    const openSub = vi.fn(async (subAtt, subBytes, onBack) => {
      root.textContent = "";
      const back = document.createElement("button");
      back.className = "test-back";
      back.addEventListener("click", onBack);
      root.append(back);
      renderTextDocument(root, subAtt, subBytes);
    });

    await renderZipDocument(
      root,
      { id: "z1", name: "bundle.zip", mime: "application/zip", size: zipped.byteLength, kind: "zip" },
      zipped,
      openSub,
    );

    const rows = [...root.querySelectorAll(".v-zip-row")] as HTMLButtonElement[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("docs/readme.txt");

    rows[0]?.click();
    expect(openSub).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain("nested hello world");

    (root.querySelector(".test-back") as HTMLButtonElement | null)?.click();
    expect(root.querySelectorAll(".v-zip-row")).toHaveLength(1);
  });

  it("explains legacy .doc/.xls preview limitation and triggers download message", () => {
    const postSpy = vi.fn();
    Object.defineProperty(window, "parent", { configurable: true, value: { postMessage: postSpy } });

    const root = document.createElement("div");
    renderUnsupportedCard(root, {
      id: "legacy-1",
      name: "legacy.xls",
      mime: "application/vnd.ms-excel",
      size: 2048,
      kind: "xls",
    });

    expect(root.textContent).toContain("Legacy binary format (.xls)");
    expect(root.textContent).toContain("Download");
    (root.querySelector("button") as HTMLButtonElement | null)?.click();
    expect(postSpy).toHaveBeenCalledWith({ type: "harness-viewer:download" }, "*");
  });
});
