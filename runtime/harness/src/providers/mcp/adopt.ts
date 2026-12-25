/**
 * MCP adopt: parse a dropped http(s) URL or stdio command.
 * HTTP remainder that 401s with Protected Resource Metadata parks the same
 * PKCE `harness/open-url` as connect/login. Otherwise an optional token.
 */
import { invariant } from "@inhuman.tools/error-with-invariant";
import type { FlowPromptFn } from "@inhuman.tools/rpc-core/server";

import { currentEgressPolicy, publicHttpUrl } from "#harness/providers/ssrf.js";

import { collectMcpHttpOAuth, offersMcpOAuth } from "./oauth.js";
import { asAdoptString } from "./quote.js";

export type AdoptCallback = FlowPromptFn;

export type DriverAdoptBags = {
  readonly name?: string;
  readonly settings: Record<string, unknown>;
  readonly secrets: Record<string, string>;
};

export type McpAdoptArgs = {
  name?: string;
  settings?: Record<string, unknown>;
  input?: string;
  signal?: AbortSignal;
  /** Default true; set false on server contour to block stdio subprocess adoption (#01). */
  allowStdio?: boolean;
  /** Default true; false on server contour to block daemon loopback OAuth callbacks (#05). */
  allowLoopback?: boolean;
  /** Per-kernel fixed-port OAuth holder registry (#05). */
  oauthHolders?: Map<string, () => void>;
};

export type McpAdoptBags = DriverAdoptBags & {
  readonly driver: "mcp-http" | "mcp-stdio";
};

export function isHttpMcpEndpoint(input: string): boolean {
  try {
    const url = new URL(input.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function parseMcpEndpoint(input: string): {
  readonly driver: "mcp-http" | "mcp-stdio";
  readonly settings: Record<string, unknown>;
} {
  const trimmed = input.trim();
  if (isHttpMcpEndpoint(trimmed)) {
    return { driver: "mcp-http", settings: { url: trimmed } };
  }
  const parts = trimmed.split(/\s+/).filter((part) => part !== "");
  const command = parts[0];
  invariant(command !== undefined, "mcp adopt: URL or command is required");
  return {
    driver: "mcp-stdio",
    settings: {
      command,
      ...(parts.length > 1 ? { args: parts.slice(1) } : {}),
    },
  };
}

function nameFromHttp(url: string): string {
  try {
    const host = new URL(url).hostname;
    if (host.startsWith("mcp.") && host.slice(4).includes(".")) return host.slice(4);
    return host === "" ? "mcp-http" : host;
  } catch {
    return "mcp-http";
  }
}

function nameFromCommand(command: string): string {
  const base = command.split(/[/\\]/).pop() ?? command;
  const stem = base.replace(/\.(js|mjs|cjs|exe)$/i, "");
  return stem === "" ? "mcp-stdio" : stem;
}

export async function adoptMcp(args: McpAdoptArgs, callback: AdoptCallback): Promise<McpAdoptBags> {
  const settings = { ...(args.settings ?? {}) };
  const signal = args.signal;
  const fromSettings = asAdoptString(settings.url) !== "" || asAdoptString(settings.command) !== "";
  let endpoint = asAdoptString(args.input);
  if (!fromSettings && endpoint === "") {
    const answer = await callback({
      kind: "input",
      title: args.allowStdio === false ? "MCP URL" : "MCP URL or command",
      description: args.allowStdio === false ? "https://… endpoint" : "https://… or a stdio command",
    });
    endpoint = answer.kind === "text" ? answer.input.trim() : "";
  }
  throwIfAborted(signal);
  const parsed = fromSettings
    ? asAdoptString(settings.url) === ""
      ? { driver: "mcp-stdio" as const, settings }
      : { driver: "mcp-http" as const, settings }
    : parseMcpEndpoint(endpoint);
  if (args.allowStdio === false && (parsed.driver === "mcp-stdio" || asAdoptString(settings.command) !== "")) {
    throw new Error("mcp-server/adopt: mcp-stdio driver is not allowed on server contour");
  }
  const nextSettings = fromSettings ? settings : { ...settings, ...parsed.settings };
  const driver = parsed.driver;
  const secrets: Record<string, string> = {};
  if (driver === "mcp-http") {
    const egress = currentEgressPolicy();
    if (egress?.blockPrivateNetwork === true) {
      publicHttpUrl(asAdoptString(nextSettings.url), { allowlist: egress.allowlist });
    }
  }
  if (driver === "mcp-http" && !fromSettings) {
    const mcpUrl = asAdoptString(nextSettings.url);
    if (args.allowLoopback === false) {
      const token = await callback({
        kind: "input",
        title: "Token",
        description: "Optional. Empty to skip. OAuth browser callback is local-only.",
        secret: true,
      });
      const key = token.kind === "text" ? token.input.trim() : "";
      if (key !== "") secrets.token = key;
    } else if (await offersMcpOAuth(mcpUrl, signal)) {
      throwIfAborted(signal);
      Object.assign(
        secrets,
        await collectMcpHttpOAuth(mcpUrl, callback, {}, signal, {
          allowLoopback: args.allowLoopback,
          oauthHolders: args.oauthHolders,
        }),
      );
    } else {
      throwIfAborted(signal);
      const token = await callback({
        kind: "input",
        title: "Token",
        description: "Optional. Empty to skip; Authenticate later for OAuth.",
        secret: true,
      });
      const key = token.kind === "text" ? token.input.trim() : "";
      if (key !== "") secrets.token = key;
    }
  }
  throwIfAborted(signal);
  const given = (args.name ?? "").trim();
  const generic = given.toLowerCase();
  const name =
    generic === "" || generic === "add mcp" || generic === "mcp" || generic === "mcp-http" || generic === "mcp-stdio"
      ? driver === "mcp-http"
        ? nameFromHttp(asAdoptString(nextSettings.url))
        : nameFromCommand(asAdoptString(nextSettings.command))
      : given;
  return { driver, name, settings: nextSettings, secrets };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  throw new DOMException("aborted", "AbortError");
}
