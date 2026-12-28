import { useEffect, useMemo, useRef } from "react";
import {
  type ColorScheme,
  type DiffHighlightResult,
  useScheme,
  useSyntaxHighlighter,
  useVoice,
} from "@inhuman.tools/harness-ui";
import { FileDiff, type FileDiffMetadata } from "@pierre/diffs";

import { projectDiff, type DiffInput } from "./diff-model.js";

const THEME = { light: "github-light-high-contrast", dark: "github-dark-default" } as const;

// The theme's own background reads as a second surface on the page. The page canvas inherits into the shadow root.
// Pierre mixes a changed line's color into the background again; at 0% the page's line tokens paint as they are.
// Context lines keep the mix, which lands them on the canvas.
const DIFF_CSS = `
  :host { --diffs-font-family: var(--font-mono, 'Monaspace Krypton', monospace); --diffs-font-size: var(--text-sm, 0.875rem); --diffs-line-height: var(--text-sm--line-height, 1.25rem); }
  * { --diffs-bg: var(--canvas) !important; --diffs-light-bg: var(--canvas) !important; --diffs-dark-bg: var(--canvas) !important; }
  [data-line-type^=change-] { --mix-light: 0% !important; --mix-dark: 0% !important; }
  /* Keep Pierre's shared row sizing, but hang the intrinsic-width gutter off
     a zero-width track so code owns the full content width. */
  [data-code] { grid-template-columns: 0 minmax(0, 1fr); contain: none; overflow: visible; }
  [data-gutter] { grid-template-columns: minmax(0, 1fr); width: var(--gutter-width); justify-self: end; }
  [data-line], [data-no-newline] { padding-inline: 0; }
  /* One continuous separator spans the number gutter and code measure.
     Do not paint an extra trailing gutter beyond the code's right edge. */
  [data-unified] [data-separator=line-info] [data-separator-wrapper] {
    width: calc(100cqi + var(--gutter-width));
    padding-inline: 0;
    background-color: var(--diffs-bg-separator);
  }
  [data-separator-wrapper], [data-separator-content], [data-expand-button], [data-diff-span] {
    border-radius: 0 !important;
  }
`;

const MAX_CONCURRENT_HIGHLIGHTS = 2;
const VIEWPORT_PRIORITY_MARGIN_PX = 300;

type HighlightJob = {
  readonly node: HTMLElement;
  readonly run: () => Promise<void>;
  cancelled: boolean;
};

const pendingHighlights: HighlightJob[] = [];
let activeHighlights = 0;

function isNearViewport(node: HTMLElement): boolean {
  if (!node.isConnected) return false;
  const rect = node.getBoundingClientRect();
  return (
    rect.height > 0 &&
    rect.bottom >= -VIEWPORT_PRIORITY_MARGIN_PX &&
    rect.top <= window.innerHeight + VIEWPORT_PRIORITY_MARGIN_PX
  );
}

function pickNextHighlight(): HighlightJob | undefined {
  while (pendingHighlights.length > 0) {
    let pickedIndex = pendingHighlights.length - 1;
    for (let i = pendingHighlights.length - 1; i >= 0; i -= 1) {
      const candidate = pendingHighlights.at(i);
      if (candidate == null || candidate.cancelled) continue;
      if (isNearViewport(candidate.node)) {
        pickedIndex = i;
        break;
      }
    }
    const job = pendingHighlights.splice(pickedIndex, 1).at(0);
    if (job != null && !job.cancelled) return job;
  }
  return undefined;
}

function pumpHighlights(): void {
  while (activeHighlights < MAX_CONCURRENT_HIGHLIGHTS && pendingHighlights.length > 0) {
    const job = pickNextHighlight();
    if (job == null) break;
    activeHighlights += 1;
    void job.run().finally(() => {
      activeHighlights -= 1;
      if (pendingHighlights.length > 0) {
        setTimeout(pumpHighlights, 0);
      }
    });
  }
}

function enqueueHighlight(node: HTMLElement, run: () => Promise<void>): () => void {
  const job: HighlightJob = { node, run, cancelled: false };
  pendingHighlights.push(job);
  pumpHighlights();
  return () => {
    job.cancelled = true;
    const index = pendingHighlights.indexOf(job);
    if (index !== -1) pendingHighlights.splice(index, 1);
  };
}

type TokenRun = { readonly text: string; readonly color: string | null };

