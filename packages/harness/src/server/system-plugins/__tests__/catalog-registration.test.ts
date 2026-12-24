import {
  createMachineRuntimePlugin,
  MACHINE_RUNTIME_BOTS,
  MACHINE_RUNTIME_PLUGIN_NAME,
} from "@inhuman.tools/plugin-machine-runtime";
import {
  catalogIndex,
  fileFromServer,
  uncoveredFrom,
  validateCatalogFile,
  type Calibration,
} from "@inhuman.tools/pretty-mcp";
import { describe, expect, it } from "vitest";

import { KernelToolCatalog } from "#harness/tool-catalog/index.js";

import { catalogEntryFromTool } from "../../toolkit/tool-entry.js";
import { SYSTEM_ENTRIES, peelAgentCallArgs } from "../index.js";
import { buildHarnessToolkitCalibratedServer } from "../pretty-mcp-toolkit.js";

function machineRuntimeEntries() {
  return createMachineRuntimePlugin().tools.map((tool) =>
    catalogEntryFromTool(tool, { kind: "pack", pluginName: MACHINE_RUNTIME_PLUGIN_NAME }),
  );
}

describe("builtin registrations", () => {
  it("catalog starts empty; composition supplies the core and plugin roster", () => {
    const catalog = new KernelToolCatalog();
    expect({
      before: catalog.catalogWireNames(),
      execute: catalog.catalogEntry("read_file")?.execute,
    }).toEqual({ before: [], execute: undefined });

    expect(SYSTEM_ENTRIES.some((entry) => entry.wireName === "read_file" || entry.wireName === "shell")).toBe(false);

    catalog.replacePack([...SYSTEM_ENTRIES, ...machineRuntimeEntries()]);

    const classes = Object.fromEntries(catalog.catalogEntries().map((entry) => [entry.wireName, entry.class]));
    const explore = MACHINE_RUNTIME_BOTS.find((bot) => bot.name === "explore");
    expect(classes).toEqual({
      read_file: "read",
      list_dir: "read",
      grep: "read",
      glob: "read",
      fff_search: "read",
      job_stop: "meta",
      write_file: "write",
      edit_file: "write",
      shell: "effect",
      update_metadata: "meta",
      context_need: "meta",
      context_recall: "read",
      scheme_repl: "effect",
      scheme_watch: "effect",
      web_search: "effect",
      web_extract: "effect",
      agent__respond: "effect",
      agent__void: "effect",
      agent__notify: "effect",
      agent__message: "effect",
      agent__send: "effect",
      agent__ask: "effect",
    });
    expect(explore?.description).toMatch(/read-only/);
    expect(catalog.catalogEntry("task__create")).toBeUndefined();
    expect({
      meta: catalog.catalogEntry("update_metadata")?.isSideChannel,
      need: catalog.catalogEntry("context_need")?.isSideChannel,
      read: catalog.catalogEntry("read_file")?.isSideChannel,
    }).toEqual({ meta: true, need: true, read: false });
    expect(Object.fromEntries(catalog.catalogEntries().map((entry) => [entry.wireName, entry.representation]))).toEqual(
      {
        read_file: "symbol",
        list_dir: "symbol",
        grep: "symbol",
        glob: "symbol",
        fff_search: "symbol",
        job_stop: "symbol",
        write_file: "both",
        edit_file: "both",
        shell: "both",
        update_metadata: "both",
        context_need: "both",
        context_recall: "both",
        scheme_repl: "tool",
        scheme_watch: "tool",
        web_search: "symbol",
        web_extract: "symbol",
        agent__respond: "tool",
        agent__void: "symbol",
        agent__notify: "symbol",
        agent__message: "symbol",
        agent__send: "symbol",
        agent__ask: "symbol",
      },
    );
  });

  it("effect bodies attach; orchestration and declarative metadata rows stay projection-only", () => {
    const catalog = new KernelToolCatalog();
    catalog.replacePack([...SYSTEM_ENTRIES, ...machineRuntimeEntries()]);
    expect({
      read: typeof catalog.catalogEntry("read_file")?.execute,
      write: typeof catalog.catalogEntry("write_file")?.execute,
      shell: typeof catalog.catalogEntry("shell")?.execute,
      metadata: catalog.catalogEntry("update_metadata")?.execute,
      contextNeed: catalog.catalogEntry("context_need")?.execute,
      scheme: catalog.catalogEntry("scheme_repl")?.execute,
      watch: catalog.catalogEntry("scheme_watch")?.execute,
      search: catalog.catalogEntry("web_search")?.execute,
      extract: catalog.catalogEntry("web_extract")?.execute,
      ask: catalog.catalogEntry("agent__ask")?.execute,
    }).toEqual({
      read: "function",
      write: "function",
      shell: "function",
      metadata: undefined,
      contextNeed: undefined,
      scheme: undefined,
      watch: undefined,
      search: undefined,
      extract: undefined,
      ask: undefined,
    });
  });

  it("peelAgentCallArgs drops ask flags from the message bag", () => {
    const peeled = peelAgentCallArgs(
      JSON.stringify({
        spec: "echo",
        message: "hi",
        oneShot: true,
        readonly: true,
      }),
    );
    expect({
      oneShot: peeled.oneShot,
      readonly: peeled.readonly,
      dump: JSON.parse(peeled.argsJson),
      defaultOneShot: peelAgentCallArgs(JSON.stringify({ spec: "echo", message: "hi" })).oneShot,
    }).toEqual({
      oneShot: true,
      readonly: true,
      dump: { spec: "echo", message: "hi" },
      defaultOneShot: false,
    });
  });

  it("keeps @inhuman.tools/pretty-mcp harness-toolkit catalog in full parity with KernelToolCatalog and tasks", async () => {
    const server = await buildHarnessToolkitCalibratedServer(undefined, machineRuntimeEntries());
    const shipped = catalogIndex().byId.get("harness-toolkit");
    expect(shipped).toBeDefined();
    if (shipped === undefined) return;

    const refreshed = fileFromServer(server, shipped);
    expect(validateCatalogFile(shipped)).toEqual([]);
    expect(Object.entries(refreshed.tools).filter(([, row]) => row.stale === true)).toEqual([]);
    expect(Object.keys(shipped.tools).toSorted()).toEqual(server.tools.map((tool) => tool.name).toSorted());

    for (const tool of server.tools) {
      expect(shipped.tools[tool.name]?.description).toBe(tool.description);
      expect(shipped.tools[tool.name]?.opts).toEqual(refreshed.tools[tool.name]?.opts);
      expect(shipped.tools[tool.name]?.paintOpts).toEqual(refreshed.tools[tool.name]?.paintOpts);
    }

    const uncovered = uncoveredFrom(
      {
        asOf: "",
        purpose: "",
        cut: { toolkit: "", official: "", smithery: "" },
        counts: { servers: 1, tools: server.tools.length, smitheryAdmitted: 0, megaSkipped: 0 },
        argNames: {},
        servers: [server],
      } satisfies Calibration,
      new Map([[shipped.id, shipped]]),
    );
    expect(uncovered).toEqual([]);
  });
});
