import type { SessionActivity, SessionRoot } from "@inhuman.tools/harness-model";
import { classifierRoute } from "@inhuman.tools/harness-model/shared";
import type { SessionStatusBlockProps } from "@inhuman.tools/harness-ui/blocks/session-status-block";

export { naturalName, projectNames } from "@inhuman.tools/harness-ui";

/** Minimal connection fields needed to resolve a wire display name. */
export interface WireNameSource {
  readonly name?: string;
  readonly live?: object | null;
}

/** Minimal connection fields needed to resolve an auto-mode classifier model. */
export interface AutoModeConnectionSource {
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly live: Readonly<Record<string, unknown>>;
}

/** Minimal kernel fields needed by {@link autoModeProblem} and {@link projectSessionStatus}. */
export interface AutoModeKernelSource {
  readonly kvs: Readonly<Record<string, string>>;
  readonly connections: Readonly<Record<string, AutoModeConnectionSource | undefined>>;
}

const ACTIVITY_LABELS: Readonly<Record<Exclude<SessionActivity["kind"], "stopped">, string>> = {
  idle: "Ready",
  stopping: "Stopping",
  approval: "Waiting for your approval",
  tools: "Using tools",
  agents: "Waiting for agents",
  compacting: "Compacting context",
  working: "Working",
  waiting: "Waiting for model",
  thinking: "Thinking",
  responding: "Responding",
  retrying: "Waiting to retry",
  checking: "Checking with judge",
};

/** Resolves a connection's operator-facing display name from its catalog metadata or id. */
export function wireName(spec: WireNameSource | null | undefined, connection: string): string {
  const catalogName = spec?.live != null && "catalogName" in spec.live ? spec.live.catalogName : undefined;
  const name = (typeof catalogName === "string" ? catalogName.trim() : "") || (spec?.name?.trim() ?? "");
  return name === "" ? connection : name;
}

/** Optional localized labels for {@link autoModeProblem} and {@link projectSessionStatus}. */
export interface SessionStatusCopy {
  readonly activityReady?: string;
  readonly activityStopping?: string;
  readonly activityApproval?: string;
  readonly activityTools?: string;
  readonly activityAgents?: string;
  readonly activityCompacting?: string;
  readonly activityWorking?: string;
  readonly activityWaiting?: string;
  readonly activityThinking?: string;
  readonly activityResponding?: string;
  readonly activityRetrying?: string;
  readonly activityChecking?: string;
  readonly activityTurnStopped?: string;
  readonly autoApprovalsUnavailableNotice?: string;
  readonly unsuccessfulForegroundAttemptsSuffix?: string;
  readonly unsuccessfulBackgroundAttemptsSuffix?: string;
}

function activityLabel(kind: SessionActivity["kind"], copy?: SessionStatusCopy): string {
  switch (kind) {
    case "stopped":
      return copy?.activityTurnStopped ?? "Turn stopped";
    case "idle":
      return copy?.activityReady ?? ACTIVITY_LABELS.idle;
    case "stopping":
      return copy?.activityStopping ?? ACTIVITY_LABELS.stopping;
    case "approval":
      return copy?.activityApproval ?? ACTIVITY_LABELS.approval;
    case "tools":
      return copy?.activityTools ?? ACTIVITY_LABELS.tools;
    case "agents":
      return copy?.activityAgents ?? ACTIVITY_LABELS.agents;
    case "compacting":
      return copy?.activityCompacting ?? ACTIVITY_LABELS.compacting;
    case "working":
      return copy?.activityWorking ?? ACTIVITY_LABELS.working;
    case "waiting":
      return copy?.activityWaiting ?? ACTIVITY_LABELS.waiting;
    case "thinking":
      return copy?.activityThinking ?? ACTIVITY_LABELS.thinking;
    case "responding":
      return copy?.activityResponding ?? ACTIVITY_LABELS.responding;
    case "retrying":
      return copy?.activityRetrying ?? ACTIVITY_LABELS.retrying;
    case "checking":
      return copy?.activityChecking ?? ACTIVITY_LABELS.checking;
  }
}

function completionModelFor(
  connectionId: string,
  sessionKvs: Readonly<Record<string, string>>,
  kernelKvs: Readonly<Record<string, string>>,
  spec: AutoModeConnectionSource | undefined,
): string {
  if (spec == null) return "";
  const configured = typeof spec.configuration.model === "string" ? spec.configuration.model.trim() : "";
  if (configured !== "") return configured;
  const activeConnection = (sessionKvs.connection || kernelKvs.connection || "").trim();
  if (connectionId === activeConnection) {
    const activeModel = (sessionKvs.model || kernelKvs.model || "").trim();
    if (activeModel !== "") return activeModel;
  }
  const models = spec.live.models;
  if (!Array.isArray(models)) return "";
  const hit = models.find((id): id is string => typeof id === "string" && id.trim() !== "");
  return hit?.trim() ?? "";
}

/** Returns an auto-approval diagnostic string when the configured classifier connection failed. */
export function autoModeProblem(
  session: SessionRoot | undefined,
  kernel: AutoModeKernelSource | undefined,
  copy?: SessionStatusCopy,
): string | null {
  if (kernel == null || session?.autoModeProblems == null || Object.keys(session.autoModeProblems).length === 0) {
    return null;
  }
  const wire = classifierRoute(session.kvs, {
    fallback: kernel.kvs,
    configuredModel: (id) => completionModelFor(id, session.kvs, kernel.kvs, kernel.connections[id]),
  });
  const problem = session.autoModeProblems[wire.key];
  const prefix =
    copy?.autoApprovalsUnavailableNotice ??
    "Automatic approvals are unavailable. Check the configured judge connection and model.";
  return problem ? `${prefix} ${problem}` : null;
}

/** Projects a session root's live activity and retry counters into {@link SessionStatusBlockProps}. */
export function projectSessionStatus(
  root: SessionRoot | null,
  kernel: AutoModeKernelSource | undefined,
  copy?: SessionStatusCopy,
): SessionStatusBlockProps | null {
  if (root == null) return null;
  const activity: SessionActivity = root.activity ?? { kind: "idle" };
  const problem = root.permissionMode === "auto" ? autoModeProblem(root, kernel, copy) : null;
  const completion = "completion" in activity ? activity.completion : null;
  const failures = completion == null ? 0 : completion.foregroundFailures + completion.backgroundFailures;
  const count = completion?.retryForeground ? completion.foregroundFailures : (completion?.backgroundFailures ?? 0);
  const limit = completion?.retryForeground
    ? completion.retryMaxAttempts
    : (completion?.retryBackgroundMaxAttempts ?? 0);
  if (activity.kind === "idle" && problem == null) return null;
  const suffix = completion?.retryForeground
    ? (copy?.unsuccessfulForegroundAttemptsSuffix ?? "unsuccessful foreground attempts")
    : (copy?.unsuccessfulBackgroundAttemptsSuffix ?? "unsuccessful background attempts");
  const attemptsText = failures === 0 ? undefined : `${count}${limit === 0 ? "" : ` / ${limit}`} ${suffix}`;
  return {
    label: activityLabel(activity.kind, copy),
    ...(attemptsText === undefined ? {} : { attemptsText }),
    ...(activity.kind === "stopped" ? { stopDetail: activity.detail } : {}),
    ...(completion?.lastAttemptError ? { lastAttemptError: completion.lastAttemptError } : {}),
    problemDetail: problem,
    isProblem: activity.kind === "stopped" || problem != null,
  };
}
