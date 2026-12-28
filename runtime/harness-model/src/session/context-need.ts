import type { ContextNeed } from "@inhuman.tools/tool-call-normalize/activity";

import { CompactJob } from "./jobs/CompactJob.js";
import { roundFactsFromChunks } from "./round-facts.js";

export { CONTEXT_NEED_TOOL_NAME, type ContextNeed, type ContextNeedPreserve } from "@inhuman.tools/tool-call-normalize/activity";

/**
 * Last valid context request after this tape's last compact cutoff.
 * A failed or unfinished CompactJob does not hide the request.
 * A cutoff with no later request is empty — caller must not inherit.
 * Projects from `CompletionExpectation.responseCalls`, `ProgrammaticJob.declaredFacts`,
 * and legacy `ContextNeedToolJob` / `pluginMeta` snapshots.
 */
export function contextNeedFromChunks(chunks: readonly unknown[], tailNeed: ContextNeed | null): ContextNeed | null {
  const hasCutoff = chunks.some((chunk) => chunk instanceof CompactJob && chunk.cutoff);
  const need = roundFactsFromChunks(chunks, { stopAtCutoff: true }).contextNeed;
  if (need != null) return need;
  return hasCutoff ? null : tailNeed;
}
