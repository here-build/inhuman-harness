/**
 * R2: the resolved horizon of one tool job, stamped at admit. The kind comes
 * from catalog facts read once, so later catalog churn cannot reclassify
 * history; the projection reads the stamp and nothing else.
 */
import {
  AgentCallbackJob,
  AgentCallJob,
  AgentMessageJob,
  AgentNotifyJob,
  BotCallJob,
  FileMutateToolJob,
  isDeclarativeRoundTool,
  MCPToolJob,
  ProgrammaticJob,
  ToolCallJob,
  WebExtractToolJob,
  WebSearchToolJob,
} from "@inhuman.tools/harness-model/session";
import { z } from "zod";

import { ruleFor, type ResolvedPolicy } from "./resolve.js";
import { horizonSchema, leaveSchema, type ConcreteRule, type RetentionKind, type RuleInput } from "./schema.js";

const SEARCH_TOOLS: ReadonlySet<string> = new Set(["grep", "fff_search"]);
const READ_TOOLS: ReadonlySet<string> = new Set(["read_file", "list_dir", "glob"]);
export const WRITE_ARG_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file"]);

export type RetainedJob = ToolCallJob | ProgrammaticJob;

const stampSchema = z.object({
  kind: z.string(),
  keep: z.array(horizonSchema),
  leave: leaveSchema,
  minChars: z.number().int().min(0),
  onError: z.object({ keep: z.array(horizonSchema), leave: leaveSchema }).nullable(),
  args: z
    .object({
      keep: z.array(horizonSchema),
      leave: leaveSchema,
      minChars: z.number().int().min(0),
    })
    .optional(),
});

export type JobStamp = {
  readonly kind: string;
  readonly rule: ConcreteRule;
  /** The rule for the call's own arguments (`write_file` / `edit_file` content). */
  readonly args?: Pick<ConcreteRule, "keep" | "leave" | "minChars">;
};

export function stampJobRetention(
  job: RetainedJob,
  policy: ResolvedPolicy,
  opts: { readonly entryClass?: string; readonly hint?: RuleInput } = {},
): void {
  const kind: RetentionKind =
    job instanceof ProgrammaticJob
      ? "tool.program"
      : job instanceof MCPToolJob
        ? "tool.mcp"
        : job instanceof WebSearchToolJob
          ? "tool.web.search"
          : job instanceof WebExtractToolJob
            ? "tool.web.fetch"
            : job instanceof FileMutateToolJob
              ? "tool.write"
              : job instanceof AgentCallJob || job instanceof BotCallJob || job instanceof AgentMessageJob
                ? "tool.agent"
                : job instanceof AgentCallbackJob ||
                    job instanceof AgentNotifyJob ||
                    isDeclarativeRoundTool(job.name) ||
                    job.isSideChannel
                  ? "tool.comm"
                  : job.name === "shell"
                    ? "tool.shell"
                    : SEARCH_TOOLS.has(job.name)
                      ? "tool.search"
                      : READ_TOOLS.has(job.name) || opts.entryClass === "read"
                        ? "tool.read"
                        : "tool.other";
  const names =
    job instanceof ProgrammaticJob
      ? [job.toolName]
      : job instanceof MCPToolJob
        ? [`mcp:${job.connectionKey}/${job.serverToolName}`, job.name]
        : [job.name];
  const rule = ruleFor(policy, { kind, names, ...(opts.hint === undefined ? {} : { hint: opts.hint }) });
  const argsRule =
    (job instanceof ToolCallJob && WRITE_ARG_TOOLS.has(job.name)) || job instanceof ProgrammaticJob
      ? ruleFor(policy, { kind: "tool.args.write", names: [] })
      : undefined;
  job.retentionJson = JSON.stringify({
    kind,
    keep: rule.keep,
    leave: rule.leave,
    minChars: rule.minChars,
    onError: rule.onError,
    ...(argsRule === undefined
      ? {}
      : { args: { keep: argsRule.keep, leave: argsRule.leave, minChars: argsRule.minChars } }),
  });
}

const stamps = new Map<string, JobStamp | null>();

export function parseJobStamp(json: string): JobStamp | null {
  if (json === "") return null;
  const hit = stamps.get(json);
  if (hit !== undefined) return hit;
  let out: JobStamp | null = null;
  try {
    const parsed = stampSchema.safeParse(JSON.parse(json));
    if (parsed.success) {
      const { kind, args, ...rule } = parsed.data;
      out = { kind, rule, ...(args === undefined ? {} : { args }) };
    }
  } catch {
    out = null;
  }
  if (stamps.size > 512) stamps.clear();
  stamps.set(json, out);
  return out;
}
