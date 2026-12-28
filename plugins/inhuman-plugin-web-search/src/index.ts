import { InhumanPlugin } from "@inhuman.tools/plugin-sdk";

import { webToolsSchemeCapability } from "./scheme-capability.js";
import { webExtractTool } from "./web-extract.js";
import { webSearchTool } from "./web-search.js";

export { webToolsSchemeCapability } from "./scheme-capability.js";

export const WEB_SEARCH_PLUGIN_NAME = "web-search";

export const webSearchPlugin = new InhumanPlugin({
  tools: [webSearchTool, webExtractTool],
  envCapabilities: [webToolsSchemeCapability],
});

export * from "./web-search.js";
export * from "./web-extract.js";
