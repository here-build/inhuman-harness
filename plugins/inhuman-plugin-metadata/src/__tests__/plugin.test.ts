import { normalizeDefinitions, resolveReferences } from "@inhuman.tools/plugin-sdk";
import { describe, expect, it } from "vitest";

import {
  contextNeedTool,
  contextRecallTool,
  jobStopTool,
  METADATA_PLUGIN_NAME,
  metadataPlugin,
  updateMetadataTool,
} from "../index.js";

describe("plugin-metadata", () => {
  it("exposes declarative metadata schemas alongside context_recall and job_stop", () => {
    const normalized = resolveReferences(
      normalizeDefinitions(metadataPlugin, METADATA_PLUGIN_NAME),
      METADATA_PLUGIN_NAME,
    );
    expect({
      pluginName: METADATA_PLUGIN_NAME,
      tools: normalized.tools.map((tool) => ({
        name: tool.name,
        class: tool.class,
        representation: tool.representation,
        isSideChannel: tool.isSideChannel,
        tapeHidden: tool.tapeHidden,
        continuation: tool.continuation.kind,
      })),
    }).toEqual({
      pluginName: "metadata",
      tools: [
        {
          name: "update_metadata",
          class: "meta",
          representation: "both",
          isSideChannel: true,
          tapeHidden: true,
          continuation: "auxiliary",
        },
        {
          name: "context_need",
          class: "meta",
          representation: "both",
          isSideChannel: true,
          tapeHidden: true,
          continuation: "auxiliary",
        },
        {
          name: "context_recall",
          class: "read",
          representation: "both",
          isSideChannel: false,
          tapeHidden: false,
          continuation: "observation",
        },
        {
          name: "job_stop",
          class: "meta",
          representation: "symbol",
          isSideChannel: false,
          tapeHidden: false,
          continuation: "observation",
        },
      ],
    });
  });

  it("rejects direct execution for declarative update_metadata and context_need", async () => {
    await expect(updateMetadataTool.execute({ current_turn_title: "Working" }, {})).rejects.toThrow(TypeError);
    await expect(contextNeedTool.execute({ min_remaining_tokens: 1000 }, {})).rejects.toThrow(TypeError);
  });

  it("requires a session invocation for context_recall and returns an empty list for job_stop", async () => {
    await expect(contextRecallTool.execute({ ref: "job:abc" }, {})).rejects.toThrow(/requires a session invocation/);
    expect(await jobStopTool.execute({}, {})).toEqual({ ok: true, value: { jobs: [] } });
  });
});
