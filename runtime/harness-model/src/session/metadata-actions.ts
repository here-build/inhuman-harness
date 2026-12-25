import { z } from "zod";

import { argsJsonValue } from "../schemas/json-record.js";
import { declaredRoundFactSchema, ProgrammaticJob, type DeclaredRoundFact } from "./jobs/ProgrammaticJob.js";
import { ToolCallJob } from "./jobs/ToolCallJob.js";

export const SESSION_METADATA_PLUGIN_ID = "metadata";

export const sessionMetadataActionSchema = declaredRoundFactSchema;

export type SessionMetadataAction = DeclaredRoundFact;

const envelopeSchema = z.object({ action: sessionMetadataActionSchema });

/** Only successful executions contribute session metadata to the surviving trajectory. */
export function sessionMetadataActionOf(job: ToolCallJob): SessionMetadataAction | null {
  if (job.outcomeSnap?.ok !== true) return null;
  const parsed = envelopeSchema.safeParse(argsJsonValue(job.pluginMeta[SESSION_METADATA_PLUGIN_ID]));
  return parsed.success ? parsed.data.action : null;
}

/** Program calls contribute their executed inner tools at their position on the tape. */
export function metadataJobsIn(node: unknown): ToolCallJob[] {
  if (node instanceof ToolCallJob) return [node];
  if (node instanceof ProgrammaticJob) return node.children.flatMap(metadataJobsIn);
  return [];
}
