/**
 * Pure projection of declarative round facts (`update_metadata`, `context_need`)
 * from `CompletionExpectation.responseCalls` and `ProgrammaticJob.declaredFacts`,
 * with a concise read-only fallback for legacy persisted job snapshots.
 */
import {
  CONTEXT_NEED_TOOL_NAME,
  UPDATE_METADATA_TOOL_NAME,
  type ContextNeed,
} from "@inhuman.tools/tool-call-normalize/activity";
import {
  projectRoundFacts,
  type ContextNeed as CoreContextNeed,
  type DeclaredFact as CoreDeclaredFact,
} from "@inhuman.tools/harness-core";

import type { CompletionExpectation } from "./expectations/CompletionExpectation.js";
import { CompactJob } from "./jobs/CompactJob.js";
import { tapeCompletion } from "./jobs/CompletionJob.js";
import { ContextNeedToolJob } from "./jobs/ContextNeedToolJob.js";
import { ProgrammaticJob, type DeclaredRoundFact } from "./jobs/ProgrammaticJob.js";
import { ToolCallJob } from "./jobs/ToolCallJob.js";
import { SESSION_METADATA_PLUGIN_ID, sessionMetadataActionOf } from "./metadata-actions.js";
import { jobContinuationOf } from "./tool-continuation.js";

export type { DeclaredRoundFact };

export type TurnMetadata = {
  readonly title: string;
  readonly description: string;
};

export type RoundFacts = {
  readonly metadata: TurnMetadata | null;
  readonly contextNeed: ContextNeed | null;
};

export function isDeclarativeRoundTool(name: string): boolean {
  return name === UPDATE_METADATA_TOOL_NAME || name === CONTEXT_NEED_TOOL_NAME;
}

function toArgsJson(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw === undefined) return "";
  return JSON.stringify(raw);
}

function toCoreContextNeed(need: ContextNeed): CoreContextNeed {
  return {
    ...(need.min_remaining_tokens === undefined ? {} : { min_remaining_tokens: need.min_remaining_tokens }),
    ...(need.preserve === undefined
      ? {}
      : {
          preserve: {
            ...(need.preserve.user_turns === undefined ? {} : { user_turns: need.preserve.user_turns }),
            ...(need.preserve.rounds === undefined ? {} : { rounds: need.preserve.rounds }),
          },
        }),
    ...(need.focus === undefined ? {} : { focus: need.focus }),
    ...(need.current_phase_settled === undefined ? {} : { current_phase_settled: need.current_phase_settled }),
  };
}

function fromCoreContextNeed(need: CoreContextNeed | null): ContextNeed | null {
  if (need === null) return null;
  return {
    ...(need.min_remaining_tokens === undefined ? {} : { min_remaining_tokens: need.min_remaining_tokens }),
    ...(need.preserve === undefined
      ? {}
      : {
          preserve: {
            ...(need.preserve.user_turns === undefined ? {} : { user_turns: need.preserve.user_turns }),
            ...(need.preserve.rounds === undefined ? {} : { rounds: need.preserve.rounds }),
          },
        }),
    ...(need.focus === undefined ? {} : { focus: need.focus }),
    ...(need.current_phase_settled === true ? { current_phase_settled: true as const } : {}),
  };
}

export function parseUpdateMetadataArgs(raw: unknown): TurnMetadata | null {
  return projectRoundFacts({
    responseCalls: [{ name: UPDATE_METADATA_TOOL_NAME, argsJson: toArgsJson(raw) }],
  }).metadata;
}

export function parseContextNeedArgs(raw: unknown): ContextNeed | null {
  return fromCoreContextNeed(
    projectRoundFacts({
      responseCalls: [{ name: CONTEXT_NEED_TOOL_NAME, argsJson: toArgsJson(raw) }],
    }).contextNeed,
  );
}

function mergeOlder(found: { metadata: TurnMetadata | null; contextNeed: ContextNeed | null }, older: RoundFacts): void {
  if (found.metadata === null && older.metadata !== null) found.metadata = older.metadata;
  if (found.contextNeed === null && older.contextNeed !== null) found.contextNeed = older.contextNeed;
}

