import {
  parseKernelProjection,
  type KernelStateRow,
  type ProjectRow,
  type SessionRow,
} from "@inhuman.tools/harness-contract/schema";
import {
  DEFAULT_COMPACT_KEEP_TURNS,
  KernelAgentRelation,
  parsePermissionMode,
  SessionOverview,
  type AgentNature,
  type KernelRoot,
} from "@inhuman.tools/harness-model";
import { runInAction } from "mobx";

import { parseStringArrayJson, parseStringRecordJson } from "../project/project-state.js";

function replaceStringRecord(target: Record<string, string>, next: Readonly<Record<string, string>>): void {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(next, key)) delete target[key];
  }
  for (const [key, value] of Object.entries(next)) {
    if (target[key] !== value) target[key] = value;
  }
}

function replaceNumberRecord(target: Record<string, number>, next: Readonly<Record<string, number>>): void {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(next, key)) delete target[key];
  }
  for (const [key, value] of Object.entries(next)) {
    if (target[key] !== value) target[key] = value;
  }
}

function replaceStringList(target: string[], next: readonly string[]): void {
  if (target.length === next.length && target.every((value, i) => value === next[i])) return;
  target.splice(0, target.length, ...next);
}

/**
 * Canonical content digest for `kernel_state` excluding `updatedAtMs`,
 * used to skip redundant writes when the persisted row is unchanged.
 */
export function kernelStateDigest(row: KernelStateRow): string {
  return JSON.stringify([
    row.id,
    row.kernelId,
    row.defaultModel,
    row.permissionMode,
    row.enabledPluginsJson,
    row.kvsJson,
    row.remoteStatusJson,
    row.policyWarningsJson,
    row.projectionJson,
  ]);
}

/** Compare all durable `projects` columns, ignoring `revision` and `updatedAtMs`. */
export function projectRowContentEqual(a: ProjectRow, b: ProjectRow): boolean {
  return (
    a.projectId === b.projectId &&
    a.kernelId === b.kernelId &&
    a.title === b.title &&
    a.kind === b.kind &&
    a.workspacePath === b.workspacePath &&
    a.defaultPermissionMode === b.defaultPermissionMode &&
    a.authorizationJson === b.authorizationJson &&
    a.repoAuthorizationJson === b.repoAuthorizationJson &&
    a.policyWarningsJson === b.policyWarningsJson &&
    a.kvsJson === b.kvsJson &&
    a.lastUsedModelJson === b.lastUsedModelJson &&
    a.enabledPluginsJson === b.enabledPluginsJson &&
    a.pluginConfigsJson === b.pluginConfigsJson &&
    a.botsRosterJson === b.botsRosterJson &&
    a.trusted === b.trusted &&
    a.contentHash === b.contentHash
  );
}

export type SessionAgentMeta = {
  readonly resident?: boolean;
  readonly keepAlive?: boolean;
  readonly recipeScope?: AgentNature;
  readonly specName?: string;
  readonly oneShot?: boolean;
};

/** Extract glance-level agent flags from a persisted `session_nodes` AgentSpec row. */
export function parseAgentSpecMeta(tag: string, rowJson: string): SessionAgentMeta | null {
  try {
    const parsed = JSON.parse(rowJson) as { state?: Record<string, unknown> };
    const state = parsed.state;
    if (state == null || typeof state !== "object") return null;
    const rawScope = typeof state.recipeScope === "string" ? state.recipeScope : "";
    const recipeScope: AgentNature =
      rawScope === "session" || rawScope === "project" || rawScope === "global" ? rawScope : "";
    return {
      resident: state.resident === true,
      keepAlive: state.keepAlive === true,
      recipeScope,
      specName: typeof state.name === "string" ? state.name : "",
      oneShot: tag === "harness:session:ask-agent-spec",
    };
  } catch {
    return null;
  }
}

/**
 * Hydrate durable kernel state onto a live `KernelRoot` from the canonical
 * relational tables (`kernel_state`, `projects`, `sessions`) without reading `scope_nodes`.
 */
