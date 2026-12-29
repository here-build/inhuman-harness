import type { PermissionMode } from "@inhuman.tools/rpc/schemas";
import type {
  CommandCatalogEntry,
  CommandChoice,
  CommandExecuteResult,
  CommandsDescribeOutput,
  CommandsExecuteInput,
  CommandSurfaceNode,
} from "@inhuman.tools/rpc/runtime";

import { isMcpDriver } from "#harness/providers/mcp/index.js";

const VALID_PERMISSION_MODES = new Set<PermissionMode>(["manual", "auto", "yolo"]);
const EFFORT_LEVELS = ["low", "medium", "high", "max"] as const;
type EffortLevel = (typeof EFFORT_LEVELS)[number];
type ReasoningEffortValue = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface CommandSessionDriverView {
  readonly name?: string;
  readonly abilityClaim?: readonly string[];
}

export interface CommandSessionConnectionView {
  readonly driver: string | CommandSessionDriverView;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly status?: string;
  readonly models?: readonly string[];
  readonly configuration?: {
    readonly enabled?: boolean;
  };
  readonly live?: {
    readonly models?: readonly string[];
    readonly status?: string;
    readonly readyState?: string | null;
  };
}

export interface CommandSessionSkillView {
  readonly name: string;
  readonly description: string;
  readonly location?: string;
}

export interface CommandSessionCommandSpecView {
  readonly description?: string;
  readonly plugin?: string;
}

export interface CommandSessionBotView {
  readonly name?: string;
  readonly description?: string;
  readonly title?: string;
}

export interface CommandSession {
  readonly sessionId: string;
  readonly root: {
    readonly title: string;
    readonly path: string;
    readonly kvs: Readonly<Record<string, string | undefined>>;
    readonly standingPermissionMode: string;
    readonly skills: readonly CommandSessionSkillView[];
    readonly agent?: {
      readonly spec?: {
        readonly resident?: boolean;
      };
    };
  };
  readonly project: {
    readonly projectId: string;
    readonly path: string;
    readonly effectiveEnabledPlugins: ReadonlySet<string>;
    readonly doc?: {
      readonly root: {
        readonly pluginsConfigured?: boolean;
        readonly commands?: Readonly<Record<string, CommandSessionCommandSpecView>>;
        readonly bots?: Readonly<Record<string, CommandSessionBotView>>;
      };
    };
  };
  readonly kernel: {
    readonly doc: {
      readonly root: {
        readonly connections: Readonly<Record<string, CommandSessionConnectionView>>;
        readonly commands?: Readonly<Record<string, CommandSessionCommandSpecView>>;
        readonly bots?: Readonly<Record<string, CommandSessionBotView>>;
      };
    };
    effectiveEnabledPluginNames(): ReadonlySet<string>;
    isPermissionModeAllowed?(mode: PermissionMode): boolean;
    readonly behavior?: {
      packages(): readonly { readonly name: string; readonly version?: string }[];
    };
    readonly catalog?: {
      readonly pluginInstall?: {
        readonly plugins: ReadonlyMap<
          string,
          { readonly definition: { readonly actions?: readonly { readonly name: string }[] } }
        >;
      };
    };
    readonly runtimePlugins?: Readonly<Record<string, { readonly actions?: readonly { readonly name: string }[] }>>;
  };
  rename(title: string): Promise<{ title: string }>;
  patchSettings(
    patch: {
      model?: string | null;
      connectionId?: string | null;
      reasoningEffort?: ReasoningEffortValue | null;
      context?: string | null;
      mode?: "assistant" | "agentic" | null;
      disabledMcpConnections?: Record<string, boolean>;
    },
    options?: { readonly isClient?: boolean },
  ): Promise<{ ok: true }>;
  compact(input: { focus?: string; upToTurnId?: string }): Promise<{ accepted: boolean; reason?: string }>;
  setPermissionMode(mode: PermissionMode, options?: { readonly isClient?: boolean }): Promise<{ mode: PermissionMode }>;
  setResident(resident: boolean): Promise<{ resident: boolean }>;
  invokePluginAction(input: {
    plugin: string;
    action: string;
    input: Record<string, unknown>;
  }): Promise<{ ok: true; value: unknown } | { ok: false; error: string }>;
}

