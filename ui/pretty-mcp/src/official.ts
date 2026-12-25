import { slimTool } from "./smithery.js";
import type { CalibratedServer, CalibratedTool, ToolArg } from "./types.js";

function playwrightBlock(text: string, name: string): string {
  const header = `- **${name}**`;
  const start = text.indexOf(header);
  if (start === -1) return "";
  const rest = text.slice(start + header.length);
  const next = rest.search(/^- \*\*browser_[a-z0-9_]+\*\*/m);
  return next === -1 ? rest : rest.slice(0, next);
}

function parsePlaywrightArgs(block: string): ToolArg[] {
  if (/Parameters: None\s*$/m.test(block)) return [];
  const list = block.match(/- Parameters:\n((?: {4}- .+\n)*)/);
  const args: ToolArg[] = [];
  for (const line of (list?.[1] ?? "").split("\n")) {
    const pm = line.match(/^ {4}- `([^`]+)` \(([^)]+)\): (.+)/);
    if (pm === null) continue;
    const typRaw = pm[2];
    args.push({
      name: pm[1],
      type: typRaw.replaceAll(", optional", "").trim(),
      required: !typRaw.includes("optional"),
      description: pm[3],
    });
  }
  return args;
}

export function parsePlaywrightReadme(text: string): CalibratedServer | undefined {
  const names = [...text.matchAll(/^- \*\*(browser_[a-z0-9_]+)\*\*/gm)].map((m) => m[1]!);
  if (names.length === 0) return undefined;
  const tools: CalibratedTool[] = names.map((name) => {
    const block = playwrightBlock(text, name);
    const descMatch = block.match(/- Description: (.+)/);
    return { name, description: descMatch?.[1]?.trim() ?? "", args: parsePlaywrightArgs(block) };
  });
  return {
    id: "playwright",
    displayName: "Playwright Browser Automation",
    source: "official-docs",
    description: "microsoft/playwright-mcp README tool list.",
    tools,
  };
}

function chromeBlock(text: string, name: string): string {
  const marker = `### \`${name}\``;
  const start = text.startsWith(marker) ? 0 : text.indexOf(`\n${marker}`);
  if (start === -1) return "";
  const afterHeader = start + (text.startsWith(marker) ? marker.length : marker.length + 1);
  const rest = text.slice(afterHeader);
  const nextSub = rest.search(/\n### `/);
  const nextTop = rest.search(/\n## /);
  let cutoff = rest.length;
  if (nextSub !== -1 && nextSub < cutoff) cutoff = nextSub;
  if (nextTop !== -1 && nextTop < cutoff) cutoff = nextTop;
  return rest.slice(0, cutoff);
}

const JSON_SCHEMA_TYPES = new Set(["string", "integer", "number", "boolean", "array", "object"]);

function normalizeChromeParamType(rawMeta: string): { readonly type: string; readonly required: boolean } {
  const tokens = rawMeta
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
  return { type, required };
}

function splitChromeArgTail(tail: string): { readonly meta: string; readonly description: string } {
  let rest = tail.trimStart();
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
  return { meta, description: rest.trim() };
}

function parseChromeArgs(block: string): ToolArg[] {
  if (/(?:\*\*Parameters:\*\*|- Parameters:|#### Parameters)\s*None/i.test(block)) return [];
  const args: ToolArg[] = [];
  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    const boldMatch = trimmed.match(/^- \*\*([\w.-]+)\*\*(.*)$/);
    const codeMatch = boldMatch === null ? trimmed.match(/^- `([\w.-]+)`(.*)$/) : null;
    const match = boldMatch ?? codeMatch;
    if (match === null) continue;
    const name = match[1]!;
    if (name === "Parameters" || name === "Description" || name === "Example") continue;
    const { meta, description } = splitChromeArgTail(match[2]!);
    const parsedMeta = normalizeChromeParamType(meta);
    args.push({
      name,
      type: parsedMeta.type,
      required: parsedMeta.required,
      description,
    });
  }
  return args;
}

export function parseChromeToolReference(text: string): CalibratedServer | undefined {
  const names = [...text.matchAll(/^ {2}- \[`([a-z0-9_]+)`\]/gm)].map((m) => m[1]!);
  if (names.length === 0) return undefined;
  const tools: CalibratedTool[] = names.map((name) => {
    const block = chromeBlock(text, name);
    const descMatch = block.match(/\*\*Description:\*\*\s*(.+)/);
    return {
      name,
      description: descMatch?.[1]?.trim() ?? "",
      args: parseChromeArgs(block),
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

export type McpStdioSpec = OfficialServerSpec & {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Record<string, string>;
};

/** Inspect a live MCP stdio server via `@modelcontextprotocol/sdk` `tools/list`. */
export async function fetchMcpServerTools(spec: McpStdioSpec): Promise<CalibratedServer> {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
  ]);
  const transport = new StdioClientTransport({
    command: spec.command,
    args: [...spec.args],
    ...(spec.env === undefined ? {} : { env: spec.env }),
  });
  const client = new Client({ name: "pretty-mcp-retrieve", version: "0.4.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const server = parseMcpToolsList(spec, listed);
    if (server === undefined) {
      throw new Error(`MCP server ${spec.id} returned no tools`);
    }
    return server;
  } finally {
    await client.close().catch(() => undefined);
  }
}
