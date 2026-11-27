/**
 * Kernel-plane writer over HTTP oRPC v2 (`control` / `flow`) & Electric `connections` lane. No session, no TUI.
 */
import type { ConnectionRow } from "@inhuman.tools/harness-contract";
import type { KernelHandle, KernelRpc } from "@inhuman.tools/harness-sdk";
import type { ControlContract } from "@inhuman.tools/rpc-control";
import type { InferContractRouterInputs } from "@inhuman.tools/rpc-core";

import { type ShellContext, type Streams } from "./context.js";
import { confirmCliAction, driveCliFlow } from "./flow.js";
import { openKernelHandle, openKernelRpc } from "./kernel-client.js";
import { hasSubscribeLane, readLaneSnapshot } from "./lanes.js";

export type McpVerb = "add" | "list" | "get" | "remove" | "login" | "logout" | "enable" | "disable" | "search";

export type McpArgv = {
  readonly kernel: string;
  readonly mcpVerb: McpVerb;
  readonly name?: string;
  readonly query?: string;
  readonly limit?: number;
  readonly limitRaw?: string;
  readonly url?: string;
  readonly tokenEnv?: string;
  readonly login?: boolean;
  readonly json?: boolean;
  readonly browser?: boolean;
  readonly noBrowser?: boolean;
  readonly yes?: boolean;
  readonly "--"?: ReadonlyArray<string | number>;
};

export type McpDeps = {
  readonly rpc?: KernelRpc;
  readonly handle?: Pick<KernelHandle, "subscribeLane" | typeof Symbol.asyncDispose>;
  readonly env?: NodeJS.ProcessEnv;
  readonly openBrowser?: (url: string) => void;
  readonly readLine?: (stdin: NodeJS.ReadStream) => Promise<string>;
};

type CreateConnectionInput = InferContractRouterInputs<ControlContract>["connections"]["create"];

type McpConnectionView = {
  readonly id: string;
  readonly name: string;
  readonly driver: string;
  readonly abilityClaim: readonly string[];
  readonly enabled: boolean;
  readonly status: ConnectionRow["status"];
  readonly toolCount: number;
  readonly error: string;
  readonly settings: Record<string, unknown>;
};

export async function runMcp(args: McpArgv, streams: ShellContext, deps: McpDeps = {}): Promise<{ code: number }> {
  try {
    switch (args.mcpVerb) {
      case "add":
        return await runAdd(args, streams, deps);
      case "list":
        return await withHandle(args, deps, (handle) => runList(handle, streams, args.json === true));
      case "get":
        return await withHandle(args, deps, (handle) => runGet(handle, streams, requireName(args), args.json === true));
      case "remove":
        return await runRemove(args, streams, deps);
      case "login":
        return await withRpc(args, deps, (rpc) => runLogin(rpc, streams, requireName(args), args, deps));
      case "logout":
        return await withRpc(args, deps, async (rpc) => {
          await rpc.control.connections.logout({ connectionId: requireName(args) });
          return { code: 0 };
        });
      case "enable":
        return await withRpc(args, deps, async (rpc) => {
          await rpc.control.connections.patch({ connectionId: requireName(args), enabled: true });
          return { code: 0 };
        });
      case "disable":
        return await withRpc(args, deps, async (rpc) => {
          await rpc.control.connections.patch({ connectionId: requireName(args), enabled: false });
          return { code: 0 };
        });
      case "search":
        return await runSearch(args, streams, deps);
    }
  } catch (error) {
    streams.writeErr(error);
    return { code: error instanceof UsageError ? 2 : 1 };
  }
}

function requireName(args: McpArgv): string {
  const name = args.name?.trim() ?? "";
  if (name === "") throw new UsageError("name is required");
  return name;
}

class UsageError extends Error {
  override readonly name = "UsageError";
}

