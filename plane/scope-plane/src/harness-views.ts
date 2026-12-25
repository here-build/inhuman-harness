import {
  parseKernelProjection,
  type ConnectionRow,
  type KernelAgentCallView,
  type KernelBotView,
  type KernelCommandView,
  type KernelCompactTriggers,
  type KernelConnectionView,
  type KernelDriverView,
  type KernelPluginToolView,
  type KernelPluginView,
  type KernelProjection,
  type KernelStateRow,
  type PendingApprovalRow,
  type ProjectRow,
  type ScmResourceRow,
  type SessionSummaryRow,
  type StoredGrantRow,
} from "@inhuman.tools/harness-contract/schema";
import { computed } from "mobx";

import type { ReadonlyTableProjection } from "./live-shape.js";
import type {
  ActiveSessionIndexName,
  GrantIndexName,
  PendingApprovalIndexName,
  ProjectIndexName,
  RecentSessionIndexName,
  ScmResourceIndexName,
} from "./readonly-plane.js";

function parseJson(raw: string | null | undefined): unknown {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStringRecord(raw: string | null | undefined): Readonly<Record<string, string>> {
  const parsed = parseJson(raw);
  if (!isPlainObject(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
}

function parseUnknownRecord(raw: string | null | undefined): Readonly<Record<string, unknown>> {
  const parsed = parseJson(raw);
  return isPlainObject(parsed) ? parsed : {};
}

function parseStringArray(raw: string | null | undefined): readonly string[] {
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item === "string") {
      out.push(item);
    }
  }
  return out;
}

function parseUnknownArray(raw: string | null | undefined): readonly unknown[] {
  const parsed = parseJson(raw);
  return Array.isArray(parsed) ? parsed : [];
}

function synthesizeConnectionView(
  row: ConnectionRow,
  drivers: Readonly<Record<string, KernelDriverView>>,
): ResolvedKernelConnectionView {
  const models = parseStringArray(row.modelsJson);
  const modelCapabilities = parseUnknownRecord(row.modelCapabilitiesJson);
  const live: Record<string, unknown> = {
    status: row.status,
    toolCount: row.toolCount,
    models,
    modelCapabilities,
    ...(row.modelsError === "" ? {} : { modelsError: row.modelsError }),
  };
  return {
    id: row.connectionId,
    driverName: row.driver,
    name: row.name,
    annotation: "",
    readyState: row.status === "idle" ? null : row.status,
    error: row.error,
    configuration: parseUnknownRecord(row.settingsJson),
    live,
    driver: drivers[row.driver] ?? null,
    issue: row.status === "failed" ? "failed" : false,
  };
}

export interface ResolvedKernelConnectionView extends KernelConnectionView {
  readonly driver: KernelDriverView | null;
  readonly issue: "failed" | false;
}

export interface ProjectProjectionViewSources {
  readonly projects?: ReadonlyTableProjection<ProjectRow, ProjectIndexName>;
  readonly scmResources?: ReadonlyTableProjection<ScmResourceRow, ScmResourceIndexName>;
  readonly activeSessions?: ReadonlyTableProjection<SessionSummaryRow, ActiveSessionIndexName>;
  readonly recentSessions?: ReadonlyTableProjection<SessionSummaryRow, RecentSessionIndexName>;
  readonly getProjection?: () => KernelProjection;
}

/** Pure read-only MobX projection view over a single `ProjectRow` and optional related lanes. */
export class ProjectProjectionView {
  readonly #fallbackRow: ProjectRow;
  readonly #projects: ReadonlyTableProjection<ProjectRow, ProjectIndexName> | undefined;
  readonly #scmResources: ReadonlyTableProjection<ScmResourceRow, ScmResourceIndexName> | undefined;
  readonly #activeSessions: ReadonlyTableProjection<SessionSummaryRow, ActiveSessionIndexName> | undefined;
  readonly #recentSessions: ReadonlyTableProjection<SessionSummaryRow, RecentSessionIndexName> | undefined;
  readonly #getProjection: (() => KernelProjection) | undefined;

  constructor(row: ProjectRow, sources?: ProjectProjectionViewSources) {
    this.#fallbackRow = row;
    this.#projects = sources?.projects;
    this.#scmResources = sources?.scmResources;
    this.#activeSessions = sources?.activeSessions;
    this.#recentSessions = sources?.recentSessions;
    this.#getProjection = sources?.getProjection;
  }

  @computed
  get row(): ProjectRow {
    return this.#projects?.get(this.#fallbackRow.projectId) ?? this.#fallbackRow;
  }

  @computed
  get projectId(): string {
    return this.row.projectId;
  }

  @computed
  get workspacePath(): string | null {
    return this.row.workspacePath;
  }

  @computed
  get path(): string {
    return this.workspacePath ?? this.projectId;
  }

  @computed
  get title(): string {
    return this.row.title;
  }

  @computed
  get kind(): ProjectRow["kind"] {
    return this.row.kind;
  }

  @computed
  get defaultPermissionMode(): string {
    return this.row.defaultPermissionMode;
  }

  @computed
  get authorizationJson(): string {
    return this.row.authorizationJson;
  }

  @computed
  get repoAuthorizationJson(): string {
    return this.row.repoAuthorizationJson;
  }

  @computed
  get trusted(): boolean {
    return this.row.trusted;
  }

  @computed
  get #kvsJson(): string {
    return this.row.kvsJson;
  }

  @computed
  get kvs(): Readonly<Record<string, string>> {
    return parseStringRecord(this.#kvsJson);
  }

  @computed
  get #lastUsedModelJson(): string {
    return this.row.lastUsedModelJson;
  }

  @computed
  get lastUsedModel(): Readonly<Record<string, unknown>> {
    return parseUnknownRecord(this.#lastUsedModelJson);
  }

  @computed
  get #enabledPluginsJson(): string {
    return this.row.enabledPluginsJson;
  }

  @computed
  get enabledPlugins(): readonly string[] {
    return parseStringArray(this.#enabledPluginsJson);
  }

  @computed
  get #pluginConfigsJson(): string {
    return this.row.pluginConfigsJson;
  }

  @computed
  get pluginConfigs(): Readonly<Record<string, unknown>> {
    return parseUnknownRecord(this.#pluginConfigsJson);
  }

  @computed
  get #policyWarningsJson(): string {
    return this.row.policyWarningsJson;
  }

  @computed
  get policyWarnings(): readonly unknown[] {
    return parseUnknownArray(this.#policyWarningsJson);
  }

  @computed
  get #botsRosterJson(): string {
    return this.row.botsRosterJson;
  }

  @computed
  get botsRoster(): Readonly<Record<string, string>> {
    return parseStringRecord(this.#botsRosterJson);
  }

  @computed
  get sessions(): readonly SessionSummaryRow[] {
    const projectId = this.projectId;
    const workspacePath = this.workspacePath;
    const merged = new Map<string, SessionSummaryRow>();

    if (this.#recentSessions !== undefined) {
      for (const session of this.#recentSessions.by("projectId", projectId)) {
        merged.set(session.sessionId, session);
      }
      if (workspacePath !== null && workspacePath !== "") {
        for (const session of this.#recentSessions.by("workspacePath", workspacePath)) {
          merged.set(session.sessionId, session);
        }
      }
    }

    if (this.#activeSessions !== undefined) {
      for (const session of this.#activeSessions.by("projectId", projectId)) {
        merged.set(session.sessionId, session);
      }
      if (workspacePath !== null && workspacePath !== "") {
        for (const session of this.#activeSessions.by("workspacePath", workspacePath)) {
          merged.set(session.sessionId, session);
        }
      }
    }

    return [...merged.values()];
  }

  @computed
  get sessionMap(): Readonly<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const session of this.sessions) {
      out[session.sessionId] = "";
    }
    return out;
  }

  @computed
  get bots(): Readonly<Record<string, KernelBotView>> {
    if (this.#getProjection === undefined) return {};
    const projectBots = this.#getProjection().projectBots;
    const byId = projectBots[this.projectId];
    if (byId !== undefined) return byId;
    if (this.workspacePath !== null && this.workspacePath !== "") {
      return projectBots[this.workspacePath] ?? {};
    }
    return {};
  }

  @computed
  get commands(): Readonly<Record<string, KernelCommandView>> {
    if (this.#getProjection === undefined) return {};
    const projectCommands = this.#getProjection().projectCommands;
    const byId = projectCommands[this.projectId];
    if (byId !== undefined) return byId;
    if (this.workspacePath !== null && this.workspacePath !== "") {
      return projectCommands[this.workspacePath] ?? {};
    }
    return {};
  }

  @computed
  get botsFromScm(): readonly ScmResourceRow[] {
    if (this.#scmResources === undefined) return [];
    const projectId = this.projectId;
    const workspacePath = this.workspacePath;
    return this.#scmResources
      .by("kind", "bot")
      .filter(
        (resource) =>
          resource.scope === "project" &&
          (resource.scopeId === projectId ||
            (workspacePath !== null && workspacePath !== "" && resource.scopeId === workspacePath)),
      );
  }
}

export interface KernelProjectionViewSources {
  readonly kernelMeta: ReadonlyTableProjection<KernelStateRow>;
  readonly projects?: ReadonlyTableProjection<ProjectRow, ProjectIndexName>;
  readonly connections?: ReadonlyTableProjection<ConnectionRow>;
  readonly activeSessions?: ReadonlyTableProjection<SessionSummaryRow, ActiveSessionIndexName>;
  readonly recentSessions?: ReadonlyTableProjection<SessionSummaryRow, RecentSessionIndexName>;
  readonly pendingApprovals?: ReadonlyTableProjection<PendingApprovalRow, PendingApprovalIndexName>;
  readonly grants?: ReadonlyTableProjection<StoredGrantRow, GrantIndexName>;
  readonly scmResources?: ReadonlyTableProjection<ScmResourceRow, ScmResourceIndexName>;
}

/** Pure read-only MobX projection view over `ReadonlyHarnessPlane` or individual `ReadonlyTableProjection`s. */
export class KernelProjectionView {
  readonly #kernelMeta: ReadonlyTableProjection<KernelStateRow>;
  readonly #projects: ReadonlyTableProjection<ProjectRow, ProjectIndexName> | undefined;
  readonly #connections: ReadonlyTableProjection<ConnectionRow> | undefined;
  readonly #activeSessions: ReadonlyTableProjection<SessionSummaryRow, ActiveSessionIndexName> | undefined;
  readonly #recentSessions: ReadonlyTableProjection<SessionSummaryRow, RecentSessionIndexName> | undefined;
  readonly #scmResources: ReadonlyTableProjection<ScmResourceRow, ScmResourceIndexName> | undefined;

  constructor(sources: KernelProjectionViewSources) {
    this.#kernelMeta = sources.kernelMeta;
    this.#projects = sources.projects;
    this.#connections = sources.connections;
    this.#activeSessions = sources.activeSessions;
    this.#recentSessions = sources.recentSessions;
    this.#scmResources = sources.scmResources;
  }

  @computed
  get row(): KernelStateRow | null {
    const local = this.#kernelMeta.get("local");
    if (local !== undefined) return local;
    return this.#kernelMeta.list[0] ?? null;
  }

  @computed
  get synced(): boolean {
    return this.#kernelMeta.synced;
  }

  @computed
  get #projectionJson(): string {
    return this.row?.projectionJson ?? "";
  }

  @computed
  get projection(): KernelProjection {
    return parseKernelProjection(this.#projectionJson);
  }

  @computed
  get #kvsJson(): string {
    return this.row?.kvsJson ?? "";
  }

  @computed
  get kvs(): Readonly<Record<string, string>> {
    return parseStringRecord(this.#kvsJson);
  }

  @computed
  get defaultModel(): string {
    return this.row?.defaultModel ?? "";
  }

  @computed
  get defaultPermissionMode(): string {
    return this.row?.permissionMode ?? "manual";
  }

  @computed
  get authorizationJson(): string {
    return this.projection.authorizationJson;
  }

  @computed
  get compactStrategy(): string {
    return this.projection.compactStrategy;
  }

  @computed
  get compactTriggers(): KernelCompactTriggers {
    return this.projection.compactTriggers;
  }

  @computed
  get compactKeepTurns(): number {
    return this.projection.compactKeepTurns;
  }

  @computed
  get autoModeClassifier(): string {
    return this.projection.autoModeClassifier;
  }

  @computed
  get #enabledPluginsJson(): string {
    return this.row?.enabledPluginsJson ?? "";
  }

  @computed
  get enabledPlugins(): readonly string[] {
    return parseStringArray(this.#enabledPluginsJson);
  }

  @computed
  get #remoteStatusJson(): string {
    return this.row?.remoteStatusJson ?? "";
  }

  @computed
  get remoteStatus(): Readonly<Record<string, unknown>> {
    return parseUnknownRecord(this.#remoteStatusJson);
  }

  @computed
  get #policyWarningsJson(): string {
    return this.row?.policyWarningsJson ?? "";
  }

  @computed
  get policyWarnings(): readonly unknown[] {
    return parseUnknownArray(this.#policyWarningsJson);
  }

  @computed
  get superKey(): "ctrl" | "cmd" {
    return this.projection.superKey;
  }

  @computed
  get hideFloorTools(): boolean {
    return this.projection.hideFloorTools;
  }

  @computed
  get contextGlowRemaining(): string {
    return this.projection.contextGlowRemaining;
  }

  @computed
  get approvalAskThrottleMs(): number {
    return this.projection.approvalAskThrottleMs;
  }

  @computed
  get speculativePolicyProcessingTools(): number {
    return this.projection.speculativePolicyProcessingTools;
  }

  @computed
  get shellTailBytes(): number {
    return this.projection.shellTailBytes;
  }

  @computed
  get statusline(): string {
    return this.projection.statusline;
  }

  @computed
  get statuslineRefresh(): string {
    return this.projection.statuslineRefresh;
  }

  @computed
  get reActLoopIntentDetectedEnabled(): boolean {
    return this.projection.reActLoopIntentDetectedEnabled;
  }

  @computed
  get reActLoopIntentDetectedTrigger(): { readonly enabled: boolean } {
    return { enabled: this.reActLoopIntentDetectedEnabled };
  }

  @computed
  get retryMaxAttempts(): number {
    return this.projection.retryMaxAttempts;
  }

  @computed
  get retryBackgroundMaxAttempts(): number {
    return this.projection.retryBackgroundMaxAttempts;
  }

  @computed
  get modelsUsage(): Readonly<Record<string, number>> {
    return this.projection.modelsUsage;
  }

  @computed
  get lastUsedConnectionModel(): Readonly<Record<string, string>> {
    return this.projection.lastUsedConnectionModel;
  }

  @computed
  get botsRoster(): Readonly<Record<string, string>> {
    return this.projection.botsRoster;
  }

  @computed
  get drivers(): Readonly<Record<string, KernelDriverView>> {
    return this.projection.drivers;
  }

  @computed
  get connections(): Readonly<Record<string, ResolvedKernelConnectionView>> {
    const drivers = this.drivers;
    const out: Record<string, ResolvedKernelConnectionView> = {};
    for (const [key, conn] of Object.entries(this.projection.connections)) {
      const id = conn.id || key;
      out[key] = {
        ...conn,
        id,
        driver: drivers[conn.driverName] ?? null,
        issue: conn.readyState === "failed" ? "failed" : false,
      };
    }
    if (this.#connections !== undefined) {
      for (const row of this.#connections.list) {
        if (!Object.hasOwn(out, row.connectionId)) {
          out[row.connectionId] = synthesizeConnectionView(row, drivers);
        }
      }
    }
    return out;
  }

  @computed
  get plugins(): Readonly<Record<string, KernelPluginView>> {
    return this.projection.plugins;
  }

  @computed
  get pluginTools(): Readonly<Record<string, KernelPluginToolView>> {
    return this.projection.pluginTools;
  }

  pluginTool(wireName: string): KernelPluginToolView | undefined {
    if (wireName === "") return undefined;
    return this.pluginTools[wireName];
  }

  @computed
  get commands(): Readonly<Record<string, KernelCommandView>> {
    return this.projection.commands;
  }

  @computed
  get bots(): Readonly<Record<string, KernelBotView>> {
    return this.projection.bots;
  }

  @computed
  get agentCalls(): Readonly<Record<string, KernelAgentCallView>> {
    return this.projection.agentCalls;
  }

  @computed
  get connectionsById(): Readonly<Record<string, ConnectionRow>> {
    if (this.#connections === undefined) return {};
    const out: Record<string, ConnectionRow> = {};
    for (const connection of this.#connections.list) {
      out[connection.connectionId] = connection;
    }
    return out;
  }

  @computed
  get projects(): Readonly<Record<string, string>> {
    if (this.#projects === undefined) return {};
    const out: Record<string, string> = {};
    for (const project of this.#projects.list) {
      const key =
        project.workspacePath !== null && project.workspacePath !== "" ? project.workspacePath : project.projectId;
      out[key] = "";
    }
    return out;
  }

  @computed
  get projectsByPath(): Readonly<Record<string, ProjectRow>> {
    if (this.#projects === undefined) return {};
    const out: Record<string, ProjectRow> = {};
    for (const project of this.#projects.list) {
      if (project.workspacePath !== null && project.workspacePath !== "") {
        out[project.workspacePath] = project;
      }
    }
    return out;
  }

  @computed
  get projectPaths(): readonly string[] {
    return Object.keys(this.projectsByPath);
  }

  @computed
  get sessionsById(): Readonly<Record<string, SessionSummaryRow>> {
    const out: Record<string, SessionSummaryRow> = {};
    if (this.#recentSessions !== undefined) {
      for (const session of this.#recentSessions.list) {
        out[session.sessionId] = session;
      }
    }
    if (this.#activeSessions !== undefined) {
      for (const session of this.#activeSessions.list) {
        out[session.sessionId] = session;
      }
    }
    return out;
  }

  projectFor(pathOrId: string): ProjectProjectionView | null {
    if (this.#projects === undefined || pathOrId === "") return null;
    const byPath = this.#projects.by("workspacePath", pathOrId);
    const row = byPath.length > 0 ? byPath[0]! : this.#projects.get(pathOrId);
    if (row === undefined) return null;
    return new ProjectProjectionView(row, {
      projects: this.#projects,
      scmResources: this.#scmResources,
      activeSessions: this.#activeSessions,
      recentSessions: this.#recentSessions,
      getProjection: () => this.projection,
    });
  }
}
