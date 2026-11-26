import { prompt } from "@inhuman.tools/harness-commons";
import { InhumanPlugin, type BotDefinition } from "@inhuman.tools/plugin-sdk";

export const SYSTEM_BOTS_PLUGIN_NAME = "@inhuman.tools/plugin-system-bots";

export const WEB_RESEARCH_BOT: BotDefinition = {
  name: "web-research",
  recipeScope: "session",
  keepAlive: false,
  description: "search and extract the public web; cite sources",
  reasoningEffort: "medium",
  tools: ["web_search", "web_extract"],
  instructions: prompt.system`Search and extract the public web. Cite sources. An empty extract is a miss, not a guess. Do not invent URLs.`,
};

export const SYSTEM_BOTS: readonly BotDefinition[] = [WEB_RESEARCH_BOT];

export function createSystemBotsPlugin(): InhumanPlugin {
  return new InhumanPlugin({
    bots: SYSTEM_BOTS,
  });
}
