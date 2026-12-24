import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { EvalTrace } from "@here.build/arrival/provenance";
import { invariant } from "@inhuman.tools/error-with-invariant";
import { type DriverSpec, Job, walkWork, WorkContainer, WorkExpectation } from "@inhuman.tools/expectations";
import { ConnectionMiss, type DriverConnectionClass, type ExpectationDriver } from "@inhuman.tools/expectations/driver";
import { dropConnection, Orchestrator } from "@inhuman.tools/expectations/executor";
import { docTag, fail, step, trace } from "@inhuman.tools/harness-diagnostics";
import {
  AGENT_ASK,
  AGENT_SEND,
  overlayUserLayer,
  AgentCallbackJob,
  AgentCallJob,
  BotCallJob,
  CallJob,
  AgentCallNotification,
  AgentMessageJob,
  AgentNotifyJob,
  ApprovableJob,
  AskAgentSpec,
  cancelOutcomeText,
  CompletionExpectation,
  CompletionJob,
  delegatesPermissionMode,
  deskPermissionSnap,
  type DeskPermissionSnap,
  FileMutateToolJob,
  hostingTurnOf,
  isAtTip,
  type KernelDocument,
  LANE_TAINTED_CODE,
  laneTaintedError,
  McpToolExpectation,
  MCPToolJob,
  type JobStopReport,
  liveBackgroundJobs,
  permissionDeskSessionId,
  ProgrammaticJob,
  projectWorkerPermissions,
  ReACTChunk,
  type SessionDocument,
  SessionRoot,
  SessionTurn,
  SystemToolJob,
  parseGrantRows,
  type TaintedLane,
  tapeCompletion,
  ToolCallJob,
  WebExtractToolJob,
  WebSearchToolJob,
} from "@inhuman.tools/harness-model";
import { configuredCompletionModel } from "@inhuman.tools/harness-model/shared";
import {
  type CapabilityConnection,
  type CompleteRequest,
  type CompleteResult,
  connectionSupports,
  type DecideChoiceRequest,
  type DecideChoiceResult,
  type DecideYesnoRequest,
  type DecideYesnoResult,
} from "@inhuman.tools/harness-provider-sdk";
import { interpretSchemeRepl, liveModelsOf, workspaceModuleLoader } from "@inhuman.tools/harness-scheme";
import { dispatchUniversalMemoryTool } from "@inhuman.tools/plugin-offload-tingle";
import { type ToolCall } from "@inhuman.tools/tool-call-normalize";
import {
  closeTurn,
  type CloseTurnOptions,
  isCallPaused,
  joinReleased,
  schemeDeskReadonly,
  shouldSkipTurnCancel,
  type TurnEnding,
} from "@inhuman.tools/turn/agent-calls";
import {
  createTurnResolvers,
  SessionOwnershipError,
  settleDeps,
  type WorkExecutionContext,
} from "@inhuman.tools/turn/runtime";
import { refreshWriteAdmitSnap, resolveOwnedWorker, workspaceEnvOf } from "@inhuman.tools/turn/tool-runtime";
import { action, autorun, comparer, computed, reaction, runInAction, when } from "mobx";

import { pluginHookTimeoutMs } from "#harness/extensions/hook-deadline.js";
import { admitPrivateMcpTool, type NoteLog } from "#harness/extensions/index.js";
import { license, noteDenied } from "#harness/policy-processor/license.js";
import { scopes } from "#harness/policy-processor/scope.js";
import {
  hydrateMcpAlwaysAllows,
  MCP_HTTP_DRIVER,
  mcpSessionPersistAllows,
  mcpSessionPersistDenies,
} from "#harness/providers/mcp/index.js";
import {
  borrowedEnsureKey,
  memoBorrowedEnsure,
  NOUS_GATEWAY_CONNECTION_ID,
  nousGatewaySourceOf,
  secretsConnectionId,
} from "#harness/providers/nous/index.js";
import { DisposableBag } from "#harness/runtime/hba/index.js";
import { isPrivatePluginConnection, parsePrivateConnectionKey, persistJobIntent } from "#harness/runtime/index.js";
import {
  abortParkableWork,
  type CompactHost,
  dispatchedMcpSettled,
  failLeftoverApprovables,
  liveEvalWork,
  isWorkReachable,
  mcpJobOnWire,
  turnLoopStopped,
} from "#harness/session/index.js";
import { behaviorEntriesOf } from "#harness/tool-catalog/index.js";
import {
  agentGuardedCall,
  distPolicySource,
  executeSystemTool,
  type GuardedCall,
  guardedCallOf,
  behaviorEntriesThatRun,
  guardHostTool,
  inboundTurnGuard,
  loadPolicySource,
  publishPolicyError,
  cancelUnstartedTool,
  stampLicenseDeny,
  stampUnentered,
} from "#harness/tool-runtime/index.js";

import {
  type AgentRuntimeHost,
  completeCallExceptionally,
  deliverAgentMessage,
  executeAgentCall,
  executeBotCall,
  loadOpenCall,
  notifyAgentCall,
  sealCall,
  settleAgentCallback,
} from "./agent-runtime.js";
import { startAmbientCompact } from "./ambient-compact.js";
import { isParkAbort, SessionBehavior } from "./behavior-host.js";
import { loadCompactProgram } from "./compact.js";
import { CompletionFlights } from "./completion-flight.js";
import { PROJECT_LAYER_POLL_MS, readProjectAuthorization } from "./project-authorization.js";
import type { SessionDaemon } from "./SessionDaemon.js";
import { resolveCompactStrategyPath } from "../../defaults/index.js";
import { internedComplete, internedDecideChoice, internedDecideYesno } from "../../drivers/interned-complete.js";
import { pickWebExtractConnection, pickWebSearchConnection } from "../../drivers/web-search/pick.js";
import { KernelToolCatalog, sessionCatalog } from "../../toolkit/tool-table.js";
import type { KernelDaemon } from "../kernel/KernelDaemon.js";

const INTENT_NOT_PERSISTED = "intent could not be persisted";
const OUTSIDE_WORKER_CEILING = "outside worker tool ceiling";

/** Not a property alias. An early `=== false` must not narrow the getter across `await license`. */
function licenseDecisionNow(job: ToolCallJob): boolean | null {
  return job.licenseDecision;
}

export class SessionOrchestrator extends Orchestrator implements Disposable {
  declare readonly kernel: KernelDocument;
  declare readonly session: SessionDocument;
  readonly #bag = new DisposableBag();
  readonly #disposeAborts: () => void;
  readonly #jobAbort = new Map<Job, AbortController>();
  readonly #guardAbort = new Map<Job, AbortController>();
  readonly #bodyStarted = new WeakSet<Job>();
  readonly #startedJobs = new WeakSet<Job>();
  readonly #startedTurns = new WeakSet<SessionTurn>();
  #closed = false;
  /** Cutoff round → prefix key of the ambient completion still running. */
  readonly #ambientInflight = new Map<CompletionJob, string>();
  readonly #decisionAborts = new Set<AbortController>();
  readonly #flights = new CompletionFlights((req) => this.#driveCompletion(req));
  /**
   * Rounds already open at {@link activate}. Recovery does not replay them
   * (`unknown-no-replay`); honor adopts one only after `startedAtMs`.
   */
  #completionBaseline: Set<CompletionJob> | null = null;
  readonly #loggedError = new Map<string, string>();
  readonly #loggedDriver = new Map<string, string | null>();
  readonly #gatewayEnsure = new Map<string, Promise<ExpectationDriver>>();
  readonly #behavior: SessionBehavior;
  /** One-shot recipe calls whose tools an agent guard narrowed, until the worker is minted. */
  readonly #agentTools = new Map<AgentCallJob, readonly string[]>();

