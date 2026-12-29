/**
 * Unified recursive `decide` floor pipeline (Steps 1–5):
 *
 * 1. If the call is in `hard-block` -> block immediately.
 * 2. If the call is in `allow` (and no decomposer/processor applies) -> allow immediately.
 * 3. If the call is in `soft-block` -> remember `softBlock = true` and continue.
 * 4. If the call has decomposers (e.g. `shell` -> `%shell-chunk%`), decompose and run `decide`
 *    on every extracted sub-call in parallel:
 *      a. Any child `hard-block` -> block immediately.
 *      b. Any child `soft-block` -> remember `softBlock = true` and continue.
 * 5. If the call has 1+ matching processors, run all processors in parallel and take the
 *    strictest active verdict (`allow < ask < soft-block < hard-block`, with `abstain` neutral):
 *      a. Any `hard-block` -> block immediately.
 *      b. Any `soft-block` -> remember `softBlock = true` and continue.
 *      c. All active votes `allow` (and `!softBlock`) -> allow immediately (replaces the judge).
 *
 * Step 6 (mode resolution + 6a safety judge -> 6b 2-phase user-intent judge cascade + direct
 * human prompt fallback) executes once on the root `ToolCallJob`.
 */
import nodePath from "node:path";

import { analyzeShellCommand } from "@inhuman.tools/harness-core";
import {
  type AuthCluster,
  classifyMcpToolName,
  clusterOf,
  fileQuestion,
  JOB_STOP_TOOL_NAME,
  type RuleStamp,
  workspacePath,
} from "@inhuman.tools/harness-model";
import {
  matchesPolicyTool,
  SHELL_CHUNK_TOOL_NAME,
  strictestProcessorDecision,
  type DecomposedPolicyCall,
  type PolicyCallInput,
  type PolicyDecomposer,
  type PolicyEnrichFinding,
  type PolicyProcessor,
  type PolicyProcessorDecision,
  type ToolPolicyCluster,
  type WorkspaceEnvPort,
} from "@inhuman.tools/plugin-sdk";
import {
  APPROVE,
  cast,
  CLASSES,
  join,
  type ClassId,
  type FloorVerdict,
  type FloorVote,
  type Policy,
} from "@inhuman.tools/policy/floor";
import {
  tirithClass,
  tirithDisposition,
  tirithFailure,
  tirithMessage,
  type ShellChecker,
  type TirithReport,
} from "@inhuman.tools/policy/tirith";

import { resolvedWorkspacePath } from "./real-path.js";
import { CONTEXT_RECALL_TOOL_NAME } from "../tool-runtime/recall.js";

const MAX_DECOMPOSE_DEPTH = 4;

export { SHELL_CHUNK_TOOL_NAME };

export type ToolCallEnrichmentInput = {
  readonly sessionId: string;
  readonly kernelId?: string;
  readonly projectPath: string;
  readonly cluster: AuthCluster;
  readonly toolName: string;
  readonly mcp?: { readonly server: string; readonly account: string; readonly tool: string };
  readonly args: Readonly<Record<string, unknown>> | null;
  readonly signal: AbortSignal;
};

export type ToolCallEnrichment = {
  /** Optional floor tightening (`"ask" | "soft-deny" | "block"`). Joined via `join()` — strictly tighten-only. */
  readonly tier?: "ask" | "soft-deny" | "block";
  readonly classes?: readonly ClassId[];
  /** Trusted host description (e.g. resolved entity names for opaque IDs). Sent to judges, never permission. */
  readonly describe?: string;
  /** Trusted target names / localized stems accepted by `soft-deny` quote & proposal identity checks. */
  readonly identityTokens?: readonly string[];
};

export type DescribeToolCallHook = (
  input: ToolCallEnrichmentInput,
) => Promise<ToolCallEnrichment | null | undefined> | ToolCallEnrichment | null | undefined;

function hostClass(toolName: string): ClassId {
  return classifyMcpToolName(toolName).verdict === "stem" ? "mcp-lookup" : "mcp-action";
}

