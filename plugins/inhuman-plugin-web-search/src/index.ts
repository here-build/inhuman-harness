import { webToolsSchemeCapability } from "@inhuman.tools/harness-scheme";
import { InhumanPlugin } from "@inhuman.tools/plugin-sdk";

import { webExtractTool } from "./web-extract.js";
import { webSearchTool } from "./web-search.js";

export const WEB_SEARCH_PLUGIN_NAME = "web-search";

export const webSearchPlugin = new InhumanPlugin({
  tools: [webSearchTool, webExtractTool],
  envCapabilities: [webToolsSchemeCapability],
});

export * from "./web-search.js";
export * from "./web-extract.js";