export interface ExecuteCommandOptions {
  readonly isClient?: boolean;
}

const BUILTIN_CATALOG: readonly CommandCatalogEntry[] = [
  {
    verb: "compact",
    description: "Compact conversation context",
    usage: "/compact [focus]",
    source: "builtin",
    hasSurface: false,
  },
  {
    verb: "rename",
    description: "Rename this session",
    usage: "/rename <title>",
    source: "builtin",
    hasSurface: false,
  },
  { verb: "new", description: "Start a new session", usage: "/new [draft]", source: "builtin", hasSurface: false },
  { verb: "quit", description: "Detach or quit the client", usage: "/quit", source: "builtin", hasSurface: false },
  {
    verb: "agentic",
    description: "Toggle agentic mode",
    usage: "/agentic [on|off]",
    source: "builtin",
    hasSurface: false,
  },
  {
    verb: "background",
    description: "Keep session resident in background and detach",
    usage: "/background",
    source: "builtin",
    hasSurface: false,
  },
  {
    verb: "rewind",
    description: "Rewind to an earlier turn",
    usage: "/rewind",
    source: "builtin",
    hasSurface: false,
    aliases: ["undo"],
  },
  { verb: "undo", description: "Rewind to an earlier turn", usage: "/undo", source: "builtin", hasSurface: false },
  {
    verb: "model",
    description: "Select model and connection",
    usage: "/model [model]",
    source: "builtin",
    hasSurface: true,
  },
  {
    verb: "effort",
    description: "Set reasoning effort",
    usage: "/effort [low|medium|high|max]",
    source: "builtin",
    hasSurface: true,
  },
  {
    verb: "permissions",
    description: "Inspect or change permission mode",
    usage: "/permissions [mode <manual|auto|yolo>]",
    source: "builtin",
    hasSurface: true,
  },
  { verb: "plugins", description: "Inspect enabled plugins", usage: "/plugins", source: "builtin", hasSurface: true },
  { verb: "mcp", description: "Inspect or toggle MCP connections", usage: "/mcp", source: "builtin", hasSurface: true },
  {
    verb: "connect",
    description: "Inspect provider connections",
    usage: "/connect",
    source: "builtin",
    hasSurface: true,
  },
  {
    verb: "skills",
    description: "Browse available session skills",
    usage: "/skills",
    source: "builtin",
    hasSurface: true,
  },
  { verb: "bots", description: "Browse available bots", usage: "/bots", source: "builtin", hasSurface: true },
];

const KNOWN_PLUGIN_COMMAND_DESCRIPTIONS: Readonly<Record<string, string>> = {
  goal: "Inspect or update the session goal",
  plan: "Inspect or update the session plan",
};

function normalizeVerb(raw: string): string {
  return raw.trim().replace(/^\/+/, "").toLowerCase();
}

function enabledPluginSet(session: CommandSession): ReadonlySet<string> {
  if (session.project.doc?.root.pluginsConfigured) {
    return session.project.effectiveEnabledPlugins;
  }
  return session.kernel.effectiveEnabledPluginNames();
}

function modelsOfConnection(conn: CommandSessionConnectionView): readonly string[] {
  if (Array.isArray(conn.live?.models) && conn.live.models.length > 0) return conn.live.models;
  if (Array.isArray(conn.models) && conn.models.length > 0) return conn.models;
  return [];
}

function isConnectionMcp(conn: CommandSessionConnectionView): boolean {
  if (typeof conn.driver === "string") {
    return conn.driver === "mcp" || conn.driver.startsWith("mcp-") || conn.driver.startsWith("mcp:");
  }
  if (Array.isArray(conn.driver.abilityClaim)) {
    return isMcpDriver(conn.driver.abilityClaim);
  }
  const name = conn.driver.name ?? "";
  return name === "mcp" || name.startsWith("mcp-") || name.startsWith("mcp:");
}

