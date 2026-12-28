/**
 * Shared MCP connection: instance state reports tools; the class (driver)
 * state does not. Transport subclasses spawn or dial; this class owns the
 * SDK client connect + listTools. Interned `callTool` is the send door.
 */
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { ConnectionMiss, type ExpectationActor, ExpectationDriver } from "@inhuman.tools/harness-model/expectations/driver";
import { fail } from "@inhuman.tools/harness-commons/diagnostics";
import type { McpToolExpectation, McpToolResult } from "@inhuman.tools/harness-model";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolResultSchema,
  type GetPromptResult,
  type ListPromptsRequest,
  type ListPromptsResult,
  type ListResourcesRequest,
  type ListResourcesResult,
  ListRootsRequestSchema,
  type ReadResourceResult,
  type Root,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { computed, observable, runInAction, when } from "mobx";

import { mcpCallResult, withMcpStderr } from "./mcp-result.js";
import type { McpListedTool } from "./schemas/mcp.js";
import { mcpToolAllowed, mcpToolsSettingOf } from "./tool-filter.js";

export type McpRootEntry = string | { readonly uri: string; readonly name?: string };

export type McpConnectOptions = {
  readonly roots?: readonly McpRootEntry[];
};

function normalizeRoot(entry: McpRootEntry): Root {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (trimmed.startsWith("file://")) {
      return { uri: trimmed };
    }
    const resolved = resolve(trimmed);
    const name = basename(resolved);
    return {
      uri: pathToFileURL(resolved).href,
      ...(name === "" ? {} : { name }),
    };
  }
  const uri = entry.uri.trim();
  const normalizedUri = uri.startsWith("file://") ? uri : pathToFileURL(resolve(uri)).href;
  return {
    uri: normalizedUri,
    ...(entry.name === undefined ? {} : { name: entry.name }),
  };
}

function rootsFromSettings(settings: Readonly<Record<string, unknown>>): readonly McpRootEntry[] | undefined {
  const raw = settings["roots"];
  if (!Array.isArray(raw)) return undefined;
  const out: McpRootEntry[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() !== "") {
      out.push(item);
    } else if (typeof item === "object" && item !== null && "uri" in item && typeof item.uri === "string") {
      const name = "name" in item && typeof item.name === "string" ? item.name : undefined;
      out.push(name === undefined ? { uri: item.uri } : { uri: item.uri, name });
    }
  }
  return out;
}

