/** Declarative schema for `update_metadata`; values are projected from `responseCalls` / `ProgrammaticJob.declaredFacts`. */
import { UPDATE_METADATA_TOOL_NAME } from "@inhuman.tools/tool-call-normalize/activity";
import { METADATA_SAME_ROUND_NOTE } from "@inhuman.tools/harness-model";
import { InhumanTool } from "@inhuman.tools/plugin-sdk";
import { z } from "zod";

import { toolResultSchema } from "./tool-result.js";

export const updateMetadataTool = new InhumanTool({
  name: UPDATE_METADATA_TOOL_NAME,
  description: `Record this turn's title and a short description. ${METADATA_SAME_ROUND_NOTE} Do not address the user.`,
  class: "meta",
  representation: "both",
  continuation: { kind: "auxiliary", note: METADATA_SAME_ROUND_NOTE },
  isSideChannel: true,
  tapeHidden: true,
  input: z.object({
    current_turn_title: z.string().describe("Session-list title, one line."),
    current_turn_description: z.string().optional().describe("What this turn is doing."),
  }),
  output: toolResultSchema,
  run: () => {
    throw new TypeError("update_metadata is declarative and does not execute as a tool job");
  },
});