function driverLabel(conn: CommandSessionConnectionView): string {
  return typeof conn.driver === "string" ? conn.driver : (conn.driver.name ?? "driver");
}

function statusOfConnection(conn: CommandSessionConnectionView): string {
  const disabled = conn.configuration?.enabled === false || conn.enabled === false;
  return conn.live?.status ?? conn.live?.readyState ?? conn.status ?? (disabled ? "disabled" : "ready");
}

function collectPluginCommands(session: CommandSession): Map<string, CommandCatalogEntry> {
  const result = new Map<string, CommandCatalogEntry>();
  const enabled = enabledPluginSet(session);

  const registerCommand = (
    verbRaw: string,
    spec: CommandSessionCommandSpecView | undefined,
    fallbackPlugin?: string,
  ) => {
    const verb = normalizeVerb(verbRaw);
    if (verb === "") return;
    const plugin = spec?.plugin ?? fallbackPlugin ?? verb;
    result.set(verb, {
      verb,
      description: spec?.description || KNOWN_PLUGIN_COMMAND_DESCRIPTIONS[verb] || `Run /${verb} plugin command`,
      usage: `/${verb} [args]`,
      source: "plugin",
      plugin,
      hasSurface: true,
    });
  };

  for (const [key, spec] of Object.entries(session.kernel.doc.root.commands ?? {})) {
    registerCommand(key, spec);
  }
  for (const [key, spec] of Object.entries(session.project.doc?.root.commands ?? {})) {
    registerCommand(key, spec);
  }

  for (const pluginName of enabled) {
    if (pluginName === "goal" || pluginName === "plan") {
      if (!result.has(pluginName)) {
        registerCommand(pluginName, undefined, pluginName);
      }
    }
  }

  return result;
}

export function buildCommandCatalog(session: CommandSession): CommandCatalogEntry[] {
  const entries: CommandCatalogEntry[] = [...BUILTIN_CATALOG];
  const seen = new Set(entries.map((entry) => entry.verb));

  for (const skill of session.root.skills) {
    const verb = normalizeVerb(skill.name);
    if (verb === "" || seen.has(verb)) continue;
    seen.add(verb);
    entries.push({
      verb,
      description: skill.description || `Run skill ${skill.name}`,
      usage: `/${verb}`,
      source: "skill",
      hasSurface: false,
    });
  }

  for (const entry of collectPluginCommands(session).values()) {
    if (seen.has(entry.verb)) continue;
    seen.add(entry.verb);
    entries.push(entry);
  }

  return entries;
}

function describeModelSurface(session: CommandSession, argument?: string): CommandSurfaceNode {
  const filter = (argument ?? "").trim().toLowerCase();
  const currentConn = (session.root.kvs.connection ?? "").trim();
  const currentModel = (session.root.kvs.model ?? "").trim();
  const choices: CommandChoice[] = [];

  for (const [connId, conn] of Object.entries(session.kernel.doc.root.connections)) {
    if (isConnectionMcp(conn)) continue;
    const models = modelsOfConnection(conn);
    const connLabel = conn.name || connId;
    for (const model of models) {
      if (filter !== "" && !model.toLowerCase().includes(filter) && !connLabel.toLowerCase().includes(filter)) {
        continue;
      }
      choices.push({
        id: `${connId}:${model}`,
        label: model,
        detail: connLabel,
        badge: statusOfConnection(conn),
        selected: currentModel === model && (currentConn === "" || currentConn === connId),
        actionId: "select_model",
        payload: { connectionId: connId, model },
      });
    }
  }

  return {
    kind: "choices",
    title: "Models",
    subtitle: currentModel ? `Current: ${currentConn ? `${currentConn}/` : ""}${currentModel}` : "No model selected",
    emptyMessage: filter ? `No models matching "${filter}"` : "No models available",
    choices,
  };
}

