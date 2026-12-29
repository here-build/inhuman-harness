import {
  Children,
  cloneElement,
  isValidElement,
  memo,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type TableHTMLAttributes,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";

import { CodeBlock } from "./code-block.js";
import { cn } from "../lib/cn.js";

const TABLE_HEAD_CAP_CH = 12;
const TABLE_BODY_CAP_CH = 24;

export interface MarkdownBlockProps {
  readonly text: string;
  readonly className?: string;
}

/**
 * Resolve minimum width (in `ch`) for one Markdown table column:
 * keeps header-heavy columns compact (`headCap`), prevents short headers from
 * collapsing prose columns (`bodyCap`), and shrinks tiny columns naturally.
 */
export function computeTableColumnMinCh(
  headCh: number,
  bodyCh: number,
  headCap = TABLE_HEAD_CAP_CH,
  bodyCap = TABLE_BODY_CAP_CH,
): number {
  return Math.min(Math.max(bodyCh, Math.min(headCh, headCap)), bodyCap);
}

const REMARK_PLUGINS = [remarkGfm];

function InlineCode({ children }: { readonly children?: ReactNode }) {
  return <code>{children}</code>;
}

const MARKDOWN_COMPONENTS = {
  pre: FencedCodeBlock,
  code: InlineCode,
  table: MarkdownTable,
};

/** Memoized GFM Markdown renderer with incomplete-stream repair and highlighted code fences. */
export const MarkdownBlock = memo(function MarkdownView({ text, className }: MarkdownBlockProps) {
  return (
    <div className={cn("prose prose-wrap", className)}>
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {remend(text)}
      </ReactMarkdown>
    </div>
  );
});

/** Reference shell alias for {@link MarkdownBlock}. */
export const Markdown = MarkdownBlock;

function FencedCodeBlock({ children }: { readonly children?: ReactNode }) {
  const code = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children.props : null;
  const text = String(code?.children ?? "").replace(/\n$/, "");
  const lang = /language-(\S+)/.exec(code?.className ?? "")?.[1];
  return <CodeBlock guess={lang === undefined} lang={lang ?? "text"} text={text} />;
}

function collectPlainText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectPlainText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return collectPlainText(node.props.children);
  return "";
}

function measureCellCh(cell: ReactNode): number {
  return collectPlainText(cell).replaceAll(/\s+/g, " ").trim().length;
}

function measureSectionRows(section: ReactNode, inHead: boolean, headCols: number[], bodyCols: number[]): void {
  for (const child of Children.toArray(section)) {
    if (!isValidElement<{ children?: ReactNode }>(child)) continue;
    if (child.type === "tr") {
      let col = 0;
      for (const cell of Children.toArray(child.props.children)) {
        if (!isValidElement<{ colSpan?: number; children?: ReactNode }>(cell)) continue;
        const len = measureCellCh(cell.props.children);
        const target = inHead || cell.type === "th" ? headCols : bodyCols;
        while (target.length <= col) {
          target.push(0);
        }
        if (len > (target.at(col) ?? 0)) target.splice(col, 1, len);
        col += typeof cell.props.colSpan === "number" && cell.props.colSpan > 1 ? cell.props.colSpan : 1;
      }
    } else if (typeof child.type === "string") {
      measureSectionRows(child.props.children, inHead || child.type === "thead", headCols, bodyCols);
    }
  }
}

function applyColumnMins(node: ReactNode, colMins: readonly number[]): ReactNode {
  return Children.map(node, (child) => {
    if (!isValidElement<{ children?: ReactNode; style?: CSSProperties; colSpan?: number }>(child)) return child;
    if (child.type === "tr") {
      let col = 0;
      const cells = Children.map(child.props.children, (cell) => {
        if (!isValidElement<{ style?: CSSProperties; colSpan?: number }>(cell)) return cell;
        const span = typeof cell.props.colSpan === "number" && cell.props.colSpan > 1 ? cell.props.colSpan : 1;
        const minCh = colMins.at(col) ?? 0;
        col += span;
        if (span > 1 || minCh <= 0) return cell;
        const nextStyle = {
          ...(cell.props.style ?? {}),
          "--col-min": `${minCh}ch`,
        } as CSSProperties;
        return cloneElement(cell as ReactElement<{ style?: CSSProperties }>, { style: nextStyle });
      });
      return cloneElement(child, undefined, cells);
    }
    if (typeof child.type === "string" && child.props.children != null) {
      return cloneElement(child, undefined, applyColumnMins(child.props.children, colMins));
    }
    return child;
  });
}

function annotateTableColumns(children: ReactNode): ReactNode {
  const headCols: number[] = [];
  const bodyCols: number[] = [];
  measureSectionRows(children, false, headCols, bodyCols);
  const count = Math.max(headCols.length, bodyCols.length);
  if (count === 0) return children;
  const colMins = Array.from({ length: count }, (_, idx) =>
    computeTableColumnMinCh(headCols.at(idx) ?? 0, bodyCols.at(idx) ?? 0),
  );
  return applyColumnMins(children, colMins);
}

function MarkdownTable({ children }: TableHTMLAttributes<HTMLTableElement> & { readonly node?: unknown }) {
  return (
    <div className="prose-table-wrap">
      <div className="prose-table-scroll">
        <table>{annotateTableColumns(children)}</table>
      </div>
    </div>
  );
}