function toToolPolicyCluster(cluster: AuthCluster, toolName: string): ToolPolicyCluster | undefined {
  if (toolName === SHELL_CHUNK_TOOL_NAME) return "exec";
  switch (cluster) {
    case "bash":
      return "exec";
    case "read":
      return "read";
    case "write":
      return "write";
    case "mcp":
      return toolName === "web_search" || toolName === "web_extract" ? "network" : undefined;
  }
}

function validClassIds(raw: readonly string[] | undefined, fallback: ClassId): readonly ClassId[] {
  if (raw === undefined || raw.length === 0) return [fallback];
  const valid = raw.filter((item): item is ClassId => Object.hasOwn(CLASSES, item));
  return valid.length > 0 ? valid : [fallback];
}

export function applyToolCallEnrichment(
  verdict: FloorVerdict,
  mcpName: string,
  enrichment: ToolCallEnrichment | null | undefined,
): {
  readonly verdict: FloorVerdict;
  readonly hostDescription: string | null;
  readonly hostIdentityTokensJson: string | null;
} {
  if (enrichment == null) {
    return { verdict, hostDescription: null, hostIdentityTokensJson: null };
  }
  let nextVerdict = verdict;
  if (enrichment.tier !== undefined) {
    const disp: FloorVerdict["disposition"] = enrichment.tier === "soft-deny" ? "deny" : enrichment.tier;
    const classes =
      enrichment.classes !== undefined && enrichment.classes.length > 0 ? enrichment.classes : [hostClass(mcpName)];
    const votes = classes.map((cls) => cast(disp, cls, "host:describe-tool-call"));
    nextVerdict = join([verdict, ...votes]);
  }
  const trimmedDesc = enrichment.describe?.trim() ?? "";
  const cleanedTokens = (enrichment.identityTokens ?? []).map((token) => token.trim()).filter((token) => token !== "");
  return {
    verdict: nextVerdict,
    hostDescription: trimmedDesc === "" ? null : trimmedDesc,
    hostIdentityTokensJson: cleanedTokens.length > 0 ? JSON.stringify([...new Set(cleanedTokens)]) : null,
  };
}

/**
 * Lexical verdict joined with the verdict for where the path really leads (symlinks), stricter wins:
 * a link inside the root to a blocked file is judged as the blocked file.
 */
async function fileVerdict(
  judge: Policy["explainRead"],
  rootPath: string,
  raw: string,
  env?: WorkspaceEnvPort,
): Promise<FloorVerdict> {
  const lexical = judge(workspacePath(rootPath, raw));
  const resolved = await resolvedWorkspacePath(rootPath, raw, env).catch(() => undefined);
  return resolved === undefined ? lexical : join([lexical, judge(resolved)]);
}

/**
 * The floor's static verdict for one call: compiled policy for shell and file tools, plus host stamps
 * for the rest (`web_search` approves, `web_extract` asks as network egress, MCP and unknown tools
 * follow `rule` or ask by name).
 */
