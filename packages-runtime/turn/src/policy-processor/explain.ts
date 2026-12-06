/**
 * "What would happen to this call right now?" The same floor, grant and resolution code as a real
 * call, with no judge and no effect, so the answer cannot drift from the real path.
 */
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import nodePath from "node:path";

import {
  activeAcks,
  clampPermissionMode,
  clusterOf,
  collectAckFlags,
  coveringGrants,
  type GrantRow,
  type GrantSubject,
  grantOptionsFor,
  isShellHatch,
  layersOf,
  matchAckFlags,
  parseAllowedPermissionModes,
  readRootList,
  resolveAcks,
  resolveCall,
  ruleStampFor,
  type CallSubject,
  type PermissionMode,
} from "@inhuman.tools/harness-model";
import type { WorkspaceEnvPort } from "@inhuman.tools/plugin-sdk";
import {
  bindPolicy,
  CLASSES,
  classesOf,
  join,
  cast,
  reasonableDefaultsSource,
  whichOnPath,
  type ClassId,
  type FloorVerdict,
} from "@inhuman.tools/policy/floor";
import { prep } from "@inhuman.tools/policy-bash-disassembler";
import {
  checkTirith,
  tirithClass,
  tirithDisposition,
  tirithFailure,
  tirithMessage,
  type ShellChecker,
  type TirithReport,
} from "@inhuman.tools/policy-tirith";

import { realpathDeepest } from "./real-path.js";
import { applyToolCallEnrichment, floorVerdict, withRealRoots, type LicenseScope } from "./scope.js";
import { selfProtectedRoots, withSelfProtection } from "./self-protect.js";
import { createLocalFsWorkspaceEnv, workspaceEnvOf } from "../tool-runtime/workspace-env.js";

export type ExplainProbe =
  | {
      readonly kind: "shell";
      readonly command: string;
      readonly cwd?: string;
      readonly peelLeadingCd?: boolean;
    }
  | { readonly kind: "path"; readonly cluster: "read" | "write"; readonly path: string }
  | { readonly kind: "mcp"; readonly server: string; readonly account?: string; readonly tool: string }
  | { readonly kind: "tool"; readonly name: string; readonly args?: Readonly<Record<string, unknown>> };

export type Tier = "block" | "soft-deny" | "ask" | "allow";

export type Explanation = {
  readonly tier: Tier;
  readonly classes: Array<{ readonly id: ClassId; readonly label: string }>;
  readonly votes: Array<{
    readonly tier: Tier;
    readonly class: ClassId;
    readonly ruleId: string;
    readonly lift?: string;
  }>;
  readonly resolver: {
    readonly kind: "allow" | "judge" | "human" | "deny";
    readonly layer: "dist" | "managed" | "user" | "project" | "session";
    readonly onDeny?: "human" | "deny";
    readonly onFail?: "human" | "deny";
  } | null;
  readonly grant: GrantRow | null;
  readonly grantable: GrantSubject[];
  /** Acknowledgement flags that cover the call in this mode and the stored ack that satisfies them. */
  readonly ack: {
    readonly flags: Array<{ readonly label: string; readonly why?: string; readonly layer: string }>;
    readonly satisfiedBy: GrantRow | null;
  } | null;
  readonly outcome: "runs" | "judge-ask" | "judge-soft-deny" | "prompts-you" | "denied" | "blocked";
  readonly reason: string;
};

const TIER: Readonly<Record<string, Tier>> = { block: "block", deny: "soft-deny", ask: "ask", policyApprove: "allow" };

function nameAndArgs(probe: ExplainProbe): { name: string; args: Record<string, unknown>; mcpName: string } {
  switch (probe.kind) {
    case "shell":
      return {
        name: "shell",
        args: { command: probe.command, ...(probe.cwd === undefined ? {} : { cwd: probe.cwd }) },
        mcpName: "shell",
      };
    case "path":
      return { name: probe.cluster === "read" ? "read_file" : "write_file", args: { path: probe.path }, mcpName: "" };
    case "mcp":
      return { name: `mcp__${probe.server}__${probe.tool}`, args: {}, mcpName: probe.tool };
    case "tool":
      return { name: probe.name, args: { ...probe.args }, mcpName: probe.name };
  }
}

