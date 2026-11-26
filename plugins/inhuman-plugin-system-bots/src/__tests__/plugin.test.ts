import { normalizeDefinitions, resolveReferences } from "@inhuman.tools/plugin-sdk";
import { describe, expect, it } from "vitest";

import { createSystemBotsPlugin, SYSTEM_BOTS, SYSTEM_BOTS_PLUGIN_NAME, WEB_RESEARCH_BOT } from "../index.js";

describe("plugin-system-bots", () => {
  it("exposes runtime-independent web-research bot with zero local tools", () => {
    const plugin = createSystemBotsPlugin();
    const normalized = resolveReferences(
      normalizeDefinitions(plugin, SYSTEM_BOTS_PLUGIN_NAME),
      SYSTEM_BOTS_PLUGIN_NAME,
    );
    expect({
      pluginName: SYSTEM_BOTS_PLUGIN_NAME,
      tools: normalized.tools.length,
      bots: SYSTEM_BOTS.map((bot) => bot.name),
      webResearchTools: WEB_RESEARCH_BOT.tools,
      normalizedBots: normalized.bots.map((bot) => bot.name),
    }).toEqual({
      pluginName: "@inhuman.tools/plugin-system-bots",
      tools: 0,
      bots: ["web-research"],
      webResearchTools: ["web_search", "web_extract"],
      normalizedBots: ["web-research"],
    });
  });
});