export async function floorVerdict(
  policy: Policy,
  name: string,
  args: Readonly<Record<string, unknown>> | null,
  rootPath: string,
  mcpName: string,
  rule?: RuleStamp,
  env?: WorkspaceEnvPort,
  readonly?: boolean,
): Promise<FloorVerdict> {
  if (name === CONTEXT_RECALL_TOOL_NAME || name === JOB_STOP_TOOL_NAME) return APPROVE;
  if (
    readonly === true &&
    (clusterOf(name) === "write" ||
      clusterOf(name) === "bash" ||
      name === "write_file" ||
      name === "edit_file" ||
      name === "shell" ||
      name === SHELL_CHUNK_TOOL_NAME)
  ) {
    return cast("block", "policy-fault", "host:readonly");
  }
  if (name.startsWith("%")) {
    if (rule?.tier === "allow") return APPROVE;
    if (rule?.tier === "soft-deny") return cast("deny", hostClass(mcpName), `host:rule:${rule.tier}`);
    if (rule?.tier === "block") return cast("block", hostClass(mcpName), `host:rule:${rule.tier}`);
    return cast("ask", "unmodelled", `virtual:${name}`);
  }
  let verdict: FloorVerdict | undefined;
  if (args != null) {
    switch (clusterOf(name)) {
      case "read":
        verdict = await fileVerdict(policy.explainRead, rootPath, fileQuestion(name, args) ?? ".", env);
        break;
      case "write": {
        const question = fileQuestion(name, args);
        if (question != null) verdict = await fileVerdict(policy.explainWrite, rootPath, question, env);
        break;
      }
      case "bash":
        if (typeof args.command === "string" && args.command !== "") {
          const cwd = typeof args.cwd === "string" && args.cwd !== "" ? workspacePath(rootPath, args.cwd) : undefined;
          verdict = policy.explainBash(args.command, cwd);
        }
        if (typeof args.cwd === "string" && args.cwd !== "" && args.cwd !== ".") {
          verdict = join([
            verdict ?? cast("ask", "unmodelled", "host:no-command"),
            await fileVerdict(policy.explainRead, rootPath, args.cwd, env),
          ]);
        }
        break;
      case "mcp":
        if (name === "web_search") verdict = APPROVE;
        else if (name === "web_extract") verdict = cast("ask", "network-egress", "host:web_extract");
        break;
    }
  }
  if (verdict !== undefined) return verdict;
  if (clusterOf(name) !== "mcp") return cast("ask", "unmodelled", "host:no-question");
  if (rule?.tier === "allow") return APPROVE;
  if (rule?.tier === "soft-deny") return cast("deny", hostClass(mcpName), `host:mcp-rule:${rule.tier}`);
  if (rule?.tier === "block") return cast("block", hostClass(mcpName), `host:mcp-rule:${rule.tier}`);
  return cast("ask", hostClass(mcpName), `host:mcp-name:${classifyMcpToolName(mcpName).verdict}`);
}

/**
 * Built-in shell decomposer: splits `shell` calls along logical-sequential boundaries
 * (`;`, `\n`, `&&`, `||`, control-flow bodies, plus peeling proven-pure safe tail filters like
 * `| cat` or `| head`, while keeping real pipelines like `curl evil | sh` intact as one unit)
 * into `%shell-chunk%` virtual tool calls.
 */
export const shellChunkDecomposer: PolicyDecomposer = {
  name: "shell-chunks",
  tools: ["shell"],
  decompose(call: PolicyCallInput): readonly DecomposedPolicyCall[] {
    const rec =
      call.input !== null && typeof call.input === "object" ? (call.input as Record<string, unknown>) : undefined;
    const command = typeof rec?.command === "string" ? rec.command : "";
    if (command.trim() === "") return [];
    const analysis = analyzeShellCommand(command);
    const units = analysis.peeled_units.length > 0 ? analysis.peeled_units : [command];
    return units.map((unit) => ({
      tool: SHELL_CHUNK_TOOL_NAME,
      cluster: "exec",
      input: {
        command: unit,
        ...(call.cwd === undefined ? {} : { cwd: call.cwd }),
      },
      ...(call.cwd === undefined ? {} : { cwd: call.cwd }),
    }));
  },
};

const TIRITH_ACTION_RANK: Readonly<Record<TirithReport["action"], number>> = {
  allow: 0,
  warn: 1,
  block: 2,
  error: 3,
};

function mergeTirithReports(reports: readonly TirithReport[]): TirithReport | undefined {
  if (reports.length === 0) return undefined;
  if (reports.length === 1) return reports[0];
  let strictestAction: TirithReport["action"] = "allow";
  const findings: Array<TirithReport["findings"][number]> = [];
  const errors: string[] = [];
  for (const report of reports) {
    if (TIRITH_ACTION_RANK[report.action] > TIRITH_ACTION_RANK[strictestAction]) {
      strictestAction = report.action;
    }
    findings.push(...report.findings);
    if (report.error !== undefined && report.error !== "") errors.push(report.error);
  }
  return {
    action: strictestAction,
    findings,
    ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
  };
}

