import { InhumanPlugin } from "@inhuman.tools/plugin-sdk";

import { contextNeedTool } from "./context-need.js";
import { contextRecallTool } from "./context-recall.js";
import { jobStopTool } from "./job-stop.js";
import { updateMetadataTool } from "./update-metadata.js";

export const METADATA_PLUGIN_NAME = "metadata";

export const metadataPlugin = new InhumanPlugin({
  tools: [updateMetadataTool, contextNeedTool, contextRecallTool, jobStopTool],
});

export * from "./update-metadata.js";
export * from "./context-need.js";
export * from "./context-recall.js";
export * from "./job-stop.js";
export * from "./tool-result.js";
