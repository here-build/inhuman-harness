// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { Markdown, computeTableColumnMinCh } from "../blocks/markdown-block.js";

const render = (text: string): string => renderToStaticMarkup(createElement(Markdown, { text }));

describe("Markdown", () => {
  it("keeps inline code inline, including language-looking text", () => {
    const html = render("Use `language-ts` here.");
    expect(html).toContain("<p>Use <code>language-ts</code> here.</p>");
    expect(html).not.toContain("<pre");
  });

  it.each(["```ts\nconst value = 1;\n```", "```\nconst value = 1;\n```", "    const value = 1;"])(
    "renders one readable pre for a code block: %s",
    (text) => {
      const html = render(text);
      expect(html.match(/<pre\b/g)).toHaveLength(1);
      expect(html).toContain('<pre class="mono"><code>const value = 1;</code></pre>');
      expect(html).not.toContain("<pre><pre");
    },
  );

  it("keeps code readable and escaped before the highlighter loads", () => {
    const html = render("```unknown-language\n<script>alert('no')</script>\n```");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("<code>");
  });

  it("heals an unfinished fence without putting code into a paragraph", () => {
    const html = render("```tsx\nconst view = <div />;");
    expect(html.match(/<pre\b/g)).toHaveLength(1);
    expect(html).toContain("&lt;div /&gt;");
  });

  it("preserves prose semantics and GFM tables and task lists", () => {
    const html = render(
      "## Notes\n\n- one\n- two\n\n> quoted\n\n| Name | Result |\n| --- | --- |\n| test | pass |\n\n- [x] done",
    );
    expect(html).toContain("<h2>Notes</h2>");
    expect(html).toContain("<ul>");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<table>");
    expect(html).toContain('class="task-list-item"');
  });

  it("does not execute raw HTML or unsafe links", () => {
    const html = render("<script>alert(1)</script>\n\n[unsafe](javascript:alert%281%29)");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('href="javascript:');
  });

  it("computes two-tier table column minimums across short/long headers and bodies", () => {
    expect(computeTableColumnMinCh(1, 2)).toBe(2);
    expect(computeTableColumnMinCh(19, 3)).toBe(12);
    expect(computeTableColumnMinCh(3, 80)).toBe(24);
    expect(computeTableColumnMinCh(20, 80)).toBe(24);

    const html = render(
      [
        "| # | Very Long Configuration Header | Why | Detailed Column |",
        "| --- | --- | --- | --- |",
        "| 12 | 42 | Short headers must not collapse long prose explanations across narrow columns. | Another very detailed explanation spanning well past 24ch. |",
      ].join("\n"),
    );
    expect(html).toContain('class="prose-table-wrap"');
    expect(html).toContain('class="prose-table-scroll"');
    expect(html).toContain("--col-min:2ch");
    expect(html).toContain("--col-min:12ch");
    expect(html).toContain("--col-min:24ch");
  });

  it("toggles table scroll-shadow edges with a 1% / 99% scroll threshold", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(Markdown, { text: "| A | B |\n| --- | --- |\n| one | two |" }));
      });
      const wrap = host.querySelector<HTMLElement>(".prose-table-wrap")!;
      const scroller = host.querySelector<HTMLElement>(".prose-table-scroll")!;

      Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 400 });
      Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 1400 });
      Object.defineProperty(scroller, "scrollLeft", { configurable: true, writable: true, value: 0 });
      scroller.dispatchEvent(new Event("scroll"));
      expect(wrap.dataset.scrollStart).toBe("false");
      expect(wrap.dataset.scrollEnd).toBe("true");

      scroller.scrollLeft = 500;
      scroller.dispatchEvent(new Event("scroll"));
      expect(wrap.dataset.scrollStart).toBe("true");
      expect(wrap.dataset.scrollEnd).toBe("true");

      scroller.scrollLeft = 995;
      scroller.dispatchEvent(new Event("scroll"));
      expect(wrap.dataset.scrollStart).toBe("true");
      expect(wrap.dataset.scrollEnd).toBe("false");

      scroller.scrollLeft = 0;
      scroller.dispatchEvent(new Event("scroll"));
      expect(wrap.dataset.scrollStart).toBe("false");
      expect(wrap.dataset.scrollEnd).toBe("true");

      scroller.scrollLeft = -500;
      scroller.dispatchEvent(new Event("scroll"));
      expect(wrap.dataset.scrollStart).toBe("true");
      expect(wrap.dataset.scrollEnd).toBe("true");

      scroller.scrollLeft = -995;
      scroller.dispatchEvent(new Event("scroll"));
      expect(wrap.dataset.scrollStart).toBe("true");
      expect(wrap.dataset.scrollEnd).toBe("false");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("does not recreate table ResizeObserver when streaming appends rows", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let observerCount = 0;
    class SpyResizeObserver {
      constructor(_cb: ResizeObserverCallback) {
        observerCount += 1;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", SpyResizeObserver);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(Markdown, { text: "| A | B |\n| --- | --- |\n| one | two |" }));
      });
      expect(observerCount).toBe(1);

      await act(async () => {
        root.render(createElement(Markdown, { text: "| A | B |\n| --- | --- |\n| one | two |\n| three | four |" }));
      });
      await act(async () => {
        root.render(
          createElement(Markdown, {
            text: "| A | B |\n| --- | --- |\n| one | two |\n| three | four |\n| five | six |",
          }),
        );
      });
      expect(observerCount).toBe(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