export type DecideFloorContext = {
  readonly policy: Policy;
  readonly sessionId: string;
  readonly projectId?: string;
  readonly kernelId?: string;
  readonly rootPath: string;
  readonly env?: WorkspaceEnvPort;
  readonly readonly?: boolean;
  readonly signal: AbortSignal;
  readonly checkShell: ShellChecker;
  readonly describeToolCall?: DescribeToolCallHook;
  readonly decomposers?: readonly PolicyDecomposer[];
  readonly processors?: readonly PolicyProcessor[];
  readonly onPluginProcessorError?: (name: string, error: unknown) => void;
};

export type DecideCallInput = {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>> | null;
  readonly mcpName: string;
  readonly mcp?: { readonly server: string; readonly account: string; readonly tool: string };
  readonly rule?: RuleStamp;
  readonly cwd?: string;
  readonly mcpPersistDenies?: boolean;
  readonly mcpPersistAllows?: boolean;
};

export type DecideFloorOutcome = {
  readonly verdict: FloorVerdict;
  readonly message: string | null;
  readonly evidenceJson: string | null;
  readonly hostDescription: string | null;
  readonly hostIdentityTokensJson: string | null;
};

type InternalNodeResult = {
  readonly decision: "allow" | "undecided" | "soft-block" | "hard-block";
  readonly activeAsk: boolean;
  readonly processorAuthorized: boolean;
  readonly verdict: FloorVerdict;
  readonly tirithReports: readonly TirithReport[];
  readonly pluginFindings: readonly PolicyEnrichFinding[];
  readonly pluginReasons: readonly string[];
  readonly descriptions: readonly string[];
  readonly identityTokens: readonly string[];
};

function matchingDecomposers(all: readonly PolicyDecomposer[], toolName: string): readonly PolicyDecomposer[] {
  return all.filter((d) => d.tools.some((pattern) => matchesPolicyTool(pattern, toolName)));
}

function matchingProcessors(all: readonly PolicyProcessor[], toolName: string): readonly PolicyProcessor[] {
  return all.filter((p) => p.tools.some((pattern) => matchesPolicyTool(pattern, toolName)));
}

function resolveCallCwd(
  rootPath: string,
  args: Readonly<Record<string, unknown>> | null,
  explicitCwd?: string,
): string {
  if (explicitCwd !== undefined && explicitCwd !== "") return nodePath.resolve(rootPath, explicitCwd);
  const argCwd = typeof args?.cwd === "string" && args.cwd !== "" ? args.cwd : ".";
  return nodePath.resolve(rootPath, argCwd);
}

