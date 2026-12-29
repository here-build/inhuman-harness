/**
 * Remainder-classifier handle. Auto ask (floor ask + hatch). Cache is
 * remainder skip. Empty connection or model gates the classifier, not
 * identity — `dotprompt/run` requires both, and a run plan with one
 * missing retries the invariant forever.
 * `start` owns the run-plan reaction; minting does not begin I/O.
 * Eligibility lives on the scope key set — this handle re-runs when the
 * plan inputs change. Timer ticks are events (backoff). Floor `block`
 * never mints these. Cluster ports share this handle. Classifier
 * prompt files load on first require, not at import.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  disposeRunContext,
  execState,
  jsToScheme,
  makeCallCtx,
  parse,
  toJS,
  type RunContext,
  type SchemeValue,
} from "@here.build/arrival";
import { applyCallback } from "@here.build/arrival/host-internals";
import { ASymbol } from "@here.build/arrival/reflect-internals";
import { loaderFromResolver } from "@here.build/arrival-modules";
import { DefaultedMap } from "@here.build/collections";
import { promptIsolatedCapability } from "@inhuman.tools/env-capability-module-prompt";
import {
  fileQuestion,
  isJsonSchemaUnsupported,
  JUDGE_FAILS_FINAL,
  MCPToolJob,
  resolveCall,
  type ToolCallJob,
  clusterOf,
  ruleStampFor,
  workspacePath,
} from "@inhuman.tools/harness-model";
import { classifierRoute } from "@inhuman.tools/harness-model/shared";
import { classifierResources, policyEnvCapability } from "@inhuman.tools/policy/floor";
import { parseTirithEvidence, tirithCoverage } from "@inhuman.tools/policy/tirith";
import { action, comparer, type IReactionDisposer, observable, reaction, runInAction } from "mobx";

import type { BypassSections } from "./bypass.js";
import { classifierArgs } from "./cluster.js";
import { policyDecisionCapability } from "./decision-capability.js";
import { evidenceCuts, evidenceIdentity } from "./evidence.js";
import type { LicenseScope } from "./scope.js";
import {
  buildSoftDenySections,
  canSatisfySoftDenyCheck,
  identityTokens,
  isAscii,
  parseSoftDenyVote,
  verifySoftDenyDecision,
  type SoftDenyCheck,
  type SoftDenyOutcome,
  type SoftDenySections,
} from "./soft-deny.js";

export { classifierRoute, type ClassifierRouteOpts } from "@inhuman.tools/harness-model/shared";

function trace(name: string, message: string): void {
  const debug = process.env.DEBUG;
  if (debug == null) return;
  const parts = debug.trim() === "" ? ["*"] : debug.split(/[\s,]+/).filter((part) => part !== "");
  const on = parts.some((part) => {
    if (part.startsWith("-")) return false;
    if (part === "*" || part === name) return true;
    if (part.endsWith("*")) return name.startsWith(part.slice(0, -1));
    return name.startsWith(`${part}:`);
  });
  if (!on) return;
  process.stderr.write(`${name} ${message}\n`);
}

/**
 * Every remainder attempt is deadline-bounded. The first is short because the
 * first vote is what the human is waiting on — a miss must open the approval
 * window fast. Retries get longer: a slow-but-live model may still deliver a
 * late allow, and the loop never gives up (overnight runs rely on that). But no
 * attempt may run unbounded — with `scope.cap` a stuck classifier squatting a slot
 * starves every job behind it, which is the hang.
 *
 * Below the stall timer on purpose: a live stream that trickles a token every
 * few minutes resets the stall timer forever, so the wall clock is the only
 * bound that fires.
 */
export const FIRST_ATTEMPT_MS = 12_000;
export const RETRY_ATTEMPT_MS = 5 * 60_000;

type ClassifierVote =
  | { readonly decision: "allow" | "deny"; readonly reason?: string; readonly round?: 1 | 2 }
  | { readonly abstain: string; readonly modelResponded: boolean }
  | { readonly fail: string };