export function hydrateKernelRootFromState(
  root: KernelRoot,
  state: KernelStateRow,
  projects: readonly ProjectRow[],
  sessions: readonly SessionRow[],
  kernelIdOverride?: string,
  agentSpecBySession?: ReadonlyMap<string, SessionAgentMeta>,
): void {
  const projection = parseKernelProjection(state.projectionJson);
  const enabledPlugins = parseStringArrayJson(state.enabledPluginsJson);
  const kvs = parseStringRecordJson(state.kvsJson);
  const permissionMode = parsePermissionMode(state.permissionMode) ?? "manual";
  const nextKernelId = kernelIdOverride ?? (state.kernelId || root.kernelId);
  const nextKeepTurns =
    Number.isInteger(projection.compactKeepTurns) && projection.compactKeepTurns >= 1
      ? projection.compactKeepTurns
      : DEFAULT_COMPACT_KEEP_TURNS;

  const projectKeys: Record<string, string> = {};
  for (const row of projects) {
    const workspace = row.workspacePath?.trim() || row.projectId;
    if (workspace !== "") projectKeys[workspace] = "";
  }

  const sessionIds = new Set<string>();
  for (const row of sessions) {
    if (row.sessionId !== "") sessionIds.add(row.sessionId);
  }

  runInAction(() => {
    root.kernelId = nextKernelId;
    root.defaultPermissionMode = permissionMode;
    replaceStringList(root.enabledPlugins, enabledPlugins);
    replaceStringRecord(root.kvs, kvs);

    root.authorizationJson = projection.authorizationJson;
    root.compactStrategy = projection.compactStrategy;
    root.compactTriggers.soft = projection.compactTriggers.soft;
    root.compactTriggers.hard = projection.compactTriggers.hard;
    root.compactKeepTurns = nextKeepTurns;
    root.autoModeClassifier = projection.autoModeClassifier;
    root.contextGlowRemaining = projection.contextGlowRemaining;
    root.approvalAskThrottleMs = projection.approvalAskThrottleMs;
    root.speculativePolicyProcessingTools = projection.speculativePolicyProcessingTools;
    root.shellTailBytes = projection.shellTailBytes;
    root.statusline = projection.statusline;
    root.statuslineRefresh = projection.statuslineRefresh;
    root.superKey = projection.superKey;
    root.hideFloorTools = projection.hideFloorTools;
    root.reActLoopIntentDetectedTrigger.enabled = projection.reActLoopIntentDetectedEnabled;
    root.retryMaxAttempts = projection.retryMaxAttempts;
    root.retryBackgroundMaxAttempts = projection.retryBackgroundMaxAttempts;

    replaceNumberRecord(root.modelsUsage, projection.modelsUsage);
    replaceStringRecord(root.lastUsedConnectionModel, projection.lastUsedConnectionModel);
    replaceStringRecord(root.botsRoster, projection.botsRoster);
    replaceStringRecord(root.projects, projectKeys);

    for (const key of Object.keys(root.sessions)) {
      if (!sessionIds.has(key)) delete root.sessions[key];
    }
    for (const row of sessions) {
      if (row.sessionId === "") continue;
      const specMeta = agentSpecBySession?.get(row.sessionId);
      root.sessions[row.sessionId] = new SessionOverview({
        title: row.title,
        lastMessageAt: row.lastActiveAtMs,
        midMotion: row.running,
        openTurn: row.headTurnId !== null && row.running,
        unfinished: row.running ? "turn" : "",
        ...(specMeta?.resident === true ? { resident: true } : {}),
        ...(specMeta?.keepAlive === true ? { keepAlive: true } : {}),
        ...(specMeta?.recipeScope ? { recipeScope: specMeta.recipeScope } : {}),
        ...(specMeta?.specName ? { specName: specMeta.specName } : {}),
        ...(specMeta?.oneShot === true ? { oneShot: true } : {}),
      });
    }

    for (const key of Object.keys(root.agentCalls)) {
      delete root.agentCalls[key];
    }
    for (const [key, rel] of Object.entries(projection.agentCalls)) {
      if (!sessionIds.has(rel.callerSessionId) || !sessionIds.has(rel.workerSessionId)) continue;
      const callId = rel.callId || key;
      root.agentCalls[callId] = new KernelAgentRelation({
        callerSessionId: rel.callerSessionId,
        workerSessionId: rel.workerSessionId,
        spec: rel.spec,
        oneShot: rel.oneShot,
        completed: rel.completed,
      });
    }
  });
}