type ExplainScope = Pick<
  LicenseScope,
  "compiledPolicy" | "distSource" | "checkShell" | "visibleGrants" | "visibleAcks"
> & {
  readonly root: Pick<
    LicenseScope["root"],
    | "sessionId"
    | "path"
    | "policyProgram"
    | "permissionMode"
    | "allowedPermissionModesJson"
    | "readRoots"
    | "authorizationUserJson"
    | "authorizationProjectJson"
    | "authorizationOverlayJson"
    | "authorizationManagedSetJson"
    | "authorizationManagedRequireJson"
  >;
  readonly kernelId?: string;
  readonly describeToolCall?: LicenseScope["describeToolCall"];
  readonly workspaceEnv?: WorkspaceEnvPort;
};

export async function explainCall(
  scope: ExplainScope,
  probe: ExplainProbe,
  options: { readonly mode?: PermissionMode; readonly unattended?: boolean } = {},
): Promise<Explanation> {
  return (await explainCallWithFloor(scope, probe, options)).explanation;
}

async function explainCallWithFloor(
  scope: ExplainScope,
  probe: ExplainProbe,
  options: { readonly mode?: PermissionMode; readonly unattended?: boolean } = {},
): Promise<{ floor: FloorVerdict; explanation: Explanation }> {
  const root = scope.root;
  const { name, args, mcpName } = nameAndArgs(probe);
  const source = root.policyProgram.trim() === "" ? scope.distSource() : root.policyProgram;
  let verdict: FloorVerdict;
  const layers = layersOf({
    user: root.authorizationUserJson,
    project: root.authorizationProjectJson,
    session: root.authorizationOverlayJson,
    managedSet: root.authorizationManagedSetJson,
    managedRequire: root.authorizationManagedRequireJson,
  });
  const ruleMcp =
    probe.kind === "mcp"
      ? { server: probe.server, account: probe.account ?? probe.server, tool: probe.tool }
      : undefined;
  const cluster = clusterOf(name);
  const rule =
    cluster === "mcp" ? ruleStampFor(layers, { tool: name, ...(ruleMcp === undefined ? {} : { mcp: ruleMcp }) }) : {};
  try {
    const env = scope.workspaceEnv ?? workspaceEnvOf(root);
    const policy = await scope.compiledPolicy(
      source,
      await withRealRoots(readRootList(root.readRoots).toSorted(), env),
    );
    verdict = await floorVerdict(policy, name, args, root.path, mcpName, rule, env, undefined, {
      peelLeadingCd: probe.kind === "shell" && probe.peelLeadingCd === true,
    });
  } catch (error) {
    verdict = cast("block", "policy-fault", "host:policy-invalid");
    return {
      floor: verdict,
      explanation: finish(
        verdict,
        null,
        null,
        [],
        `the policy is invalid, so every call is blocked: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }
  const floor = verdict;
  if (scope.describeToolCall !== undefined) {
    try {
      const enrichment = await scope.describeToolCall({
        sessionId: root.sessionId,
        ...(scope.kernelId === undefined ? {} : { kernelId: scope.kernelId }),
        projectPath: root.path,
        cluster,
        toolName: name,
        ...(ruleMcp === undefined ? {} : { mcp: ruleMcp }),
        args,
        signal: AbortSignal.timeout(5_000),
      });
      verdict = applyToolCallEnrichment(verdict, mcpName, enrichment).verdict;
    } catch (error) {
      verdict = cast("block", "policy-fault", "host:check-threw");
      return {
        floor,
        explanation: finish(
          verdict,
          null,
          null,
          [],
          `policy check failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      };
    }
  }
  if (cluster === "bash" && typeof args.command === "string") {
    try {
      const report = await scope.checkShell(args.command, {
        cwd: nodePath.resolve(root.path, typeof args.cwd === "string" ? args.cwd : "."),
      });
      verdict = join([
        verdict,
        cast(
          tirithDisposition(report),
          tirithClass(report),
          `tirith:${report.findings.map((f) => f.rule_id).join("+")}`,
        ),
      ]);
    } catch (error) {
      const report = tirithFailure(error);
      verdict = join([verdict, cast(tirithDisposition(report), tirithClass(report), "tirith:error")]);
    }
  }
  const tierVotes = verdict.votes.filter((vote) => vote.disposition === verdict.disposition);
  const classes = classesOf(verdict);
  const mcp = ruleMcp;
  const hatch = typeof args.command === "string" && isShellHatch(args.command);
  const call = {
    tier: verdict.disposition,
    cluster,
    hatch,
    votes: tierVotes,
    mcp,
    toolName: name,
  } as const;
  const grant = verdict.disposition === "ask" ? (coveringGrants(scope.visibleGrants(), call)?.[0] ?? null) : null;
  const grantable = grantOptionsFor(call).map((option) => option.subject);
  const subject: CallSubject = {
    tool: name,
    units: tierVotes.flatMap((vote) => (vote.unit === undefined ? [] : [vote.unit])),
    paths: tierVotes.flatMap((vote) => (vote.path === undefined ? [] : [vote.path])),
    ...(mcp === undefined ? {} : { mcp }),
  };
  const mode =
    options.mode === undefined
      ? root.permissionMode
      : clampPermissionMode(options.mode, parseAllowedPermissionModes(root.allowedPermissionModesJson));
  const resolution =
    verdict.disposition === "ask" || verdict.disposition === "deny"
      ? resolveCall(layers, {
          mode,
          cluster,
          tier: verdict.disposition,
          classes,
          unattended: options.unattended ?? false,
          subject,
        })
      : null;
  const ackCall = {
    classes,
    ...(mcp === undefined ? {} : { mcp }),
    tool: name,
    units: [...(verdict.seen ?? []), ...verdict.votes.flatMap((vote) => (vote.unit === undefined ? [] : [vote.unit]))],
  };
  const active =
    verdict.disposition === "block" ? [] : activeAcks(matchAckFlags(collectAckFlags(layers), ackCall), mode);
  const acks = resolveAcks(active, scope.visibleAcks(), ackCall);
  const ack =
    active.length === 0
      ? null
      : {
          flags: active.map((flag) => ({
            label: flag.label,
            ...(flag.why === undefined ? {} : { why: flag.why }),
            layer: flag.layer,
          })),
          satisfiedBy:
            acks.state === "satisfied" ? (scope.visibleAcks().find((row) => row.id === acks.ackedBy[0]) ?? null) : null,
        };
  return {
    floor,
    explanation: withAck(
      finish(verdict, resolution, grant, grantable, undefined, options.unattended ?? false),
      ack,
      options.unattended ?? false,
    ),
  };
}