function voteOf(value: unknown): ClassifierVote {
  switch (typeof value) {
    case "string":
      switch (value) {
        case "allow":
        case "deny":
          return { decision: value };
        case "soft-deny":
        case "soft-block":
        case "unsafe":
          return { decision: "deny" };
        case "empty privileged context":
          return { abstain: value, modelResponded: false };
        case "not enough evidence":
        case "classifier abstains":
          return { abstain: value, modelResponded: true };
        default:
          return value.trim() === "" ? { fail: "classifier did not vote" } : { fail: value };
      }
    case "object": {
      if (value === null || Array.isArray(value)) return { fail: "classifier did not vote" };
      const rec = value as Record<string, unknown>;
      const decision = rec.decision ?? rec[":decision"];
      switch (decision) {
        case "allow":
        case "deny":
          return { decision };
        case "soft-deny":
        case "soft-block":
        case "unsafe":
          return { decision: "deny" };
        case "abstain": {
          const rawReason = rec.reason ?? rec[":reason"];
          const reason = typeof rawReason === "string" && rawReason.trim() !== "" ? rawReason : "classifier abstains";
          return { abstain: reason, modelResponded: true };
        }
        default:
          return { fail: "classifier did not vote" };
      }
    }
    default:
      return { fail: "classifier did not vote" };
  }
}

