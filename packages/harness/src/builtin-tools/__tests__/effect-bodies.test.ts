import { invariant } from "@inhuman.tools/error-with-invariant";
import { JOB_STOP_TOOL_NAME } from "@inhuman.tools/harness-model";
import { describe, expect, it } from "vitest";

import { KernelToolCatalog } from "#harness/tool-catalog/index.js";

import { asToolResult, SYSTEM_ENTRIES, ToolError } from "../index.js";

describe("core metadata and utility exports", () => {
  it("update_metadata and context_need propose their effects through execute", async () => {
    const catalog = new KernelToolCatalog();
    catalog.replacePack(SYSTEM_ENTRIES);

    const proposed: unknown[] = [];
    const executeMetadata = catalog.catalogEntry("update_metadata")?.execute;
    const executeNeed = catalog.catalogEntry("context_need")?.execute;
    invariant(executeMetadata !== undefined && executeNeed !== undefined, "expected metadata execute handlers");

    const storage = { session: {}, invocation: {}, propose: (action: unknown) => proposed.push(action) };
    const metaOut = await executeMetadata(
      { current_turn_title: "Working", current_turn_description: "Checking host core" },
      { storage },
    );
    const needOut = await executeNeed({ min_remaining_tokens: 1000 }, { storage });

    expect({ metaOut, needOut, proposed }).toEqual({
      metaOut: { ok: true, value: { current_turn_title: "Working", current_turn_description: "Checking host core" } },
      needOut: { ok: true, value: { ok: true } },
      proposed: [
        { type: "metadata-updated", title: "Working", description: "Checking host core" },
        { type: "context-need", need: { min_remaining_tokens: 1000 } },
      ],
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