async function decideNode(
  call: DecideCallInput,
  ctx: DecideFloorContext,
  allDecomposers: readonly PolicyDecomposer[],
  allProcessors: readonly PolicyProcessor[],
  depth: number,
): Promise<InternalNodeResult> {
  const isVirtual = call.tool.startsWith("%");
  const authCluster = clusterOf(call.tool);
  const resolvedCwd = resolveCallCwd(ctx.rootPath, call.args, call.cwd);

  // --- Steps 1–3: Static Rules ---
  let verdict = await floorVerdict(
    ctx.policy,
    call.tool,
    call.args,
    ctx.rootPath,
    call.mcpName,
    call.rule,
    ctx.env,
    ctx.readonly,
  );

  if (depth === 0 && call.mcpPersistDenies === true) {
    verdict = join([
      verdict,
      cast("deny", authCluster === "mcp" ? hostClass(call.mcpName) : "mcp-action", "host:tool-blocklist"),
    ]);
  }

  // Step 1: Hard block -> block immediately (before decomposers or processors).
  if (verdict.disposition === "block") {
    return {
      decision: "hard-block",
      activeAsk: false,
      processorAuthorized: false,
      verdict,
      tirithReports: [],
      pluginFindings: [],
      pluginReasons: [],
      descriptions: [],
      identityTokens: [],
    };
  }

  const decomposers = depth < MAX_DECOMPOSE_DEPTH ? matchingDecomposers(allDecomposers, call.tool) : [];
  const pluginProcs = matchingProcessors(allProcessors, call.tool);
  const hasHostDescribe = !isVirtual && depth === 0 && ctx.describeToolCall !== undefined;
  const hasBuiltInShellChunkProc = call.tool === SHELL_CHUNK_TOOL_NAME;
  const hasAnyExtension =
    decomposers.length > 0 || pluginProcs.length > 0 || hasHostDescribe || hasBuiltInShellChunkProc;

  const staticAllowed = !isVirtual && verdict.disposition === "policyApprove";
  // Step 2: Allow -> allow immediately when no decomposer/processor needs to inspect the call.
  if (staticAllowed && !hasAnyExtension) {
    return {
      decision: "allow",
      activeAsk: false,
      processorAuthorized: false,
      verdict,
      tirithReports: [],
      pluginFindings: [],
      pluginReasons: [],
      descriptions: [],
      identityTokens: [],
    };
  }

  // Step 3: Soft block -> remember softBlock flag and continue.
  let softBlock = verdict.disposition === "deny";
  let activeAsk = false;
  const extraVotes: FloorVote[] = [];
  const tirithReports: TirithReport[] = [];
  const pluginFindings: PolicyEnrichFinding[] = [];
  const pluginReasons: string[] = [];
  const descriptions: string[] = [];
  const identityTokens: string[] = [];

  const callInput: PolicyCallInput = {
    tool: call.tool,
    cluster: toToolPolicyCluster(authCluster, call.tool),
    input: call.args,
    cwd: resolvedCwd,
    sessionId: ctx.sessionId,
    ...(ctx.projectId === undefined ? {} : { projectId: ctx.projectId }),
    ...(ctx.kernelId === undefined ? {} : { kernelId: ctx.kernelId }),
    ...(call.mcp === undefined ? {} : { mcp: call.mcp }),
    signal: ctx.signal,
  };

  // --- Step 4: Decomposers -> parallel recursive decide on extracted sub-calls ---
  let decomposedChildrenAllAllowed = false;
  let decomposedChildrenProcessorAuthorized = false;
  if (decomposers.length > 0) {
    const subCallLists = await Promise.all(
      decomposers.map(async (decomposer) => {
        const out = await decomposer.decompose(callInput);
        return out ?? [];
      }),
    );
    const subCalls = subCallLists.flat();
    if (subCalls.length > 0) {
      const childResults = await Promise.all(
        subCalls.map((sub) => {
          const subArgs =
            sub.input !== null && typeof sub.input === "object"
              ? (sub.input as Readonly<Record<string, unknown>>)
              : null;
          return decideNode(
            {
              tool: sub.tool,
              args: subArgs,
              mcpName: sub.tool,
              cwd: sub.cwd ?? resolvedCwd,
            },
            ctx,
            allDecomposers,
            allProcessors,
            depth + 1,
          );
        }),
      );

      for (const child of childResults) {
        tirithReports.push(...child.tirithReports);
        pluginFindings.push(...child.pluginFindings);
        pluginReasons.push(...child.pluginReasons);
        descriptions.push(...child.descriptions);
        identityTokens.push(...child.identityTokens);
        for (const vote of child.verdict.votes) {
          if (!vote.ruleId.startsWith("virtual:")) extraVotes.push(vote);
        }
        if (child.activeAsk) activeAsk = true;
      }

      // Step 4a: If any child returned hard-block -> block immediately.
      if (childResults.some((child) => child.decision === "hard-block")) {
        const blockedVerdict = join([
          verdict,
          ...extraVotes.map((v) => ({ disposition: v.disposition, votes: [v] }) as FloorVerdict),
        ]);
        return {
          decision: "hard-block",
          activeAsk,
          processorAuthorized: false,
          verdict:
            blockedVerdict.disposition === "block"
              ? blockedVerdict
              : join([blockedVerdict, cast("block", "policy-fault", "decomposer:hard-block")]),
          tirithReports,
          pluginFindings,
          pluginReasons,
          descriptions,
          identityTokens,
        };
      }

      // Step 4b: If any child returned soft-block -> remember softBlock and continue.
      if (childResults.some((child) => child.decision === "soft-block")) {
        softBlock = true;
      }

      decomposedChildrenAllAllowed = childResults.every((child) => child.decision === "allow");
      decomposedChildrenProcessorAuthorized = childResults.every((child) => child.processorAuthorized);
    }
  }

  // --- Step 5: Special Processors -> run all matching processors in parallel ---
  type ProcTaskOutcome = {
    readonly decision: PolicyProcessorDecision | undefined;
    readonly votes: readonly FloorVote[];
    readonly tirithReport?: TirithReport;
    readonly findings?: readonly PolicyEnrichFinding[];
    readonly reason?: string;
    readonly describe?: string;
    readonly identityTokens?: readonly string[];
  };

  const processorTasks: Array<Promise<ProcTaskOutcome>> = [];

  if (hasBuiltInShellChunkProc) {
    const command = typeof call.args?.command === "string" ? call.args.command : "";
    if (command !== "") {
      processorTasks.push(
        (async (): Promise<ProcTaskOutcome> => {
          let report: TirithReport;
          try {
            report = await ctx.checkShell(command, { cwd: resolvedCwd, signal: ctx.signal });
          } catch (error) {
            report = tirithFailure(error);
          }
          const disp = tirithDisposition(report);
          const cls = tirithClass(report);
          const rules = report.findings.map((finding) => finding.rule_id).join("+");
          const ruleTag = `tirith:${report.action === "error" ? "error" : rules}`;
          const voteVerdict = cast(disp, cls, ruleTag);
          const decision: PolicyProcessorDecision =
            disp === "block" ? "hard-block" : disp === "deny" ? "soft-block" : disp === "ask" ? "ask" : "abstain";
          return {
            decision,
            votes: disp === "policyApprove" ? [] : voteVerdict.votes,
            tirithReport: report,
          };
        })(),
      );
    }
  }

  if (hasHostDescribe && ctx.describeToolCall !== undefined) {
    const describeFn = ctx.describeToolCall;
    processorTasks.push(
      (async (): Promise<ProcTaskOutcome> => {
        // Host `describeToolCall` throws propagate to caller, which fails closed to hard-block (`host:check-threw`).
        const enrichment = await describeFn({
          sessionId: ctx.sessionId,
          ...(ctx.kernelId === undefined ? {} : { kernelId: ctx.kernelId }),
          projectPath: ctx.rootPath,
          cluster: authCluster,
          toolName: call.tool,
          ...(call.mcp === undefined ? {} : { mcp: call.mcp }),
          args: call.args,
          signal: ctx.signal,
        });
        if (enrichment == null) return { decision: "abstain", votes: [] };
        const applied = applyToolCallEnrichment(APPROVE, call.mcpName, enrichment);
        const decision: PolicyProcessorDecision =
          enrichment.tier === "block"
            ? "hard-block"
            : enrichment.tier === "soft-deny"
              ? "soft-block"
              : enrichment.tier === "ask"
                ? "ask"
                : "abstain";
        return {
          decision,
          votes: applied.verdict.disposition === "policyApprove" ? [] : applied.verdict.votes,
          ...(applied.hostDescription === null ? {} : { describe: applied.hostDescription }),
          ...(enrichment.identityTokens === undefined ? {} : { identityTokens: enrichment.identityTokens }),
        };
      })(),
    );
  }

  for (const proc of pluginProcs) {
    const procLabel = proc.name ?? "plugin-processor";
    processorTasks.push(
      (async (): Promise<ProcTaskOutcome> => {
        try {
          const res = await proc.process(callInput);
          if (res == null) return { decision: "abstain", votes: [] };
          const decision = res.decision ?? "abstain";
          const fallbackClass: ClassId =
            call.tool === SHELL_CHUNK_TOOL_NAME || authCluster === "bash" ? "attack-shape" : hostClass(call.mcpName);
          const classes = validClassIds(res.classes, fallbackClass);
          const disp: FloorVerdict["disposition"] | null =
            decision === "hard-block"
              ? "block"
              : decision === "soft-block"
                ? "deny"
                : decision === "ask"
                  ? "ask"
                  : null;
          const ruleSuffix =
            res.findings !== undefined && res.findings.length > 0
              ? res.findings.map((f) => f.ruleId).join("+")
              : procLabel;
          const votes = disp === null ? [] : classes.flatMap((cls) => cast(disp, cls, `processor:${ruleSuffix}`).votes);
          return {
            decision,
            votes,
            ...(res.findings === undefined || res.findings.length === 0 ? {} : { findings: res.findings }),
            ...(res.reason === undefined || res.reason.trim() === "" ? {} : { reason: res.reason.trim() }),
            ...(res.describe === undefined || res.describe.trim() === "" ? {} : { describe: res.describe.trim() }),
            ...(res.identityTokens === undefined || res.identityTokens.length === 0
              ? {}
              : { identityTokens: res.identityTokens }),
          };
        } catch (error) {
          ctx.onPluginProcessorError?.(procLabel, error);
          const detail = error instanceof Error ? error.message : String(error);
          return {
            decision: "ask",
            votes: cast("ask", "policy-fault", `processor:${procLabel}:error`).votes,
            reason: `${procLabel}: policy processor error (${detail})`,
          };
        }
      })(),
    );
  }

  let processorAuthorized = false;
  if (processorTasks.length > 0) {
    const outcomes = await Promise.all(processorTasks);
    const decisions: Array<PolicyProcessorDecision | undefined> = [];
    for (const outcome of outcomes) {
      decisions.push(outcome.decision);
      extraVotes.push(...outcome.votes);
      if (outcome.tirithReport !== undefined) tirithReports.push(outcome.tirithReport);
      if (outcome.findings !== undefined) pluginFindings.push(...outcome.findings);
      if (outcome.reason !== undefined) pluginReasons.push(outcome.reason);
      if (outcome.describe !== undefined) descriptions.push(outcome.describe);
      if (outcome.identityTokens !== undefined) identityTokens.push(...outcome.identityTokens);
    }

    const strictest = strictestProcessorDecision(decisions);
    // Step 5a: Any hard-block -> block immediately.
    if (strictest === "hard-block") {
      const mergedVerdict = join([
        verdict,
        ...extraVotes.map((v) => ({ disposition: v.disposition, votes: [v] }) as FloorVerdict),
      ]);
      return {
        decision: "hard-block",
        activeAsk: true,
        processorAuthorized: false,
        verdict:
          mergedVerdict.disposition === "block"
            ? mergedVerdict
            : join([mergedVerdict, cast("block", "policy-fault", "processor:hard-block")]),
        tirithReports,
        pluginFindings,
        pluginReasons,
        descriptions,
        identityTokens,
      };
    }

    // Step 5a': Any soft-block -> remember softBlock and continue.
    if (strictest === "soft-block") {
      softBlock = true;
    } else if (strictest === "ask") {
      activeAsk = true;
    } else if (strictest === "allow" && !softBlock) {
      // Step 5b: 1+ active processor voted allow and none objected -> allow immediately!
      processorAuthorized = true;
    }
  }

  const combinedVerdict =
    extraVotes.length === 0
      ? verdict
      : join([verdict, ...extraVotes.map((v) => ({ disposition: v.disposition, votes: [v] }) as FloorVerdict)]);

  if (softBlock || combinedVerdict.disposition === "deny") {
    const softVerdict =
      combinedVerdict.disposition === "deny"
        ? combinedVerdict
        : join([combinedVerdict, cast("deny", hostClass(call.mcpName), "processor:soft-block")]);
    return {
      decision: "soft-block",
      activeAsk,
      processorAuthorized: false,
      verdict: softVerdict,
      tirithReports,
      pluginFindings,
      pluginReasons,
      descriptions,
      identityTokens,
    };
  }

  const hasBlindSpotLift = verdict.votes.some((v) => v.lift !== undefined);
  const authorizedByProcessors =
    processorAuthorized || (decomposedChildrenProcessorAuthorized && !activeAsk && !hasBlindSpotLift);
  const staticChildrenAllow =
    decomposers.length === 0 || decomposedChildrenAllAllowed || combinedVerdict.disposition === "policyApprove";
  const authorizedByStatic =
    ((staticAllowed && staticChildrenAllow) || decomposedChildrenAllAllowed) && !activeAsk && !hasBlindSpotLift;

  if (authorizedByProcessors || (staticAllowed && !activeAsk && staticChildrenAllow)) {
    return {
      decision: "allow",
      activeAsk: false,
      processorAuthorized: authorizedByProcessors,
      verdict: withSeen(APPROVE, verdict),
      tirithReports,
      pluginFindings,
      pluginReasons,
      descriptions,
      identityTokens,
    };
  }

  if (depth === 0 && !activeAsk && call.mcpPersistAllows === true && combinedVerdict.disposition === "ask") {
    return {
      decision: "allow",
      activeAsk: false,
      processorAuthorized: false,
      verdict: withSeen(APPROVE, verdict),
      tirithReports,
      pluginFindings,
      pluginReasons,
      descriptions,
      identityTokens,
    };
  }

  if (authorizedByStatic) {
    return {
      decision: "allow",
      activeAsk: false,
      processorAuthorized: false,
      verdict: withSeen(APPROVE, verdict),
      tirithReports,
      pluginFindings,
      pluginReasons,
      descriptions,
      identityTokens,
    };
  }

  return {
    decision: "undecided",
    activeAsk,
    processorAuthorized: false,
    verdict:
      combinedVerdict.disposition === "policyApprove" ? cast("ask", "unmodelled", "processor:ask") : combinedVerdict,
    tirithReports,
    pluginFindings,
    pluginReasons,
    descriptions,
    identityTokens,
  };
}

