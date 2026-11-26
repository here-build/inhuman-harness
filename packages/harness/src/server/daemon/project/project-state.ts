import { projectScopeId } from "@inhuman.tools/harness-contract";
import type { ProjectKind, ProjectRow } from "@inhuman.tools/harness-contract/schema";
import { ProjectRoot } from "@inhuman.tools/harness-model";
import type { PermissionMode } from "@inhuman.tools/harness-model/shared";
import { runInAction } from "mobx";

export function parseStringArrayJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function parseStringRecordJson(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function parsePluginConfigJsonStrings(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") {
        out[k] = v;
      } else if (v != null && typeof v === "object" && !Array.isArray(v)) {
        out[k] = JSON.stringify(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function parseSinglePluginConfig(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, unknown>) };
    }
    return {};
  } catch {
    return {};
  }
}

function parsePluginConfigsForRow(configs: Readonly<Record<string, string>>): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [pluginName, raw] of Object.entries(configs)) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) {
        out[pluginName] = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Ignore malformed JSON plugin entries when projecting into SQL.
    }
  }
  return out;
}

function parseProjectPermissionMode(raw: string): PermissionMode | "" {
  if (raw === "manual" || raw === "auto" || raw === "yolo") return raw;
  return "";
}

function replaceRecord(target: Record<string, string>, next: Readonly<Record<string, string>>): void {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(next, key)) delete target[key];
  }
  for (const [key, value] of Object.entries(next)) {
    if (target[key] !== value) target[key] = value;
  }
}

/**
 * Project all canonical `projects` table columns from a `ProjectRoot`.
 * `projects` is the persistent Single Source of Truth for project configuration and metadata.
 */
export function projectRowFromRoot(
  kernelId: string,
  root: ProjectRoot,
  prev?: ProjectRow,
  extra?: {
    readonly repoAuthorizationJson?: string;
    readonly policyWarningsJson?: string;
  },
): ProjectRow {
  const rawPath = root.path.trim();
  const projectId =
    root.projectId.trim() !== ""
      ? root.projectId.trim()
      : (prev?.projectId ?? (rawPath !== "" ? projectScopeId(rawPath) : ""));
  const workspace =
    prev !== undefined && prev.workspacePath === null && rawPath === prev.projectId
      ? null
      : rawPath !== ""
        ? rawPath
        : (prev?.workspacePath ?? null);
  return {
    projectId,
    kernelId,
    title: root.title,
    kind: root.kind,
    workspacePath: workspace,
    defaultPermissionMode: root.defaultPermissionMode,
    authorizationJson: root.authorizationJson,
    repoAuthorizationJson: extra?.repoAuthorizationJson ?? prev?.repoAuthorizationJson ?? "",
    policyWarningsJson: extra?.policyWarningsJson ?? prev?.policyWarningsJson ?? "[]",
    kvsJson: JSON.stringify(root.kvs),
    lastUsedModelJson: JSON.stringify(root.lastUsedConnectionModel),
    enabledPluginsJson: JSON.stringify([...root.enabledPlugins]),
    pluginConfigsJson: JSON.stringify(parsePluginConfigsForRow(root.pluginConfigs)),
    botsRosterJson: JSON.stringify(root.botsRoster),
    trusted: root.trusted,
    contentHash: root.contentHash === "" ? null : root.contentHash,
    revision: Math.max((prev?.revision ?? 0) + 1, 1),
    updatedAtMs: Date.now(),
  };
}

/**
 * Hydrate all 14 project metadata & policy fields onto a live `ProjectRoot` from a canonical `projects` row.
 */
export function hydrateProjectRootFromRow(
  root: ProjectRoot,
  row: ProjectRow,
  options?: { readonly preservePluginsConfigured?: boolean },
): void {
  const persistedEnabled = parseStringArrayJson(row.enabledPluginsJson);
  const persistedConfigs = parsePluginConfigJsonStrings(row.pluginConfigsJson);
  const nextKvs = parseStringRecordJson(row.kvsJson);
  const nextModels = parseStringRecordJson(row.lastUsedModelJson);
  const nextRoster = parseStringRecordJson(row.botsRosterJson);
  const nextPermissionMode = parseProjectPermissionMode(row.defaultPermissionMode);
  const nextAuthJson = row.authorizationJson === "{}" ? "" : row.authorizationJson;
  const nextContentHash = row.contentHash ?? "";

  runInAction(() => {
    if (row.workspacePath != null && row.workspacePath !== "" && root.path !== row.workspacePath) {
      root.path = row.workspacePath;
    }
    const shouldConfigureEnabled = persistedEnabled.length > 0 || options?.preservePluginsConfigured !== true;
    root.configureOverlay({
      projectId: row.projectId,
      kind: row.kind as ProjectKind,
      title: row.title,
      ...(persistedEnabled.length > 0 ? { enabledPlugins: persistedEnabled } : {}),
      pluginConfigs: persistedConfigs,
    });
    if (!shouldConfigureEnabled) {
      // Leave `pluginsConfigured` untouched when preserving existing scope_nodes state.
    } else if (persistedEnabled.length === 0) {
      root.pluginsConfigured = false;
      if (root.enabledPlugins.length > 0) root.enabledPlugins.splice(0);
    }
    if (root.defaultPermissionMode !== nextPermissionMode) {
      root.defaultPermissionMode = nextPermissionMode;
    }
    if (root.authorizationJson !== nextAuthJson) {
      root.authorizationJson = nextAuthJson;
    }
    if (root.trusted !== row.trusted) {
      root.trusted = row.trusted;
    }
    if (root.contentHash !== nextContentHash) {
      root.contentHash = nextContentHash;
    }
    replaceRecord(root.kvs, nextKvs);
    replaceRecord(root.lastUsedConnectionModel, nextModels);
    replaceRecord(root.botsRoster, nextRoster);
  });
}
