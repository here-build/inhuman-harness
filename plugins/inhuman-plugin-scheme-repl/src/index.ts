import { InhumanPlugin } from "@inhuman.tools/plugin-sdk";

import { schemeReplTool, schemeWatchTool } from "./register.js";

export const SCHEME_REPL_PLUGIN_NAME = "scheme-repl";

export const schemeReplPlugin = new InhumanPlugin({
  tools: [schemeReplTool, schemeWatchTool],
});

export * from "./register.js";
