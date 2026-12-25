/**
 * Production assembler: generic completion + MCP through KernelDaemon.
 * Does not boot HTTPServer / HarnessDaemon.
 */
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, writeFile } from "fs-extra";
import { describe, expect, it, onTestFinished } from "vitest";

import { createKernelTestClients } from "../../__tests__/rpc-test-helper.js";
import { listenCompat } from "../../testkit/compat-server.js";
import { sequenceReply } from "../../testkit/sequence-provider.js";
import { probeCompletionCatalog } from "../kernel/completion-catalog.js";
import { KernelDaemon } from "../kernel/KernelDaemon.js";
import { ProjectDaemon } from "../project/ProjectDaemon.js";

const require = createRequire(import.meta.url);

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
  return join(pkg, "..", bin);
}

describe("local production runtime composition", () => {
  it("generic completion and MCP intern without HTTPServer", async () => {
    const system = await mkdtemp(join(tmpdir(), "harness-r0-k-"));
    const workspace = await mkdtemp(join(tmpdir(), "harness-r0-p-"));
    await writeFile(join(workspace, "hello.txt"), "r0-mcp\n");
    const compat = await listenCompat({
      models: [{ id: "m1" }, { id: "m2" }],
      reply: sequenceReply,
    });
    onTestFinished(() => compat.close());
    const kernel = new KernelDaemon(system);
    onTestFinished(() => kernel[Symbol.dispose]());
    expect(kernel.runtime.activated).toBe(false);
    await kernel.ready;
    expect({
      activated: kernel.runtime.activated,
      catalog: kernel.runtime.catalog === kernel.catalog,
      openai: kernel.doc.root.drivers["openai-compat"]?.abilityClaim,
      mcp: kernel.doc.root.drivers["mcp-stdio"]?.abilityClaim,
    }).toEqual({
      activated: true,
      catalog: true,
      openai: ["completion"],
      mcp: ["mcp"],
    });

    const clients = createKernelTestClients(kernel);
    onTestFinished(() => clients.dispose());
    const workFlow = await clients.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "Work",
      settings: { baseUrl: compat.baseUrl },
    });
    if (workFlow.status !== "done") throw new Error(`unexpected work flow status: ${workFlow.status}`);
    const work = workFlow.result;
    const filesFlow = await clients.control.connections.create({
      source: { kind: "mcp" },
      name: "Files",
      settings: {
        command: process.execPath,
        args: [filesystemServerEntry(), workspace],
        cwd: workspace,
      },
    });
    if (filesFlow.status !== "done") throw new Error(`unexpected files flow status: ${filesFlow.status}`);
    const files = filesFlow.result;
    await clients.control.connections.refreshModels({ connectionId: work.connectionId });
    const probed = await probeCompletionCatalog(kernel, kernel, work.connectionId);
    const project = new ProjectDaemon(kernel, workspace);
    onTestFinished(() => project[Symbol.dispose]());
    await project.ready;
    const session = await project.session("s1");
    await session.orchestrator.ensure(files.connectionId);
    const mcpTools = kernel.catalog.connectionEntries
      .filter((entry) => entry.source.kind === "connection" && entry.source.connectionKey === files.connectionId)
      .map((entry) => (entry.source.kind === "connection" ? entry.source.serverToolName : entry.wireName));
    expect({
      work: work.connectionId,
      files: files.connectionId,
      models: probed.map((row) => ({ id: row.id, models: [...row.models].sort(), error: row.error })),
      listed: mcpTools.some((name) => /list/i.test(name)),
      read: mcpTools.some((name) => /read/i.test(name)),
      replica: kernel.sessionDoc("s1") === session.doc,
    }).toEqual({
      work: "work",
      files: "files",
      models: [{ id: "work", models: ["m1", "m2"], error: "" }],
      listed: true,
      read: true,
      replica: true,
    });
  }, 20_000);
});
