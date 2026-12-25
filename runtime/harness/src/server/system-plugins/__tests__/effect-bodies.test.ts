import { invariant } from "@inhuman.tools/error-with-invariant";
import {
  CompletionExpectation,
  JOB_STOP_TOOL_NAME,
  ProgrammaticJob,
  responseCall,
  roundFactsOfCompletion,
  roundFactsOfProgram,
} from "@inhuman.tools/harness-model";
import { contextNeedTool, updateMetadataTool } from "@inhuman.tools/plugin-metadata";
import { describe, expect, it } from "vitest";

import { KernelToolCatalog } from "#harness/tool-catalog/index.js";

import { asToolResult, SYSTEM_ENTRIES, ToolError } from "../index.js";

describe("core metadata and utility exports", () => {
  it("update_metadata and context_need are declarative projection-only entries", async () => {
    const catalog = new KernelToolCatalog();
    catalog.replacePack(SYSTEM_ENTRIES);

    const metadata = catalog.catalogEntry("update_metadata");
    const need = catalog.catalogEntry("context_need");
    expect({
      metadataExecute: metadata?.execute,
      needExecute: need?.execute,
      metadataSideChannel: metadata?.isSideChannel,
      needSideChannel: need?.isSideChannel,
      metadataTapeHidden: metadata?.tapeHidden,
      needTapeHidden: need?.tapeHidden,
      metadataContinuation: metadata?.continuation?.kind,
      needContinuation: need?.continuation?.kind,
    }).toEqual({
      metadataExecute: undefined,
      needExecute: undefined,
      metadataSideChannel: true,
      needSideChannel: true,
      metadataTapeHidden: true,
      needTapeHidden: true,
      metadataContinuation: "auxiliary",
      needContinuation: "auxiliary",
    });

    await expect(
      Promise.resolve().then(() =>
        updateMetadataTool.execute(
          { current_turn_title: "Working", current_turn_description: "Checking host core" },
          {},
        ),
      ),
    ).rejects.toThrow(TypeError);
    await expect(
      Promise.resolve().then(() => contextNeedTool.execute({ min_remaining_tokens: 1000 }, {})),
    ).rejects.toThrow(TypeError);

    const completion = new CompletionExpectation({
      connectionId: "test",
      responseCalls: [
        responseCall(
          "m1",
          "update_metadata",
          JSON.stringify({ current_turn_title: "Working", current_turn_description: "Checking host core" }),
        ),
        responseCall("n1", "context_need", JSON.stringify({ min_remaining_tokens: 1000 })),
      ],
    });
    const program = new ProgrammaticJob({ toolCallId: "p1", argsJson: "{}" });
    program.recordDeclaredFact({ type: "metadata-updated", title: "Working", description: "Checking host core" });
    program.recordDeclaredFact({ type: "context-need", need: { min_remaining_tokens: 1000 } });

    expect({
      fromCompletion: roundFactsOfCompletion(completion),
      fromProgram: roundFactsOfProgram(program),
    }).toEqual({
      fromCompletion: {
        metadata: { title: "Working", description: "Checking host core" },
        contextNeed: { min_remaining_tokens: 1000 },
      },
      fromProgram: {
        metadata: { title: "Working", description: "Checking host core" },
        contextNeed: { min_remaining_tokens: 1000 },
      },
    });
  });

  it("exposes job_stop metadata entry and ToolError/asToolResult helpers", async () => {
    const catalog = new KernelToolCatalog();
    catalog.replacePack(SYSTEM_ENTRIES);

    const jobStop = catalog.catalogEntry(JOB_STOP_TOOL_NAME)?.execute;
    invariant(jobStop !== undefined, "expected job_stop execute handler");
    expect(await jobStop({}, {})).toEqual({ ok: true, value: { jobs: [] } });
    expect(new ToolError("denied").name).toBe("ToolError");
    expect(asToolResult({ ok: true, value: { ok: 1 } })).toEqual({ ok: true, value: { ok: 1 } });
  });
});