function describeEffortSurface(session: CommandSession): CommandSurfaceNode {
  const current = (session.root.kvs.reasoningEffort ?? "").trim().toLowerCase();
  const choices: CommandChoice[] = [
    {
      id: "default",
      label: "default",
      detail: "Use model default reasoning effort",
      selected: current === "",
      actionId: "select_effort",
      payload: { reasoningEffort: null },
    },
    ...EFFORT_LEVELS.map((level) => ({
      id: level,
      label: level,
      detail: `Set reasoning effort to ${level}`,
      selected: current === level,
      actionId: "select_effort",
      payload: { reasoningEffort: level },
    })),
  ];

  return {
    kind: "choices",
    title: "Reasoning Effort",
    subtitle: `Current: ${current || "default"}`,
    choices,
  };
}

function describePermissionsSurface(session: CommandSession): CommandSurfaceNode {
  const current = session.root.standingPermissionMode;
  const isAllowed = (mode: PermissionMode) => session.kernel.isPermissionModeAllowed?.(mode) ?? true;
  const descriptions: Record<PermissionMode, string> = {
    manual: "Prompt before running privileged tools",
    auto: "Allow safe workspace actions automatically; ask for risky actions",
    yolo: "Allow all tool actions without prompting",
  };
  const choices: CommandChoice[] = (["manual", "auto", "yolo"] as const).map((mode) => ({
    id: mode,
    label: mode,
    detail: descriptions[mode],
    selected: current === mode,
    disabled: !isAllowed(mode),
    actionId: "set_mode",
    payload: { mode },
  }));

  return {
    kind: "choices",
    title: "Permissions",
    subtitle: `Current mode: ${current}`,
    choices,
  };
}

function describePluginsSurface(session: CommandSession): CommandSurfaceNode {
  const enabled = enabledPluginSet(session);
  const known = new Map<string, { version?: string }>();
  for (const pkg of session.kernel.behavior?.packages() ?? []) {
    known.set(pkg.name, { ...(pkg.version ? { version: pkg.version } : {}) });
  }
  for (const name of session.kernel.catalog?.pluginInstall?.plugins.keys() ?? []) {
    if (!known.has(name)) known.set(name, {});
  }
  for (const name of Object.keys(session.kernel.runtimePlugins ?? {})) {
    if (!known.has(name)) known.set(name, {});
  }
  for (const name of enabled) {
    if (!known.has(name)) known.set(name, {});
  }

  const choices: CommandChoice[] = [...known.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, meta]) => {
      const isEnabled = enabled.has(name);
      return {
        id: name,
        label: name,
        ...(meta.version ? { detail: `v${meta.version}` } : {}),
        badge: isEnabled ? "enabled" : "disabled",
        selected: isEnabled,
      };
    });

  return {
    kind: "choices",
    title: "Plugins",
    subtitle: `${enabled.size} enabled`,
    emptyMessage: "No plugins installed",
    choices,
  };
}

function describeMcpSurface(session: CommandSession): CommandSurfaceNode {
  const choices: CommandChoice[] = [];
  for (const [connId, conn] of Object.entries(session.kernel.doc.root.connections)) {
    if (!isConnectionMcp(conn)) continue;
    const disabled = (session.root.kvs[`mcp-disabled:${connId}`] ?? "") !== "";
    choices.push({
      id: connId,
      label: conn.name || connId,
      detail: driverLabel(conn),
      badge: disabled ? "disabled" : statusOfConnection(conn),
      selected: !disabled,
      actionId: "toggle_mcp",
      payload: { connectionId: connId, disabled: !disabled },
    });
  }

  return {
    kind: "choices",
    title: "MCP Connections",
    emptyMessage: "No MCP connections configured",
    choices,
  };
}

function describeConnectSurface(session: CommandSession): CommandSurfaceNode {
  const choices: CommandChoice[] = [];
  for (const [connId, conn] of Object.entries(session.kernel.doc.root.connections)) {
    if (isConnectionMcp(conn)) continue;
    const models = modelsOfConnection(conn);
    choices.push({
      id: connId,
      label: conn.name || connId,
      detail: `${driverLabel(conn)} (${models.length} model${models.length === 1 ? "" : "s"})`,
      badge: statusOfConnection(conn),
      selected: (session.root.kvs.connection ?? "") === connId,
    });
  }

  return {
    kind: "choices",
    title: "Connections",
    emptyMessage: "No provider connections configured",
    choices,
  };
}

