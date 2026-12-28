/* eslint-disable security/detect-non-literal-fs-filename, security/detect-non-literal-require -- temp dir + package bin */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { ConnectionSpec, DriverSpec } from "@inhuman.tools/harness-model/expectations";
import { disposeKernelConnections } from "@inhuman.tools/harness-model/expectations/executor";
import { ProgrammaticJob, SessionDocument } from "@inhuman.tools/harness-model";
import { registerProviders } from "@inhuman.tools/turn/provider-sdk";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";

import { memoryCredentialsStore, openDriverRegistry } from "#harness/connections/index.js";
import { mcpProvider } from "#harness/providers/mcp/index.js";
import { openaiCompatProvider } from "#harness/providers/openai-compat/register.js";
import { KernelToolCatalog } from "#harness/tool-catalog/index.js";

import { ProductionRuntime } from "../compose.js";
import { McpConnectionToolCatalogHost } from "../connection-tools.js";
import { graphEligibleSessionIds } from "../eligibility.js";
import { admitCall } from "./fixtures.js";

const require = createRequire(import.meta.url);
const temps: string[] = [];

afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function filesystemServerEntry(): string {
  const pkg = require.resolve("@modelcontextprotocol/server-filesystem/package.json");
  const manifest = require(pkg) as {
    bin?: string | Record<string, string>;
    main?: string;
  };
  const bin =
    typeof manifest.bin === "string"
      ? manifest.bin
      : (manifest.bin?.["mcp-server-filesystem"] ??
        manifest.bin?.[Object.keys(manifest.bin ?? {})[0] ?? ""] ??
        manifest.main);
  if (typeof bin !== "string" || bin === "") {
    throw new Error("server-filesystem package has no bin/main entry");
  }
  return path.join(path.dirname(pkg), bin);
}

async function listenCompat(models: readonly string[]): Promise<{
  readonly baseUrl: string;
  close(): Promise<void>;
}> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (addr == null || typeof addr === "string") {
    throw new Error("compat server has no port");
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error != null) reject(error);
          else resolve();
        });
      }),
  };
}

function localRoster() {
  return openDriverRegistry(registerProviders([openaiCompatProvider, mcpProvider]));
}

function emptyTables(): {
  connections: Record<string, ConnectionSpec | undefined>;
  drivers: Record<string, DriverSpec | undefined>;
} {
  return { connections: {}, drivers: {} };
}

