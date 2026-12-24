import { normalizeDefinitions, resolveReferences } from "@inhuman.tools/plugin-sdk";
import { describe, expect, it } from "vitest";

import { SCHEME_REPL_PLUGIN_NAME, schemeReplPlugin, schemeReplTool, schemeWatchTool } from "../index.js";

describe("plugin-scheme-repl", () => {
  it("exposes scheme_repl and scheme_watch as effect tool faces", () => {
    const normalized = resolveReferences(
      normalizeDefinitions(schemeReplPlugin, SCHEME_REPL_PLUGIN_NAME),
      SCHEME_REPL_PLUGIN_NAME,
    );
    expect({
      pluginName: SCHEME_REPL_PLUGIN_NAME,
      tools: normalized.tools.map((tool) => ({
        name: tool.name,
        class: tool.class,
        representation: tool.representation,
      })),
    }).toEqual({
      pluginName: "scheme-repl",
      tools: [
        { name: "scheme_repl", class: "effect", representation: "tool" },
        { name: "scheme_watch", class: "effect", representation: "tool" },
      ],
    });
  });

  it("requires a ProgrammaticJob and ProgramHost in tool context", async () => {
    await expect(schemeReplTool.execute({ expr: "(+ 1 2)" }, {})).rejects.toThrow(/job and host are required/);
    await expect(schemeWatchTool.execute({ expr: "(+ 1 2)", period: "5 minutes" }, {})).rejects.toThrow(
      /job and host are required/,
    );
  });
});