function describeSkillsSurface(session: CommandSession, argument?: string): CommandSurfaceNode {
  const filter = (argument ?? "").trim().toLowerCase();
  const choices: CommandChoice[] = session.root.skills
    .filter(
      (skill) =>
        filter === "" || skill.name.toLowerCase().includes(filter) || skill.description.toLowerCase().includes(filter),
    )
    .map((skill) => ({
      id: skill.name,
      label: `/${skill.name}`,
      detail: skill.description,
      actionId: "insert_skill",
      payload: { skill: skill.name },
    }));

  return {
    kind: "choices",
    title: "Skills",
    emptyMessage: filter ? `No skills matching "${filter}"` : "No skills available in this session",
    choices,
  };
}

function describeBotsSurface(session: CommandSession, argument?: string): CommandSurfaceNode {
  const filter = (argument ?? "").trim().toLowerCase();
  const bots = new Map<string, { detail: string; scope: string }>();
  for (const [key, bot] of Object.entries(session.kernel.doc.root.bots ?? {})) {
    bots.set(key, { detail: bot.description || bot.title || "", scope: "kernel" });
  }
  for (const [key, bot] of Object.entries(session.project.doc?.root.bots ?? {})) {
    bots.set(key, { detail: bot.description || bot.title || "", scope: "project" });
  }

  const choices: CommandChoice[] = [...bots.entries()]
    .filter(
      ([name, info]) =>
        filter === "" || name.toLowerCase().includes(filter) || info.detail.toLowerCase().includes(filter),
    )
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, info]) => ({
      id: name,
      label: name,
      ...(info.detail ? { detail: info.detail } : {}),
      badge: info.scope,
    }));

  return {
    kind: "choices",
    title: "Bots",
    emptyMessage: filter ? `No bots matching "${filter}"` : "No bots configured",
    choices,
  };
}

function describePluginCommandSurface(
  session: CommandSession,
  verb: string,
  pluginName: string,
  argument?: string,
): CommandSurfaceNode {
  const enabled = enabledPluginSet(session);
  if (!enabled.has(pluginName)) {
    return {
      kind: "message",
      tone: "warning",
      text: `Plugin "${pluginName}" is not enabled for this session.`,
    };
  }
  const arg = (argument ?? "").trim();
  const choices: CommandChoice[] = [
    {
      id: `${verb}:status`,
      label: `Inspect ${verb}`,
      detail: `Show current ${verb} state`,
      actionId: "status",
      payload: { plugin: pluginName, ...(arg ? { args: arg } : {}) },
    },
    ...(arg
      ? [
          {
            id: `${verb}:run`,
            label: `Run /${verb} ${arg}`,
            detail: `Send arguments to ${pluginName}`,
            actionId: "run",
            payload: { plugin: pluginName, args: arg },
          },
        ]
      : []),
    {
      id: `${verb}:clear`,
      label: `Clear ${verb}`,
      detail: `Reset ${verb} state for this session`,
      actionId: "clear",
      payload: { plugin: pluginName },
    },
  ];
  return {
    kind: "choices",
    title: `/${verb}`,
    subtitle: `Plugin: ${pluginName}`,
    choices,
  };
}

export function describeCommandSurface(
  session: CommandSession,
  verb: string,
  argument?: string,
): CommandSurfaceNode | undefined {
  const normalized = normalizeVerb(verb);
  switch (normalized) {
    case "model":
      return describeModelSurface(session, argument);
    case "effort":
      return describeEffortSurface(session);
    case "permissions":
      return describePermissionsSurface(session);
    case "plugins":
      return describePluginsSurface(session);
    case "mcp":
      return describeMcpSurface(session);
    case "connect":
      return describeConnectSurface(session);
    case "skills":
      return describeSkillsSurface(session, argument);
    case "bots":
      return describeBotsSurface(session, argument);
    case "goal":
    case "plan":
      return describePluginCommandSurface(session, normalized, normalized, argument);
    default: {
      const pluginCmd = collectPluginCommands(session).get(normalized);
      if (pluginCmd !== undefined) {
        return describePluginCommandSurface(session, normalized, pluginCmd.plugin ?? normalized, argument);
      }
      return undefined;
    }
  }
}

