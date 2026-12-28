/** Declarative schema for `context_need`; values are projected from `responseCalls` / `ProgrammaticJob.declaredFacts`. */
import { CONTEXT_NEED_DESCRIPTION, CONTEXT_NEED_TOOL_NAME } from "@inhuman.tools/tool-call-normalize/activity";
import { InhumanTool } from "@inhuman.tools/plugin-sdk";
import { z } from "zod";

import { toolResultSchema } from "./tool-result.js";

export const contextNeedTool = new InhumanTool({
  name: CONTEXT_NEED_TOOL_NAME,
  description: CONTEXT_NEED_DESCRIPTION,
  class: "meta",
  representation: "both",
  continuation: {
    kind: "auxiliary",
    note: "Continue the user's task. Make context requests alongside your other tool calls, rather than as a separate round.",
  },
  isSideChannel: true,
  tapeHidden: true,
  input: z.object({
    min_remaining_tokens: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "Conservative number of free tokens needed for the next stretch of work, not an estimate of tokens currently available.",
      ),
    preserve: z
      .object({
        user_turns: z.number().int().nonnegative().optional().describe("Keep at least this many recent user turns."),
        rounds: z.number().int().nonnegative().optional().describe("Keep at least this many recent tool rounds."),
      })
      .optional()
      .describe("Minimum amounts of recent history to preserve if older context is reorganized."),
    focus: z.string().optional().describe("Information to emphasize if older context is reorganized."),
    current_phase_settled: z.literal(true).optional().describe("Current reasoning phase reached a clean boundary."),
  }),
  output: toolResultSchema,
  run: () => {
    throw new TypeError("context_need is declarative and does not execute as a tool job");
  },
});
