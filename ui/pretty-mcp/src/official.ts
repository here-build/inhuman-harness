import { slimTool } from "./smithery.js";
import type { CalibratedServer, CalibratedTool, ToolArg } from "./types.js";

export function parsePlaywrightReadme(text: string): CalibratedServer | undefined {
  const names = [...text.matchAll(/^- \*\*(browser_[a-z0-9_]+)\*\*/gm)].map((m) => m[1]!);
  if (names.length === 0) return undefined;
  const tools: CalibratedTool[] = names.map((name) => {
    const header = `- **${name}**`;
    const start = text.indexOf(header);
    let block = "";
    if (start !== -1) {
      const rest = text.slice(start + header.length);
      const next = rest.search(/^- \*\*browser_[a-z0-9_]+\*\*/m);
      block = next === -1 ? rest : rest.slice(0, next);
    }
    const descMatch = /- Description: (.+)/.exec(block);
    const args: ToolArg[] = [];
    if (!/Parameters: None\s*$/m.test(block)) {
      const list = /- Parameters:\n((?: {4}- .+\n)*)/.exec(block);
      for (const line of (list?.[1] ?? "").split("\n")) {
        const pm = /^ {4}- `([^`]+)` \(([^)]+)\): (.+)/.exec(line);
        if (pm === null) continue;
        const typRaw = pm[2];
        args.push({
          name: pm[1],
          type: typRaw.replaceAll(", optional", "").trim(),
          required: !typRaw.includes("optional"),
          description: pm[3],
        });
      }
    }
    return { name, description: descMatch?.[1]?.trim() ?? "", args };
  });
  return {
    id: "playwright",
    displayName: "Playwright Browser Automation",
    source: "official-docs",
    description: "microsoft/playwright-mcp README tool list.",
    tools,
  };
}

const JSON_SCHEMA_TYPES = new Set(["string", "integer", "number", "boolean", "array", "object"]);

export function parseChromeToolReference(text: string): CalibratedServer | undefined {
  const names = [...text.matchAll(/^ {2}- \[`([a-z0-9_]+)`\]/gm)].map((m) => m[1]!);
  if (names.length === 0) return undefined;
  const tools: CalibratedTool[] = names.map((name) => {
    const marker = `### \`${name}\``;
    const start = text.startsWith(marker) ? 0 : text.indexOf(`\n${marker}`);
    let block = "";
    if (start !== -1) {
      const afterHeader = start + (text.startsWith(marker) ? marker.length : marker.length + 1);
      const rest = text.slice(afterHeader);
      const nextSub = rest.search(/\n### `/);
      const nextTop = rest.search(/\n## /);
      let cutoff = rest.length;
      if (nextSub !== -1 && nextSub < cutoff) cutoff = nextSub;
      if (nextTop !== -1 && nextTop < cutoff) cutoff = nextTop;
      block = rest.slice(0, cutoff);
    }
    const descMatch = /\*\*Description:\*\*\s*(.+)/.exec(block);
    const args: ToolArg[] = [];
    if (!/(?:\*\*Parameters:\*\*|- Parameters:|#### Parameters)\s*None/i.test(block)) {
      for (const line of block.split("\n")) {
        const trimmed = line.trim();
        const boldMatch = /^- \*\*([\w.-]+)\*\*(.*)$/.exec(trimmed);
        const codeMatch = boldMatch === null ? /^- `([\w.-]+)`(.*)$/.exec(trimmed) : null;
        const match = boldMatch ?? codeMatch;
        if (match === null) continue;
        const argName = match[1]!;
        if (argName === "Parameters" || argName === "Description" || argName === "Example") continue;

        let rest = match[2]!.trimStart();
        let meta = "string";
        if (rest.startsWith("(")) {
          const close = rest.indexOf(")");
          if (close !== -1) {
            meta = rest.slice(1, close);
            rest = rest.slice(close + 1).trimStart();
          }
        }
        if (rest.startsWith(":") || rest.startsWith("—") || rest.startsWith("-")) {
          rest = rest.slice(1).trimStart();
        }
        const description = rest.trim();

        const tokens = meta
          .replaceAll("`", "")
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean);
        let required = true;
        let type = "string";
        for (const token of tokens) {
          const lower = token.toLowerCase();
          if (lower === "optional") {
            required = false;
            continue;
          }
          if (lower === "required") {
            required = true;
            continue;
          }
          if (lower === "enum" || lower.includes("|")) {
            type = "enum";
          } else if (JSON_SCHEMA_TYPES.has(lower)) {
            type = lower;
          } else if (type === "string" && lower !== "") {
            type = lower;
          }
        }

        args.push({
          name: argName,
          type,
          required,
          description,
        });
      }
    }
    return {
      name,
      description: descMatch?.[1]?.trim() ?? "",
      args,
    };
  });
  return {
    id: "chrome-devtools",
    displayName: "Chrome DevTools",
    source: "official-docs",
    description: "ChromeDevTools/chrome-devtools-mcp tool-reference.md.",
    tools,
  };
}

export type OfficialServerSpec = {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
};

/** Build a `CalibratedServer` directly from an MCP `tools/list` JSON response (retaining full `inputSchema` / `outputSchema`). */
export function parseMcpToolsList(spec: OfficialServerSpec, raw: unknown): CalibratedServer | undefined {
  const toolRows = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === "object" && "tools" in raw && Array.isArray((raw as { tools?: unknown }).tools)
      ? (raw as { tools: unknown[] }).tools
      : undefined;
  if (toolRows === undefined) return undefined;
  const tools = toolRows.map(slimTool).filter((tool): tool is CalibratedTool => tool !== undefined);
  if (tools.length === 0) return undefined;
  return {
    id: spec.id,
    displayName: spec.displayName,
    source: "official-docs",
    description: spec.description,
    tools,
  };
}