export abstract class McpDriverConnection<
  C extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> extends ExpectationDriver<McpToolExpectation, C> {
  @observable.shallow override accessor state: {
    tools: McpListedTool[];
    auth: string | undefined;
  } = {
    tools: [],
    auth: undefined,
  };

  client: Client | null = null;
  #roots: readonly Root[] = [];
  #refreshSeq = 0;

  stderrTail(): string {
    return "";
  }

  @computed
  get expiring(): boolean {
    return false;
  }

  @computed
  get needsAuth(): boolean {
    return this.state.auth === "needs-auth";
  }

  @computed
  get fresh(): boolean {
    return !this.needsAuth;
  }

  /**
   * Wait send-ready, then `client.request` (`tools/call`). `onDispatch` fires
   * immediately before the request so park can see `MCPToolJob.dispatched`.
   */
  async callTool(req: {
    readonly serverToolName: string;
    readonly args: Record<string, unknown>;
    readonly signal?: AbortSignal;
    readonly onDispatch?: () => void;
  }): Promise<McpToolResult> {
    const waitSignal = req.signal;
    const sendReady = (): boolean =>
      (this.readyState === "ready" && this.fresh) || this.needsAuth || this.readyState === "failed";
    try {
      await (waitSignal === undefined ? when(sendReady) : when(sendReady, { signal: waitSignal }));
    } catch (error) {
      if (waitSignal?.reason instanceof ConnectionMiss) throw waitSignal.reason;
      throw error;
    }
    if (this.needsAuth) {
      throw new ConnectionMiss("needs-auth", `connection ${this.connectionId} needs auth`);
    }
    if (this.readyState === "failed" || !this.fresh) {
      throw new ConnectionMiss("not-ready", `connection ${this.connectionId} is not send-ready`);
    }
    const tool = req.serverToolName.trim();
    if (tool === "") return { ok: false, text: "mcp: serverToolName is required" };
    if (!mcpToolAllowed(mcpToolsSettingOf(this.settings), tool)) {
      return { ok: false, text: `unknown MCP tool "${tool}"` };
    }
    const client = this.client;
    if (client === null) {
      throw new ConnectionMiss("not-ready", `connection ${this.connectionId} has no MCP client`);
    }
    req.onDispatch?.();
    try {
      const res: unknown = await client.request(
        { method: "tools/call", params: { name: tool, arguments: req.args } },
        CallToolResultSchema,
        { signal: req.signal },
      );
      const result = mcpCallResult(res);
      if (result.ok) return { ok: true, value: result.value };
      return {
        ok: false,
        text: this.decorateCallFailure(result.text ?? "mcp: tool reported failure"),
        ...(result.value === undefined ? {} : { value: result.value }),
      };
    } catch (error) {
      if (req.signal?.aborted) throw error;
      return { ok: false, text: this.decorateCallError(error) };
    }
  }

  protected decorateCallFailure(text: string): string {
    return withMcpStderr(text, this.stderrTail());
  }

  protected decorateCallError(error: unknown): string {
    return withMcpStderr(`mcp: ${error instanceof Error ? error.message : String(error)}`, this.stderrTail());
  }

  protected override resolve(expectation: McpToolExpectation): ExpectationActor<McpToolExpectation> {
    return this.createToolActor(expectation);
  }

  protected abstract createToolActor(expectation: McpToolExpectation): ExpectationActor<McpToolExpectation>;

  setRoots(roots: readonly McpRootEntry[]): void {
    this.#roots = roots.map(normalizeRoot);
    if (this.client !== null) {
      void this.client.sendRootsListChanged().catch(() => undefined);
    }
  }

  async refreshTools(): Promise<readonly McpListedTool[]> {
    const client = this.client;
    if (client === null) return this.state.tools;
    const seq = ++this.#refreshSeq;
    const tools = await this.requestMcpListTools(client);
    if (this.client === client && this.#refreshSeq === seq) {
      runInAction(() => {
        this.state.tools = [...tools];
      });
    }
    return tools;
  }

  #requireClient(): Client {
    const client = this.client;
    if (client === null) {
      throw new ConnectionMiss("not-ready", `connection ${this.connectionId} has no MCP client`);
    }
    return client;
  }

  async listResources(params?: ListResourcesRequest["params"]): Promise<ListResourcesResult> {
    return this.#requireClient().listResources(params);
  }

  async readResource(uri: string): Promise<ReadResourceResult> {
    return this.#requireClient().readResource({ uri });
  }

  async listPrompts(params?: ListPromptsRequest["params"]): Promise<ListPromptsResult> {
    return this.#requireClient().listPrompts(params);
  }

  async getPrompt(name: string, args?: Record<string, string>): Promise<GetPromptResult> {
    return this.#requireClient().getPrompt({
      name,
      ...(args === undefined ? {} : { arguments: args }),
    });
  }

  protected async connectMcpClient(transport: Transport, options?: McpConnectOptions): Promise<Client> {
    const configuredRoots = options?.roots ?? rootsFromSettings(this.settings);
    if (configuredRoots !== undefined) {
      this.#roots = configuredRoots.map(normalizeRoot);
    }
    const client = new Client(
      { name: "harness-mcp", version: "0.0.0" },
      { capabilities: { roots: { listChanged: true } } },
    );
    client.setRequestHandler(ListRootsRequestSchema, () => ({
      roots: [...this.#roots],
    }));
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      void this.refreshTools().catch((error: unknown) => {
        fail(
          `mcp ${this.connectionId}`,
          `tool list refresh failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    });
    await client.connect(transport);
    this.client = client;
    return client;
  }

  protected async requestMcpListTools(client: Client): Promise<readonly McpListedTool[]> {
    const result = await client.listTools();
    const seen = new Set<string>();
    return (result.tools ?? []).flatMap((tool) => {
      if (seen.has(tool.name)) {
        fail(`mcp ${this.connectionId}`, `server lists tool ${tool.name} twice; keeping the first`);
        return [];
      }
      seen.add(tool.name);
      const readish = /^(read|list|search|get|find|stat|info)/i.test(tool.name);
      return {
        serverToolName: tool.name,
        description: tool.description,
        parameters: tool.inputSchema ?? { type: "object", properties: {} },
        class: readish ? "read" : "write",
      };
    });
  }
}