  get #behaviorNotes(): NoteLog {
    return this.sessionDaemon.kernel.behavior.notes;
  }

  get behaviorAgent() {
    return this.#behavior.agent;
  }

  constructor(readonly sessionDaemon: SessionDaemon) {
    super(sessionDaemon.kernel.doc, sessionDaemon.doc);
    this.#behavior = new SessionBehavior(
      sessionDaemon.kernel.behavior,
      this.session.root,
      () => sessionDaemon.project.projectId || sessionDaemon.project.path,
      sessionDaemon.kernel.catalog,
      {
        syncTools: (turn) => sessionDaemon.syncBehaviorTools(turn),
        hookTimeoutMs: () => pluginHookTimeoutMs(this.session.root.kvs, this.kernel.root.kvs),
        canApplyResults: () => this.canApplyResults,
        ownershipSignal: sessionDaemon.sessionRuntime.ownershipSignal,
        onAttached: () => sessionDaemon.onBehaviorsAttached(),
      },
    );
    const scope = scopes.get(this.session.root);
    const ownershipSignal = sessionDaemon.sessionRuntime.ownershipSignal;
    const closeScope = (): void => {
      ownershipSignal.removeEventListener("abort", closeScope);
      scope.close();
    };
    ownershipSignal.addEventListener("abort", closeScope, { once: true });
    this.#bag.add(closeScope);
    runInAction(() => {
      scope.cap = this.kernel.root.speculativePolicyProcessingTools;
      stampSessionPrograms(
        this.session.root,
        this.sessionDaemon.kernel.contour,
        this.sessionDaemon.kernel.root,
        this.kernel.root,
      );
    });
    const initialWsEnv = this.sessionDaemon.project.workspaceEnv;
    if (this.sessionDaemon.kernel.contour === "server" || initialWsEnv?.probeWriteTarget == null) {
      scope.which = () => undefined;
      scope.checkShell = async () => ({ action: "allow", findings: [] });
    }
    scope.complete = (req) => this.complete(req);
    scope.decideChoice = (req) => this.decideChoice(req);
    scope.decideYesno = (req) => this.decideYesno(req);
    scope.judgeFallbackKvs = this.kernel.root.kvs;
    scope.judgeConfiguredModel = (connectionId: string) => this.#configuredModel(connectionId);
    scope.kernelId = this.sessionDaemon.kernel.kernelId;
    scope.describeToolCall = this.sessionDaemon.kernel.describeToolCall;
    scope.onPolicyError = (text) => publishPolicyError(this.session, text);
    scope.mcpPersistAllows = (job) => {
      if (!(job instanceof MCPToolJob)) return false;
      if (isPrivatePluginConnection(job.connectionKey)) {
        const parsed = parsePrivateConnectionKey(job.connectionKey);
        const recipe = this.session.root.agent.spec.name;
        if (parsed == null || recipe === "") return false;
        const admission = admitPrivateMcpTool(
          this.sessionDaemon.kernel.catalog.pluginInstall,
          recipe,
          parsed.pluginName,
          parsed.serverName,
          job.serverToolName,
        );
        return admission.allowed && admission.approval === "allow";
      }
      return mcpSessionPersistAllows(
        job.connectionKey,
        job.serverToolName,
        this.session.root.toolAllowlist,
        this.session.root.toolBlocklist,
      );
    };
    scope.mcpPersistDenies = (job) =>
      job instanceof MCPToolJob &&
      mcpSessionPersistDenies(job.connectionKey, job.serverToolName, this.session.root.toolBlocklist);
    runInAction(() => {
      hydrateMcpAlwaysAllows(this.session.root.toolAllowlist, this.kernel.root.connections);
    });
    // The authorization table: the user layer from `config.json`, the project layer from
    // `<repo>/.inhuman/authorization.json` (tighten only). Both are re-stamped when their files change, so a
    // mid-session tightening applies to the next call.
    const projectPath = this.sessionDaemon.project.path;
    const projectRoot = this.sessionDaemon.project.root;
    const isLocalProject = this.sessionDaemon.kernel.contour === "local" && this.sessionDaemon.project.kind === "local";
    const syncAuthorization = () => {
      if (!this.canApplyResults) return;
      const session = this.session.root;
      const managedSet = this.sessionDaemon.kernel.managedAuthSetJson;
      if (session.authorizationManagedSetJson !== managedSet) session.authorizationManagedSetJson = managedSet;
      const managedRequire = this.sessionDaemon.kernel.managedAuthRequireJson;
      if (session.authorizationManagedRequireJson !== managedRequire) {
        session.authorizationManagedRequireJson = managedRequire;
      }
      const allowedModes = this.sessionDaemon.kernel.allowedPermissionModesJson;
      if (session.allowedPermissionModesJson !== allowedModes) session.allowedPermissionModesJson = allowedModes;
      // The user's own per-project overlay (kernel state) sits on the user layer: both are the user's.
      const user = overlayUserLayer(this.kernel.root.authorizationJson, projectRoot.authorizationJson);
      if (session.authorizationUserJson !== user) session.authorizationUserJson = user;
      const project = isLocalProject ? readProjectAuthorization(projectPath) : "";
      if (session.authorizationProjectJson !== project) session.authorizationProjectJson = project;
    };
    runInAction(syncAuthorization);
    const poll = isLocalProject
      ? setInterval(() => {
          if (this.activated && !this.#closed) runInAction(syncAuthorization);
        }, PROJECT_LAYER_POLL_MS)
      : undefined;
    poll?.unref();
    const stopAuthorization = reaction(
      () => (this.activated ? [this.kernel.root.authorizationJson, projectRoot.authorizationJson] : null),
      () => {
        if (!this.activated) return;
        runInAction(syncAuthorization);
      },
      { equals: comparer.structural },
    );
    // Stored grants of project, bot and global scope come from the kernel's `grants.json`.
    scope.persistentGrants = () => parseGrantRows(this.kernel.root.grantsJson);
    scope.botName = () => {
      const spec = this.session.root.agent.spec;
      return spec.name.trim() === "" ? undefined : spec.name;
    };
    const stopGrants = reaction(
      () => this.kernel.root.grantsJson,
      () => scope.reconcileGrants(),
    );
    scope.onRunStopped = (stop) => {
      publishPolicyError(this.session, `Run stopped: ${stop.reason}`);
    };
    scope.onRunNotice = (notice) => {
      publishPolicyError(this.session, notice.text);
    };
    if (poll !== undefined) this.#bag.add(() => clearInterval(poll));
    this.#bag.add(stopAuthorization);
    this.#bag.add(stopGrants);
    this.#bag.add(
      reaction(
        () => (this.activated ? this.#deskPermissionSnap() : null),
        (snap) => {
          if (snap == null || !this.canApplyResults) return;
          const desk = this.#permissionDesk();
          if (desk == null) return;
          runInAction(() => projectWorkerPermissions(this.session.root, desk));
        },
        { equals: comparer.structural, fireImmediately: true },
      ),
    );
    this.#bag.add(
      reaction(
        () => {
          if (!this.activated || this.#closed || !this.canApplyResults) return "";
          const root = this.session.root;
          if (root.findRunningTurn() != null) return "";
          const first = root.promptQueue[0];
          if (first == null) return "";
          return `${first.uuid}:${(root.kvs.connection ?? "").trim()}`;
        },
        (key) => {
          if (key === "" || !this.canApplyResults) return;
          void this.sessionDaemon.drainPromptQueue();
        },
      ),
    );
    this.#bag.add(
      reaction(
        () => {
          if (!this.activated || this.#closed || !this.canApplyResults) return "";
          const root = this.session.root;
          if (root.findRunningTurn() != null || root.promptQueue.length > 0) return "";
          const head = root.head;
          if (head == null || !isAtTip(head, root.tip)) return "";
          const connection = (root.kvs.connection ?? "").trim();
          if (connection === "") return "";
          const notices = root.pendingNotices;
          if (notices.length === 0) return "";
          return `${notices.map((note) => note.uuid).join(",")}:${connection}`;
        },
        (key) => {
          if (key === "" || !this.canApplyResults) return;
          void this.sessionDaemon.drainPendingNotices();
        },
      ),
    );
    this.#bag.add(
      autorun(() => {
        if (!this.activated || this.#closed || !this.canApplyResults) return;
        for (const job of this.#reachableJobs) {
          if (!(job instanceof SessionTurn)) continue;
          if (job.completed || job.cancelled || job.reducerExited) continue;
          if (this.#startedTurns.has(job) || this.#guardAbort.has(job) || this.#jobAbort.has(job)) continue;
          void this.#startTurn(job);
        }
      }),
    );
    // Detached tool/call/program jobs (e.g. placed directly on a `reducerExited` turn, on
    // `turn.children` outside `queue`/`doneWork`, or on `session.root.work`) have no active
    // TurnIterator/RoundPipeline owner, so dispatch them explicitly here.
    this.#bag.add(
      autorun(() => {
        if (!this.activated || this.#closed || !this.canApplyResults) return;
        for (const job of this.#reachableJobs) {
          if (!(job instanceof ToolCallJob || job instanceof ProgrammaticJob)) continue;
          if (job.completed || job.cancelled) continue;
          if (
            this.#startedJobs.has(job) ||
            this.#guardAbort.has(job) ||
            this.#jobAbort.has(job) ||
            this.#bodyStarted.has(job)
          ) {
            continue;
          }
          const parent = job.parent;
          if (parent instanceof ProgrammaticJob) continue;
          if (
            parent instanceof SessionTurn &&
            (parent.queue.includes(job) || parent.doneWork.includes(job)) &&
            !parent.reducerExited &&
            !parent.completed &&
            !parent.cancelled
          ) {
            continue;
          }
          void this.executeJob(job, this.sessionDaemon.sessionRuntime.signal);
        }
      }),
    );
    this.#disposeAborts = autorun(() => {
      if (!this.activated || !this.canApplyResults) return;
      const live = new Set(this.#reachableJobs);
      for (const [job, ac] of this.#jobAbort) {
        if (live.has(job) || ac.signal.aborted) continue;
        ac.abort();
      }
      for (const [job, ac] of this.#guardAbort) {
        if (live.has(job) || ac.signal.aborted) continue;
        ac.abort();
      }
    });
    this.#bag.add(
      autorun(() => {
        if (!this.activated || this.#closed || !this.canApplyResults) return;
        const reachable = this.#reachableJobs;
        for (const job of this.inFlightJobs()) {
          if (!(job instanceof SessionTurn) || job.reducerExited || reachable.includes(job)) continue;
          failLeftoverApprovables(job, (leaf) => this.#abortLeaf(leaf), this.sessionDaemon.kernel.catalog);
        }
      }),
    );
    // Honor refuses an unstamped completion (`shouldHonor`). An executor would
    // stamp `orchestrationResult` or `completed` on every historical round.
    // Snapshot at activate is the recovery set; only a round that appears after
    // that is a new attempt, including an isolated `.prompt`.
    this.#bag.add(
      reaction(
        () => this.activated,
        (activated) => {
          if (!activated || this.#completionBaseline !== null) return;
          this.#completionBaseline = new Set(this.#openUnstartedCompletions());
        },
      ),
    );
    this.#bag.add(
      reaction(
        () => this.#openUnstartedCompletions(),
        (jobs) => {
          const baseline = this.#completionBaseline;
          if (baseline === null) return;
          for (const job of jobs) {
            if (baseline.has(job)) continue;
            baseline.add(job);
            const expectation = job.expectation;
            void this.complete(completionRequest(expectation)).catch((error: unknown) => {
              if (!this.canApplyResults || expectation.isDone || this.#flights.aborted(expectation)) return;
              expectation.fail("crash", error instanceof Error ? error.message : String(error), "null");
            });
          }
        },
        { equals: comparer.shallow },
      ),
    );
    this.#bag.add(
      autorun(() => {
        if (!this.activated || this.#closed) return;
        for (const name of Object.keys(this.drivers)) {
          const spec = this.drivers[name];
          if (spec === undefined) continue;
          if (!this.#loggedDriver.has(name)) {
            this.#loggedDriver.set(name, "");
            step(`driver ${name}`);
          }
          if (spec.readyState === "ready" && this.#loggedDriver.get(name) !== "ready") {
            this.#loggedDriver.set(name, "ready");
            step(`driver ${name} ready`);
          }
          if (spec.readyState === "failed") {
            const detail = spec.error === "" ? "failed" : spec.error;
            if (this.#loggedError.get(`driver:${name}`) !== detail) {
              this.#loggedError.set(`driver:${name}`, detail);
              fail(`driver ${name}`, detail);
            }
          }
        }
        for (const connectionId of Object.keys(this.connections)) {
          const spec = this.connections[connectionId];
          if (spec === undefined) continue;
          // Catalog is report. Honor ensures a wire when work names it.
          const live = spec.live;
          const models = Array.isArray(live.models) ? live.models.map(String) : [];
          const can = spec.driver?.abilityClaim ?? [];
          const liveSig = `${spec.readyState}|${can.join(",")}|${models.length}|${models.slice(0, 8).join(",")}`;
          if (this.#loggedError.get(`live:${connectionId}`) !== liveSig) {
            this.#loggedError.set(`live:${connectionId}`, liveSig);
            const authoring = spec.document;
            const transport = this.kernel;
            step(
              `kernel live: connection=${connectionId} readyState=${spec.readyState} can=${can.join(",") || "(none)"} models=${models.length} ${models.length === 0 ? "(none)" : models.slice(0, 8).join(",")} shadow=${docTag(authoring)} main=${docTag(transport)} sameDoc=${authoring === transport}`,
            );
          }
          if (spec.readyState !== "failed") continue;
          const detail = spec.error === "" ? "failed" : spec.error;
          if (this.#loggedError.get(connectionId) === detail) continue;
          this.#loggedError.set(connectionId, detail);
          fail(`connection ${connectionId}`, detail);
        }
      }),
    );
    this.#bag.add(
      reaction(
        () => (this.activated ? (this.session.root.kvs.connection ?? "").trim() : ""),
        (id) => {
          if (!this.activated || this.#closed || id === "" || this.connections[id] === undefined) return;
          void this.ensure(id);
        },
        { fireImmediately: true },
      ),
    );
  }

  @computed
  get #reachableJobs(): Job[] {
    const root = this.session.root;
    const jobs = new Set<Job>();
    if (root instanceof Job) {
      if (typeof this.session.registerNode === "function") this.session.registerNode(root);
      jobs.add(root);
    }
    if (root instanceof WorkContainer) {
      for (const node of walkWork(root)) {
        if (typeof this.session.registerNode === "function") this.session.registerNode(node);
        if (node instanceof Job) jobs.add(node);
      }
    }
    return [...jobs];
  }

  /** In-flight claimed Jobs (handler has not `finally`'d). */
  inFlightJobs(): Iterable<Job> {
    return this.#jobAbort.keys();
  }

  /** Abort an in-flight job or pending guard. No-op if not claimed here. */
  abortJob(job: Job, reason?: unknown): void {
    this.#guardAbort.get(job)?.abort(reason);
    this.#jobAbort.get(job)?.abort(reason);
  }

  #resolveWorkspacePath(rawPath: string): string | null {
    const wsEnv = workspaceEnvOf(this.session.root);
    const base = wsEnv?.logicalRoot.trim() || this.session.root.path.trim();
    if (base === "") return null;
    const absTarget = resolve(base, rawPath);
    const canonical = wsEnv?.resolveCanonicalPathSync?.(absTarget);
    if (canonical != null) return canonical;
    const parent = dirname(absTarget);
    const canonicalParent = wsEnv?.resolveCanonicalPathSync?.(parent);
    if (canonicalParent != null) return resolve(canonicalParent, basename(absTarget));
    return absTarget;
  }

  #recordCrash(job: Job, phase: "license" | "body", error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    job.crash = `${phase}: ${detail === "" ? "unknown error" : detail}`;
    try {
      this.#stampCrash(job, phase, detail);
    } catch {
      /* the crash fact is already on the job; the receipt is best effort */
    }
  }

  #settleLaneTainted(job: ToolCallJob | ProgrammaticJob, prior: TaintedLane): void {
    if (job.completed || job.cancelled || this.#bodyStarted.has(job)) return;
    const name = job instanceof ToolCallJob ? job.name : job.toolName;
    const text = laneTaintedError(name, prior).message;
    runInAction(() => {
      if (job instanceof ToolCallJob) {
        scopes.get(this.session.root).release(job);
        if (job instanceof CallJob) stampUnentered(job, { ok: false, text });
        else job.outcomeSnap = { ok: false, text, code: LANE_TAINTED_CODE };
        if (job instanceof MCPToolJob && !job.expectation.isDone) job.expectation.fail("crash", text, "null");
      } else {
        job.outcomeSnap ??= { ok: false, text, code: LANE_TAINTED_CODE };
      }
      job.orchestrationResult = false;
      job.markComplete();
    });
  }

  #canSpeculatePolicy(job: ToolCallJob): boolean {
    if (job.commFirst || job.isSideChannel || job.policyResult !== null) return false;
    if (job.name === "job_stop" || job.name === "context_recall") return false;
    if (job instanceof AgentCallbackJob || job instanceof AgentNotifyJob || job instanceof AgentMessageJob)
      return false;
    if (
      job instanceof SystemToolJob &&
      behaviorEntriesThatRun(behaviorEntriesOf(this.session.root), (wire) =>
        sessionCatalog(this.session.root)?.catalogEntry(wire),
      ).some((row) => row.wireName === job.name)
    ) {
      return false;
    }
    const agent = this.#behavior.agent;
    if (agent != null && !agent.empty) {
      const call = this.#guardedCall(job);
      if (call != null && agent.selects(call.point, call.paths)) return false;
    }
    return true;
  }

  async #licenseForJob(job: ToolCallJob | ProgrammaticJob): Promise<boolean> {
    if (job instanceof ProgrammaticJob || job instanceof AgentCallbackJob || job instanceof AgentNotifyJob) {
      return true;
    }
    if (job instanceof AgentMessageJob) return this.#license(job);
    return this.#guardTool(job);
  }

  /**
   * Explicit linear execution of one tool or program job (no reactive `registerExecutor`).
   * Called from `RoundPipeline` (via `TurnResolvers.work`) and from `scheme_repl` inner leaves.
   */
  async executeJob(
    job: ToolCallJob | ProgrammaticJob,
    signal: AbortSignal,
    ctx?: WorkExecutionContext,
  ): Promise<"settled" | "aborted"> {
    if (!this.canApplyResults || signal.aborted) return "aborted";
    if (job.completed || job.cancelled) return "settled";
    this.#startedJobs.add(job);
    if (job.orchestrationResult === false) {
      runInAction(() => {
        if (this.canApplyResults && !job.completed && !job.cancelled) job.markComplete();
      });
      return "settled";
    }
    let releasedWatch: (Promise<void> & { cancel(): void }) | undefined;
    if (ctx !== undefined) {
      // Watch reactively so flipping `job.background = true` mid-flight still releases the round pipeline.
      releasedWatch = when(() => job.background && joinReleased(job, this.sessionDaemon.kernel.catalog));
      void releasedWatch.then(
        () => ctx.onReleased(),
        () => {},
      );
    }
    let speculated = false;
    const releaseSpeculated = (): void => {
      if (!speculated || !(job instanceof ToolCallJob)) return;
      speculated = false;
      scopes.get(this.session.root).release(job);
    };
    try {
      // Speculatively classify policy floor while overlapping deps settle (bounded by
      // `scope.cap = speculativePolicyProcessingTools`). Execution still waits on `settleDeps`,
      // lane tainting suppresses approval/intent/body post-deps, and human approval stays
      // serialized via `SequenceJob.approvalHead`.
      if (
        job instanceof ToolCallJob &&
        job.orchestrationResult === null &&
        ctx !== undefined &&
        ctx.deps.length > 0 &&
        ctx.isTainted() === null &&
        this.#canSpeculatePolicy(job)
      ) {
        scopes.get(this.session.root).admit(job);
        speculated = true;
      }

      if (ctx !== undefined && ctx.deps.length > 0) {
        const waited = await settleDeps(ctx.deps, signal);
        if (waited === "aborted" || !this.canApplyResults || signal.aborted) {
          releaseSpeculated();
          return "aborted";
        }
      }
      if (job.completed || job.cancelled) {
        releaseSpeculated();
        return "settled";
      }

      const taintedAfterDeps = ctx?.isTainted() ?? null;
      if (taintedAfterDeps !== null) {
        releaseSpeculated();
        this.#settleLaneTainted(job, taintedAfterDeps);
        return "settled";
      }

      // Re-evaluate speculated path-based floor verdicts after overlapping deps settle so
      // a predecessor (e.g. shell creating a symlink to a protected file) cannot leave a stale allow.
      if (
        speculated &&
        job instanceof ToolCallJob &&
        (job.authCluster === "read" || job.authCluster === "write") &&
        job.policyResult !== null &&
        job.policyResult !== "block" &&
        job.humanApprove === null
      ) {
        job.stampPolicy(null, null, null);
      }

      // Refresh `writeFileAdmitSnap` strictly AFTER `await settleDeps(deps)` so
      // `priorContent` and the overwrite gate reflect real post-dependency disk state.
      if (job instanceof FileMutateToolJob && job.orchestrationResult === null) {
        const refuse = refreshWriteAdmitSnap(job, this.session.root);
        if (refuse !== null) {
          releaseSpeculated();
          runInAction(() => {
            if (!this.canApplyResults || job.completed || job.cancelled) return;
            job.outcomeSnap = { ok: false, text: refuse };
            job.orchestrationResult = false;
            job.markComplete();
          });
          ctx?.markTainted(job.name);
          return "settled";
        }
      }

      // Phase 1: guard / license (skipped on recovery when `orchestrationResult === true`).
      if (job.orchestrationResult === null) {
        const guardAc = new AbortController();
        this.#guardAbort.set(job, guardAc);
        const onOuterAbort = () => guardAc.abort(signal.reason);
        signal.addEventListener("abort", onOuterAbort, { once: true });
        const unsubTaint =
          ctx?.onTainted((prior) => {
            if (this.#bodyStarted.has(job) || job.completed || job.cancelled) return;
            this.#settleLaneTainted(job, prior);
            guardAc.abort("lane_tainted");
          }) ?? (() => {});
        try {
          const ok = await this.#licenseForJob(job);
          releaseSpeculated();
          if (!this.canApplyResults) return "aborted";
          if (job.completed || job.cancelled) return "settled";
          if (guardAc.signal.aborted) return signal.aborted ? "aborted" : "settled";
          const taintedAfterLicense = ctx?.isTainted() ?? null;
          if (taintedAfterLicense !== null) {
            this.#settleLaneTainted(job, taintedAfterLicense);
            return "settled";
          }
          runInAction(() => {
            if (!this.canApplyResults || job.orchestrationResult !== null || job.completed || job.cancelled) return;
            job.orchestrationResult = ok;
            if (!ok) job.markComplete();
          });
          if (!ok) return "settled";
        } catch (error) {
          releaseSpeculated();
          if (!this.canApplyResults || guardAc.signal.aborted) return signal.aborted ? "aborted" : "settled";
          runInAction(() => {
            if (job.orchestrationResult !== null || job.completed || job.cancelled) return;
            this.#recordCrash(job, "license", error);
            job.orchestrationResult = false;
            job.markComplete();
          });
          return "settled";
        } finally {
          unsubTaint();
          signal.removeEventListener("abort", onOuterAbort);
          this.#guardAbort.delete(job);
        }
      } else {
        releaseSpeculated();
      }

      if (!this.canApplyResults || signal.aborted) return "aborted";
      if (job.completed || job.cancelled || job.orchestrationResult !== true) return "settled";
      if (this.#bodyStarted.has(job)) {
        return waitUntil(() => joinReleased(job, this.sessionDaemon.kernel.catalog), signal);
      }

      const taintedBeforeBody = ctx?.isTainted() ?? null;
      if (taintedBeforeBody !== null) {
        this.#settleLaneTainted(job, taintedBeforeBody);
        return "settled";
      }

      // Phase 2: body execution (durable pre-dispatch intent flush runs inside `#bodyRefused`).
      this.#bodyStarted.add(job);
      action(() => {
        job.markStarted();
      })();
      const execAc = new AbortController();
      this.#jobAbort.set(job, execAc);
      // Park must not abort an already-dispatched MCP call or held eval job while waiting for settlement.
      const onOuterBodyAbort = () => {
        if (isParkAbort(signal) && job instanceof MCPToolJob && mcpJobOnWire(job)) return;
        if (isParkAbort(signal) && liveEvalWork(this.session.root).has(job)) return;
        execAc.abort(signal.reason);
      };
      signal.addEventListener("abort", onOuterBodyAbort, { once: true });
      if (signal.aborted) onOuterBodyAbort();
      const bodySignal = execAc.signal;
      const sealOnReturn =
        job instanceof AgentCallbackJob || job instanceof AgentNotifyJob || job instanceof AgentMessageJob;
      let crashed = false;
      try {
        await this.#runJobBody(job, bodySignal, ctx);
      } catch (error) {
        if (!this.canApplyResults || bodySignal.aborted || job.completed || job.cancelled) {
          return signal.aborted ? "aborted" : "settled";
        }
        action(() => this.#recordCrash(job, "body", error))();
        crashed = true;
      } finally {
        signal.removeEventListener("abort", onOuterBodyAbort);
        action(() => {
          if (this.canApplyResults && (sealOnReturn || crashed) && !job.completed && !job.cancelled) {
            job.markComplete();
          }
          this.#jobAbort.delete(job);
        })();
      }
      return signal.aborted && !job.completed ? "aborted" : "settled";
    } finally {
      releaseSpeculated();
      releasedWatch?.cancel();
    }
  }

  async #runJobBody(
    job: ToolCallJob | ProgrammaticJob,
    signal: AbortSignal,
    ctx?: WorkExecutionContext,
  ): Promise<void> {
    if (job instanceof ProgrammaticJob) {
      await this.#runProgram(job, signal);
      return;
    }
    if (job instanceof BotCallJob) {
      try {
        await executeBotCall(job, this.#agentHost());
      } catch (error) {
        if (this.canApplyResults) sealCall(job, "error", error instanceof Error ? error.message : String(error));
      } finally {
        if (this.canApplyResults) {
          await waitUntil(() => job.completed, signal);
          if (this.canApplyResults) await this.#finishCall(job, signal);
        }
      }
      return;
    }
    if (job instanceof AgentCallJob) {
      try {
        await executeAgentCall(job, this.#agentHost(), this.#agentTools.get(job), signal);
      } catch (error) {
        if (this.canApplyResults) sealCall(job, "error", error instanceof Error ? error.message : String(error));
      } finally {
        if (this.canApplyResults) {
          await waitUntil(() => job.completed, signal);
          if (this.canApplyResults) await this.#finishCall(job, signal);
        }
      }
      return;
    }
    if (job instanceof AgentCallbackJob) {
      if (await this.#bodyRefused(job, signal, ctx)) return;
      await settleAgentCallback(job, this.#agentHost(), (node) => this.#abortWork(node));
      return;
    }
    if (job instanceof AgentNotifyJob) {
      if (await this.#bodyRefused(job, signal, ctx)) return;
      notifyAgentCall(job, this.#agentHost());
      return;
    }
    if (job instanceof AgentMessageJob) {
      if (await this.#bodyRefused(job, signal, ctx)) return;
      await deliverAgentMessage(job, this.#agentHost(), signal);
      return;
    }
    if (job instanceof WebSearchToolJob || job instanceof WebExtractToolJob) {
      await this.#runWeb(job, signal, ctx);
      return;
    }
    if (job instanceof MCPToolJob) {
      if (await this.#bodyRefused(job, signal, ctx)) return;
      try {
        await this.#runMcp(job, signal);
      } finally {
        if (this.canApplyResults) await this.#behavior.finishTool(job, signal);
      }
      return;
    }
    if (!(job instanceof SystemToolJob)) return;
    // SystemToolJob / FileMutateToolJob
    signal = this.#ownedSignal(signal);
    if (await this.#bodyRefused(job, signal, ctx)) return;
    try {
      await this.sessionDaemon.kernel.runInStoreContext(
        () =>
          executeSystemTool(job, signal, {
            canApplyResults: () => this.canApplyResults,
            shellTailBytes: this.kernel.root.shellTailBytes,
            stopJob: async (jobId): Promise<JobStopReport> => {
              const nodes = this.session.root.motionWork();
              const id = jobId.trim();
              if (id === "") return { ok: true, value: { jobs: await liveBackgroundJobs(nodes) } };
              for (const node of nodes) {
                if (!(node instanceof ProgrammaticJob || node instanceof CallJob || node instanceof SystemToolJob))
                  continue;
                if (!node.isTrackedBackground || node.toolCallId !== id) continue;
                if (node.completed) return { ok: true, value: { job_id: id, status: "completed" } };
                if (node.cancelled) return { ok: true, value: { job_id: id, status: "cancelled" } };
                this.#abortWork(node);
                return { ok: true, value: { job_id: id, status: "cancelled" } };
              }
              return { ok: true, value: { job_id: id, status: "absent" } };
            },
          }),
        this.session.root.sessionId,
      );
    } finally {
      if (this.canApplyResults) {
        await this.#behavior.finishTool(job, signal);
        if (this.canApplyResults && !job.completed && !job.cancelled) job.markComplete();
      }
    }
  }

  async #runProgram(job: ProgrammaticJob, signal: AbortSignal): Promise<void> {
    signal = this.#ownedSignal(signal);
    if (!(await this.#waitEvalAdmission(signal))) return;
    if (!this.canApplyResults) return;
    const catalog = sessionCatalog(this.session.root) ?? new KernelToolCatalog();
    const wsEnv = workspaceEnvOf(this.session.root);
    const readModuleFile = wsEnv?.readModuleFile;
    const canApply = () => this.canApplyResults;
    const loadSource =
      readModuleFile != null
        ? (moduleRoot: string, targetJob: ProgrammaticJob) =>
            workspaceModuleLoader(readModuleFile, moduleRoot, targetJob, canApply)
        : undefined;
    const replRoot = readModuleFile != null ? wsEnv!.logicalRoot : "";
    await this.sessionDaemon.kernel.runInStoreContext(
      () =>
        interpretSchemeRepl(job, {
          canApplyResults: () => this.canApplyResults,
          catalog,
          root: replRoot,
          ...(loadSource === undefined ? {} : { loadSource }),
          signal,
          sessionId: this.session.root.sessionId,
          observe: (run) => {
            const evalTrace = new EvalTrace();
            evalTrace.withAutoBindings();
            return run(evalTrace);
          },
          readonly: schemeDeskReadonly(
            this.session.root,
            enclosingCallOf(this.sessionDaemon.kernel, this.session.root, job),
          ),
          session: this.session.root,
          doors: this.sessionDaemon.doors,
          extraCapabilities: this.sessionDaemon.project.pluginEnvCapabilities,
          evalProgram: (hostingTurnOf(this.session.root, job) ?? this.session.root.head)?.evalSpec != null,
          connectionId: this.session.root.kvs.connection?.trim() || undefined,
          completionModel: this.session.root.kvs.model?.trim() || undefined,
          complete: async (req) => {
            try {
              return await this.complete(req);
            } catch (error) {
              if (error instanceof ConnectionMiss) throw new TypeError(error.message);
              throw error;
            }
          },
          connectionModels: (name) => {
            const spec = this.sessionDaemon.kernel.doc.root.connections[name];
            invariant(spec != null, `unknown connection ${name}`);
            return liveModelsOf(spec);
          },
          admit: (call: ToolCall) => {
            if (!this.canApplyResults) throw new SessionOwnershipError();
            return this.sessionDaemon.project.toolCalls.admit(call, catalog, {
              session: this.session.root,
              loadAgentCall: (uuid) => loadOpenCall(this.sessionDaemon.kernel, this.session.root, uuid),
            });
          },
          execute: async (leaf, leafSignal) => {
            await this.executeJob(leaf, leafSignal);
          },
          abort: (leaf: ApprovableJob, reason?: unknown) => this.#abortLeaf(leaf, reason),
          notify: (note: AgentCallNotification) => {
            if (!this.canApplyResults) return;
            const call = enclosingCallOf(this.sessionDaemon.kernel, this.session.root, job);
            if (call != null) {
              call.notifications.push(note);
              return;
            }
            job.notifications.push(note);
          },
        }),
      this.session.root.sessionId,
    );
  }

  async #startTurn(turn: SessionTurn): Promise<void> {
    if (!this.canApplyResults || turn.completed || turn.cancelled || turn.reducerExited) return;
    if (this.#startedTurns.has(turn)) return;
    if (turn.orchestrationResult === false) {
      runInAction(() => {
        if (this.canApplyResults && !turn.completed && !turn.cancelled) turn.markComplete();
      });
      return;
    }
    if (turn.orchestrationResult === null) {
      try {
        const guard = inboundTurnGuard(turn);
        if (typeof guard === "boolean") {
          runInAction(() => {
            if (turn.orchestrationResult === null) turn.orchestrationResult = guard;
          });
        } else {
          const guardAc = new AbortController();
          this.#guardAbort.set(turn, guardAc);
          try {
            const res = await guard;
            if (!this.canApplyResults || turn.completed || turn.cancelled || turn.reducerExited) return;
            if (guardAc.signal.aborted) {
              if (!this.#reachableJobs.includes(turn)) closeTurn(turn, { kind: "rewound" }, this.#closeOptions());
              return;
            }
            runInAction(() => {
              if (turn.orchestrationResult === null) turn.orchestrationResult = res;
            });
          } finally {
            this.#guardAbort.delete(turn);
          }
        }
      } catch (error) {
        if (!this.canApplyResults) return;
        runInAction(() => {
          this.#recordCrash(turn, "license", error);
          turn.orchestrationResult = false;
          turn.markComplete();
        });
        return;
      }
    }
    if (
      !this.canApplyResults ||
      turn.orchestrationResult !== true ||
      turn.completed ||
      turn.cancelled ||
      turn.reducerExited
    ) {
      return;
    }
    this.#startedTurns.add(turn);
    this.#bodyStarted.add(turn);
    this.sessionDaemon.coreFsm.ensureTurn(turn.uuid);
    action(() => {
      turn.markStarted();
    })();
    const ac = new AbortController();
    this.#jobAbort.set(turn, ac);
    const signal = AbortSignal.any([ac.signal, this.sessionDaemon.sessionRuntime.signal]);
    try {
      // Wait one microtask (matching the old `#startExecute` seam) so synchronous
      // `root.head = a; root.head = b` lets `a` observe rewound close cleanly.
      await Promise.resolve();
      if (!this.canApplyResults || turn.reducerExited) return;
      if (!this.#reachableJobs.includes(turn)) {
        closeTurn(turn, { kind: "rewound" }, this.#closeOptions());
        return;
      }
      // Any other abort runs the close below; the iterator stops at once.
      if (!(await this.#waitEvalAdmission(signal)) && isParkAbort(signal)) return;
      if (!this.canApplyResults || turn.reducerExited) return;
      // Rewound away before it ran. Its close touches only itself: the steers and holds belong to the live head.
      if (!this.#reachableJobs.includes(turn)) {
        closeTurn(turn, { kind: "rewound" }, this.#closeOptions());
        return;
      }
      const session = this.session.root;
      const toolCalls = this.sessionDaemon.project.toolCalls;
      let broke = "";
      try {
        const connectionId = session.kvs.connection?.trim() ?? "";
        const model = session.kvs.model?.trim() ?? "";
        trace("harness:turn", `open ${turn.uuid} connection=${connectionId || "(none)"} model=${model || "(none)"}`);
        await this.sessionDaemon.kernel.runInStoreContext(
          () =>
            this.sessionDaemon.sessionRuntime.run(
              turn,
              {
                session,
                resolvers: createTurnResolvers({
                  complete: (req) => this.complete(req),
                  join: (job, abort, ctx) => this.executeJob(job, abort, ctx),
                  compactHost: () => this.#compactHost(turn, session, connectionId, model),
                }),
                notes: this.#behaviorNotes,
                diagnostics: { step, trace, fail },
                compactKeepTurns: this.kernel.root.compactKeepTurns,
                hardCompactTrigger: this.kernel.root.compactTriggers.hard,
                loopLimits: () => {
                  const root = this.kernel.root;
                  const bot = session.agent.spec.botDepth > 0;
                  return {
                    maxRounds: bot ? root.maxBotRounds : root.maxRounds,
                    lengthContinuations: root.lengthContinuations,
                  };
                },
                remoteMcp: (key) => this.kernel.root.connections[key]?.driver?.name === MCP_HTTP_DRIVER,
                resolvePath: (rawPath) => this.#resolveWorkspacePath(rawPath),
                admit: (call) => {
                  if (!this.canApplyResults) throw new SessionOwnershipError();
                  const catalog = sessionCatalog(session) ?? toolCalls.kernel.catalog;
                  const ctx = {
                    session,
                    originTurn: turn,
                    parent: turn,
                    loadAgentCall: (uuid: string) => loadOpenCall(this.sessionDaemon.kernel, session, uuid),
                  };
                  return toolCalls.admit(call, catalog, ctx);
                },
                waitInbound: (abort) => this.#inboundResumed(turn, abort, () => turnLoopStopped(turn, abort)),
                openRound: async (resumed) => {
                  const behavior = await this.#behavior.enterTurn(turn, resumed, signal);
                  return (
                    behavior != null &&
                    !turnLoopStopped(turn, signal) &&
                    (await this.#behavior.openRound(turn, behavior))
                  );
                },
                closeRound: (settle) => this.#behavior.closeRound(turn, settle),
                startAmbientCompact: (options) => {
                  void startAmbientCompact({
                    ...options,
                    complete: (req) => this.complete(req),
                    inflight: this.#ambientInflight,
                  });
                },
              },
              signal,
            ),
          this.session.root.sessionId,
        );
      } catch (error) {
        if (!this.canApplyResults) return;
        broke = error instanceof Error ? error.message : String(error);
        fail("turn", error);
      } finally {
        if (!this.canApplyResults || signal.reason === "park") this.#behavior.dropTurn(turn);
        else {
          trace("harness:turn", `close ${turn.uuid} cancel=${turn.cancelRequested} park=false`);
          try {
            await this.#behavior.leaveTurn(turn, broke || turn.broke);
          } catch (error) {
            if (this.canApplyResults) fail("turn boundary", error);
          }
          if (this.canApplyResults) {
            const ending: TurnEnding = turn.cancelRequested
              ? { kind: "cancel" }
              : (broke || turn.broke) === ""
                ? { kind: "finish" }
                : { kind: "broke", detail: broke || turn.broke };
            this.sessionDaemon.coreFsm.finishTurn(
              turn.uuid,
              ending.kind === "cancel"
                ? { kind: "cancelled", reason: "user" }
                : ending.kind === "finish"
                  ? { kind: "completed" }
                  : { kind: "failed", message: ending.detail },
            );
            closeTurn(turn, ending, this.#closeOptions());
            this.#releaseUnansweredCall(turn);
            void this.sessionDaemon.drainPromptQueue();
          }
        }
      }
    } finally {
      this.#jobAbort.delete(turn);
    }
  }

  async #runMcp(job: MCPToolJob, signal: AbortSignal): Promise<void> {
    signal = this.#ownedSignal(signal);
    if (!this.canApplyResults) return;
    if (this.#outsideWorkerCeiling(job)) {
      closeMcpFailure(job, OUTSIDE_WORKER_CEILING);
      return;
    }
    if (mcpSessionPersistDenies(job.connectionKey, job.serverToolName, this.session.root.toolBlocklist)) {
      closeMcpFailure(job, `unknown MCP tool "${job.serverToolName.trim() || job.name}"`);
      return;
    }
    if (isPrivatePluginConnection(job.connectionKey)) {
      const parsed = parsePrivateConnectionKey(job.connectionKey);
      const recipe = this.session.root.agent.spec.name;
      if (parsed == null || recipe === "") {
        closeMcpFailure(job, "private MCP tool not admitted");
        return;
      }
      const admission = admitPrivateMcpTool(
        this.sessionDaemon.kernel.catalog.pluginInstall,
        recipe,
        parsed.pluginName,
        parsed.serverName,
        job.serverToolName,
      );
      if (!admission.allowed) {
        closeMcpFailure(job, admission.reason ?? "private MCP tool not admitted");
        return;
      }
      if (job.serverToolName === "commit") {
        const requestId = job.argString("requestId");
        const open = loadOpenCall(this.sessionDaemon.kernel, this.session.root, requestId);
        if (open == null) {
          closeMcpFailure(job, "commit requestId is not an open writer Call");
          return;
        }
      }
    }
    const resumed = await this.#inboundResumed(hostingTurnOf(this.session.root, job) ?? this.session.root.head, signal);
    if (!this.canApplyResults) return;
    if (!resumed) {
      if (isParkAbort(signal)) return;
      closeMcpFailure(job, signal.aborted ? cancelOutcomeText(signal.reason) : "contribution paused");
      return;
    }
    if (signal.aborted) {
      if (isParkAbort(signal)) {
        await waitDispatchedMcp(job);
        if (this.canApplyResults) sealMcpIfSettled(job);
        return;
      }
      closeMcpFailure(job, cancelOutcomeText(signal.reason));
      return;
    }
    const key = job.connectionKey.trim();
    if (key === "") {
      const name = job.serverToolName.trim() || job.name.trim() || "mcp";
      closeMcpFailure(job, `${name}: missing MCP connection`);
      return;
    }
    if (job.dispatched && !job.completed) {
      const settled = await this.#settleLeftoverExpectation(job.expectation, key, "MCP connection", signal);
      if (!this.canApplyResults) return;
      if (settled === "settled") {
        sealMcpIfSettled(job);
        return;
      }
      if (isParkAbort(signal)) {
        await waitDispatchedMcp(job);
        if (this.canApplyResults) sealMcpIfSettled(job);
        return;
      }
      job.outcomeSnap ??= { ok: false, text: cancelOutcomeText(signal.reason) };
      this.#terminateExpectation(job.expectation);
      job.markComplete();
      return;
    }
    if (isPrivatePluginConnection(key) && this.kernel.root.connections[key] === undefined) {
      const parsed = parsePrivateConnectionKey(key);
      if (parsed?.pluginName === "offload-tingle" && parsed.serverName === "memory") {
        await this.#executeInProcessMemoryMcp(job, key, signal);
        return;
      }
    }
    const missing = this.#connectionFailure(key, "MCP connection");
    if (missing !== null) {
      closeMcpFailure(job, missing);
      return;
    }
    try {
      const instance = (await this.ensure(key)) as CapabilityConnection;
      if (!this.canApplyResults) return;
      if (!connectionSupports(instance, "mcp") || instance.callTool == null) {
        closeMcpFailure(job, `${key}: missing MCP connection`);
        return;
      }
      const args = job.args;
      if (args === null) {
        closeMcpFailure(job, "mcp: arguments");
        return;
      }
      const result = await instance.callTool({
        serverToolName: job.serverToolName,
        args,
        signal,
        onDispatch: () => {
          if (!this.canApplyResults) throw new SessionOwnershipError();
          job.dispatched = true;
        },
      });
      if (!this.canApplyResults) return;
      if (isPrivatePluginConnection(job.connectionKey) && job.serverToolName === "commit" && result.ok) {
        await this.#mirrorPrivateMemoryCommit(job.connectionKey, args, result);
        if (!this.canApplyResults) return;
      }
      job.outcomeSnap ??= result;
      await this.#behavior.finishTool(job, signal);
      if (this.canApplyResults && !job.completed && !job.cancelled) job.markComplete();
    } catch (error) {
      if (!this.canApplyResults) return;
      if (isParkAbort(signal)) {
        await waitDispatchedMcp(job);
        if (this.canApplyResults) sealMcpIfSettled(job);
        return;
      }
      if (error instanceof ConnectionMiss) {
        closeMcpFailure(job, error.code === "noconnect" ? `${key}: missing MCP connection` : error.message);
        return;
      }
      closeMcpFailure(
        job,
        signal.aborted ? cancelOutcomeText(signal.reason) : error instanceof Error ? error.message : String(error),
      );
    }
  }

  async #executeInProcessMemoryMcp(job: MCPToolJob, connectionKey: string, signal: AbortSignal): Promise<void> {
    const args = job.args;
    if (args === null) {
      closeMcpFailure(job, "mcp: arguments");
      return;
    }
    try {
      const kernel = this.sessionDaemon.kernel;
      const workspaceKey = this.sessionDaemon.project.path || this.sessionDaemon.project.projectId;
      const store = await kernel.universalMemoryStoreFor(workspaceKey);
      if (!this.canApplyResults) return;
      job.dispatched = true;
      const output = await dispatchUniversalMemoryTool(store, job.serverToolName, args, {
        workspacePath: kernel.contour === "local" ? workspaceKey : undefined,
        defaultContributionRevision: "server-universal",
        coreMap: kernel.memoryCoreMapFor(workspaceKey),
        embedQuery: async (query) => {
          const res = await kernel.embedTexts({ inputs: [query], purpose: "query", signal });
          const vec = res?.vectors[0];
          return vec && vec.length > 0 ? { vector: vec, modelId: res.model } : null;
        },
        embedDocuments: async (texts) => {
          const res = await kernel.embedTexts({ inputs: texts, purpose: "document", signal });
          return res && res.vectors.length === texts.length ? { vectors: res.vectors, modelId: res.model } : null;
        },
      });
      if (!this.canApplyResults) return;
      const payload = JSON.stringify(output);
      const result = { ok: true as const, value: payload, text: payload };
      if (!job.expectation.isDone) {
        job.expectation.succeed("settled", "done", payload, { result });
      }
      if (job.serverToolName === "commit") {
        await this.#mirrorPrivateMemoryCommit(connectionKey, args, result, { skipEmbedBackfill: true });
        if (!this.canApplyResults) return;
      }
      job.outcomeSnap ??= result;
      await this.#behavior.finishTool(job, signal);
      if (this.canApplyResults && !job.completed && !job.cancelled) job.markComplete();
    } catch (error) {
      if (!this.canApplyResults) return;
      closeMcpFailure(
        job,
        signal.aborted ? cancelOutcomeText(signal.reason) : error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * Mirror retained private MCP `commit` facts/notes into the owning plugin's `project` Scheme state
   * (`put-memory`) when declared, so cross-plugin Scheme consumers (such as `fusion`) read the
   * same cited project facts retained by programmatic workers, and optionally backfill note embeddings.
   */
  async #mirrorPrivateMemoryCommit(
    connectionKey: string,
    args: Readonly<Record<string, unknown>>,
    result: { readonly ok: boolean; readonly text?: string; readonly value?: unknown },
    options?: { readonly skipEmbedBackfill?: boolean },
  ): Promise<void> {
    const parsed = parsePrivateConnectionKey(connectionKey);
    const projectId = this.sessionDaemon.project.projectId;
    if (parsed == null || projectId === "") return;
    let committedKind = "";
    let committedFactIds: string[] = [];
    const rawPayload =
      typeof result.value === "string"
        ? result.value
        : typeof result.text === "string"
          ? result.text
          : result.value != null && typeof result.value === "object"
            ? JSON.stringify(result.value)
            : "";
    if (rawPayload.trim() !== "") {
      try {
        const row = JSON.parse(rawPayload) as { readonly kind?: unknown; readonly factIds?: unknown };
        if (typeof row.kind === "string") committedKind = row.kind;
        if (Array.isArray(row.factIds)) {
          committedFactIds = row.factIds.filter((id): id is string => typeof id === "string" && id !== "");
        }
      } catch {
        return;
      }
    }
    if (committedKind !== "retained" || committedFactIds.length === 0) return;

    if (options?.skipEmbedBackfill !== true && (this.kernel.root.kvs.embeddingMode ?? "").trim() !== "off") {
      const kernel = this.sessionDaemon.kernel;
      const workspaceKey = this.sessionDaemon.project.path || projectId;
      void (async () => {
        try {
          const store = await kernel.universalMemoryStoreFor(workspaceKey);
          const loaded = (await Promise.all(committedFactIds.map((id) => store.readNote(id)))).filter(
            (n): n is NonNullable<typeof n> => n !== null,
          );
          if (loaded.length === 0) return;
          const emb = await kernel.embedTexts({
            inputs: loaded.map((n) => `${n.summary}\n${n.body}`),
            purpose: "document",
          });
          if (emb !== null && emb.vectors.length === loaded.length) {
            await store.upsertEmbeddings(
              loaded.map((n, idx) => ({
                noteId: n.id,
                modelId: emb.model,
                vector: emb.vectors[idx]!,
              })),
            );
          }
        } catch {
          /* non-fatal background embedding backfill */
        }
      })();
    }

    const candidate = args.candidate;
    if (candidate == null || typeof candidate !== "object") return;
    const rawFacts = Array.isArray((candidate as { readonly facts?: unknown }).facts)
      ? (candidate as { readonly facts: unknown[] }).facts
      : [];
    const rawNotes = Array.isArray((candidate as { readonly notes?: unknown }).notes)
      ? (candidate as { readonly notes: unknown[] }).notes
      : [];
    if (rawFacts.length === 0 && rawNotes.length === 0) return;

    const rawEpisode = (candidate as { readonly episode?: unknown }).episode;
    const allowedRefs = new Set<string>();
    if (rawEpisode != null && typeof rawEpisode === "object") {
      const slices = (rawEpisode as { readonly slices?: unknown }).slices;
      if (Array.isArray(slices)) {
        for (const slice of slices) {
          if (slice == null || typeof slice !== "object") continue;
          const ref = (slice as { readonly ref?: Record<string, unknown> }).ref;
          if (ref == null || typeof ref !== "object") continue;
          allowedRefs.add(
            `${String(ref.sessionId ?? "")}:${String(ref.turnId ?? "")}:${String(ref.completionId ?? "")}:${String(ref.entityId ?? "")}:${String(ref.field ?? "")}:${String(ref.start ?? "")}:${String(ref.end ?? "")}`,
          );
        }
      }
    }

    const combinedItems: Array<{ readonly text: string; readonly citations: unknown }> = [];
    for (const item of rawNotes) {
      if (item == null || typeof item !== "object") continue;
      const summary =
        typeof (item as { readonly summary?: unknown }).summary === "string"
          ? (item as { readonly summary: string }).summary.trim()
          : "";
      const body =
        typeof (item as { readonly body?: unknown }).body === "string"
          ? (item as { readonly body: string }).body.trim()
          : "";
      const text = summary !== "" && body !== "" && summary !== body ? `${summary}: ${body}` : body || summary;
      combinedItems.push({ text, citations: (item as { readonly citations?: unknown }).citations });
    }
    for (const item of rawFacts) {
      if (item == null || typeof item !== "object") continue;
      const body =
        typeof (item as { readonly body?: unknown }).body === "string"
          ? (item as { readonly body: string }).body.trim()
          : "";
      combinedItems.push({ text: body, citations: (item as { readonly citations?: unknown }).citations });
    }

    for (const entry of combinedItems) {
      if (entry.text === "" || !Array.isArray(entry.citations) || entry.citations.length === 0) continue;
      const keys = entry.citations.map((ref) => {
        if (ref == null || typeof ref !== "object") return "";
        const r = ref as Record<string, unknown>;
        return `${String(r.sessionId ?? "")}:${String(r.turnId ?? "")}:${String(r.completionId ?? "")}:${String(r.entityId ?? "")}:${String(r.field ?? "")}:${String(r.start ?? "")}:${String(r.end ?? "")}`;
      });
      if (allowedRefs.size > 0 && !keys.every((k) => k !== "" && allowedRefs.has(k))) continue;
      const citation = keys[0] ?? "";
      if (citation === "") continue;
      try {
        await this.sessionDaemon.kernel.behavior.callState({
          plugin: parsed.pluginName,
          scope: "project",
          agentId: this.session.root.sessionId,
          projectId,
          method: "put-memory",
          args: { text: entry.text, citation },
        });
      } catch {
        /* plugin has no project put-memory state method or is disabled; universal DB commit stands */
      }
    }
  }

  /**
   * A paused inbound call holds its turn's work. True when the call is not
   * paused or resumed while waiting; false when it ended, stopped, or aborted.
   */
  async #inboundResumed(turn: SessionTurn | null, signal: AbortSignal, stopped = () => false): Promise<boolean> {
    const inboundId = turn?.agentRequestId.trim() ?? "";
    if (inboundId === "") return true;
    const catalog = this.sessionDaemon.kernel.catalog;
    const inbound = loadOpenCall(this.sessionDaemon.kernel, this.session.root, inboundId);
    if (inbound == null || !isCallPaused(inbound, catalog)) return true;
    await waitUntil(() => !isCallPaused(inbound, catalog) || inbound.completed || stopped(), signal);
    return !signal.aborted && !inbound.completed && !isCallPaused(inbound, catalog);
  }

  /**
   * Covering receipt before BODY. Failed write is not dispatch. Recheck
   * cancel after the receipt — local mutation is not a receipt.
   */
  async #gateIntent(
    job: Job,
    signal: AbortSignal,
  ): Promise<{ readonly dispatch: true } | { readonly dispatch: false; readonly persistFailed: boolean }> {
    if (!this.canApplyResults) return { dispatch: false, persistFailed: false };
    const gate = await persistJobIntent(() => this.sessionDaemon.kernel.flushSession(this.session), job);
    if (!this.canApplyResults) return { dispatch: false, persistFailed: false };
    if (!gate.ok) return { dispatch: false, persistFailed: true };
    if (
      job.cancelled ||
      job.completed ||
      signal.aborted ||
      hostingTurnOf(this.session.root, job)?.cancelRequested === true
    ) {
      return { dispatch: false, persistFailed: false };
    }
    return { dispatch: true };
  }

  /**
   * A BODY the gate refused still settles and runs its finish step, so the
   * turn's join returns. A park leaves the job open for the next wrap.
   */
  async #bodyRefused(job: ToolCallJob, signal: AbortSignal, ctx?: WorkExecutionContext): Promise<boolean> {
    const intent = await this.#gateIntent(job, signal);
    if (!this.canApplyResults) return true;
    if (intent.dispatch) {
      const tainted = ctx?.isTainted() ?? null;
      if (tainted !== null) {
        this.#settleLaneTainted(job, tainted);
        await this.#behavior.finishTool(job, signal);
        return true;
      }
      return false;
    }
    if (!job.completed && (intent.persistFailed || !isParkAbort(signal))) {
      const text = intent.persistFailed ? INTENT_NOT_PERSISTED : cancelOutcomeText(signal.reason);
      job.outcomeSnap ??= { ok: false, text };
      if (job instanceof MCPToolJob && !job.expectation.isDone) job.expectation.fail("crash", text, "null");
      job.markComplete();
    }
    await this.#behavior.finishTool(job, signal);
    return true;
  }

  /** The two web tools differ only in their argument, their connection pick, and the call. */
  async #runWeb(
    job: WebSearchToolJob | WebExtractToolJob,
    signal: AbortSignal,
    ctx?: WorkExecutionContext,
  ): Promise<void> {
    signal = this.#ownedSignal(signal);
    if (await this.#bodyRefused(job, signal, ctx)) return;
    if (!this.canApplyResults) return;
    const web =
      job instanceof WebSearchToolJob
        ? {
            name: "web_search",
            ability: "web-search" as const,
            missing: job.query === "" ? "query is required — call web_search again with the text to search for" : "",
            pick: pickWebSearchConnection,
            call: (instance: CapabilityConnection) =>
              instance.webSearch?.({ query: job.query, limit: job.limit, signal }),
          }
        : {
            name: "web_extract",
            ability: "web-extract" as const,
            missing: job.url === "" ? "url is required — call web_extract again with the page url" : "",
            pick: pickWebExtractConnection,
            call: (instance: CapabilityConnection) =>
              instance.webExtract?.({ url: job.url, charLimit: job.charLimit, signal }),
          };
    try {
      if (this.#outsideWorkerCeiling(job)) {
        job.outcomeSnap ??= { ok: false, text: OUTSIDE_WORKER_CEILING };
        return;
      }
      if (signal.aborted) {
        job.outcomeSnap ??= { ok: false, text: cancelOutcomeText(signal.reason) };
        return;
      }
      if (web.missing !== "") {
        job.outcomeSnap ??= { ok: false, text: `${web.name}: ${web.missing}` };
        return;
      }
      const key = web.pick(this.kernel.root);
      if (key === null) {
        job.outcomeSnap ??= {
          ok: false,
          text: `${web.name}: no ${web.ability} connection — /connect a provider or leave the keyless ring on`,
        };
        return;
      }
      job.connectionKey = key;
      if (job.expectation.startedAtMs == null) job.expectation.connectionId = key;
      const leftoverExpectation = job.expectation;
      if (leftoverExpectation.startedAtMs != null && !leftoverExpectation.isDone) {
        const settled = await this.#settleLeftoverExpectation(
          leftoverExpectation,
          key,
          `${web.ability} connection`,
          signal,
        );
        if (!this.canApplyResults) return;
        if (settled === "aborted") {
          job.outcomeSnap ??= { ok: false, text: cancelOutcomeText(signal.reason) };
          this.#terminateExpectation(leftoverExpectation);
        }
        return;
      }
      try {
        const instance = (await this.ensure(key)) as CapabilityConnection;
        if (!this.canApplyResults) return;
        const found = connectionSupports(instance, web.ability) ? await web.call(instance) : undefined;
        if (!this.canApplyResults) return;
        job.outcomeSnap ??= found ?? { ok: false, text: `${web.name}: intern failed` };
      } catch (error) {
        if (!this.canApplyResults) return;
        job.outcomeSnap ??= {
          ok: false,
          text: signal.aborted
            ? cancelOutcomeText(signal.reason)
            : error instanceof Error
              ? error.message
              : String(error),
        };
      }
    } finally {
      if (this.canApplyResults) {
        await this.#behavior.finishTool(job, signal);
        if (this.canApplyResults) this.#sealWebJob(job);
      }
    }
  }

  /** A named worker runs only the tools its catalog lists. */
  #outsideWorkerCeiling(job: ToolCallJob): boolean {
    const root = this.session.root;
    return root.agent.spec.name !== "" && sessionCatalog(root)?.catalogEntry(job.name) == null;
  }

  /** Why `key` cannot serve, or null while it may. */
  #connectionFailure(key: string, what: string): string | null {
    const spec = this.connections[key];
    if (spec === undefined) return `${key}: missing ${what}`;
    if (spec.readyState === "failed") return spec.error === "" ? `${key}: failed` : spec.error;
    return null;
  }

  /**
   * An expectation an earlier wrap started settles on its own; it fails here only when
   * its connection is gone. Aborted leaves the expectation to the caller.
   */
  async #settleLeftoverExpectation(
    expectation: WorkExpectation,
    key: string,
    what: string,
    signal: AbortSignal,
  ): Promise<"settled" | "aborted"> {
    const settled = await waitUntil(() => expectation.isDone || this.#connectionFailure(key, what) !== null, signal);
    if (!this.canApplyResults) return "aborted";
    if (settled === "aborted") return settled;
    const detail = this.#connectionFailure(key, what);
    if (detail !== null && !expectation.isDone) expectation.fail("crash", detail, "null");
    return settled;
  }

  #sealWebJob(job: WebSearchToolJob | WebExtractToolJob): void {
    if (job.completed || job.cancelled) return;
    if ((job.receiptJson != null && job.receiptJson !== "") || job.expectation.isDone) {
      job.markComplete();
    }
  }

  /**
   * Guard phase of a host tool. The session's plugin guards wrap the license:
   * a guard may refuse, answer without running the tool, or narrow the
   * arguments, which are written back before the license judges them.
   * Pre hooks run once the call is licensed.
   */
  async #guardTool(job: ToolCallJob): Promise<boolean> {
    if (!this.canApplyResults) return false;
    // Origin-aware door. Scheme inner admits and RPC/statusline still enter
    // here as model until those callers pass their origin through this path.
    const result = await guardHostTool({
      job,
      signal: this.#behavior.signalFor(job),
      stopped: () => !this.canApplyResults || !isWorkReachable(this.session.root, job),
      origin: "model",
      hookTimeoutMs: pluginHookTimeoutMs(this.session.root.kvs, this.kernel.root.kvs),
      agent: this.#behavior.agent,
      behaviorEntries: behaviorEntriesThatRun(behaviorEntriesOf(this.session.root), (wire) =>
        sessionCatalog(this.session.root)?.catalogEntry(wire),
      ),
      guardedCall: (leaf) => this.#guardedCall(leaf),
      license: (leaf) => this.#license(leaf),
      turnId: (hostingTurnOf(this.session.root, job) ?? this.session.root.head)?.uuid ?? "",
      narrowAgent: (leaf, tools) => this.#narrowAgent(leaf, tools),
      onUnentered: (leaf, outcome) => {
        if (this.canApplyResults) stampUnentered(leaf, outcome);
      },
      onProblem: (what, error) => this.#behavior.problem(what, error),
      onReport: (leaf, outcome) => this.#behavior.toolReport(leaf, outcome),
    });
    if (!this.canApplyResults) {
      result.opened?.abandon();
      return false;
    }
    if (result.opened != null) this.#behavior.holdTool(job, result.opened);
    return result.allowed;
  }

  #guardedCall(job: ToolCallJob): GuardedCall | null {
    if (job instanceof BotCallJob) {
      // Named bot calls retain the existing agent guard point, without child tool grants.
      if (job.name !== AGENT_ASK && job.name !== AGENT_SEND) return guardedCallOf(job, this.session.root.path);
      const spec = job.botName || job.contributionBotName || job.argString("spec").trim();
      const catalog = sessionCatalog(this.session.root) ?? this.sessionDaemon.kernel.catalog;
      const recipe = catalog.recipe(spec);
      return recipe == null ? null : agentGuardedCall(job, spec, recipe.spec.tools, false);
    }
    if (!(job instanceof AgentCallJob)) return guardedCallOf(job, this.session.root.path);
    if (job.name !== AGENT_ASK && job.name !== AGENT_SEND) return null;
    const continueTarget = job.argString("target").trim();
    let spec = job.argString("spec").trim();
    const fresh = job.workerSessionId === "" && continueTarget === "";
    const catalog = sessionCatalog(this.session.root) ?? this.sessionDaemon.kernel.catalog;
    if (spec === "" && continueTarget !== "") {
      const resolved = resolveOwnedWorker(this.session.root, continueTarget);
      if (resolved.ok && resolved.workerSessionId !== "") {
        const continuedSpec =
          this.sessionDaemon.kernel.sessionDoc(resolved.workerSessionId)?.root.agent.spec.name ?? "";
        if (continuedSpec !== "" && catalog.recipe(continuedSpec) != null) spec = continuedSpec;
      }
    }
    if (spec === "") {
      const tools = job.inheritCallerTools ? catalog.catalogWireNames() : job.tools;
      return agentGuardedCall(job, "", tools, fresh);
    }
    const recipe = catalog.recipe(spec);
    return recipe == null ? null : agentGuardedCall(job, spec, recipe.spec.tools, fresh);
  }

  /** An ad-hoc ask carries its tools on the job; a one-shot recipe worker takes them at mint. */
  #narrowAgent(job: AgentCallJob, tools: readonly string[]): void {
    if (!this.canApplyResults) return;
    if (job.argString("spec").trim() === "") {
      job.tools = [...tools];
      job.inheritCallerTools = false;
      return;
    }
    this.#agentTools.set(job, tools);
    // A call cancelled before its worker is minted never takes these.
    void when(() => job.completed || job.cancelled).then(() => this.#agentTools.delete(job));
  }

  async #finishCall(job: CallJob, signal: AbortSignal): Promise<void> {
    if (!this.canApplyResults) return;
    if (job instanceof AgentCallJob) this.#agentTools.delete(job);
    await this.#behavior.finishCall(job, signal);
  }

  async #license(job: ToolCallJob): Promise<boolean> {
    if (!this.canApplyResults) return false;
    const started = Date.now();
    trace(
      "harness:license",
      `wait ${job.toolCallId || job.name} tool=${job.name} policy=${job.policyResult ?? "pending"}`,
    );
    if (licenseDecisionNow(job) === false) {
      stampLicenseDeny(job, this.session.root.permissionMode);
      await noteDenied(job, this.session.root);
      trace("harness:license", `deny ${job.toolCallId || job.name}`);
      return false;
    }
    const hostTurn = hostingTurnOf(this.session.root, job) ?? this.session.root.head;
    const ok = await license(job, hostTurn, this.session.root);
    if (!this.canApplyResults) return false;
    trace(
      "harness:license",
      `${ok ? "allow" : "deny"} ${job.toolCallId || job.name} ms=${Date.now() - started} policy=${job.policyResult ?? ""} judge=${job.classifierResult ?? ""}`,
    );
    if (ok || job.cancelled || job.completed) return ok;
    const decision = licenseDecisionNow(job);
    if (decision === false) stampLicenseDeny(job, this.session.root.permissionMode);
    else if (!this.#closed) cancelUnstartedTool(job);
    return false;
  }

  #agentHost(): AgentRuntimeHost {
    return {
      kernel: this.sessionDaemon.kernel,
      project: this.sessionDaemon.project,
      caller: this.session.root,
      problem: (what, error) => this.#behavior.problem(what, error),
      canApplyResults: () => this.canApplyResults,
      ownershipSignal: this.sessionDaemon.sessionRuntime.ownershipSignal,
    };
  }

  #permissionDesk(): SessionRoot | null {
    if (!delegatesPermissionMode(this.session.root)) return null;
    const id = permissionDeskSessionId(this.session.root, this.kernel.root);
    if (id === "" || id === this.session.root.sessionId) return null;
    return this.sessionDaemon.kernel.sessionDoc(id)?.root ?? null;
  }

  #deskPermissionSnap(): DeskPermissionSnap | null {
    const desk = this.#permissionDesk();
    return desk == null ? null : deskPermissionSnap(desk);
  }

  override ensure(connectionId: string): Promise<ExpectationDriver> {
    if (connectionId === NOUS_GATEWAY_CONNECTION_ID) return this.#ensureBorrowedGateway();
    return this.#loggedEnsure(connectionId, this.isEnsured(connectionId), super.ensure(connectionId));
  }

  /**
   * `web-nous` is one intern id whose person can move. Memo by intern+source;
   * {@link dropConnection} is the remint door so B is not A's lease.
   */
  #ensureBorrowedGateway(): Promise<ExpectationDriver> {
    const connectionId = NOUS_GATEWAY_CONNECTION_ID;
    const source = nousGatewaySourceOf(this.kernel.root, connectionId);
    const tracked = this.#gatewayEnsure.has(borrowedEnsureKey(connectionId, source));
    return this.#loggedEnsure(
      connectionId,
      tracked,
      memoBorrowedEnsure(
        this.#gatewayEnsure,
        connectionId,
        source,
        (id) => this.ensure(id),
        () => super.ensure(connectionId),
        () => dropConnection(this.kernel.root, connectionId),
      ),
    );
  }

  #loggedEnsure(
    connectionId: string,
    tracked: boolean,
    pending: Promise<ExpectationDriver>,
  ): Promise<ExpectationDriver> {
    if (tracked) return pending;
    step(`ensure ${connectionId}`);
    void pending.then(
      () => step(`ensure ${connectionId} ready`),
      (error) => fail(`ensure ${connectionId}`, error),
    );
    return pending;
  }

  protected override attachConnection(connectionId: string, instance: ExpectationDriver): void {
    const kernel = this.sessionDaemon.kernel;
    instance.bindSettingsWriter((patch) => {
      kernel.adjustConfig((config) => {
        if (!Object.hasOwn(config.connections, connectionId)) return;
        const row = config.connections[connectionId];
        row.settings = { ...row.settings, ...patch };
      });
    });
  }

  protected override connectionSecrets(connectionId: string) {
    const vault = this.sessionDaemon.kernel.secrets;
    const ownerId = () => secretsConnectionId(this.kernel.root, connectionId);
    return {
      get: (field: string) => vault.readConnectionSecrets(ownerId())[field],
      all: () => vault.readConnectionSecrets(ownerId()),
      replace: (secrets: Readonly<Record<string, string>>) => {
        vault.writeConnectionSecrets(ownerId(), { ...secrets });
      },
    };
  }

  /**
   * Remainder / compact `.prompt` / turn port. Interns the row, then
   * `connection.complete` → `handle(round)`. `KernelDaemon` has no `complete()`.
   */
  complete(req: CompleteRequest): Promise<CompleteResult> {
    if (!this.canApplyResults) return Promise.reject(new SessionOwnershipError());
    const ownership = this.sessionDaemon.sessionRuntime.ownershipSignal;
    const abort = new AbortController();
    // Losing the writer leaves recovery in charge of the open attempt.
    const onOwnershipLost = () => abort.abort("park");
    const onCallerAbort = () => abort.abort(ownership.aborted ? "park" : req.signal?.reason);
    ownership.addEventListener("abort", onOwnershipLost, { once: true });
    req.signal?.addEventListener("abort", onCallerAbort, { once: true });
    if (ownership.aborted) onOwnershipLost();
    else if (req.signal?.aborted) onCallerAbort();
    return this.sessionDaemon.kernel
      .runInStoreContext(
        () =>
          this.#flights.complete({
            ...req,
            signal: abort.signal,
          }),
        this.session.root.sessionId,
      )
      .finally(() => {
        ownership.removeEventListener("abort", onOwnershipLost);
        req.signal?.removeEventListener("abort", onCallerAbort);
      });
  }

  decideChoice(req: DecideChoiceRequest): Promise<DecideChoiceResult> {
    return this.#runDecision(req, (signal) => internedDecideChoice(this, { ...req, signal }));
  }

  decideYesno(req: DecideYesnoRequest): Promise<DecideYesnoResult> {
    return this.#runDecision(req, (signal) => internedDecideYesno(this, { ...req, signal }));
  }

  async #runDecision<T>(
    req: {
      readonly connectionId: string;
      readonly model: string;
      readonly round?: CompletionExpectation;
      readonly signal?: AbortSignal;
    },
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!this.canApplyResults) throw new SessionOwnershipError();
    const ownership = this.sessionDaemon.sessionRuntime.ownershipSignal;
    const abort = new AbortController();
    this.#decisionAborts.add(abort);
    const onOwnershipLost = () => abort.abort("park");
    const onCallerAbort = () => abort.abort(ownership.aborted ? "park" : req.signal?.reason);
    ownership.addEventListener("abort", onOwnershipLost, { once: true });
    req.signal?.addEventListener("abort", onCallerAbort, { once: true });
    if (ownership.aborted) onOwnershipLost();
    else if (req.signal?.aborted) onCallerAbort();

    const round = req.round;
    const stopRetrySettings =
      round == null
        ? undefined
        : reaction(
            () => ({
              maxMs: this.kernel.root.retryMaxMs,
              maxAttempts: this.kernel.root.retryMaxAttempts,
              backgroundMaxAttempts: this.kernel.root.retryBackgroundMaxAttempts,
              foreground: this.sessionDaemon.kernel.foregroundSessionIds().has(this.session.root.sessionId),
            }),
            ({ foreground, ...limits }) => {
              runInAction(() => {
                round.stampRetryLimits(limits);
                round.retryForeground = foreground;
              });
            },
            { fireImmediately: true, equals: comparer.structural },
          );
    if (round != null) this.originCompletions.add(round);

    try {
      return await this.sessionDaemon.kernel.runInStoreContext(() => run(abort.signal), this.session.root.sessionId);
    } catch (error) {
      if (error instanceof ConnectionMiss && round != null) this.originCompletions.delete(round);
      throw error;
    } finally {
      this.#decisionAborts.delete(abort);
      stopRetrySettings?.();
      ownership.removeEventListener("abort", onOwnershipLost);
      req.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  /**
   * Open completions honor will not start. `startedAtMs` means the attempt
   * already began. Tape completions belong to the turn resolution strategy. Only isolated
   * completions use this driver, so there is one dispatch owner per node.
   */
  #openUnstartedCompletions(): CompletionJob[] {
    if (!this.activated || this.#closed || !this.canApplyResults || this.sessionDaemon.sessionRuntime.admissionHeld)
      return [];
    const open: CompletionJob[] = [];
    for (const node of this.#reachableJobs) {
      if (!(node instanceof CompletionJob)) continue;
      const expectation = node.expectation;
      if (expectation.isDone || expectation.startedAtMs != null) continue;
      const parent = node.parent;
      if (parent instanceof SessionTurn && (parent.queue.includes(node) || parent.doneWork.includes(node))) continue;
      open.push(node);
    }
    return open;
  }

  #stopCompletions(reason?: unknown): void {
    this.#flights.abortAll(reason);
    for (const abort of this.#decisionAborts) {
      abort.abort(reason);
    }
  }

  async #driveCompletion(req: CompleteRequest): Promise<CompleteResult> {
    if (!this.canApplyResults) throw new SessionOwnershipError();
    const stopRetrySettings = reaction(
      () => ({
        maxMs: this.kernel.root.retryMaxMs,
        maxAttempts: this.kernel.root.retryMaxAttempts,
        backgroundMaxAttempts: this.kernel.root.retryBackgroundMaxAttempts,
        foreground: this.sessionDaemon.kernel.foregroundSessionIds().has(this.session.root.sessionId),
      }),
      ({ foreground, ...limits }) => {
        runInAction(() => {
          req.round.stampRetryLimits(limits);
          req.round.retryForeground = foreground;
        });
      },
      { fireImmediately: true, equals: comparer.structural },
    );
    try {
      const owner = req.round.parent;
      if (owner instanceof CompletionJob) {
        if (owner.orchestrationResult == null) {
          runInAction(() => {
            owner.orchestrationResult = true;
          });
        }
        const intent = await this.#gateIntent(owner, req.signal ?? new AbortController().signal);
        if (!this.canApplyResults) throw new SessionOwnershipError();
        if (!intent.dispatch) {
          if (intent.persistFailed && req.round.outcome == null) {
            req.round.fail("crash", INTENT_NOT_PERSISTED, "null");
          }
          throw new Error(intent.persistFailed ? INTENT_NOT_PERSISTED : "completion cancelled");
        }
      }
      const started = Date.now();
      const id = req.round.uuid;
      trace(
        "harness:complete",
        `start ${id} connection=${req.connectionId} model=${req.model} isolated=${req.round.completionMode === "isolated"}`,
      );
      this.originCompletions.add(req.round);
      try {
        const result = await internedComplete(this, req);
        trace("harness:complete", `done ${id} ms=${Date.now() - started} chars=${result.text.length}`);
        return result;
      } catch (error) {
        trace(
          "harness:complete",
          `fail ${id} ms=${Date.now() - started} ${error instanceof Error ? error.message : String(error)}`,
        );
        if (error instanceof ConnectionMiss) this.originCompletions.delete(req.round);
        throw error;
      }
    } finally {
      stopRetrySettings();
    }
  }

  /**
   * A guard or body threw. The job's joiners (the turn's `joinReleased`, a
   * program's leaf wait) read the receipt, so the model sees the error as
   * the tool result and the turn continues instead of waiting forever.
   */
  #stampCrash(job: Job, phase: "license" | "body", detail: string): void {
    const text = `${phase === "license" ? "license crashed" : "tool crashed"}: ${detail === "" ? "unknown error" : detail}`;
    trace("harness:crash", `${job.constructor.name} ${phase} ${detail}`);
    if (job instanceof ToolCallJob) stampUnentered(job, { ok: false, text });
    else if (job instanceof ProgrammaticJob) job.outcomeSnap ??= { ok: false, text };
  }

  protected override shouldHonor(node: WorkExpectation): boolean {
    if (!this.canApplyResults) return false;
    if (this.sessionDaemon.sessionRuntime.admissionHeld) return false;
    if (!super.shouldHonor(node)) return false;
    if (node instanceof McpToolExpectation) return node.startedAtMs != null || node.dispatched;
    if (node instanceof CompletionExpectation) return node.startedAtMs != null;
    return true;
  }

  protected override get canApplyResults(): boolean {
    return super.canApplyResults && this.sessionDaemon.sessionRuntime.isCurrent;
  }

  #ownedSignal(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([signal, this.sessionDaemon.sessionRuntime.ownershipSignal]);
  }

  async loadDriverModule(driver: DriverSpec): Promise<DriverConnectionClass> {
    return this.sessionDaemon.kernel.runtime.loadDriver(driver);
  }

  #holdingDispatchedMcp = false;
  #holdingEval = false;
  #holdingCallbacks = false;

  get holdingEval(): boolean {
    return this.#holdingEval;
  }

  /** Honor still running after last-seat park: on-wire MCP or an unsealed eval bag. */
  get holding(): boolean {
    return this.#holdingDispatchedMcp || this.#holdingEval || this.#holdingCallbacks;
  }

  @computed
  get #callbackPending(): boolean {
    for (const job of this.session.root.motionWork()) {
      if (job instanceof AgentCallbackJob && job.startedAtMs != null && !job.completed && !job.cancelled) return true;
    }
    return false;
  }

  async #waitEvalAdmission(signal: AbortSignal): Promise<boolean> {
    const held = this.sessionDaemon.evalAdmissionHeld;
    const ready = () => !held.get() && !this.sessionDaemon.sessionRuntime.admissionHeld;
    return ready() || (await waitUntil(ready, signal)) === "settled";
  }

  /**
   * Pause interpretation. Open Calls and agentCallbacks stay. Abort reason
   * `"park"` so Call / program / turn handlers do not seal.
   *
   * ONE SETTLEMENT. `tools/call` already on the wire is not aborted and not
   * started again — a second dispatch would hide whether the mutation landed.
   * Park waits for that settlement. Undispatched MCP is aborted without a
   * cancel receipt.
   *
   * Live eval bags are a wrap hold, not a mutation hold: last-seat drop must
   * not mint a second honor on the unsealed program. On-wire MCP does not
   * keep `interpreting` true.
   *
   * A held program keeps calling tools, and a tool is licensed and run by the
   * executors that a stop disposes. So the stop waits for the programs
   * instead of leaving them parked on a leaf nobody will run: until the last
   * live program settles this wrap keeps interpreting (and says so), then
   * parks as usual. The round a park interrupts is never ended: it is the
   * resumed turn that opens a fresh one.
   */
  park(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (liveEvalWork(this.session.root).size === 0 && !this.#callbackPending) return this.#parkNow();
    this.#deferredPark ??= (async () => {
      this.#holdingEval = liveEvalWork(this.session.root).size > 0;
      this.#holdingCallbacks = this.#callbackPending;
      try {
        await waitUntil(
          () =>
            this.#closed ||
            (liveEvalWork(this.session.root).size === 0 &&
              !this.#callbackPending &&
              !this.sessionDaemon.sessionRuntime.admissionHeld &&
              !this.sessionDaemon.evalAdmissionHeld.get()),
          this.sessionDaemon.sessionRuntime.ownershipSignal,
        );
      } finally {
        this.#holdingEval = false;
        this.#holdingCallbacks = false;
      }
      await this.#parkNow();
    })();
    return this.#deferredPark;
  }

  #deferredPark: Promise<void> | null = null;

  #parkNow(): Promise<void> {
    if (!this.#stop("park")) return Promise.resolve();
    if (!this.canApplyResults) {
      this.#release();
      return Promise.resolve();
    }
    const hold = this.#abortParkableWork();
    if (!hold.mcpPending && !hold.evalPending) {
      this.#abortParkableWork();
      this.#release();
      return Promise.resolve();
    }
    this.#holdingDispatchedMcp = hold.mcpPending;
    this.#holdingEval = hold.evalPending;
    return when(() => dispatchedMcpSettled(this.session.root) && liveEvalWork(this.session.root).size === 0).then(
      () => {
        this.#holdingDispatchedMcp = false;
        this.#holdingEval = false;
        this.#abortParkableWork();
        this.#release();
        return undefined;
      },
    );
  }

  /** Close the wrap to new work. Park and dispose share it; false once closed. */
  #stop(cause?: "park"): boolean {
    if (this.#closed) return false;
    this.#closed = true;
    this.#bag.dispose();
    // A park pauses the round it interrupts; only a dispose ends it.
    this.#stopCompletions(cause);
    this.stopAdmission();
    for (const ac of this.#guardAbort.values()) ac.abort("park");
    this.#behavior.stopAdmission();
    return true;
  }

  /** Release what the wrap holds, once its last held work settled. */
  #release(): void {
    for (const ac of this.#jobAbort.values()) ac.abort();
    for (const ac of this.#guardAbort.values()) ac.abort();
    this.#disposeAborts();
    this.#jobAbort.clear();
    this.#guardAbort.clear();
    this.#behavior[Symbol.dispose]();
    super[Symbol.dispose]();
  }

  #abortParkableWork(): { readonly mcpPending: boolean; readonly evalPending: boolean } {
    return abortParkableWork(this.session.root, {
      inFlightJobs: () => this.inFlightJobs(),
      abortJob: (job, reason) => this.abortJob(job, reason),
      abortExpectation: (expectation, reason) => {
        this.actorOf(expectation)?.abort(reason);
      },
    });
  }

  override [Symbol.dispose](): void {
    if (!this.#stop()) return;
    if (this.canApplyResults) {
      for (const job of this.inFlightJobs()) {
        if (job instanceof SessionTurn) {
          failLeftoverApprovables(job, (leaf) => this.#abortLeaf(leaf), this.sessionDaemon.kernel.catalog);
        }
      }
    }
    this.#release();
  }

  #compactHost(turn: SessionTurn, session: SessionRoot, connectionId: string, model: string): CompactHost {
    return {
      turn,
      session,
      compactKeepTurns: this.kernel.root.compactKeepTurns,
      compactStrategy: this.kernel.root.compactStrategy,
      kernelFsRoot: this.sessionDaemon.kernel.root,
      connectionId,
      model,
      complete: (req) => this.complete(req),
      loadProgram: (spec, root) =>
        loadCompactProgram(spec, root, { allowExternalPaths: this.sessionDaemon.kernel.contour !== "server" }),
      checkpoint: () => this.sessionDaemon.sessionRuntime.flush().then(() => undefined),
      log: (message) => step(message),
      fail: (label, error) => fail(label, error),
    };
  }

  cancelOwned(turn: SessionTurn): void {
    const catalog = this.sessionDaemon.kernel.catalog;
    turn.cancelRequested = true;
    this.sessionDaemon.coreFsm.requestCancel(turn.uuid, "user");
    for (const node of walkWork(turn)) {
      if (node instanceof CallJob && !node.completed) {
        if (shouldSkipTurnCancel(node, catalog)) continue;
        completeCallExceptionally(node, this.#agentHost(), "cancelled");
      }
    }
    failLeftoverApprovables(turn, (leaf) => this.#abortLeaf(leaf), catalog);
    for (const node of walkWork(turn)) {
      if (node instanceof ProgrammaticJob && !node.completed) {
        if (node.orchestrated) this.abortJob(node);
        else {
          node.outcomeSnap ??= { ok: false, text: "cancelled" };
          node.cancelled = true;
          node.markComplete();
        }
      }
      if (node instanceof WorkExpectation && !node.isDone) this.#terminateExpectation(node);
    }
    let inFlight = false;
    for (const job of this.inFlightJobs()) {
      if (job === turn) {
        inFlight = true;
        break;
      }
    }
    this.abortJob(turn);
    if (!inFlight) {
      // The executor is not inside this turn, so its finally will not clear `inLoop`.
      closeTurn(turn, { kind: "cancel" }, this.#closeOptions());
    }
  }

  /** What every turn close needs from this wrap: the abort of an in-flight body, the actor-aware end, the inbox. */
  #closeOptions(): CloseTurnOptions {
    return {
      catalog: this.sessionDaemon.kernel.catalog,
      abort: (job) => (job instanceof ApprovableJob ? this.#abortLeaf(job) : this.abortJob(job)),
      terminate: (expectation) => this.#terminateExpectation(expectation),
      releaseCall: (call) => {
        if (!call.completed) completeCallExceptionally(call, this.#agentHost(), "cancelled");
      },
      session: this.session.root,
    };
  }

  /**
   * Release the caller's open Call when a worker turn closes without answering:
   * on any non-cancelled completion failure, turn error, or one-shot worker loop exit.
   * The turn is already closed, so force-stop does not abort this executor.
   */
  #releaseUnansweredCall(turn: SessionTurn): void {
    const requestId = turn.agentRequestId.trim();
    if (requestId === "") return;
    const call = loadOpenCall(this.sessionDaemon.kernel, this.session.root, requestId);
    if (call == null || call.completed) return;
    let detail = "";
    let hasCompletion = false;
    let hasOpenChildCall = false;
    let stopDetail = "";
    for (const node of walkWork(turn)) {
      if (node instanceof CallJob && !node.completed) {
        hasOpenChildCall = true;
      }
      if (node instanceof ReACTChunk && node.decision?.kind === "blocked") {
        const reason = node.decision.detail?.trim() || "";
        if (reason !== "") stopDetail = reason;
      }
      const expectation = node instanceof CompletionExpectation ? node : tapeCompletion(node);
      if (expectation?.startedAtMs == null) continue;
      hasCompletion = true;
      if (expectation.outcome !== "failed" || expectation.endCause === "cancel") continue;
      const text = expectation.endDetail?.trim() || expectation.failReason?.trim() || "model round failed";
      detail = text;
      break;
    }
    if (
      detail === "" &&
      hasCompletion &&
      !hasOpenChildCall &&
      !this.session.root.agent.spec.keepAlive &&
      this.session.root.agent.spec instanceof AskAgentSpec
    ) {
      detail = turn.broke.trim() || stopDetail || "worker turn ended without calling agent__respond";
    }
    if (detail === "") return;
    completeCallExceptionally(call, this.#agentHost(), "error", detail);
  }

  /**
   * In-flight BODY abort. `abortJob` does not stop a worker session — AgentCall
   * must complete exceptionally. MCP/web terminate expectation.
   */
  #abortLeaf(leaf: ApprovableJob, reason?: unknown): void {
    this.abortJob(leaf, reason);
    if (leaf instanceof CallJob) {
      if (!leaf.completed) {
        completeCallExceptionally(leaf, this.#agentHost(), "cancelled", cancelOutcomeText(reason));
      }
      return;
    }
    if (leaf instanceof MCPToolJob || leaf instanceof WebSearchToolJob || leaf instanceof WebExtractToolJob) {
      leaf.outcomeSnap ??= { ok: false, text: cancelOutcomeText(reason) };
      const expectation = leaf.expectation;
      if (!expectation.isDone) this.#terminateExpectation(expectation);
    }
  }

  #abortWork(job: Job): void {
    if (job instanceof ApprovableJob) this.#abortLeaf(job);
    else this.abortJob(job);
  }

  #terminateExpectation(expectation: WorkExpectation): void {
    const actor = this.actorOf(expectation);
    if (actor !== undefined) actor.admitTermination();
    if (!expectation.isDone) expectation.fail("cancel", "terminate", "null");
  }

  #configuredModel(connectionId: string): string {
    return configuredCompletionModel(
      connectionId,
      this.session.root.kvs,
      this.kernel.root.kvs,
      this.kernel.root.connections[connectionId],
    );
  }
}

function completionRequest(expectation: CompletionExpectation): CompleteRequest {
  return {
    connectionId: expectation.connectionId,
    model: expectation.model,
    promptText: expectation.userPrompt,
    messages: expectation.messages,
    responseSchemaJson: expectation.responseSchema == null ? undefined : JSON.stringify(expectation.responseSchema),
    systemNote: expectation.systemNote,
    round: expectation,
  };
}

async function waitUntil(pred: () => boolean, signal: AbortSignal): Promise<"settled" | "aborted"> {
  if (signal.aborted) return "aborted";
  if (pred()) return "settled";
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<"aborted">((_resolve) => {
    onAbort = () => _resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const joined = when(pred);
  try {
    return await Promise.race([
      joined.then(
        () => "settled" as const,
        () => "aborted" as const,
      ),
      aborted,
    ]);
  } finally {
    joined.cancel();
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

function stampSessionPrograms(
  session: SessionRoot,
  contour: "local" | "server",
  kernelFsRoot: string,
  kernel: { readonly autoModeClassifier: string },
): void {
  session.policyProgram =
    contour === "server" ? distPolicySource() : (loadPolicySource(kernelFsRoot) ?? distPolicySource());
  if (kernel.autoModeClassifier.trim() === "") {
    session.judgeAskProgram = "";
    return;
  }
  try {
    const resolved = resolveCompactStrategyPath(
      kernel.autoModeClassifier,
      kernelFsRoot,
      contour === "server" ? { allowExternalPaths: false } : undefined,
    );
    session.judgeAskProgram = readFileSync(resolved, "utf8");
  } catch {
    session.judgeAskProgram = "";
  }
}

function closeMcpFailure(job: MCPToolJob, text: string): void {
  job.outcomeSnap ??= { ok: false, text };
  const expectation = job.expectation;
  if (!expectation.isDone) expectation.fail("crash", text, "null");
  if (!job.completed && !job.cancelled) job.markComplete();
}

function waitDispatchedMcp(job: MCPToolJob): Promise<void> {
  if (!mcpJobOnWire(job)) return Promise.resolve();
  return when(() => !mcpJobOnWire(job) || job.completed || job.cancelled);
}

function sealMcpIfSettled(job: MCPToolJob): void {
  if (job.completed || job.cancelled) return;
  if (job.receiptJson == null || job.receiptJson === "") return;
  if (job.expectation.startedAtMs != null && !job.expectation.isDone) return;
  job.markComplete();
}

function enclosingCallOf(kernel: KernelDaemon, session: SessionRoot, job: ProgrammaticJob): CallJob | undefined {
  let unit: SessionTurn | null = session.head;
  let holding: SessionTurn | undefined;
  // A tail cycle is a corrupt document, not an endless walk.
  const seen = new Set<SessionTurn>();
  while (unit instanceof SessionTurn && !seen.has(unit)) {
    seen.add(unit);
    if (unit.queue.includes(job) || unit.doneWork.includes(job) || unit.children.includes(job)) {
      holding = unit;
      break;
    }
    unit = unit.turnTail instanceof SessionTurn ? unit.turnTail : null;
  }
  const requestId = holding?.agentRequestId.trim() ?? "";
  if (requestId === "") return undefined;
  return loadOpenCall(kernel, session, requestId);
}