export function paintDiffRuns(root: ParentNode, diff: DiffHighlightResult, baseLine = 1): void {
  for (const line of root.querySelectorAll<HTMLElement>("[data-content] [data-line]")) {
    if (line.querySelector("span[style*='--diffs-token-']") != null) continue;
    const lineNum = Number(line.dataset.line);
    if (!Number.isFinite(lineNum)) continue;
    const index = lineNum - baseLine;
    const side = line.dataset.lineType === "change-deletion" ? diff.oldLines : diff.newLines;
    const runs = side.at(index);
    if (!runs?.some((run) => run.color != null)) continue;
    const expected = runs.map((run) => run.text).join("");
    if (line.textContent !== expected) continue;
    paintLine(
      line,
      runs.map((run) => ({ text: run.text, color: run.color ?? null })),
    );
  }
}

function paintLine(line: HTMLElement, runs: readonly TokenRun[]): void {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node != null; node = walker.nextNode()) {
    if (node instanceof Text) nodes.push(node);
  }
  let index = 0;
  let offset = 0;
  for (const textNode of nodes) {
    const value = textNode.data;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    while (cursor < value.length) {
      const run = runs.at(index);
      if (run == null) return;
      const take = Math.min(value.length - cursor, run.text.length - offset);
      const slice = value.slice(cursor, cursor + take);
      if (slice !== run.text.slice(offset, offset + take)) return;
      if (run.color == null) fragment.append(slice);
      else {
        const span = document.createElement("span");
        span.setAttribute("style", run.color);
        span.textContent = slice;
        fragment.append(span);
      }
      cursor += take;
      offset += take;
      if (offset >= run.text.length) {
        index += 1;
        offset = 0;
      }
    }
    textNode.replaceWith(fragment);
  }
}

function mountDiff(
  container: HTMLElement,
  fileDiff: FileDiffMetadata,
  scheme: ColorScheme,
  onPaint: () => void,
): FileDiff {
  // Pierre's React wrapper hydrates the same shadow root on StrictMode's
  // remount, leaving an empty pre behind. Give every renderer lifetime a
  // fresh container, including during HMR, and dispose it symmetrically.
  const renderer = new FileDiff({
    diffStyle: "unified",
    diffIndicators: "bars",
    lineDiffType: "word-alt",
    theme: THEME,
    themeType: scheme,
    disableFileHeader: true,
    overflow: "wrap",
    // A diff longer than this is painted as plain text. Zero keeps the grammar
    // off this thread; the line boxes, including word marks, are the layout.
    tokenizeMaxLength: 0,
    unsafeCSS: DIFF_CSS,
    onPostRender(_node, _instance, phase) {
      if (phase !== "unmount") onPaint();
    },
  });
  renderer.render({ fileDiff, fileContainer: container });
  return renderer;
}

export function DiffView({ oldText, newText, path, lineStart }: DiffInput) {
  const voice = useVoice();
  const scheme = useScheme();
  const highlighter = useSyntaxHighlighter();
  const host = useRef<HTMLDivElement>(null);
  const model = useMemo(() => projectDiff({ oldText, newText, path, lineStart }), [oldText, newText, path, lineStart]);

  useEffect(() => {
    const node = host.current;
    if (model.status !== "diff" || node == null) return;
    const fileDiff = model.fileDiff;
    const baseLine = lineStart != null && Number.isFinite(lineStart) && lineStart > 1 ? Math.floor(lineStart) : 1;
    const container = document.createElement("diffs-container");
    node.append(container);
    let cancelled = false;
    let laidOut = false;
    let pending: DiffHighlightResult | null = null;
    const apply = (): void => {
      const shadow = container.shadowRoot;
      if (cancelled || !laidOut || pending == null || shadow == null) return;
      paintDiffRuns(shadow, pending, baseLine);
    };
    const renderer = mountDiff(container, fileDiff, scheme, () => {
      laidOut = true;
      apply();
    });
    const cancelHighlight = enqueueHighlight(node, async () => {
      if (cancelled || !node.isConnected) return;
      const result = (await highlighter.highlightDiff?.(oldText, newText, path)) ?? null;
      if (result != null) {
        pending = result;
        apply();
      }
    });
    return () => {
      cancelled = true;
      cancelHighlight();
      renderer.cleanUp();
      container.remove();
    };
  }, [highlighter, lineStart, model, newText, oldText, path, scheme]);

  return (
    <div className="diff" aria-label={path === "" ? voice.transcript.diffLabel : path}>
      {path === "" ? null : <p className="diff-path mono">{path}</p>}
      {model.status === "diff" ? (
        <div ref={host} />
      ) : (
        <p className="diff-note">
          {model.status === "empty" ? voice.transcript.diffEmptyFile : voice.transcript.diffNoChanges}
        </p>
      )}
    </div>
  );
}