/**
 * An unsatisfied flag stops a call that would run, and follows one that waits for a judge or a person.
 * `block` and denials are untouched: an acknowledgement never lifts anything.
 */
function withAck(base: Explanation, ack: Explanation["ack"], unattended: boolean): Explanation {
  if (ack === null || ack.satisfiedBy !== null) return { ...base, ack };
  const what = ack.flags.map((flag) => flag.label).join("; ");
  if (base.outcome === "blocked" || base.outcome === "denied") return { ...base, ack };
  if (unattended) {
    return {
      ...base,
      ack,
      outcome: "denied",
      reason: `${base.reason} It also needs your acknowledgement (${what}); this run is unattended, so it is denied as interaction_required and the run continues.`,
    };
  }
  if (base.outcome === "runs") {
    return {
      ...base,
      ack,
      outcome: "prompts-you",
      reason: `${base.reason} It is flagged to need your acknowledgement (${what}), so you are asked before it runs.`,
    };
  }
  return { ...base, ack, reason: `${base.reason} If it is allowed, you are still asked to acknowledge it (${what}).` };
}

function finish(
  verdict: FloorVerdict,
  resolution: ReturnType<typeof resolveCall> | null,
  grant: GrantRow | null,
  grantable: GrantSubject[],
  forced?: string,
  unattended = false,
): Explanation {
  const tier = TIER[verdict.disposition] ?? "ask";
  const classes = classesOf(verdict);
  const base = {
    tier,
    classes: classes.map((id) => ({ id, label: CLASSES[id].label })),
    votes: verdict.votes.map((vote) => ({
      tier: TIER[vote.disposition] ?? "ask",
      class: vote.class,
      ruleId: vote.ruleId,
      ...(vote.lift === undefined ? {} : { lift: vote.lift }),
    })),
    grant,
    grantable,
    ack: null,
  };
  const what = classes.map((id) => CLASSES[id].label.toLowerCase()).join(", ");
  if (verdict.disposition === "block") {
    return {
      ...base,
      resolver: null,
      outcome: "blocked",
      reason: forced ?? `Blocked (${what}). Nothing lifts a block: no mode, grant, judge or answer.`,
    };
  }
  if (resolution === null) {
    return { ...base, resolver: null, outcome: "runs", reason: "The floor allows it." };
  }
  const { resolver, layer, interaction } = resolution;
  const cell = {
    kind: resolver.kind,
    layer,
    ...(resolver.kind === "judge" ? { onDeny: resolver.onDeny, onFail: resolver.onFail } : {}),
  } as const;
  const tierName = tier === "soft-deny" ? "Soft-deny" : "Ask";
  if (grant !== null) {
    return {
      ...base,
      resolver: cell,
      outcome: "runs",
      reason: `${tierName} (${what}), covered by a stored grant: ${grant.label}.`,
    };
  }
  switch (resolver.kind) {
    case "allow":
      return {
        ...base,
        resolver: cell,
        outcome: "runs",
        reason: `${tierName} (${what}); the ${layer} table allows it in this mode.`,
      };
    case "deny":
      return {
        ...base,
        resolver: cell,
        outcome: "denied",
        reason:
          interaction.resolver || (unattended && interaction.onDeny)
            ? `${tierName} (${what}) needs a person, and this run is unattended: denied as interaction_required.`
            : `${tierName} (${what}); the ${layer} table denies it.`,
      };
    case "human":
      return {
        ...base,
        resolver: cell,
        outcome: "prompts-you",
        reason: `${tierName} (${what}): you are asked${tier === "soft-deny" ? " every time; nothing is remembered" : ""}.`,
      };
    case "judge":
      return {
        ...base,
        resolver: cell,
        outcome: tier === "soft-deny" ? "judge-soft-deny" : "judge-ask",
        reason:
          tier === "soft-deny"
            ? `Soft-deny (${what}): the judge decides whether you explicitly asked for exactly this; a "no" ${resolver.onDeny === "human" ? "asks you" : "denies it"}. Grants do not apply.`
            : `Ask (${what}): the judge decides; a "no" ${resolver.onDeny === "human" ? "asks you" : "denies it"}.`,
      };
  }
}

