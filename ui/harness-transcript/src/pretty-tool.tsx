import { Fragment, type ReactNode } from "react";
import type { ToolCallJob } from "@inhuman.tools/harness-model";
import { catalogIndex, lookupCatalogTool, renderMustache, renderTool, splitIdentity } from "@inhuman.tools/pretty-mcp";

import type { ToolCallDescriptor, ToolCallPresentation } from "./context.js";
import type { ToolBody } from "./tool-receipt.js";

/** Minimal kernel interface needed to look up plugin tool formatting templates. */
export interface PrettyToolKernelSource {
  pluginTool(
    wireName: string,
  ):
    | { readonly question?: string | null; readonly effect?: string | null; readonly caption?: string | null }
    | undefined;
}

const TOOLKIT_SERVER_ID = "harness-toolkit";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseMcpWireName(name: string): { readonly server: string; readonly tool: string } {
  if (!name.startsWith("mcp__")) return { server: "", tool: name };
  const rest = name.slice("mcp__".length);
  const split = rest.indexOf("__");
  if (split === -1) return { server: rest, tool: "" };
  return { server: rest.slice(0, split), tool: rest.slice(split + 2) };
}

function formatServerBrand(server: string): string {
  const lower = server.trim().toLowerCase();
  switch (lower) {
    case "github":
      return "GitHub";
    case "gitlab":
      return "GitLab";
    case "linear":
      return "Linear";
    case "slack":
      return "Slack";
    case "notion":
      return "Notion";
    case "playwright":
      return "Playwright";
    case "chrome-devtools":
      return "Chrome DevTools";
    default:
      return lower
        .split(/[-_\s]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" ");
  }
}

function stripQuestionMark(line: string): string {
  return line.endsWith("?") ? line.slice(0, -1).trimEnd() : line;
}

function flattenLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

function inferWriteExisted(snap: ToolCallJob["outcomeSnap"]): boolean | undefined {
  const text = snap?.ok === true ? snap.text : undefined;
  if (typeof text !== "string") return undefined;
  if (text.startsWith("created ")) return false;
  if (text.startsWith("replaced ")) return true;
  return undefined;
}

function prepareArgs(call: ToolCallDescriptor): Record<string, unknown> {
  const base = isRecord(call.args) ? { ...call.args } : {};
  if ((call.name === "glob" || call.name === "fff_search") && base.cwd === undefined && typeof base.path === "string") {
    base.cwd = base.path;
  }
  if (call.name === "write_file" && base.existed === undefined) {
    const existed = call.existed ?? inferWriteExisted(call.outcomeSnap);
    if (existed !== undefined) base.existed = existed;
  }
  return base;
}

function fallbackOutcomeText(snap: ToolCallJob["outcomeSnap"]): string {
  if (snap == null) return "";
  if (typeof snap.text === "string" && snap.text !== "") return snap.text;
  if (!("value" in snap) || snap.value === undefined) return "";
  if (typeof snap.value === "string") return snap.value;
  try {
    return JSON.stringify(snap.value, null, 2);
  } catch {
    return "";
  }
}

function looksLikeMarkdown(text: string): boolean {
  return (
    text.includes("**") ||
    text.includes("`") ||
    text.includes("![") ||
    text.includes("### ") ||
    text.includes("\n- ") ||
    text.startsWith("- ")
  );
}

function toToolBody(text: string): ToolBody {
  const trimmed = text.trim();
  if (trimmed === "") return { kind: "empty" };
  return looksLikeMarkdown(trimmed) ? { kind: "markdown", text: trimmed } : { kind: "text", text: trimmed };
}

/**
 * Render safe inline Mustache markdown (`**bold**` and `` `code` ``) into React nodes.
 * No HTML parsing or dangerouslySetInnerHTML.
 */
function renderInlineMarkdown(text: string): ReactNode {
  const nodes: ReactNode[] = [];
  const tokenPattern = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;
  let lastIndex = 0;
  for (const match of text.matchAll(tokenPattern)) {
    const start = match.index;
    if (start > lastIndex) {
      nodes.push(<Fragment key={`t-${lastIndex}`}>{text.slice(lastIndex, start)}</Fragment>);
    }
    if (match[0].startsWith("**")) {
      nodes.push(<strong key={`b-${start}`}>{match[1]}</strong>);
    } else {
      nodes.push(
        <span className="mono" key={`c-${start}`}>
          {match[2]}
        </span>,
      );
    }
    lastIndex = start + match[0].length;
  }
  if (lastIndex < text.length) {
    nodes.push(<Fragment key={`t-${lastIndex}`}>{text.slice(lastIndex)}</Fragment>);
  }
  return nodes.length === 1 ? nodes[0] : nodes;
}