async function runAdd(args: McpArgv, streams: ShellContext, deps: McpDeps): Promise<{ code: number }> {
  const name = requireName(args);
  const url = args.url?.trim() ?? "";
  const rest = (args["--"] ?? []).map(String);
  if (url !== "" && rest.length > 0) {
    streams.writeErr("use --url or -- <command>, not both");
    return { code: 2 };
  }
  if (url === "" && rest.length === 0) {
    streams.writeErr("add requires --url or -- <command>");
    return { code: 2 };
  }
  if (args.login === true && url === "") {
    streams.writeErr("login is only valid with --url");
    return { code: 2 };
  }
  if (args.login === true && streams.stdin.isTTY !== true) {
    streams.writeErr("login requires a TTY");
    return { code: 2 };
  }
  const tokenEnv = args.tokenEnv?.trim() ?? "";
  if (tokenEnv !== "" && url === "") {
    streams.writeErr("token-env is only valid with --url");
    return { code: 2 };
  }
  if (url !== "") {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      streams.writeErr("invalid --url: expected an http:// or https:// URL");
      return { code: 2 };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      streams.writeErr("invalid --url: expected an http:// or https:// URL");
      return { code: 2 };
    }
  }

  let createInput: CreateConnectionInput;
  if (url === "") {
    const command = rest[0]?.trim() ?? "";
    if (command === "") {
      streams.writeErr("add requires --url or -- <command>");
      return { code: 2 };
    }
    createInput = {
      source: { kind: "driver", driver: "mcp-stdio" },
      name,
      settings: { command, args: rest.slice(1) },
    };
  } else if (tokenEnv !== "") {
    const env = deps.env ?? process.env;
    const token = env[tokenEnv];
    if (token === undefined || token === "") {
      streams.writeErr(`${tokenEnv} is not set`);
      return { code: 2 };
    }
    createInput = {
      source: { kind: "driver", driver: "mcp-http" },
      name,
      settings: { url },
      secrets: { token },
    };
  } else if (args.login === true) {
    createInput = {
      source: { kind: "driver", driver: "mcp-http" },
      name,
      settings: { url },
    };
  } else {
    createInput = {
      source: { kind: "mcp", input: url },
      name,
    };
  }

  return await withRpc(args, deps, async (rpc) => {
    const initial = await rpc.control.connections.create(createInput);
    if (streams.stdin.isTTY !== true && args.login !== true && initial.status === "needs_input") {
      await rpc.flow.cancel({ flowId: initial.flowId }).catch(() => undefined);
      streams.writeErr("OAuth or interactive input required; re-run interactively in a TTY with --login");
      return { code: 1 };
    }
    const created = await driveCliFlow(initial, rpc.flow, streams, {
      noBrowser: args.noBrowser === true || args.browser === false,
      openBrowser: deps.openBrowser,
      readLine: deps.readLine,
    });
    if (created.status === "cancelled") {
      streams.writeErr("add cancelled");
      return { code: 1 };
    }
    const id = created.result.connectionId.trim();
    if (id === "") {
      streams.writeErr("connections.create did not return a connectionId");
      return { code: 1 };
    }
    streams.stdout.write(`${id}\n`);
    if (args.login === true) {
      const login = await runLogin(rpc, streams, id, args, deps);
      if (login.code !== 0) return login;
    }
    return { code: 0 };
  });
}

async function runList(
  handle: Pick<KernelHandle, "subscribeLane">,
  streams: Streams,
  json: boolean,
): Promise<{ code: number }> {
  const connections = (await readLaneSnapshot(handle, "connections", {}))
    .map(toMcpView)
    .filter((row) => row.abilityClaim.includes("mcp"));
  if (json) {
    streams.stdout.write(`${JSON.stringify({ connections })}\n`);
    return { code: 0 };
  }
  for (const row of connections) {
    streams.stdout.write(`${formatRow(row)}\n`);
  }
  return { code: 0 };
}

async function runGet(
  handle: Pick<KernelHandle, "subscribeLane">,
  streams: ShellContext,
  id: string,
  json: boolean,
): Promise<{ code: number }> {
  const rows = await readLaneSnapshot(handle, "connections", {});
  const found = rows.find((row) => row.connectionId === id || row.id === id);
  if (found === undefined) {
    streams.writeErr(`${id} not found`);
    return { code: 1 };
  }
  const view = toMcpView(found);
  if (json) {
    streams.stdout.write(`${JSON.stringify(view)}\n`);
    return { code: 0 };
  }
  streams.stdout.write(`${formatRow(view)}\n`);
  return { code: 0 };
}

