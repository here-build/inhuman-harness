import type { SlotId } from "./ui.js";

export type KernelStateRow = {
  id: string;
  kernelId: string;
  defaultModel: string;
  permissionMode: string;
  enabledPluginsJson: string;
  kvsJson: string;
  remoteStatusJson: string;
  policyWarningsJson: string;
  projectionJson: string;
  updatedAtMs: number;
};

export type KernelStateRowInsert = {
  id?: string | undefined;
  kernelId?: string | undefined;
  defaultModel?: string | undefined;
  permissionMode?: string | undefined;
  enabledPluginsJson?: string | undefined;
  kvsJson?: string | undefined;
  remoteStatusJson?: string | undefined;
  policyWarningsJson?: string | undefined;
  projectionJson?: string | undefined;
  updatedAtMs: number;
};

export type KernelRow = KernelStateRow;

export type ProjectKind = "local" | "remote" | "virtual";

export type ProjectRow = {
  projectId: string;
  kernelId: string;
  title: string;
  kind: ProjectKind;
  workspacePath: string | null;
  defaultPermissionMode: string;
  authorizationJson: string;
  repoAuthorizationJson: string;
  policyWarningsJson: string;
  kvsJson: string;
  lastUsedModelJson: string;
  enabledPluginsJson: string;
  pluginConfigsJson: string;
  botsRosterJson: string;
  trusted: boolean;
  contentHash: string | null;
  revision: number;
  updatedAtMs: number;
};

export type ProjectRowInsert = {
  projectId: string;
  kernelId?: string | undefined;
  title?: string | undefined;
  kind?: ProjectKind | undefined;
  workspacePath?: string | null | undefined;
  defaultPermissionMode?: string | undefined;
  authorizationJson?: string | undefined;
  repoAuthorizationJson?: string | undefined;
  policyWarningsJson?: string | undefined;
  kvsJson?: string | undefined;
  lastUsedModelJson?: string | undefined;
  enabledPluginsJson?: string | undefined;
  pluginConfigsJson?: string | undefined;
  botsRosterJson?: string | undefined;
  trusted?: boolean | undefined;
  contentHash?: string | null | undefined;
  revision?: number | undefined;
  updatedAtMs: number;
};

export type ConnectionRow = {
  id: string;
  kernelId: string;
  connectionId: string;
  name: string;
  driver: string;
  abilityClaimJson: string;
  enabled: boolean;
  status: "idle" | "connecting" | "ready" | "needs-auth" | "failed" | "disabled";
  toolCount: number;
  error: string;
  settingsJson: string;
  modelsJson: string;
  modelCapabilitiesJson: string;
  modelsError: string;
  updatedAtMs: number;
};

export type ConnectionRowInsert = {
  id: string;
  kernelId?: string | undefined;
  connectionId: string;
  name: string;
  driver: string;
  abilityClaimJson?: string | undefined;
  enabled?: boolean | undefined;
  status?: "idle" | "connecting" | "ready" | "needs-auth" | "failed" | "disabled" | undefined;
  toolCount?: number | undefined;
  error?: string | undefined;
  settingsJson?: string | undefined;
  modelsJson?: string | undefined;
  modelCapabilitiesJson?: string | undefined;
  modelsError?: string | undefined;
  updatedAtMs: number;
};

export type ScopeNodeRow = {
  id: string;
  kernelId: string;
  scopeId: string;
  nodeId: string;
  tag: string;
  isRoot: boolean;
  revision: number;
  rowJson: string;
};

export type ScopeNodeRowInsert = {
  id: string;
  kernelId?: string | undefined;
  scopeId: string;
  nodeId: string;
  tag: string;
  isRoot?: boolean | undefined;
  revision: number;
  rowJson: string;
};

export type SessionRow = {
  sessionId: string;
  kernelId: string;
  projectId: string;
  title: string;
  workspacePath: string;
  mode: "assistant" | "agentic";
  permissionMode: string;
  running: boolean;
  headTurnId: string | null;
  parentSessionId: string | null;
  parentCallId: string | null;
  depth: number;
  revision: number;
  createdAtMs: number;
  lastActiveAtMs: number;
  archivedAtMs: number | null;
  pendingApprovalCount: number;
  isActive: boolean;
};

export type SessionRowInsert = {
  sessionId: string;
  kernelId?: string | undefined;
  projectId?: string | undefined;
  title?: string | undefined;
  workspacePath?: string | undefined;
  mode?: "assistant" | "agentic" | undefined;
  permissionMode?: string | undefined;
  running?: boolean | undefined;
  headTurnId?: string | null | undefined;
  parentSessionId?: string | null | undefined;
  parentCallId?: string | null | undefined;
  depth?: number | undefined;
  revision?: number | undefined;
  createdAtMs: number;
  lastActiveAtMs: number;
  archivedAtMs?: number | null | undefined;
  pendingApprovalCount?: number | undefined;
  isActive?: boolean | undefined;
};

export type SessionSummaryRow = SessionRow;

export type PendingApprovalRow = {
  approvalId: string;
  kernelId: string;
  sessionId: string;
  turnId: string;
  kind: "ask" | "ack" | "combined";
  tool: string;
  object: string;
  summary: string;
  detail: string;
  verdictJson: string;
  flagsJson: string;
  grantOptionsJson: string;
  ackOptionsJson: string;
  widenPath: string | null;
  escalatedFromSessionId: string | null;
  createdAtMs: number;
};