async function applyClassifier(
  runCtx: RunContext,
  fn: Parameters<typeof applyCallback>[0],
  args: unknown[],
): Promise<unknown> {
  const boxed = applyCallback(
    fn,
    args.map((value) => jsToScheme(runCtx, value) as SchemeValue),
    makeCallCtx(runCtx),
  );
  const signal = runCtx.signal;
  if (signal === undefined || signal.aborted) return toJS(await boxed);
  const gate = new AbortController();
  const winner = AbortSignal.any([signal, gate.signal]);
  const abort = new Promise<never>((_resolve, reject) => {
    winner.addEventListener(
      "abort",
      () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error("classifier aborted"));
      },
      { once: true },
    );
  });
  try {
    return toJS(await Promise.race([Promise.resolve(boxed), abort]));
  } finally {
    gate.abort();
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const classifierCache = new DefaultedMap((p: string): string => {
  switch (p) {
    case "classifier-bash.prompt":
      return readFileSync(path.join(here, "../../policy/classifier-bash.prompt"), "utf8");
    case "classifier-read.prompt":
      return readFileSync(path.join(here, "../../policy/classifier-read.prompt"), "utf8");
    case "classifier-write.prompt":
      return readFileSync(path.join(here, "../../policy/classifier-write.prompt"), "utf8");
    case "classifier-write-outside.prompt":
      return readFileSync(path.join(here, "../../policy/classifier-write-outside.prompt"), "utf8");
    case "classifier-write-workspace.prompt":
      return readFileSync(path.join(here, "../../policy/classifier-write-workspace.prompt"), "utf8");
    case "classifier-write-risky.prompt":
      return readFileSync(path.join(here, "../../policy/classifier-write-risky.prompt"), "utf8");
    case "classifier-mcp.prompt":
      return readFileSync(path.join(here, "../../policy/classifier-mcp.prompt"), "utf8");
    case "classifier-bash-incomplete.prompt":
      return readFileSync(path.join(here, "../../policy/classifier-bash-incomplete.prompt"), "utf8");
    case "soft-deny-round1.prompt":
      return readFileSync(path.join(here, "../../policy/soft-deny-round1.prompt"), "utf8");
    case "soft-deny-round2.prompt":
      return readFileSync(path.join(here, "../../policy/soft-deny-round2.prompt"), "utf8");
    case "bypass-detect.prompt":
      return readFileSync(path.join(here, "../../policy/bypass-detect.prompt"), "utf8");
    default:
      throw new Error(`no such file: ${p}`);
  }
});

export const classifierFiles = loaderFromResolver((p) => classifierCache.get(p));

type ClassifierPlan =
  | { readonly kind: "cache"; readonly decision: "allow" | "deny"; readonly attempt: number }
  | {
      readonly kind: "literal";
      readonly decision: "allow" | "deny";
      readonly identity: string;
      readonly attempt: number;
    }
  | { readonly kind: "verdict"; readonly decision: "allow" | "deny"; readonly reason: string; readonly attempt: number }
  | { readonly kind: "noprogram"; readonly attempt: number }
  | { readonly kind: "halt"; readonly attempt: number }
  | { readonly kind: "noconnect"; readonly attempt: number }
  | { readonly kind: "empty"; readonly attempt: number }
  | { readonly kind: "unread"; readonly source: string; readonly attempt: number }
  | {
      readonly kind: "run";
      readonly source: string;
      readonly connection: string;
      readonly model: string;
      readonly attempt: number;
      readonly identity: string;
      readonly privileged: string;
      readonly priorTurn: string;
      readonly quarantined: string;
      readonly policy: string;
      readonly margin: number;
      /** Set when Steps 1–5 already raised `softBlock`: enter Step 6b directly. */
      readonly soft?: SoftDenyPlan;
      /**
       * Prepared Step 6b plan used when Step 6a flags the action as unsafe (`softBlock` escalation).
       * `undefined` when the `deny` tier's authorization rule does not resolve via a `judge`
       * (e.g. `"soft-deny": "human"` or `"soft-deny": "deny"`).
       */
      readonly escalatedSoft?: SoftDenyPlan;
    };

type SoftDenyPlan = {
  readonly sections: SoftDenySections;
  readonly check: SoftDenyCheck;
  readonly rounds: 1 | 2;
  readonly unattended: boolean;
  readonly hasAgentAnswer: boolean;
  readonly callTier: string;
  readonly callClasses: string;
  readonly callRules: string;
};

type ProgramRead = { readonly state: "forms"; readonly forms: readonly SchemeValue[] } | { readonly state: "broken" };

const programReads = observable.map<string, ProgramRead>({}, { deep: false });
const programReadsStarted = new Set<string>();

function startProgramRead(source: string): void {
  if (programReadsStarted.has(source)) return;
  programReadsStarted.add(source);
  void parse(source).then(
    (forms) => runInAction(() => programReads.set(source, { state: "forms", forms })),
    () => runInAction(() => programReads.set(source, { state: "broken" })),
  );
}

function buildJobSoftDenyPlan(
  job: ToolCallJob,
  cuts: ReturnType<typeof evidenceCuts>,
  params: { readonly rounds?: number; readonly requireQuote?: boolean; readonly margin?: number },
  layer: string | undefined = job.resolution?.layer,
): SoftDenyPlan {
  const rounds = (params.rounds ?? 2) as 1 | 2;
  const unattended = job.unattended;
  const userMessages = cuts.userMessages ?? [];
  const agentAnswer = cuts.agentAnswer ?? "";
  const votes = job.policyVotes as unknown as Parameters<typeof identityTokens>[0]["votes"];
  const cluster = clusterOf(job.name);
  const sections = buildSoftDenySections({
    classes: job.policyClasses as Parameters<typeof buildSoftDenySections>[0]["classes"],
    votes,
    userMessages,
    agentAnswer,
    allowAgentAnswer: rounds === 2 && !unattended,
    tool: job.name,
    cluster,
    args: job.args,
    describe: ownerDescription(job),
  });
  const ruleTokens =
    job.authCluster === "mcp" ? (ruleStampFor(job.authorizationLayers, job.callSubject).identityTokens ?? []) : [];
  const extraTokens = [...ruleTokens, ...job.hostIdentityTokens];
  const tokens = identityTokens({
    cluster,
    tool: job.name,
    args: job.args as Readonly<Record<string, unknown>> | null,
    votes,
    serverToolName: job instanceof MCPToolJob ? job.serverToolName : undefined,
    extraTokens,
  });
  return {
    sections,
    rounds,
    unattended,
    hasAgentAnswer: sections.agentAnswerJson !== "",
    callTier: "soft-deny",
    callClasses: job.policyClasses.join(","),
    callRules: votes.map((vote) => vote.ruleId).join(","),
    check: {
      userMessages,
      agentAnswer,
      identityTokens: tokens,
      hasAgentAnswer: sections.agentAnswerJson !== "",
      toolNameOnlyTokens:
        job.authCluster === "mcp" && extraTokens.length === 0 && tokens.every((token) => isAscii(token)),
      // Only a layer the human wrote may turn the quote check off.
      requireQuote: !(
        params.requireQuote === false &&
        (layer === "user" || layer === "session" || layer === "managed")
      ),
      margin: params.margin ?? 0,
    },
  };
}
function ownerDescription(job: ToolCallJob): string | undefined {
  const ruleDesc =
    job.authCluster === "mcp" ? ruleStampFor(job.authorizationLayers, job.callSubject).describe : undefined;
  const hostDesc = job.hostDescription?.trim() || undefined;
  const parts = [ruleDesc, hostDesc].filter((part): part is string => part !== undefined && part !== "");
  return parts.length === 0 ? undefined : parts.join("\n");
}

function remainderPlan(scope: LicenseScope, job: ToolCallJob, attempt: number): ClassifierPlan {
  const source = scope.root.judgeAskProgram;
  const route = classifierRoute(scope.root.kvs, {
    fallback: scope.judgeFallbackKvs,
    configuredModel: scope.judgeConfiguredModel,
  });
  const cuts = evidenceCuts(job);
  const identity = evidenceIdentity(cuts);
  const cached = scope.remainderHit(job, identity);
  if (cached !== null) return { kind: "cache", decision: cached, attempt };
  const soft = job.judgeKind === "soft-deny";
  const resolver = job.resolution?.resolver;
  const params = resolver?.kind === "judge" ? resolver.params : {};
  // No user words, no explicit request: nothing to ask a model.
  if (soft && (cuts.userMessages ?? []).length === 0) {
    return { kind: "verdict", decision: "deny", reason: "no user message asks for this", attempt };
  }
  const read = programReads.get(source);
  if (read === undefined) return { kind: "unread", source, attempt };
  if (read.state === "forms") {
    const form = read.forms.length === 1 ? read.forms[0] : undefined;
    const decision =
      form instanceof ASymbol && (form.__name__ === "allow" || form.__name__ === "deny") ? form.__name__ : undefined;
    // A literal program is the ask judge's shortcut. It is never a soft-deny license: the host must
    // see the user's words, so only a literal deny applies here.
    if (decision !== undefined && (!soft || decision === "deny"))
      return { kind: "literal", decision, identity, attempt };
    if (decision !== undefined) return { kind: "noprogram", attempt };
    // No forms is the empty result exec returns. A top-level define is #<void>, not empty.
    if (read.forms.length === 0) return { kind: "empty", attempt };
  }
  if (scope.schemaHaltKeys.has(route.key)) return { kind: "halt", attempt };
  if (route.connection === "" || route.model === "") return { kind: "noconnect", attempt };
  if (source.trim() === "") return { kind: "empty", attempt };
  const softPlan = soft ? buildJobSoftDenyPlan(job, cuts, params) : undefined;
  let escalatedSoft: SoftDenyPlan | undefined;
  if (!soft) {
    const softDenyResolution = resolveCall(job.authorizationLayers, {
      mode: job.permissionMode,
      cluster: job.authCluster,
      tier: "deny",
      classes: job.policyClasses,
      unattended: job.unattended,
      subject: job.callSubject,
    });
    if (softDenyResolution.resolver.kind === "judge") {
      escalatedSoft = buildJobSoftDenyPlan(job, cuts, softDenyResolution.resolver.params, softDenyResolution.layer);
    }
  }
  const base = {
    kind: "run" as const,
    source,
    connection: route.connection,
    model: route.model,
    attempt,
    identity,
    privileged: cuts.privileged,
    priorTurn: cuts.priorTurn,
    quarantined: cuts.quarantined,
    policy: cuts.policy ?? "",
    margin: params.margin ?? 0,
    escalatedSoft,
  };
  if (softPlan === undefined) return base;
  return {
    ...base,
    soft: softPlan,
  };
}

/**
 * One bypass-check attempt: the program's `bypass/judge` sink, applied once, under the per-attempt
 * deadline. Throws on any failure (no connection, no sink, timeout, a crash); the caller decides what
 * a failed check means. The parent job is the denied call that triggered the check, which is still open.
 */
export async function runBypassJudge(
  scope: LicenseScope,
  job: ToolCallJob,
  sections: BypassSections,
): Promise<unknown> {
  scope.signal.throwIfAborted();
  const source = scope.root.judgeAskProgram;
  const route = classifierRoute(scope.root.kvs, {
    fallback: scope.judgeFallbackKvs,
    configuredModel: scope.judgeConfiguredModel,
  });
  if (route.connection === "" || route.model === "") throw new Error("no model connection");
  if (scope.schemaHaltKeys.has(route.key)) throw new Error("json_schema unsupported");
  if (source.trim() === "") throw new Error("auto-mode classifier program is empty");
  const attemptMs = scope.judgeDeadlineMs(0);
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(new Error(`bypass check timed out after ${attemptMs}ms`)), attemptMs);
  deadline.unref();
  try {
    const cuts = evidenceCuts(job);
    const bypassSignal = AbortSignal.any([abort.signal, scope.signal]);
    const state = await execState(source, {
      capabilities: [policyEnvCapability, promptIsolatedCapability, policyDecisionCapability],
      signal: bypassSignal,
      config: {
        privileged: cuts.privileged,
        taskJson: sections.taskJson,
        restrictionsJson: sections.restrictionsJson,
        callsJson: sections.callsJson,
        hintsJson: sections.hintsJson,
        notesJson: sections.notesJson,
        loader: classifierFiles,
        job,
        connectionId: route.connection,
        completionModel: route.model,
        purpose: "policy-bypass",
        signal: bypassSignal,
        complete: scope.complete,
        decideChoice: scope.decideChoice,
        decideYesno: scope.decideYesno,
      },
    });
    try {
      const fn = classifierResources(state.runCtx).bypass;
      scope.signal.throwIfAborted();
      if (fn === undefined) throw new Error("no bypass/judge sink in the classifier program");
      return await applyClassifier(state.runCtx, fn, []);
    } finally {
      await disposeRunContext(state.runCtx);
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (isJsonSchemaUnsupported(text)) scope.schemaHaltKeys.add(route.key);
    throw error;
  } finally {
    clearTimeout(deadline);
    if (!abort.signal.aborted) abort.abort();
  }
}

export class ClassifierHandle {
  @observable accessor attempt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #attemptAbort: AbortController | undefined;
  #stop: IReactionDisposer | undefined;
  #seq = 0;
  #lastRunKey: string | undefined;

  constructor(
    readonly job: ToolCallJob,
    readonly scope: LicenseScope,
  ) {}

  async #classifierApplyArgs(): Promise<unknown[] | undefined> {
    const args = classifierArgs(this.job.name, this.job.args);
    if (args === undefined) return undefined;
    const cluster = clusterOf(this.job.name);
    if (cluster === "write") {
      const question = fileQuestion(this.job.name, this.job.args ?? undefined);
      if (question == null) return undefined;
      const source =
        this.scope.root.policyProgram.trim() === "" ? this.scope.distSource() : this.scope.root.policyProgram;
      const policy = await this.scope.compiledPolicy(source);
      // A floor deny names its remainder kind; an ordinary in-tree ask is judged on the task.
      const kind =
        policy.writeKind(workspacePath(this.scope.root.path, question)) ??
        (this.job.policyResult === "ask" ? "workspace" : "outside");
      return [...args, kind];
    }
    const describe = ownerDescription(this.job);
    if (cluster === "mcp") {
      if (describe === undefined) return args;
      // The program appends the second string under the operation: a labelled owner note, JSON-encoded.
      return [
        args[0],
        `${String(args[1])}\nOWNER NOTE (written by the policy owner, not the agent): ${JSON.stringify(describe)}`,
      ];
    }
    if (cluster === "read" && describe !== undefined) {
      return [args[0], `OWNER NOTE (written by the policy owner, not the agent): ${JSON.stringify(describe)}`];
    }
    if (cluster === "bash") {
      const report = parseTirithEvidence(this.job.policyEvidenceJson);
      const incomplete = report != null && tirithCoverage(report) === "incomplete";
      if (describe !== undefined) {
        const note = `OWNER NOTE (written by the policy owner, not the agent): ${JSON.stringify(describe)}`;
        const withNote = args.length > 1 ? [args[0], `${String(args[1])}\n${note}`] : [args[0], note];
        return incomplete ? [...withNote, "incomplete"] : withNote;
      }
      if (incomplete) return [...args, "incomplete"];
    }
    return args;
  }

  @action
  start(): void {
    if (this.#stop !== undefined || this.scope.closed) return;
    this.#stop = reaction(
      (): ClassifierPlan => remainderPlan(this.scope, this.job, this.attempt),
      async (plan) => {
        this.#clearTimer();
        const seq = ++this.#seq;
        const jobId = this.job.toolCallId || this.job.name;
        trace(
          "harness:judge",
          `plan ${plan.kind} job=${jobId} tool=${this.job.name} attempt=${plan.attempt}${plan.kind === "run" ? ` model=${plan.model}` : ""}`,
        );
        switch (plan.kind) {
          case "cache":
            runInAction(() => {
              if (this.job.classifierResult !== null) return;
              this.job.classifierResult = plan.decision;
              if (plan.decision === "deny" && this.job.judgeKind === "soft-deny") {
                this.job.judgeReason = "already denied this turn";
              }
            });
            return;
          case "verdict":
            runInAction(() => {
              if (this.job.classifierResult !== null) return;
              this.job.classifierResult = plan.decision;
              this.job.judgeReason = plan.reason;
            });
            return;
          case "noprogram":
            this.writeFailSticky(
              "auto-mode classifier program has no soft-deny sink (soft-deny/<cluster>); a person decides",
            );
            return;
          case "literal":
            runInAction(() => {
              if (this.job.classifierResult !== null) return;
              const route = classifierRoute(this.scope.root.kvs, {
                fallback: this.scope.judgeFallbackKvs,
                configuredModel: this.scope.judgeConfiguredModel,
              });
              delete this.scope.root.autoModeProblems[route.key];
              this.job.classifierResult = plan.decision;
              this.scope.remainderStore(this.job, plan.identity, plan.decision);
            });
            return;
          case "halt":
            this.writeFailSticky("json_schema unsupported: auto mode needs a model that supports structured output");
            return;
          case "noconnect":
            this.writeFail("no model connection");
            return;
          case "empty":
            // An empty program can never vote. Abstain so the call reaches the human
            // cover (and the diagnostic is shown) instead of waiting forever.
            this.writeFailSticky(
              "auto-mode classifier program is empty or unreadable (check autoModeClassifier in config.json)",
            );
            return;
          case "unread":
            startProgramRead(plan.source);
            return;
          case "run":
            break;
        }
        const runKey = JSON.stringify([plan.source, plan.connection, plan.model, plan.identity]);
        if (this.#lastRunKey !== undefined && this.#lastRunKey !== runKey) {
          this.#lastRunKey = runKey;
          runInAction(() => {
            this.job.judgeFails = 0;
            if (this.attempt !== 0) this.attempt = 0;
          });
          if (plan.attempt !== 0) return;
        } else {
          this.#lastRunKey = runKey;
        }
        const started = Date.now();
        const attemptMs = this.scope.judgeDeadlineMs(plan.attempt);
        this.#attemptAbort = new AbortController();
        const attemptAbort = this.#attemptAbort;
        const deadline = setTimeout(() => {
          attemptAbort.abort(new Error(`classifier timed out after ${attemptMs}ms`));
        }, attemptMs);
        deadline.unref();
        try {
          let vote: ClassifierVote = { fail: "classifier did not vote" };
          let escalatedSoftBlock = false;
          let state;
          try {
            state = await execState(plan.source, {
              capabilities: [policyEnvCapability, promptIsolatedCapability, policyDecisionCapability],
              signal: attemptAbort.signal,
              config: {
                privileged: plan.privileged,
                priorTurn: plan.priorTurn,
                quarantined: plan.quarantined,
                policy: plan.policy,
                riskMargin: plan.margin,
                ...(plan.soft === undefined
                  ? {}
                  : {
                      floorJson: plan.soft.sections.floorJson,
                      userJson: plan.soft.sections.userJson,
                      callJson: plan.soft.sections.callJson,
                      agentAnswerJson: plan.soft.sections.agentAnswerJson,
                      callTier: plan.soft.callTier,
                      callClasses: plan.soft.callClasses,
                      callRules: plan.soft.callRules,
                    }),
                loader: classifierFiles,
                job: this.job,
                connectionId: plan.connection,
                completionModel: plan.model,
                purpose: plan.soft === undefined ? "policy-ask" : "policy-soft-deny",
                signal: attemptAbort.signal,
                complete: this.scope.complete,
                decideChoice: this.scope.decideChoice,
                decideYesno: this.scope.decideYesno,
              },
            });
          } catch (error) {
            vote = { fail: error instanceof Error ? error.message : String(error) };
          }
          if (state !== undefined) {
            let hasSoftDenySink = false;
            try {
              const cluster = clusterOf(this.job.name);
              const resources = classifierResources(state.runCtx);
              hasSoftDenySink = resources.softDeny[cluster] !== undefined;
              if (plan.soft !== undefined) {
                vote = await this.#softDeny(state.runCtx, cluster, plan.soft);
              } else {
                const fn = resources[cluster];
                if (fn === undefined) {
                  vote = { fail: `no classifier/${cluster}` };
                } else {
                  const args = await this.#classifierApplyArgs();
                  vote =
                    args === undefined
                      ? { fail: "classifier did not vote" }
                      : voteOf(await applyClassifier(state.runCtx, fn, args));
                }
              }
            } finally {
              await disposeRunContext(state.runCtx);
            }

            // Step 6a -> Step 6b cascade: if Step 6a judged the action unsafe ("deny"), raise
            // `softBlock` and (when the `deny` tier allows a judge and evidence can satisfy the
            // check) run the 2-phase explicit user-intent judge (`soft-deny/<cluster>`).
            // Only escalate to `policyResult = "deny"` (which routes `onDeny: "human"` in
            // interactive auto mode) when the 6b soft-deny judge actually ran, so plain 6a-only
            // denials with no matching user-request evidence preserve `ask` tier `onDeny` behavior.
            if (
              plan.soft === undefined &&
              "decision" in vote &&
              vote.decision === "deny" &&
              hasSoftDenySink &&
              plan.escalatedSoft !== undefined &&
              canSatisfySoftDenyCheck(plan.escalatedSoft.check, {
                rounds: plan.escalatedSoft.rounds,
                unattended: plan.escalatedSoft.unattended,
              })
            ) {
              escalatedSoftBlock = true;
              const escalated = plan.escalatedSoft;
              const cluster = clusterOf(this.job.name);
              let softState;
              try {
                softState = await execState(plan.source, {
                  capabilities: [policyEnvCapability, promptIsolatedCapability, policyDecisionCapability],
                  signal: attemptAbort.signal,
                  config: {
                    privileged: plan.privileged,
                    priorTurn: plan.priorTurn,
                    quarantined: plan.quarantined,
                    policy: plan.policy,
                    riskMargin: escalated.check.margin,
                    floorJson: escalated.sections.floorJson,
                    userJson: escalated.sections.userJson,
                    callJson: escalated.sections.callJson,
                    agentAnswerJson: escalated.sections.agentAnswerJson,
                    callTier: escalated.callTier,
                    callClasses: escalated.callClasses,
                    callRules: escalated.callRules,
                    loader: classifierFiles,
                    job: this.job,
                    connectionId: plan.connection,
                    completionModel: plan.model,
                    purpose: "policy-soft-deny",
                    signal: attemptAbort.signal,
                    complete: this.scope.complete,
                    decideChoice: this.scope.decideChoice,
                    decideYesno: this.scope.decideYesno,
                  },
                });
              } catch (error) {
                vote = { fail: error instanceof Error ? error.message : String(error) };
              }
              if (softState !== undefined) {
                try {
                  vote = await this.#softDeny(softState.runCtx, cluster, escalated);
                } finally {
                  await disposeRunContext(softState.runCtx);
                }
              }
            }
          }
          if (seq !== this.#seq) {
            trace("harness:judge", `stale job=${jobId} ms=${Date.now() - started}`);
            return;
          }
          runInAction(() => {
            if (this.job.classifierResult !== null) return;
            if ("abstain" in vote) {
              trace("harness:judge", `abstain job=${jobId} ms=${Date.now() - started} ${vote.abstain}`);
              this.writeAbstain(vote.abstain, `${plan.connection}\n${plan.model}`, vote.modelResponded);
              return;
            }
            if ("fail" in vote) {
              trace("harness:judge", `fail job=${jobId} ms=${Date.now() - started} ${vote.fail}`);
              if (isJsonSchemaUnsupported(vote.fail)) {
                this.scope.schemaHaltKeys.add(`${plan.connection}\n${plan.model}`);
                this.writeFailSticky(vote.fail);
                return;
              }
              this.writeFail(vote.fail);
              return;
            }
            trace("harness:judge", `vote ${vote.decision} job=${jobId} ms=${Date.now() - started}`);
            delete this.scope.root.autoModeProblems[`${plan.connection}\n${plan.model}`];
            this.job.classifierAbstain = null;
            if (escalatedSoftBlock && vote.decision === "deny" && this.job.policyResult === "ask") {
              this.job.policyResult = "deny";
              this.job.grantedBy = null;
            }
            this.job.classifierResult = vote.decision;
            if (vote.reason !== undefined) this.job.judgeReason = vote.reason;
            if (vote.round !== undefined) this.job.softDenyRound = vote.round;
            // A license obtained only via 6b explicit user confirmation (`escalatedSoftBlock`) is single-call.
            if (!(escalatedSoftBlock && vote.decision === "allow")) {
              this.scope.remainderStore(this.job, plan.identity, vote.decision);
            }
          });
        } catch (error) {
          if (seq !== this.#seq) return;
          trace(
            "harness:judge",
            `throw job=${jobId} ms=${Date.now() - started} ${error instanceof Error ? error.message : String(error)}`,
          );
          runInAction(() => {
            const text = error instanceof Error ? error.message : String(error);
            if (isJsonSchemaUnsupported(text)) {
              this.scope.schemaHaltKeys.add(`${plan.connection}\n${plan.model}`);
              this.writeFailSticky(text);
              return;
            }
            this.writeFail(text);
          });
        } finally {
          clearTimeout(deadline);
          if (!attemptAbort.signal.aborted) attemptAbort.abort();
          if (this.#attemptAbort === attemptAbort) this.#attemptAbort = undefined;
        }
      },
      { equals: comparer.structural, fireImmediately: true },
    );
  }

  dispose(): void {
    this.#seq += 1;
    this.#lastRunKey = undefined;
    this.#clearTimer();
    this.#attemptAbort?.abort();
    this.#attemptAbort = undefined;
    this.#stop?.();
    this.#stop = undefined;
  }

  /**
   * The soft-deny rounds. The program's sink is applied with the round; the host parses and verifies
   * each vote (quote, identity of the action, risk x authorization). Round 2 runs only when round 1
   * asked for the agent's last answer, the cell allows two rounds, one exists, and a person is watching.
   */
  async #softDeny(
    runCtx: RunContext,
    cluster: ReturnType<typeof clusterOf>,
    plan: SoftDenyPlan,
  ): Promise<ClassifierVote> {
    const fn = classifierResources(runCtx).softDeny[cluster];
    if (fn === undefined) return { fail: `no soft-deny/${cluster}` };
    const parseSoft = (raw: unknown, round: 1 | 2): SoftDenyOutcome => {
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        const rec = raw as Record<string, unknown>;
        if (Object.hasOwn(rec, "quote") || Object.hasOwn(rec, ":quote")) {
          return parseSoftDenyVote(raw, round, plan.check);
        }
      }
      return verifySoftDenyDecision(raw, round, plan.check);
    };
    const first = parseSoft(await this.#applySoft(runCtx, fn, 1), 1);
    const settle = (outcome: SoftDenyOutcome, round: 1 | 2): ClassifierVote => {
      if (outcome.kind === "fail") return { fail: outcome.reason };
      if (outcome.kind === "need-agent-answer") return { decision: "deny", reason: outcome.reason, round };
      return { decision: outcome.decision, reason: outcome.reason, round: outcome.round };
    };
    if (first.kind !== "need-agent-answer") return settle(first, 1);
    if (plan.rounds === 1 || plan.unattended || !plan.hasAgentAnswer) {
      return {
        decision: "deny",
        reason: plan.hasAgentAnswer ? first.reason : "confirmation with no proposal to refer to",
        round: 1,
      };
    }
    return settle(parseSoft(await this.#applySoft(runCtx, fn, 2), 2), 2);
  }

  async #applySoft(runCtx: RunContext, fn: Parameters<typeof applyCallback>[0], round: 1 | 2): Promise<unknown> {
    return await applyClassifier(runCtx, fn, [round]);
  }

  @action
  writeFail(text: string): void {
    if (this.job.classifierResult !== null) return;
    if (text.trim() !== "") this.job.classifierAbstain = text;
    this.#recordProblem(text);
    this.job.judgeFails += 1;
    if (this.scope.closed) return;
    this.#clearTimer();
    const n = this.attempt + 1;
    this.#timer = setTimeout(
      action("judgeBackoff", () => {
        this.#timer = undefined;
        this.attempt = n;
      }),
      this.scope.backoffMs(n),
    );
  }

  @action
  writeAbstain(text: string, routeKey: string, modelResponded: boolean): void {
    if (this.job.classifierResult !== null) return;
    if (text.trim() !== "") this.job.classifierAbstain = text;
    if (modelResponded) delete this.scope.root.autoModeProblems[routeKey];
    this.job.judgeFails = JUDGE_FAILS_FINAL;
    this.#clearTimer();
  }

  @action
  writeFailSticky(text: string): void {
    if (this.job.classifierResult !== null) return;
    if (text.trim() !== "") this.job.classifierAbstain = text;
    this.#recordProblem(text);
    this.job.judgeFails = JUDGE_FAILS_FINAL;
    this.#clearTimer();
  }

  #recordProblem(text: string): void {
    if (text.trim() === "" || this.scope.closed) return;
    const route = classifierRoute(this.scope.root.kvs, {
      fallback: this.scope.judgeFallbackKvs,
      configuredModel: this.scope.judgeConfiguredModel,
    });
    this.scope.root.autoModeProblems[route.key] = text;
  }

  #clearTimer(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