/**
 * Execute Steps 1–5 of `decide` for a tool call, including recursive decomposer fan-out
 * (such as `shell` -> `%shell-chunk%`) and parallel processor evaluation.
 */
function withSeen(target: FloorVerdict, source: FloorVerdict): FloorVerdict {
  return source.seen !== undefined && source.seen.length > 0 ? { ...target, seen: source.seen } : target;
}

export async function decideFloor(call: DecideCallInput, ctx: DecideFloorContext): Promise<DecideFloorOutcome> {
  const allDecomposers: readonly PolicyDecomposer[] = [shellChunkDecomposer, ...(ctx.decomposers ?? [])];
  const allProcessors: readonly PolicyProcessor[] = ctx.processors ?? [];

  const result = await decideNode(call, ctx, allDecomposers, allProcessors, 0);

  const mergedTirith = mergeTirithReports(result.tirithReports);
  const messageParts: string[] = [];
  if (mergedTirith !== undefined) {
    const msg = tirithMessage(mergedTirith);
    if (msg !== null && msg !== "") messageParts.push(msg);
  }
  for (const reason of result.pluginReasons) {
    if (reason !== "" && !messageParts.includes(reason)) messageParts.push(reason);
  }

  let evidenceJson: string | null = null;
  if (mergedTirith !== undefined && result.pluginFindings.length === 0) {
    evidenceJson = JSON.stringify({ tirith: mergedTirith });
  } else if (mergedTirith !== undefined || result.pluginFindings.length > 0) {
    evidenceJson = JSON.stringify({
      ...(mergedTirith === undefined ? {} : { tirith: mergedTirith }),
      ...(result.pluginFindings.length === 0 ? {} : { findings: result.pluginFindings }),
    });
  }

  const cleanedDescriptions = [...new Set(result.descriptions.map((d) => d.trim()).filter((d) => d !== ""))];
  const cleanedTokens = [...new Set(result.identityTokens.map((t) => t.trim()).filter((t) => t !== ""))];

  return {
    verdict: result.verdict,
    message: messageParts.length > 0 ? messageParts.join("\n\n") : null,
    evidenceJson,
    hostDescription: cleanedDescriptions.length > 0 ? cleanedDescriptions.join("\n") : null,
    hostIdentityTokensJson: cleanedTokens.length > 0 ? JSON.stringify(cleanedTokens) : null,
  };
}
