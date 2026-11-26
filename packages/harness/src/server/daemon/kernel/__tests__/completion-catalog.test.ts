/**
 * `connect/models` intern-probes completion catalogs without a session.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";

import { liveModelsOf } from "@inhuman.tools/harness-scheme";
import { isRpcContractError } from "@inhuman.tools/rpc-core";
import { mkdtemp } from "fs-extra";
import { when } from "mobx";
import { expect, onTestFinished, test } from "vitest";

import { createKernelTestClients } from "../../../__tests__/rpc-test-helper.js";
import { listenCompat } from "../../../testkit/compat-server.js";
import { sequenceReply } from "../../../testkit/sequence-provider.js";
import { probeCompletionCatalog, type CompletionCatalogProbeRow } from "../completion-catalog.js";
import { KernelDaemon } from "../KernelDaemon.js";

async function thrown(run: () => Promise<unknown>): Promise<{ contractError: boolean; code: string; message: string }> {
  try {
    await run();
    return { contractError: false, code: "did-not-throw", message: "" };
  } catch (error) {
    return {
      contractError: isRpcContractError(error),
      code: typeof error === "object" && error !== null && "code" in error ? String(error.code) : "unknown",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

test("connect/models intern-probes live ids and rejects non-completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-connect-models-"));
  using daemon = new KernelDaemon(root);
  await daemon.ready;
  const clients = createKernelTestClients(daemon);
  onTestFinished(() => clients.dispose());
  const alpha = await listenCompat({ models: [{ id: "alpha-1" }, { id: "shared" }], reply: sequenceReply });
  const beta = await listenCompat({ models: [{ id: "beta-1" }, { id: "shared" }], reply: sequenceReply });
  try {
    const adoptDriver = async (name: string, baseUrl: string) => {
      const flow = await clients.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name,
        settings: { baseUrl },
      });
      if (flow.status !== "done") throw new Error(`unexpected flow status: ${flow.status}`);
      return flow.result.connectionId;
    };
    const mcpFlow = await clients.control.connections.create({
      source: { kind: "mcp" },
      name: "Mail",
      settings: { url: "https://mcp.example/mcp" },
    });
    if (mcpFlow.status !== "done") throw new Error(`unexpected mcp flow status: ${mcpFlow.status}`);
    const adopted = {
      alpha: await adoptDriver("Alpha", alpha.baseUrl),
      beta: await adoptDriver("Beta", beta.baseUrl),
      mcp: mcpFlow.result.connectionId,
    };
    const one: CompletionCatalogProbeRow[] = await probeCompletionCatalog(daemon, daemon, adopted.alpha);
    const all: CompletionCatalogProbeRow[] = await probeCompletionCatalog(daemon, daemon);
    expect(await clients.control.connections.refreshModels({ connectionId: adopted.alpha })).toEqual({ probed: true });
    expect(await clients.control.connections.refreshAllModels({})).toEqual({
      probedIds: [adopted.alpha, adopted.beta],
    });
    expect({
      adopted,
      one,
      all: all.map((row) => ({ id: row.id, models: [...row.models].sort() })),
      mcp: await thrown(() => clients.control.connections.refreshModels({ connectionId: adopted.mcp })),
      unknown: await thrown(() => clients.control.connections.refreshModels({ connectionId: "nope" })),
    }).toEqual({
      adopted: { alpha: "alpha", beta: "beta", mcp: "mail" },
      one: [{ id: "alpha", models: ["alpha-1", "shared"], error: "" }],
      all: [
        { id: "alpha", models: ["alpha-1", "shared"] },
        { id: "beta", models: ["beta-1", "shared"] },
      ],
      mcp: { contractError: true, code: "BAD_REQUEST", message: expect.stringMatching(/not a completion/) },
      unknown: { contractError: true, code: "BAD_REQUEST", message: expect.stringMatching(/unknown connection nope/) },
    });
  } finally {
    await alpha.close();
    await beta.close();
  }
}, 20_000);

test("adopt warms a completion catalog, and the next boot warms a row already on disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-adopt-warm-"));
  const alpha = await listenCompat({ models: [{ id: "alpha-1" }], reply: sequenceReply });
  const listed = (daemon: KernelDaemon): boolean => {
    const spec = daemon.connections.alpha;
    return spec != null && liveModelsOf(spec).includes("alpha-1");
  };
  try {
    {
      using daemon = new KernelDaemon(root);
      await daemon.ready;
      const clients = createKernelTestClients(daemon);
      try {
        const adopted = await clients.control.connections.create({
          source: { kind: "driver", driver: "openai-compat" },
          name: "Alpha",
          settings: { baseUrl: alpha.baseUrl },
        });
        expect(adopted).toEqual({ status: "done", result: { connectionId: "alpha" } });
        await when(() => listed(daemon), { timeout: 5_000 });
      } finally {
        clients.dispose();
      }
    }
    using again = new KernelDaemon(root);
    await again.ready;
    await when(() => listed(again), { timeout: 5_000 });
  } finally {
    await alpha.close();
  }
}, 20_000);