const WORKSPACE_VERDICT = { allow: "approve", ask: "ask", "soft-deny": "deny", block: "block" } as const;

type WorkspaceOptions = {
  readonly policyFile?: string | undefined;
  readonly checkShell?: ShellChecker | undefined;
  readonly extraProtectedPaths?: readonly string[] | undefined;
  readonly defaultWriteFallback?: boolean | undefined;
  readonly blockShellSubstitutions?: boolean | undefined;
};

export type ExplainWorkspaceResult = {
  readonly verdict: (typeof WORKSPACE_VERDICT)[keyof typeof WORKSPACE_VERDICT];
  readonly reason: string;
  readonly floorRule: readonly string[];
  readonly astCommands: readonly string[];
  readonly tirithAction: TirithReport["action"] | null;
  readonly tirithFindings: readonly { readonly ruleId: string; readonly title: string }[];
  readonly grantsMatched: readonly string[];
};

async function expandProtectedPaths(cwd: string, roots: readonly string[], env: WorkspaceEnvPort): Promise<string[]> {
  if (roots.length === 0) return [];
  const realCwd = await realpathDeepest(cwd, env);
  const absolutePaths = await withRealRoots(
    roots.map((root) => nodePath.resolve(cwd, root)),
    env,
  );
  const protectedPaths = new Set(absolutePaths);
  const bases = new Set([cwd, realCwd]);
  const within = (relative: string) =>
    relative !== ".." && !relative.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(relative);
  for (const root of absolutePaths) {
    for (const base of bases) {
      const relative = nodePath.relative(base, root);
      if (within(relative)) protectedPaths.add(relative || ".");
      else if (within(nodePath.relative(root, base))) protectedPaths.add(".");
    }
  }
  return [...protectedPaths];
}

