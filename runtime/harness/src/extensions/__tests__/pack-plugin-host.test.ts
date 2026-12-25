import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { KernelToolCatalog } from "#harness/server/toolkit/tool-table.js";

import { PackPluginCatalogHost } from "../pack-plugin-host.js";

const DEMO_PACK = fileURLToPath(new URL("../../server/toolkit/__tests__/fixtures/demo-pack", import.meta.url));

describe("PackPluginCatalogHost", () => {
  it("loads jailed JS plugin modules, rejects escapes/missing files, respects allowDynamicImport=false, and clears on dispose", async () => {
    const catalog = new KernelToolCatalog();
    const reports: string[] = [];
    const problemSnapshots: Array<ReadonlyMap<string, readonly string[]>> = [];
    const host = new PackPluginCatalogHost({
      catalog,
      kernelRoot: "/tmp",
      onError: (pluginName, error) => {
        reports.push(`${pluginName}: ${error instanceof Error ? error.message : String(error)}`);
      },
      onProblems: (problems) => {
        problemSnapshots.push(new Map(problems));
      },
    });

    await host.sync([
      {
        pluginName: "demo-pack",
        enabled: true,
        rootPath: DEMO_PACK,
        modules: ["./plugin.js"],
      },
      {
        pluginName: "missing-pack",
        enabled: true,
        rootPath: "/tmp/does-not-exist",
        modules: ["./missing.js"],
      },
      {
        pluginName: "escape-pack",
        enabled: true,
        rootPath: DEMO_PACK,
        modules: ["../escape.js"],
      },
    ]);

    expect(catalog.catalogEntry("demo_ping")?.source).toEqual({
      kind: "pack",
      pluginName: "demo-pack",
    });
    expect(reports).toEqual([
      expect.stringContaining("missing-pack:"),
      expect.stringContaining("escape-pack: package escape"),
    ]);
    expect(problemSnapshots.at(-1)?.get("missing-pack")).toEqual([expect.any(String)]);
    expect(problemSnapshots.at(-1)?.get("escape-pack")).toEqual([expect.stringContaining("package escape")]);

    host[Symbol.dispose]();
    expect(catalog.catalogEntry("demo_ping")).toBeUndefined();

    const serverCatalog = new KernelToolCatalog();
    const serverReports: string[] = [];
    const serverHost = new PackPluginCatalogHost({
      catalog: serverCatalog,
      kernelRoot: "/tmp",
      allowDynamicImport: false,
      onError: (pluginName, error) => {
        serverReports.push(`${pluginName}: ${error instanceof Error ? error.message : String(error)}`);
      },
    });
    await serverHost.sync([
      {
        pluginName: "demo-pack",
        enabled: true,
        rootPath: DEMO_PACK,
        modules: ["./plugin.js"],
      },
    ]);
    expect(serverCatalog.catalogEntry("demo_ping")).toBeUndefined();
    expect(serverReports).toEqual([]);
    serverHost[Symbol.dispose]();
  });
});