function pluginBag(args: Record<string, unknown>, snap: ToolCallJob["outcomeSnap"]): Record<string, unknown> {
  const bag: Record<string, unknown> = { ...args };
  const value = snap?.ok === true ? snap.value : undefined;
  if (isRecord(value)) {
    for (const [key, field] of Object.entries(value)) {
      const prior = bag[key];
      if (prior !== undefined && prior !== "") continue;
      if (field === undefined || field === "") continue;
      bag[key] = field;
    }
  }
  for (const key of Object.keys(bag)) {
    const item = bag[key];
    if (typeof item === "string") bag[key] = flattenLine(item);
  }
  return bag;
}

function formatPluginTool(
  call: ToolCallDescriptor,
  args: Record<string, unknown>,
  kernel: PrettyToolKernelSource,
): ToolCallPresentation | null {
  const spec = kernel.pluginTool(call.name);
  if (spec == null || (spec.question == null && spec.effect == null)) return null;
  const bag = pluginBag(args, call.outcomeSnap);
  const sealed = call.completed || call.outcome !== "live";
  const template = sealed && spec.effect != null ? spec.effect : (spec.question ?? spec.effect);
  if (template == null) return null;
  const markdown = renderMustache(template, bag).replace(/\n+$/, "");
  if (markdown.trim() === "") return null;
  const { line, block } = splitIdentity(markdown);
  const cleanLine = sealed ? line.trim() : stripQuestionMark(line).trim();
  if (cleanLine === "") return null;
  const subtitle = spec.caption == null ? undefined : flattenLine(renderMustache(spec.caption, bag));
  const outcomeText = fallbackOutcomeText(call.outcomeSnap);
  const combined = [block.trim(), outcomeText.trim()].filter(Boolean).join("\n\n");
  return {
    title: <span title={call.name}>{renderInlineMarkdown(cleanLine)}</span>,
    ...(subtitle === undefined || subtitle === "" ? {} : { subtitle }),
    ...(combined === "" && call.outcomeSnap == null ? {} : { body: toToolBody(combined) }),
  };
}

/** Formats a generic transcript tool call using `pluginTool` templates and `@inhuman.tools/pretty-mcp`. */
export function formatPrettyToolCall(
  call: ToolCallDescriptor,
  options?: { readonly kernel?: PrettyToolKernelSource | null },
): ToolCallPresentation | null {
  if (!call.genericBody) return null;
  const args = prepareArgs(call);

  if (options?.kernel != null) {
    const pluginPresentation = formatPluginTool(call, args, options.kernel);
    if (pluginPresentation !== null) return pluginPresentation;
  }

  const index = catalogIndex();
  const isMcp = call.name.startsWith("mcp__") || call.connectionKey !== undefined || call.serverToolName !== undefined;

  let matchedServer = "";
  let row;
  if (isMcp) {
    const parsed = parseMcpWireName(call.name);
    const trimmedServerTool = call.serverToolName?.trim() ?? "";
    const toolName = trimmedServerTool === "" ? parsed.tool : trimmedServerTool;
    for (const candidate of [call.connectionKey?.trim() ?? "", parsed.server]) {
      if (candidate === "") continue;
      const hit = lookupCatalogTool(index, candidate, toolName);
      if (hit !== undefined) {
        matchedServer = candidate;
        row = hit;
        break;
      }
    }
  } else {
    row = lookupCatalogTool(index, TOOLKIT_SERVER_ID, call.name);
  }
  if (row === undefined) return null;

  const sealed = call.completed || call.outcome !== "live";
  const kind = sealed ? "effect" : "question";
  const rendered = renderTool(row, kind, args);
  if (!rendered.ok || rendered.markdown.trim() === "") return null;

  const { line, block } = splitIdentity(rendered.markdown);
  const cleanLine = kind === "question" ? stripQuestionMark(line).trim() : line.trim();
  if (cleanLine === "") return null;

  const serverLabel = isMcp ? formatServerBrand(matchedServer) : "";
  const titleNode = (
    <span title={call.name}>
      {serverLabel === "" ? null : `${serverLabel} · `}
      {renderInlineMarkdown(cleanLine)}
    </span>
  );

  let serializedResult = "";
  if (call.outcomeSnap != null) {
    const res = renderTool(row, "result", args, call.outcomeSnap);
    serializedResult = res.ok && res.markdown.trim() !== "" ? res.markdown : fallbackOutcomeText(call.outcomeSnap);
  }

  const combined = [block.trim(), serializedResult.trim()].filter(Boolean).join("\n\n");
  return {
    title: titleNode,
    ...(combined === "" && call.outcomeSnap == null ? {} : { body: toToolBody(combined) }),
  };
}

/** Creates a {@link TranscriptHost.formatToolCall} handler backed by `@inhuman.tools/pretty-mcp`. */
export function createPrettyToolCallFormatter(
  getKernel?: () => PrettyToolKernelSource | null,
): (call: ToolCallDescriptor) => ToolCallPresentation | null {
  return (call) => formatPrettyToolCall(call, { kernel: getKernel?.() ?? null });
}