/** Read-only fallback for legacy `model-0.1` / `kley` snapshots that materialized metadata tools as jobs. */
function legacyJobFacts(job: ToolCallJob): RoundFacts {
  const action = sessionMetadataActionOf(job);
  if (action?.type === "metadata-updated") {
    return { metadata: { title: action.title, description: action.description }, contextNeed: null };
  }
  if (action?.type === "context-need") {
    return { metadata: null, contextNeed: action.need };
  }
  if (job.pluginMeta[SESSION_METADATA_PLUGIN_ID] != null) return { metadata: null, contextNeed: null };
  if (job instanceof ContextNeedToolJob && job.need != null) {
    return { metadata: null, contextNeed: job.need };
  }
  if (
    job.continuationJson === "" &&
    jobContinuationOf(job).kind !== "observation" &&
    job.outcomeSnap?.ok === true &&
    job.name === UPDATE_METADATA_TOOL_NAME &&
    job.outcomeSnap.value != null
  ) {
    return { metadata: parseUpdateMetadataArgs(job.outcomeSnap.value), contextNeed: null };
  }
  return { metadata: null, contextNeed: null };
}

export function roundFactsOfCompletion(completion: CompletionExpectation): RoundFacts {
  const projected = projectRoundFacts({
    completionFailed: completion.outcome === "failed",
    finishReason: completion.finishReason,
    responseCalls: completion.responseCalls.map((call) => ({
      name: call.name,
      argsJson: call.argsJson ?? "",
      dropReason: call.dropReason,
    })),
  });
  return { metadata: projected.metadata, contextNeed: fromCoreContextNeed(projected.contextNeed) };
}

export function roundFactsOfProgram(program: ProgrammaticJob): RoundFacts {
  const projected = projectRoundFacts({
    declaredFacts: program.declaredFacts.map(
      (fact): CoreDeclaredFact =>
        fact.type === "metadata-updated"
          ? { type: "metadata-updated", title: fact.title, description: fact.description }
          : { type: "context-need", need: toCoreContextNeed(fact.need) },
    ),
  });
  const found: { metadata: TurnMetadata | null; contextNeed: ContextNeed | null } = {
    metadata: projected.metadata,
    contextNeed: fromCoreContextNeed(projected.contextNeed),
  };
  if (found.metadata !== null && found.contextNeed !== null) return found;
  for (let i = program.children.length - 1; i >= 0; i -= 1) {
    const child = program.children[i];
    if (child instanceof ProgrammaticJob) mergeOlder(found, roundFactsOfProgram(child));
    else if (child instanceof ToolCallJob) mergeOlder(found, legacyJobFacts(child));
    if (found.metadata !== null && found.contextNeed !== null) break;
  }
  return found;
}

/**
 * Latest valid declarative facts across a tape slice (last valid wins; invalid args are skipped).
 * When `stopAtCutoff` is true, `contextNeed` stops at the last committed `CompactJob.cutoff`.
 */
export function roundFactsFromChunks(
  chunks: readonly unknown[],
  opts?: { readonly stopAtCutoff?: boolean },
): RoundFacts {
  const found: { metadata: TurnMetadata | null; contextNeed: ContextNeed | null } = {
    metadata: null,
    contextNeed: null,
  };
  const stopAtCutoff = opts?.stopAtCutoff === true;
  let crossedCutoff = false;
  for (let i = chunks.length - 1; i >= 0; i -= 1) {
    const chunk = chunks[i];
    if (stopAtCutoff && chunk instanceof CompactJob && chunk.cutoff) {
      crossedCutoff = true;
      if (found.metadata !== null) break;
      continue;
    }
    const completion = tapeCompletion(chunk);
    if (completion != null) {
      const next = roundFactsOfCompletion(completion);
      if (found.metadata === null && next.metadata !== null) found.metadata = next.metadata;
      if (!crossedCutoff && found.contextNeed === null && next.contextNeed !== null) {
        found.contextNeed = next.contextNeed;
      }
    } else if (chunk instanceof ProgrammaticJob) {
      const next = roundFactsOfProgram(chunk);
      if (found.metadata === null && next.metadata !== null) found.metadata = next.metadata;
      if (!crossedCutoff && found.contextNeed === null && next.contextNeed !== null) {
        found.contextNeed = next.contextNeed;
      }
    } else if (chunk instanceof ToolCallJob) {
      const next = legacyJobFacts(chunk);
      if (found.metadata === null && next.metadata !== null) found.metadata = next.metadata;
      if (!crossedCutoff && found.contextNeed === null && next.contextNeed !== null) {
        found.contextNeed = next.contextNeed;
      }
    }
    if (found.metadata !== null && (found.contextNeed !== null || crossedCutoff)) break;
  }
  return found;
}