export type PendingApprovalRowInsert = {
  approvalId: string;
  kernelId?: string | undefined;
  sessionId: string;
  turnId: string;
  kind: "ask" | "ack" | "combined";
  tool?: string | undefined;
  object: string;
  summary: string;
  detail?: string | undefined;
  verdictJson?: string | undefined;
  flagsJson?: string | undefined;
  grantOptionsJson?: string | undefined;
  ackOptionsJson?: string | undefined;
  widenPath?: string | null | undefined;
  escalatedFromSessionId?: string | null | undefined;
  createdAtMs: number;
};

export type StoredGrantRow = {
  id: string;
  kernelId: string;
  kind: "grant" | "ack";
  scope: "session" | "project" | "bot" | "global";
  scopeKey: string;
  sessionId: string | null;
  subjectJson: string;
  label: string;
  source: "prompt" | "settings";
  createdAtMs: number;
  expiresAtMs: number | null;
};

export type StoredGrantRowInsert = {
  id: string;
  kernelId?: string | undefined;
  kind?: "grant" | "ack" | undefined;
  scope: "session" | "project" | "bot" | "global";
  scopeKey?: string | undefined;
  sessionId?: string | null | undefined;
  subjectJson: string;
  label?: string | undefined;
  source?: "prompt" | "settings" | undefined;
  createdAtMs: number;
  expiresAtMs?: number | null | undefined;
};

export type SessionTurnStatus = "running" | "completed" | "cancelled" | "failed" | "interrupted";

export type SessionTurnRow = {
  turnId: string;
  kernelId: string;
  sessionId: string;
  ordinal: number;
  prompt: string;
  status: SessionTurnStatus;
  cancelRequested: boolean;
  reducerExited: boolean;
  startedAtMs: number;
  endedAtMs: number | null;
};

export type SessionTurnRowInsert = {
  turnId: string;
  kernelId?: string | undefined;
  sessionId: string;
  ordinal: number;
  prompt: string;
  status: SessionTurnStatus;
  cancelRequested?: boolean | undefined;
  reducerExited?: boolean | undefined;
  startedAtMs: number;
  endedAtMs?: number | null | undefined;
};

export type SessionNodeRow = {
  id: string;
  kernelId: string;
  sessionId: string;
  nodeId: string;
  tag: string;
  isRoot: boolean;
  revision: number;
  rowJson: string;
};

export type SessionNodeRowInsert = {
  id: string;
  kernelId?: string | undefined;
  sessionId: string;
  nodeId: string;
  tag: string;
  isRoot?: boolean | undefined;
  revision: number;
  rowJson: string;
};

export type SessionEffectRow = {
  id: string;
  kernelId: string;
  sessionId: string;
  effectKey: string;
  kind: "commit" | "command" | "effect";
  phase: "intent" | "result" | "committed";
  inputHash: string;
  outcomeJson: string;
  revision: number;
  createdAtMs: number;
};

export type SessionEffectRowInsert = {
  id: string;
  kernelId?: string | undefined;
  sessionId: string;
  effectKey: string;
  kind: "commit" | "command" | "effect";
  phase?: "intent" | "result" | "committed" | undefined;
  inputHash: string;
  outcomeJson: string;
  revision: number;
  createdAtMs: number;
};

export type SessionBlobRow = {
  id: string;
  kernelId: string;
  sessionId: string;
  blobId: string;
  turnId: string | null;
  createdAtMs: number;
};

export type SessionBlobRowInsert = {
  id: string;
  kernelId?: string | undefined;
  sessionId: string;
  blobId: string;
  turnId?: string | null | undefined;
  createdAtMs: number;
};

export type ScmResourceScope = "kernel" | "project";
export type ScmResourceKind = "policy" | "bot" | "command" | "behavior" | "skill";

export type ScmResourceRow = {
  id: string;
  kernelId: string;
  scope: ScmResourceScope;
  scopeId: string;
  kind: ScmResourceKind;
  name: string;
  source: string;
  sha256: string;
  updatedAtMs: number;
};

export type ScmResourceRowInsert = {
  id: string;
  kernelId?: string | undefined;
  scope: ScmResourceScope;
  scopeId: string;
  kind: ScmResourceKind;
  name: string;
  source: string;
  sha256: string;
  updatedAtMs: number;
};

export type PluginStateScope = "global" | "project";

export type PluginStateLogRow = {
  id: string;
  kernelId: string;
  plugin: string;
  scope: PluginStateScope;
  scopeId: string;
  namespace: string;
  logJson: string;
  updatedAtMs: number;
};

export type PluginStateLogRowInsert = {
  id: string;
  kernelId?: string | undefined;
  plugin: string;
  scope: PluginStateScope;
  scopeId: string;
  namespace?: string | undefined;
  logJson?: string | undefined;
  updatedAtMs: number;
};

export type UiSlotRow = {
  /** Canonical primary key: `${sessionId}:${slotId}:${ownerId}`. */
  id: string;
  kernelId: string;
  sessionId: string;
  slotId: SlotId;
  ownerId: string;
  revision: number;
  nodeJson: string;
  updatedAtMs: number;
};

export type UiSlotRowInsert = {
  id: string;
  kernelId?: string | undefined;
  sessionId: string;
  slotId: SlotId;
  ownerId: string;
  revision?: number | undefined;
  nodeJson: string;
  updatedAtMs: number;
};

export type {
  SemanticTapeItem,
  SessionHeadViewRow,
  SessionTurnViewRow,
  SessionViewRow,
} from "./session-view.js";