/** Host-local explanation against the operator policy, with no session grants or overlays. */
export async function explainWorkspaceCall(
  cwd: string,
  probe: ExplainProbe,
  options: WorkspaceOptions = {},
): Promise<ExplainWorkspaceResult> {
  const policyFile = nodePath.resolve(options.policyFile ?? nodePath.join(homedir(), ".harness", "policy.json"));
  let report: TirithReport | undefined;
  let ast: ReturnType<typeof prep> | undefined;

  let details: Awaited<ReturnType<typeof explainCallWithFloor>>;
  try {
    ast = probe.kind === "shell" ? prep(probe.command, { which: whichOnPath }) : undefined;
    if (probe.kind === "path" && probe.path.startsWith("~/")) {
      probe = { ...probe, path: nodePath.join(homedir(), probe.path.slice(2)) };
    }
    if (!nodePath.isAbsolute(cwd)) throw new Error("Workspace path must be absolute");
    if (!(await stat(cwd)).isDirectory()) throw new Error("Workspace path must be a directory");
    const env = createLocalFsWorkspaceEnv(cwd);
    const source = await readFile(policyFile, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return reasonableDefaultsSource;
    });
    const relativePolicy = nodePath.relative(cwd, policyFile);
    const protectedPaths = [
      ...selfProtectedRoots(),
      policyFile,
      ...(!relativePolicy.startsWith(`..${nodePath.sep}`) &&
      relativePolicy !== ".." &&
      !nodePath.isAbsolute(relativePolicy)
        ? [relativePolicy]
        : []),
    ];
    if (options.extraProtectedPaths && options.extraProtectedPaths.length > 0) {
      protectedPaths.push(...(await expandProtectedPaths(cwd, options.extraProtectedPaths, env)));
    }
    details = await explainCallWithFloor(
      {
        root: {
          sessionId: "workspace-explain",
          path: cwd,
          policyProgram: source,
          permissionMode: "manual",
          allowedPermissionModesJson: "",
          readRoots: {},
          authorizationUserJson: "",
          authorizationProjectJson: "",
          authorizationOverlayJson: "",
          authorizationManagedSetJson: "",
          authorizationManagedRequireJson: "",
        },
        workspaceEnv: env,
        distSource: () => reasonableDefaultsSource,
        compiledPolicy: async () => {
          let document: unknown = JSON.parse(source);
          if (
            options.defaultWriteFallback &&
            typeof document === "object" &&
            document !== null &&
            !Array.isArray(document)
          ) {
            if ("write_block" in document && !Array.isArray(document.write_block)) {
              throw new Error("write_block: list of strings");
            }
            if (!("write_file" in document) && !("write_block" in document)) {
              // A missing write cluster asks for any path. Keep that fallback when adding the hard blocks.
              document = { ...document, write_file: [".", "/"] };
            }
          }
          return bindPolicy(withSelfProtection(document, protectedPaths), whichOnPath);
        },
        checkShell: async (command, checkOptions) => {
          try {
            report = await (options.checkShell ?? checkTirith)(command, checkOptions);
          } catch (error) {
            report = tirithFailure(error);
          }
          return report;
        },
        visibleGrants: () => [],
        visibleAcks: () => [],
      },
      probe,
    );
  } catch (error) {
    const floor = cast("block", "policy-fault", "host:policy-invalid");
    details = {
      floor,
      explanation: finish(
        floor,
        null,
        null,
        [],
        `Workspace policy unavailable: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }

  const { explanation: result, floor } = details;
  const floorRule = [...new Set(floor.votes.map((vote) => vote.ruleId))];
  let verdict: ExplainWorkspaceResult["verdict"] = WORKSPACE_VERDICT[result.tier];
  let reason = result.reason;
  if (report?.action === "error") reason = tirithMessage(report) ?? "Policy safeguards could not inspect this command.";
  if (options.blockShellSubstitutions && ast && (ast.substitutions.length > 0 || ast.errors.length > 0)) {
    verdict = "block";
    floorRule.push(ast.errors.length > 0 ? "bash:invalid-syntax" : "bash:substitution");
    if (report?.action !== "error") {
      reason =
        ast.errors.length > 0
          ? "Invalid Bash syntax."
          : `Shell command substitution is blocked: ${ast.substitutions[0]?.slice(0, 160)}`;
    }
  }
  return {
    verdict,
    reason,
    floorRule,
    astCommands: ast?.questions.map((question) => question.argv0) ?? [],
    tirithAction: report?.action ?? null,
    tirithFindings: report?.findings.map((finding) => ({ ruleId: finding.rule_id, title: finding.title })) ?? [],
    grantsMatched: result.grant === null ? [] : [result.grant.label],
  };
}