async function runRemove(args: McpArgv, streams: ShellContext, deps: McpDeps): Promise<{ code: number }> {
  const id = requireName(args);
  const confirmed = await confirmCliAction(`Remove MCP connection "${id}"?`, streams, {
    yes: args.yes,
    readLine: deps.readLine,
  });
  if (!confirmed) {
    streams.stderr.write("aborted\n");
    return { code: 1 };
  }
  return await withRpc(args, deps, async (rpc) => {
    const res = await rpc.control.connections.delete({ connectionId: id });
    if (!res.deleted) {
      streams.writeErr(`${id} not found`);
      return { code: 1 };
    }
    return { code: 0 };
  });
}

async function runLogin(
  rpc: KernelRpc,
  streams: Streams,
  id: string,
  args: McpArgv,
  deps: McpDeps,
): Promise<{ code: number }> {
  const initial = await rpc.control.connections.startAuth({ connectionId: id });
  const outcome = await driveCliFlow(initial, rpc.flow, streams, {
    noBrowser: args.noBrowser === true || args.browser === false,
    openBrowser: deps.openBrowser,
    readLine: deps.readLine,
  });
  if (outcome.status === "cancelled") {
    streams.stderr.write("login cancelled\n");
    return { code: 1 };
  }
  return { code: 0 };
}

async function runSearch(args: McpArgv, streams: ShellContext, deps: McpDeps): Promise<{ code: number }> {
  const query = args.query?.trim() ?? "";
  if (query === "") throw new UsageError("query is required");
  let limit = args.limit;
  if (args.limitRaw !== undefined) {
    const parsed = Number(args.limitRaw);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new UsageError("--limit must be a positive integer");
    }
    limit = parsed;
  }
  return await withRpc(args, deps, async (rpc) => {
    const res = await rpc.control.registries.searchMcp({
      query,
      ...(limit === undefined ? {} : { limit }),
    });
    if (args.json === true) {
      streams.stdout.write(`${JSON.stringify(res)}\n`);
      return { code: 0 };
    }
    for (const server of res.servers) {
      const cols = [server.name, server.title, server.description].filter((part) => part !== "");
      if (server.install !== undefined && server.install !== "") cols.push(server.install);
      streams.stdout.write(`${cols.join("  ")}\n`);
    }
    return { code: 0 };
  });
}

async function withRpc(
  args: McpArgv,
  deps: McpDeps,
  run: (rpc: KernelRpc) => Promise<{ code: number }>,
): Promise<{ code: number }> {
  const owned = deps.rpc === undefined;
  const rpc = deps.rpc ?? (await openKernelRpc(args.kernel));
  try {
    return await run(rpc);
  } finally {
    if (owned) await rpc[Symbol.asyncDispose]();
  }
}

async function withHandle(
  args: McpArgv,
  deps: McpDeps,
  run: (handle: Pick<KernelHandle, "subscribeLane">) => Promise<{ code: number }>,
): Promise<{ code: number }> {
  if (deps.handle !== undefined) return await run(deps.handle);
  if (hasSubscribeLane(deps.rpc)) return await run(deps.rpc);
  const handle = await openKernelHandle(args.kernel);
  try {
    return await run(handle);
  } finally {
    await handle[Symbol.asyncDispose]();
  }
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function toMcpView(row: ConnectionRow): McpConnectionView {
  return {
    id: row.connectionId,
    name: row.name,
    driver: row.driver,
    abilityClaim: parseJsonStringArray(row.abilityClaimJson),
    enabled: Boolean(row.enabled),
    status: row.status,
    toolCount: row.toolCount,
    error: row.error,
    settings: parseJsonObject(row.settingsJson),
  };
}

function formatRow(row: McpConnectionView): string {
  const id = row.id || row.name;
  const cols = [id, row.status, row.driver, `tools:${row.toolCount}`];
  if (row.error !== "") cols.push(row.error);
  return cols.join("  ");
}