describe("production runtime composition", () => {
  it("constructs without observers; activate binds catalog projection", () => {
    const catalog = new KernelToolCatalog();
    const runtime = new ProductionRuntime({
      registry: localRoster(),
      catalog,
    });
    const tables = emptyTables();
    runtime.bind(tables);
    expect({
      activated: runtime.activated,
      host: catalog.connectionHost,
      openai: tables.drivers["openai-compat"]?.abilityClaim,
      mcp: tables.drivers["mcp-stdio"]?.abilityClaim,
    }).toEqual({
      activated: false,
      host: undefined,
      openai: ["completion"],
      mcp: ["mcp"],
    });
    runtime.activate();
    expect({
      activated: runtime.activated,
      host: catalog.connectionHost === undefined ? "missing" : "bound",
    }).toEqual({ activated: true, host: "bound" });
    runtime[Symbol.dispose]();
    expect(catalog.connectionHost).toBeUndefined();
  });

  it("interns generic completion and MCP on the same assembler", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "runtime-compose-"));
    temps.push(workspace);
    await writeFile(path.join(workspace, "hello.txt"), "compose-mcp\n");
    const compat = await listenCompat(["m1", "m2"]);
    onTestFinished(() => compat.close());
    const registry = localRoster();
    const catalog = new KernelToolCatalog();
    const runtime = new ProductionRuntime({ registry, catalog });
    const tables = emptyTables();
    runtime.bind(tables);
    onTestFinished(() => {
      disposeKernelConnections(tables);
      runtime[Symbol.dispose]();
    });
    expect(runtime.activated).toBe(false);

    const openaiDriver = tables.drivers["openai-compat"];
    const mcpDriver = tables.drivers["mcp-stdio"];
    if (openaiDriver == null || mcpDriver == null) {
      throw new Error("roster missing openai-compat or mcp-stdio");
    }
    const workSpec = new ConnectionSpec({ driver: openaiDriver, name: "work" });
    workSpec.configuration = { baseUrl: compat.baseUrl };
    tables.connections.work = workSpec;
    const filesSpec = new ConnectionSpec({ driver: mcpDriver, name: "files" });
    filesSpec.configuration = {
      command: process.execPath,
      args: [filesystemServerEntry(), workspace],
      cwd: workspace,
      enabled: true,
    };
    tables.connections.files = filesSpec;
    runtime.activate();
    const secrets = memoryCredentialsStore();
    const work = await runtime.internDiscovery(tables, runtime, "work", {
      secrets,
    });
    const files = await runtime.internDiscovery(tables, runtime, "files", {
      secrets,
    });
    const models = (tables.connections.work?.live.models ?? []) as unknown[];
    const tools = catalog.connectionEntries
      .filter((entry) => entry.source.kind === "connection")
      .map((entry) => (entry.source.kind === "connection" ? entry.source.serverToolName : entry.wireName));
    expect({
      workClass: work.constructor.name,
      filesClass: files.constructor.name,
      models: [...models].map(String).sort(),
      listed: tools.some((name) => /list/i.test(name)),
      read: tools.some((name) => /read/i.test(name)),
    }).toEqual({
      workClass: "OpenAiCompatDriverConnection",
      filesClass: "McpStdioDriverConnection",
      models: ["m1", "m2"],
      listed: true,
      read: true,
    });
  }, 20_000);

  it("two assemblers keep separate catalogs and replica intern", () => {
    const a = new ProductionRuntime({ registry: localRoster() });
    const b = new ProductionRuntime({ registry: localRoster() });
    onTestFinished(() => {
      a[Symbol.dispose]();
      b[Symbol.dispose]();
    });
    a.bind({ connections: {}, drivers: {} });
    b.bind({ connections: {}, drivers: {} });
    a.activate();
    b.activate();
    const left = SessionDocument.create("same", "/tmp/runtime-a");
    const right = SessionDocument.create("same", "/tmp/runtime-b");
    onTestFinished(() => {
      left.destroy();
      right.destroy();
    });
    a.intern("same", left);
    b.intern("same", right);
    expect(a.replica("same")).toBe(left);
    expect(b.replica("same")).toBe(right);
    expect(a.catalog).not.toBe(b.catalog);
    expect(a.catalog.connectionHost).not.toBe(b.catalog.connectionHost);
  });

  it("binds kernel tables without starting catalog observers", () => {
    const catalog = new KernelToolCatalog();
    const runtime = new ProductionRuntime({
      registry: localRoster(),
      catalog,
    });
    runtime.bind(emptyTables());
    expect({
      activated: runtime.activated,
      host: catalog.connectionHost,
      replica: runtime.replica("cold"),
    }).toEqual({
      activated: false,
      host: undefined,
      replica: undefined,
    });
    runtime[Symbol.dispose]();
  });

  it("eligibility uses interned replicas without fabricating seats", () => {
    const runtime = new ProductionRuntime({ registry: localRoster() });
    onTestFinished(() => runtime[Symbol.dispose]());
    const caller = SessionDocument.create("caller", "/tmp/runtime/caller");
    const worker = SessionDocument.create("worker", "/tmp/runtime/worker");
    onTestFinished(() => {
      caller.destroy();
      worker.destroy();
    });
    worker.root.agent.spec.recipeScope = "session";
    worker.root.agent.spec.name = "reviewer";
    const call = admitCall(caller, worker);
    runtime.intern("caller", caller);
    runtime.intern("worker", worker);
    expect(
      [
        ...graphEligibleSessionIds(
          runtime.eligibilitySnapshot({
            occupied: new Set(["caller"]),
            reserved: new Set(),
          }),
        ),
      ].sort(),
    ).toEqual(["caller", "worker"]);
    expect([
      ...graphEligibleSessionIds(
        runtime.eligibilitySnapshot({
          occupied: new Set(),
          reserved: new Set(),
        }),
      ),
    ]).toEqual(["caller", "worker"]);
    const turn = caller.root.head;
    if (turn == null) throw new Error("The admitted call has no turn");
    turn.reducerExited = true;
    call.completed = true;
    const background = new ProgrammaticJob({ background: true });
    turn.pushChild(background);
    expect([
      ...graphEligibleSessionIds(
        runtime.eligibilitySnapshot({
          occupied: new Set(),
          reserved: new Set(),
        }),
      ),
    ]).toEqual(["caller"]);
    background.completed = true;
    expect([
      ...graphEligibleSessionIds(
        runtime.eligibilitySnapshot({
          occupied: new Set(),
          reserved: new Set(),
        }),
      ),
    ]).toEqual([]);
  });

  it("projects opted-in native MCP tools under bare names while shielding reserved and duplicate names", () => {
    const catalog = new KernelToolCatalog();
    catalog.replacePack([
      {
        wireName: "list_documents",
        description: "pack docs",
        parameters: { type: "object", properties: {} },
        class: "read",
        source: { kind: "pack", pluginName: "docs" },
      },
      {
        wireName: "glob",
        description: "pack glob",
        parameters: { type: "object", properties: {} },
        class: "read",
        source: { kind: "pack", pluginName: "docs" },
      },
    ]);
    const mcpDriver = new DriverSpec({ abilityClaim: ["mcp"], name: "mcp-http" });
    const kleyConn = new ConnectionSpec({ driver: mcpDriver, name: "kley" });
    kleyConn.live = {
      tools: [
        { serverToolName: "update_field", description: "Update field", parameters: { type: "object", properties: {} } },
        { serverToolName: "list_documents", description: "MCP docs", parameters: { type: "object", properties: {} } },
        {
          serverToolName: "glob",
          description: "Collides with scheme builtin",
          parameters: { type: "object", properties: {} },
        },
        {
          serverToolName: "tool/describe",
          description: "Invalid bare",
          parameters: { type: "object", properties: {} },
        },
      ],
    };
    const otherConn = new ConnectionSpec({ driver: mcpDriver, name: "other" });
    otherConn.live = {
      tools: [
        {
          serverToolName: "update_field",
          description: "Duplicate bare",
          parameters: { type: "object", properties: {} },
        },
      ],
    };
    const host = new McpConnectionToolCatalogHost(
      catalog,
      { kley: kleyConn, other: otherConn },
      new Set(["kley", "other"]),
    );
    onTestFinished(() => host[Symbol.dispose]());

    expect(
      catalog.connectionEntries.map((entry) => ({
        wireName: entry.wireName,
        fallbackWireName: entry.fallbackWireName,
      })),
    ).toEqual([
      { wireName: "update_field", fallbackWireName: "mcp__kley__update_field" },
      { wireName: "mcp__kley__list_documents", fallbackWireName: undefined },
      { wireName: "mcp__kley__glob", fallbackWireName: undefined },
      { wireName: expect.stringMatching(/^mcp__kley__/), fallbackWireName: undefined },
      { wireName: "mcp__other__update_field", fallbackWireName: undefined },
    ]);

    const projectCatalog = new KernelToolCatalog();
    projectCatalog.projectPackEntries = [
      {
        wireName: "update_field",
        description: "Project override",
        parameters: { type: "object", properties: {} },
        class: "write",
        source: { kind: "pack", pluginName: "project-pack" },
      },
    ];
    projectCatalog.connectionHost = {
      get connectionEntries() {
        const entries = catalog.connectionEntries;
        const reserved = new Set(
          [...projectCatalog.packEntries, ...projectCatalog.projectPackEntries].map((entry) => entry.wireName),
        );
        return entries.map((entry) =>
          entry.fallbackWireName !== undefined && reserved.has(entry.wireName)
            ? { ...entry, wireName: entry.fallbackWireName }
            : entry,
        );
      },
    };
    expect(projectCatalog.connectionEntries.map((entry) => entry.wireName)).toEqual([
      "mcp__kley__update_field",
      "mcp__kley__list_documents",
      "mcp__kley__glob",
      expect.stringMatching(/^mcp__kley__/),
      "mcp__other__update_field",
    ]);
  });
});