export function describeCommands(
  session: CommandSession,
  input: { readonly verb?: string; readonly argument?: string },
): CommandsDescribeOutput {
  const catalog = buildCommandCatalog(session);
  if (input.verb === undefined) {
    return { catalog };
  }
  const surface = describeCommandSurface(session, input.verb, input.argument);
  return surface === undefined ? { catalog } : { catalog, surface };
}

export async function executeCommand(
  session: CommandSession,
  input: Omit<CommandsExecuteInput, "sessionId">,
  options?: ExecuteCommandOptions,
): Promise<CommandExecuteResult> {
  const verb = normalizeVerb(input.verb);
  const rawArgs = (input.rawArgs ?? "").trim();
  const payload = input.payload ?? {};

  switch (verb) {
    case "compact": {
      const result = await session.compact(rawArgs ? { focus: rawArgs } : {});
      if (!result.accepted) {
        return { status: "error", message: result.reason || "Compaction was not accepted." };
      }
      return {
        status: "done",
        notice: rawArgs ? `Compacted session context (focus: ${rawArgs}).` : "Compacted session context.",
      };
    }

    case "rename": {
      const title = rawArgs || (typeof payload.title === "string" ? payload.title.trim() : "");
      if (title === "") {
        return { status: "error", message: "Usage: /rename <title>" };
      }
      const renamed = await session.rename(title);
      return { status: "done", notice: `Session renamed to "${renamed.title}".` };
    }

    case "agentic": {
      const arg = rawArgs.toLowerCase();
      let nextMode: "agentic" | "assistant";
      switch (arg) {
        case "": {
          nextMode = session.root.kvs.mode === "agentic" ? "assistant" : "agentic";

          break;
        }
        case "on":
        case "true":
        case "1":
        case "agentic": {
          nextMode = "agentic";

          break;
        }
        case "off":
        case "false":
        case "0":
        case "assistant": {
          nextMode = "assistant";

          break;
        }
        default: {
          return { status: "error", message: `Invalid /agentic argument "${rawArgs}". Use "on" or "off".` };
        }
      }
      await session.patchSettings({ mode: nextMode }, options);
      return { status: "done", notice: `Agentic mode ${nextMode === "agentic" ? "enabled" : "disabled"}.` };
    }

    case "background": {
      await session.setResident(true);
      return {
        status: "client_effect",
        effect: "quit",
        notice: "Session marked resident in background.",
      };
    }

    case "new": {
      return {
        status: "client_effect",
        effect: "new_session",
        ...(rawArgs ? { draft: rawArgs } : {}),
      };
    }

    case "quit": {
      return { status: "client_effect", effect: "quit" };
    }

    case "rewind":
    case "undo": {
      return { status: "client_effect", effect: "enter_rewind" };
    }

    case "permissions": {
      let modeCandidate: string | null = null;
      if (input.actionId === "set_mode" && typeof payload.mode === "string") {
        modeCandidate = payload.mode;
      } else if (rawArgs !== "") {
        const parts = rawArgs.split(/\s+/);
        if (parts[0]?.toLowerCase() === "mode") {
          modeCandidate = parts[1] ?? "";
        } else {
          modeCandidate = parts[0] ?? "";
        }
      }
      if (modeCandidate === null) {
        return { status: "error", message: "Usage: /permissions mode <manual|auto|yolo>" };
      }
      const normalizedMode = modeCandidate.trim().toLowerCase();
      const mode = VALID_PERMISSION_MODES.has(normalizedMode as PermissionMode)
        ? (normalizedMode as PermissionMode)
        : null;
      if (mode === null) {
        return {
          status: "error",
          message: `Invalid permission mode "${modeCandidate}". Expected manual, auto, or yolo.`,
        };
      }
      const updated = await session.setPermissionMode(mode, options);
      return {
        status: "done",
        notice: `Permission mode set to ${updated.mode}.`,
        refreshVerb: "permissions",
      };
    }

    case "model": {
      const model =
        typeof payload.model === "string"
          ? payload.model.trim()
          : rawArgs.includes(":")
            ? rawArgs.slice(rawArgs.indexOf(":") + 1).trim()
            : rawArgs;
      const connectionId =
        typeof payload.connectionId === "string"
          ? payload.connectionId.trim()
          : rawArgs.includes(":")
            ? rawArgs.slice(0, rawArgs.indexOf(":")).trim()
            : undefined;
      if (model === "") {
        return { status: "error", message: "Usage: /model <model> or select a model from the surface." };
      }
      await session.patchSettings(
        {
          model,
          ...(connectionId ? { connectionId } : {}),
        },
        options,
      );
      return {
        status: "done",
        notice: `Model set to ${connectionId ? `${connectionId}/${model}` : model}.`,
        refreshVerb: "model",
      };
    }

    case "effort": {
      const rawLevel =
        "reasoningEffort" in payload
          ? payload.reasoningEffort === null
            ? "default"
            : typeof payload.reasoningEffort === "string"
              ? payload.reasoningEffort
              : ""
          : rawArgs;
      const normalized = rawLevel.trim().toLowerCase();
      if (normalized === "" || normalized === "default" || normalized === "off" || normalized === "none") {
        await session.patchSettings({ reasoningEffort: null }, options);
        return { status: "done", notice: "Reasoning effort reset to default.", refreshVerb: "effort" };
      }
      if (!EFFORT_LEVELS.includes(normalized as EffortLevel)) {
        return {
          status: "error",
          message: `Invalid reasoning effort "${rawLevel}". Expected low, medium, high, max, or default.`,
        };
      }
      await session.patchSettings({ reasoningEffort: normalized as EffortLevel }, options);
      return { status: "done", notice: `Reasoning effort set to ${normalized}.`, refreshVerb: "effort" };
    }

    case "mcp": {
      const connectionId = typeof payload.connectionId === "string" ? payload.connectionId.trim() : "";
      const disabled = typeof payload.disabled === "boolean" ? payload.disabled : undefined;
      if (connectionId === "" || disabled === undefined) {
        return { status: "error", message: "Select an MCP connection to toggle." };
      }
      await session.patchSettings({ disabledMcpConnections: { [connectionId]: disabled } }, options);
      return {
        status: "done",
        notice: `MCP connection "${connectionId}" ${disabled ? "disabled" : "enabled"}.`,
        refreshVerb: "mcp",
      };
    }

    case "skills": {
      const skillName = typeof payload.skill === "string" ? payload.skill.trim() : rawArgs;
      if (skillName === "") {
        return { status: "error", message: "Select a skill to insert." };
      }
      return { status: "done", nextDraft: `/${skillName} ` };
    }

    default: {
      const pluginCommands = collectPluginCommands(session);
      const pluginEntry = pluginCommands.get(verb);
      const pluginName =
        typeof payload.plugin === "string" && payload.plugin.trim() !== ""
          ? payload.plugin.trim()
          : (pluginEntry?.plugin ?? (verb === "goal" || verb === "plan" ? verb : undefined));

      if (pluginName !== undefined) {
        const action = input.actionId ?? (rawArgs === "" ? "status" : "run");
        const actionInput: Record<string, unknown> = {
          ...payload,
          ...(rawArgs !== "" ? { rawArgs, text: rawArgs } : {}),
        };
        const result = await session.invokePluginAction({
          plugin: pluginName,
          action,
          input: actionInput,
        });
        if (!result.ok) {
          return { status: "error", message: result.error };
        }
        const notice =
          typeof result.value === "string"
            ? result.value
            : result.value != null &&
                typeof result.value === "object" &&
                "notice" in result.value &&
                typeof result.value.notice === "string"
              ? result.value.notice
              : `Executed /${verb}.`;
        return { status: "done", notice, refreshVerb: verb };
      }

      return { status: "error", message: `Unknown command: /${verb}` };
    }
  }
}
