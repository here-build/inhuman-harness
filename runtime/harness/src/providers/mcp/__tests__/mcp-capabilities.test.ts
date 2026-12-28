import { pathToFileURL } from "node:url";

import { ConnectionMiss } from "@inhuman.tools/harness-model/expectations/driver";
import type { McpToolExpectation } from "@inhuman.tools/harness-model";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { McpToolActor } from "../actor.js";
import { type McpConnectOptions, McpDriverConnection } from "../mcp-connection.js";

class InMemoryMcpConnection extends McpDriverConnection {
  readonly #connectOptions?: McpConnectOptions;
  readonly #transport: InMemoryTransport;

  constructor(
    connectionId: string,
    transport: InMemoryTransport,
    settings?: Readonly<Record<string, unknown>>,
    connectOptions?: McpConnectOptions,
  ) {
    super(connectionId, settings);
    this.#transport = transport;
    this.#connectOptions = connectOptions;
  }

  protected override createToolActor(expectation: McpToolExpectation): McpToolActor {
    return new McpToolActor(expectation, this);
  }

  override async bootstrap(): Promise<void> {
    const client = await this.connectMcpClient(this.#transport, this.#connectOptions);
    this.state.tools = [...(await this.requestMcpListTools(client))];
  }

  override async [Symbol.asyncDispose](): Promise<void> {
    const client = this.client;
    this.client = null;
    await client?.close().catch(() => undefined);
    await this.#transport.close().catch(() => undefined);
  }
}

function createMockServer(toolsRef: {
  tools: Array<{
    name: string;
    description?: string;
    inputSchema: { type: "object"; properties: Record<string, unknown> };
  }>;
}): Server {
  const server = new Server(
    { name: "mock-mcp-server", version: "1.0.0" },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: {},
        prompts: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: toolsRef.tools,
  }));

  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: [
      {
        uri: "file:///workspace/README.md",
        name: "README.md",
        description: "Project README",
        mimeType: "text/markdown",
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, (req) => ({
    contents: [
      {
        uri: req.params.uri,
        mimeType: "text/markdown",
        text: `# Content for ${req.params.uri}`,
      },
    ],
  }));

  server.setRequestHandler(ListPromptsRequestSchema, () => ({
    prompts: [
      {
        name: "summarize",
        description: "Summarize a topic",
        arguments: [{ name: "topic", description: "Topic to summarize", required: true }],
      },
    ],
  }));

  server.setRequestHandler(GetPromptRequestSchema, (req) => ({
    description: `Prompt for ${req.params.name}`,
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Summarize: ${req.params.arguments?.["topic"] ?? "general"}`,
        },
      },
    ],
  }));

  return server;
}

describe("McpDriverConnection capabilities", () => {
  it("advertises roots capability and serves configured workspace roots (or [] by default)", async () => {
    const toolsRef = { tools: [] };

    // 1. Default empty roots
    const [clientTransportDefault, serverTransportDefault] = InMemoryTransport.createLinkedPair();
    const serverDefault = createMockServer(toolsRef);
    await serverDefault.connect(serverTransportDefault);
    const connDefault = new InMemoryMcpConnection("default-roots", clientTransportDefault);
    onTestFinished(async () => {
      await connDefault[Symbol.asyncDispose]();
      await serverDefault.close().catch(() => undefined);
    });

    await connDefault.ensureBootstrapStarted();
    expect(serverDefault.getClientCapabilities()?.roots).toEqual({ listChanged: true });
    expect(await serverDefault.listRoots()).toEqual({ roots: [] });

    // 2. Configured workspace roots via connect options
    const [clientTransportConfigured, serverTransportConfigured] = InMemoryTransport.createLinkedPair();
    const serverConfigured = createMockServer(toolsRef);
    await serverConfigured.connect(serverTransportConfigured);
    const connConfigured = new InMemoryMcpConnection("configured-roots", clientTransportConfigured, undefined, {
      roots: ["/tmp/workspace-a", { uri: "file:///tmp/workspace-b", name: "ws-b" }],
    });
    onTestFinished(async () => {
      await connConfigured[Symbol.asyncDispose]();
      await serverConfigured.close().catch(() => undefined);
    });

    await connConfigured.ensureBootstrapStarted();
    expect(await serverConfigured.listRoots()).toEqual({
      roots: [
        { uri: pathToFileURL("/tmp/workspace-a").href, name: "workspace-a" },
        { uri: "file:///tmp/workspace-b", name: "ws-b" },
      ],
    });

    // 3. Dynamic update via setRoots()
    connConfigured.setRoots(["/tmp/workspace-c"]);
    expect(await serverConfigured.listRoots()).toEqual({
      roots: [{ uri: pathToFileURL("/tmp/workspace-c").href, name: "workspace-c" }],
    });
  });

  it("refreshes state.tools automatically on notifications/tools/list_changed", async () => {
    const toolsRef = {
      tools: [
        {
          name: "read_file",
          description: "Read a file",
          inputSchema: { type: "object" as const, properties: {} },
        },
      ],
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMockServer(toolsRef);
    await server.connect(serverTransport);
    const conn = new InMemoryMcpConnection("tools-changed", clientTransport);
    onTestFinished(async () => {
      await conn[Symbol.asyncDispose]();
      await server.close().catch(() => undefined);
    });

    await conn.ensureBootstrapStarted();
    expect(conn.state.tools.map((t) => t.serverToolName)).toEqual(["read_file"]);

    toolsRef.tools = [
      ...toolsRef.tools,
      {
        name: "write_file",
        description: "Write a file",
        inputSchema: { type: "object" as const, properties: {} },
      },
    ];
    await server.sendToolListChanged();

    await when(() => conn.state.tools.length === 2, { timeout: 2_000 });
    expect(conn.state.tools.map((t) => t.serverToolName)).toEqual(["read_file", "write_file"]);
  });

  it("exposes listResources, readResource, listPrompts, and getPrompt", async () => {
    const toolsRef = { tools: [] };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMockServer(toolsRef);
    await server.connect(serverTransport);
    const conn = new InMemoryMcpConnection("resources-prompts", clientTransport);
    onTestFinished(async () => {
      await conn[Symbol.asyncDispose]();
      await server.close().catch(() => undefined);
    });

    await conn.ensureBootstrapStarted();

    const resources = await conn.listResources();
    expect(resources.resources).toEqual([
      {
        uri: "file:///workspace/README.md",
        name: "README.md",
        description: "Project README",
        mimeType: "text/markdown",
      },
    ]);

    const read = await conn.readResource("file:///workspace/README.md");
    expect(read.contents).toEqual([
      {
        uri: "file:///workspace/README.md",
        mimeType: "text/markdown",
        text: "# Content for file:///workspace/README.md",
      },
    ]);

    const prompts = await conn.listPrompts();
    expect(prompts.prompts).toEqual([
      {
        name: "summarize",
        description: "Summarize a topic",
        arguments: [{ name: "topic", description: "Topic to summarize", required: true }],
      },
    ]);

    const prompt = await conn.getPrompt("summarize", { topic: "MCP" });
    expect(prompt).toEqual({
      description: "Prompt for summarize",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Summarize: MCP",
          },
        },
      ],
    });
  });

  it("throws ConnectionMiss when resource/prompt methods are called before connecting", async () => {
    const [clientTransport] = InMemoryTransport.createLinkedPair();
    const conn = new InMemoryMcpConnection("disconnected", clientTransport);
    await expect(conn.listResources()).rejects.toBeInstanceOf(ConnectionMiss);
    await expect(conn.readResource("file:///a")).rejects.toBeInstanceOf(ConnectionMiss);
    await expect(conn.listPrompts()).rejects.toBeInstanceOf(ConnectionMiss);
    await expect(conn.getPrompt("summarize")).rejects.toBeInstanceOf(ConnectionMiss);
  });
});
