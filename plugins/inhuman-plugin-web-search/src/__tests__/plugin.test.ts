import { webToolsSchemeCapability } from "@inhuman.tools/harness-scheme";
import { normalizeDefinitions, resolveReferences } from "@inhuman.tools/plugin-sdk";
import { describe, expect, it } from "vitest";

import { WEB_SEARCH_PLUGIN_NAME, webExtractTool, webSearchPlugin, webSearchTool } from "../index.js";

describe("plugin-web-search", () => {
  it("exposes web_search and web_extract as expectation-intern symbol tools", () => {
    const normalized = resolveReferences(
      normalizeDefinitions(webSearchPlugin, WEB_SEARCH_PLUGIN_NAME),
      WEB_SEARCH_PLUGIN_NAME,
    );
    expect({
      pluginName: WEB_SEARCH_PLUGIN_NAME,
      tools: normalized.tools.map((tool) => ({
        name: tool.name,
        class: tool.class,
        representation: tool.representation,
      })),
      envCapabilities: normalized.envCapabilities,
    }).toEqual({
      pluginName: "web-search",
      tools: [
        { name: "web_search", class: "effect", representation: "symbol" },
        { name: "web_extract", class: "effect", representation: "symbol" },
      ],
      envCapabilities: [webToolsSchemeCapability],
    });
  });

  it("rejects direct catalog execution for web_search and web_extract", async () => {
    await expect(webSearchTool.execute({ query: "inhuman harness" }, {})).rejects.toThrow(/expectation intern/);
    await expect(webExtractTool.execute({ url: "https://example.com" }, {})).rejects.toThrow(/expectation intern/);
  });
});
