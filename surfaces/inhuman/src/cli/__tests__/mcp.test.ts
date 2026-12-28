/**
 * Typed HTTP oRPC v2 (`control`/`flow`) & Electric `connections` lane tests for `inhuman mcp`.
 */
import { Readable, Writable } from "node:stream";

import type { ConnectionRow } from "@inhuman.tools/harness-contract";
import { createUnixRpc, type KernelHandle, type KernelRpc } from "@inhuman.tools/harness-tui/sdk";
import { describe, expect, it, vi } from "vitest";

import { ShellContext } from "../context.js";
import { runMcp } from "../mcp.js";

function capture(tty = false) {
  let stdout = "";
  let stderr = "";
  const context = new ShellContext({
    stdin: Object.assign(new Readable({ read() {} }), { isTTY: tty }) as NodeJS.ReadStream,
    stdout: new Writable({
      write(chunk, _enc, cb) {
        stdout += String(chunk);
        cb();
      },
    }) as NodeJS.WriteStream,
    stderr: new Writable({
      write(chunk, _enc, cb) {
        stderr += String(chunk);
        cb();
      },
    }) as NodeJS.WriteStream,
  });
  return {
    context,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function fakeHandle(rows: ConnectionRow[]): Pick<KernelHandle, "subscribeLane" | typeof Symbol.asyncDispose> {
  return {
    subscribeLane: (request, onDelta) => {
      onDelta?.({
        kind: "shape/delta",
        subscriptionId: request.subscriptionId,
        offset: 1,
        reset: true,
        upserts: rows,
        deletes: [],
      });
      return () => undefined;
    },
    [Symbol.asyncDispose]: () => Promise.resolve(),
  };
}

function fakeRpc(
  over: Partial<KernelRpc["control"]["connections"]> & {
    readonly searchMcp?: KernelRpc["control"]["registries"]["searchMcp"];
  } = {},
): KernelRpc {
  const base = createUnixRpc("/tmp/unused.sock", {
    fetch: () => Promise.reject(new Error("unexpected fetch")),
  });
  return {
    runtime: base.runtime,
    flow: {
      ...base.flow,
      submit: () => Promise.resolve({ status: "cancelled" }),
      cancel: () => Promise.resolve({ cancelled: true }),
    } as KernelRpc["flow"],
    control: {
      ...base.control,
      connections: {
        ...base.control.connections,
        ...over,
      },
      registries: {
        ...base.control.registries,
        ...(over.searchMcp === undefined ? {} : { searchMcp: over.searchMcp }),
      },
    } as KernelRpc["control"],
    createPlaneClient: base.createPlaneClient,
    assetUrl: base.assetUrl,
    fetchAsset: base.fetchAsset,
    [Symbol.asyncDispose]: () => Promise.resolve(),
  };
}

const SAMPLE_ROWS: ConnectionRow[] = [
  {
    id: "local:sentry",
    kernelId: "local",
    connectionId: "sentry",
    name: "sentry",
    driver: "mcp-http",
    abilityClaimJson: JSON.stringify(["mcp"]),
    enabled: true,
    status: "ready",
    toolCount: 4,
    error: "",
    settingsJson: JSON.stringify({ url: "https://mcp.sentry.dev/mcp" }),
    modelsJson: "[]",
    modelCapabilitiesJson: "{}",
    modelsError: "",
    updatedAtMs: 1,
  },
  {
    id: "local:grok",
    kernelId: "local",
    connectionId: "grok",
    name: "grok",
    driver: "grok",
    abilityClaimJson: JSON.stringify(["completion"]),
    enabled: true,
    status: "ready",
    toolCount: 0,
    error: "",
    settingsJson: "{}",
    modelsJson: "[]",
    modelCapabilitiesJson: "{}",
    modelsError: "",
    updatedAtMs: 1,
  },
];

describe("inhuman mcp", () => {
  it("lists and gets MCP connections from Electric connections lane", async () => {
    const cap = capture();
    const res = await runMcp({ kernel: "/tmp/harness-mcp", mcpVerb: "list", json: true }, cap.context, {
      handle: fakeHandle(SAMPLE_ROWS),
    });
    expect(res).toEqual({ code: 0 });
    expect(JSON.parse(cap.stdout)).toMatchObject({
      connections: [{ id: "sentry", driver: "mcp-http", status: "ready", toolCount: 4 }],
    });

    const getCap = capture();
    const getRes = await runMcp({ kernel: "/tmp/harness-mcp", mcpVerb: "get", name: "sentry" }, getCap.context, {
      handle: fakeHandle(SAMPLE_ROWS),
    });
    expect(getRes).toEqual({ code: 0 });
    expect(getCap.stdout).toBe("sentry  ready  mcp-http  tools:4\n");
  });

  it("creates HTTP and stdio MCP connections via control.connections.create", async () => {
    const createSpy = vi.fn(async () => ({ status: "done" as const, result: { connectionId: "sentry" } }));
    const cap = capture();
    const res = await runMcp(
      { kernel: "/tmp/harness-mcp", mcpVerb: "add", name: "sentry", url: "https://mcp.sentry.dev/mcp" },
      cap.context,
      { rpc: fakeRpc({ create: createSpy as KernelRpc["control"]["connections"]["create"] }) },
    );
    expect(res).toEqual({ code: 0 });
    expect(createSpy).toHaveBeenCalledWith({
      source: { kind: "mcp", input: "https://mcp.sentry.dev/mcp" },
      name: "sentry",
    });
    expect(cap.stdout).toBe("sentry\n");

    const stdioCap = capture();
    const stdioRes = await runMcp(
      { kernel: "/tmp/harness-mcp", mcpVerb: "add", name: "airtable", "--": ["npx", "-y", "airtable-mcp"] },
      stdioCap.context,
      { rpc: fakeRpc({ create: createSpy as KernelRpc["control"]["connections"]["create"] }) },
    );
    expect(stdioRes).toEqual({ code: 0 });
    expect(createSpy).toHaveBeenLastCalledWith({
      source: { kind: "driver", driver: "mcp-stdio" },
      name: "airtable",
      settings: { command: "npx", args: ["-y", "airtable-mcp"] },
    });
  });

  it("confirms remove pre-call on TTY before calling control.connections.delete", async () => {
    const deleteSpy = vi.fn(async () => ({ deleted: true }));
    const declined = capture(true);
    const declRes = await runMcp({ kernel: "/tmp/harness-mcp", mcpVerb: "remove", name: "sentry" }, declined.context, {
      rpc: fakeRpc({ delete: deleteSpy }),
      readLine: async () => "n",
    });
    expect(declRes).toEqual({ code: 1 });
    expect(deleteSpy).not.toHaveBeenCalled();

    const accepted = capture(true);
    const accRes = await runMcp({ kernel: "/tmp/harness-mcp", mcpVerb: "remove", name: "sentry" }, accepted.context, {
      rpc: fakeRpc({ delete: deleteSpy }),
      readLine: async () => "yes",
    });
    expect(accRes).toEqual({ code: 0 });
    expect(deleteSpy).toHaveBeenCalledWith({ connectionId: "sentry" });
  });

  it("drives enable, disable, logout, and searchMcp via control plane", async () => {
    const patchSpy = vi.fn(async () => ({ ok: true as const }));
    const logoutSpy = vi.fn(async () => ({ ok: true as const }));
    const searchSpy = vi.fn(async () => ({
      servers: [
        { name: "sentry", title: "Sentry", description: "Issue tracking", install: "https://mcp.sentry.dev/mcp" },
      ],
    }));
    const rpc = fakeRpc({ patch: patchSpy, logout: logoutSpy, searchMcp: searchSpy });

    expect(await runMcp({ kernel: "/k", mcpVerb: "enable", name: "sentry" }, capture().context, { rpc })).toEqual({
      code: 0,
    });
    expect(patchSpy).toHaveBeenCalledWith({ connectionId: "sentry", enabled: true });

    expect(await runMcp({ kernel: "/k", mcpVerb: "disable", name: "sentry" }, capture().context, { rpc })).toEqual({
      code: 0,
    });
    expect(patchSpy).toHaveBeenCalledWith({ connectionId: "sentry", enabled: false });

    expect(await runMcp({ kernel: "/k", mcpVerb: "logout", name: "sentry" }, capture().context, { rpc })).toEqual({
      code: 0,
    });
    expect(logoutSpy).toHaveBeenCalledWith({ connectionId: "sentry" });

    const searchCap = capture();
    expect(
      await runMcp({ kernel: "/k", mcpVerb: "search", query: "sentry", limitRaw: "5" }, searchCap.context, { rpc }),
    ).toEqual({
      code: 0,
    });
    expect(searchSpy).toHaveBeenCalledWith({ query: "sentry", limit: 5 });
    expect(searchCap.stdout).toContain("Sentry");
  });
});
