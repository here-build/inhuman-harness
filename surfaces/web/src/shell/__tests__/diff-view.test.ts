// @vitest-environment happy-dom

import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { paintDiffRuns } from "@inhuman.tools/harness-transcript/diff-view";
import type { DiffHighlightResult } from "@inhuman.tools/harness-ui";
import { expect, it, vi } from "vitest";

import { DiffView } from "../diff-view.js";

function highlighted(text: string, light: string, dark: string): DiffHighlightResult {
  return {
    oldLines: [],
    newLines: [[{ text, color: `--diffs-token-light:${light};--diffs-token-dark:${dark}` }]],
  };
}

it("colors a painted line without moving its text or its box", () => {
  const line = document.createElement("div");
  line.dataset.line = "46";
  line.dataset.lineType = "change-addition";
  line.textContent = "const value = 2";
  const content = document.createElement("div");
  content.dataset.content = "";
  content.append(line);
  paintDiffRuns(content, highlighted("const value = 2", "#112233", "#aabbcc"), 46);
  expect(line.textContent).toBe("const value = 2");
  expect(content.contains(line)).toBe(true);
  expect(content.querySelectorAll("[data-line]")).toHaveLength(1);
  const span = line.querySelector("span");
  expect(span?.getAttribute("style")).toBe("--diffs-token-light:#112233;--diffs-token-dark:#aabbcc");
  expect(span?.getAttribute("style")).not.toContain("font-weight");
});

it("leaves a line alone when the tokens are not that line", () => {
  const line = document.createElement("div");
  line.dataset.line = "46";
  line.dataset.lineType = "change-addition";
  line.textContent = "const value = 2";
  const content = document.createElement("div");
  content.dataset.content = "";
  content.append(line);
  paintDiffRuns(content, highlighted("other", "#112233", "#aabbcc"), 46);
  expect(line.childNodes).toHaveLength(1);
  expect(line.firstChild?.nodeType).toBe(Node.TEXT_NODE);
});

it("mounts Pierre's real shadow DOM with both sides of an edit", async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(DiffView, {
            oldText: "const value = 1;\n",
            newText: "const value = 2;\n",
            path: "src/value.ts",
            lineStart: 46,
          }),
        ),
      );
    });
    await vi.waitFor(() => {
      const shadow = container.querySelector("diffs-container")?.shadowRoot;
      expect(shadow?.querySelector("code")?.textContent).toContain("const value");
      expect(shadow?.textContent).toContain("1");
      expect(shadow?.textContent).toContain("2");
      expect(shadow?.querySelector('[data-line="46"]')).not.toBeNull();
      expect(shadow?.querySelector("span[style*='--diffs-token-light:']")).not.toBeNull();
      expect(shadow?.textContent).toContain("--diffs-font-family: var(--font-mono, 'Monaspace Krypton', monospace)");
      expect(shadow?.textContent).toContain("--diffs-font-size: var(--text-sm, 0.875rem)");
      expect(shadow?.textContent).not.toContain("--diffs-font-size: 14px");
      expect(shadow?.textContent).not.toContain("JetBrains Mono");
    });
    expect(container.querySelector("details")).toBeNull();
    expect(container.querySelector(".diff-path")?.textContent).toBe("src/value.ts");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
