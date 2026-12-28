import type {
  ConnectionRowInsert,
  KernelStateRowInsert,
  ProjectRowInsert,
  ScmResourceRowInsert,
  SessionRowInsert,
} from "@inhuman.tools/harness-contract/schema";
import { autorun, computed } from "mobx";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { KernelProjectionView, ProjectProjectionView } from "../harness-views.js";
import { MemoryKvStore } from "../kv-store.js";
import { createLocalShapeTransport } from "../live-shape.js";
import { createReadonlyPlane } from "../readonly-plane.js";
import { CommitDiffShapeSource } from "../shape-source.js";

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for reactive condition");
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function makeKernelState(overrides: Partial<KernelStateRowInsert> = {}): KernelStateRowInsert {
  return {
    id: "local",
    kernelId: "local",
    defaultModel: "claude-sonnet",
    permissionMode: "auto",
    enabledPluginsJson: JSON.stringify(["todo", "search"]),
    kvsJson: JSON.stringify({ theme: "dark" }),
    remoteStatusJson: JSON.stringify({ connected: true }),
    policyWarningsJson: JSON.stringify(["warn-1"]),
    projectionJson: JSON.stringify({
      authorizationJson: '{"allow":["read"]}',
      compactStrategy: "@custom/compact.scm",
      compactKeepTurns: 3,
      autoModeClassifier: "@custom/judge.scm",
      superKey: "cmd",
      hideFloorTools: true,
      contextGlowRemaining: "42%",
      compactTriggers: { soft: "70%", hard: "88%" },
      approvalAskThrottleMs: 150,
      speculativePolicyProcessingTools: 4,
      shellTailBytes: 4096,
      statusline: "{{model}}",
      statuslineRefresh: "5s",
      reActLoopIntentDetectedEnabled: false,
      retryMaxAttempts: 5,
      retryBackgroundMaxAttempts: 2,
      modelsUsage: { "conn-1/gpt-5": 1234 },
      lastUsedConnectionModel: { "conn-1": "gpt-5" },
      botsRoster: { helper: "bot-helper" },
      drivers: { openai: { name: "openai", abilityClaim: ["chat", "tools"], readyState: "ready" } },
      connections: {
        "conn-1": {
          id: "conn-1",
          driverName: "openai",
          name: "OpenAI Primary",
          readyState: "failed",
          error: "boom",
          configuration: { baseUrl: "https://api.openai.com/v1" },
          live: { models: ["gpt-5"] },
        },
      },
      plugins: { todo: { pluginName: "todo", enabled: true, problem: null, sourceVersion: "1.2.3" } },
      pluginTools: { todo__add: { name: "todo__add", caption: "Add task", question: "Add?", effect: "Adds" } },
      commands: { ship: { verb: "ship", description: "Ship release", body: "pnpm release", source: "builtin" } },
      bots: { helper: { name: "helper", tools: ["read"], keepAlive: true } },
      agentCalls: {
        "call-1": {
          callId: "call-1",
          callerSessionId: "s-active",
          workerSessionId: "s-other",
          spec: "helper",
          oneShot: true,
          completed: false,
        },
      },
      projectBots: {
        alpha: { reviewer: { name: "reviewer", description: "Code reviewer" } },
      },
      projectCommands: {
        "/ws/alpha": { lint: { verb: "lint", description: "Run lint" } },
      },
    }),
    updatedAtMs: 1000,
    ...overrides,
  };
}

function makeProject(projectId: string, overrides: Partial<ProjectRowInsert> = {}): ProjectRowInsert {
  return {
    projectId,
    kernelId: "local",
    title: `Project ${projectId}`,
    kind: "local",
    workspacePath: `/ws/${projectId}`,
    defaultPermissionMode: "manual",
    authorizationJson: '{"allow":[]}',
    repoAuthorizationJson: '{"rules":[]}',
    policyWarningsJson: '["proj-warn"]',
    kvsJson: '{"lang":"ts"}',
    lastUsedModelJson: '{"model":"gpt-5"}',
    enabledPluginsJson: '["git"]',
    pluginConfigsJson: '{"git":{"sign":true}}',
    botsRosterJson: '{"reviewer":"bot-rev"}',
    trusted: true,
    updatedAtMs: 1000,
    ...overrides,
  };
}

function makeConnection(connectionId: string, overrides: Partial<ConnectionRowInsert> = {}): ConnectionRowInsert {
  return {
    id: `local:${connectionId}`,
    kernelId: "local",
    connectionId,
    name: `Conn ${connectionId}`,
    driver: "openai",
    updatedAtMs: 1000,
    ...overrides,
  };
}

function makeSession(sessionId: string, overrides: Partial<SessionRowInsert> = {}): SessionRowInsert {
  return {
    sessionId,
    kernelId: "local",
    projectId: "alpha",
    title: `Session ${sessionId}`,
    workspacePath: "/ws/alpha",
    mode: "assistant",
    permissionMode: "manual",
    running: false,
    depth: 0,
    revision: 1,
    createdAtMs: 1000,
    lastActiveAtMs: 1000,
    ...overrides,
  };
}

function makeScmBot(id: string, scope: "kernel" | "project", scopeId: string, name: string): ScmResourceRowInsert {
  return {
    id,
    kernelId: "local",
    scope,
    scopeId,
    kind: "bot",
    name,
    source: `bot:${name}`,
    sha256: `sha-${id}`,
    updatedAtMs: 1000,
  };
}

describe("KernelProjectionView and ProjectProjectionView", () => {
  let store: MemoryKvStore;
  let hub: CommitDiffShapeSource;

  beforeEach(() => {
    store = new MemoryKvStore();
    hub = new CommitDiffShapeSource(store);
  });

  afterEach(async () => {
    hub[Symbol.dispose]();
    await store.close();
  });

  it("derives fine-grained @computed projections from createReadonlyPlane without cross-lane invalidation", async () => {
    await store.set("kernel_state", makeKernelState());
    await store.setMany("projects", [makeProject("alpha"), makeProject("beta")]);
    await store.set("connections", makeConnection("conn-1"));
    await store.setMany("sessions", [
      makeSession("s-recent", {
        projectId: "alpha",
        workspacePath: "/ws/alpha",
        title: "Recent Alpha",
        running: false,
      }),
      makeSession("s-active", { projectId: "alpha", workspacePath: "/ws/alpha", title: "Active Alpha", running: true }),
      makeSession("s-other", { projectId: "beta", workspacePath: "/ws/beta", title: "Beta Session", running: true }),
    ]);
    await store.setMany("scm_resources", [
      makeScmBot("bot-proj-id", "project", "alpha", "AlphaById"),
      makeScmBot("bot-proj-path", "project", "/ws/alpha", "AlphaByPath"),
      makeScmBot("bot-kernel", "kernel", "alpha", "KernelBot"),
      makeScmBot("bot-beta", "project", "beta", "BetaBot"),
    ]);

    const plane = createReadonlyPlane(createLocalShapeTransport(hub));
    const view = new KernelProjectionView(plane);

    let commandsRuns = 0;
    const commands = computed(() => {
      commandsRuns += 1;
      return view.commands;
    });

    let projectsRuns = 0;
    const projectsByPath = computed(() => {
      projectsRuns += 1;
      return view.projectsByPath;
    });

    let alphaTitleRuns = 0;
    let alphaProject: ProjectProjectionView | null = null;
    const stopAlpha = autorun(() => {
      alphaProject = view.projectFor("/ws/alpha");
    });
    const stopCommands = autorun(() => {
      void commands.get();
    });
    const stopProjects = autorun(() => {
      void projectsByPath.get();
    });
    const stopConnections = autorun(() => {
      void view.connectionsById;
    });
    const stopSessions = autorun(() => {
      void view.sessionsById;
    });

    await waitFor(
      () =>
        view.synced &&
        Object.keys(view.connectionsById).length === 1 &&
        Object.keys(view.sessionsById).length === 3 &&
        view.defaultModel === "claude-sonnet" &&
        alphaProject !== null,
    );

    const retainedAlpha: ProjectProjectionView = alphaProject!;
    const stopScm = autorun(() => {
      void retainedAlpha.botsFromScm;
    });
    const stopAlphaTitle = autorun(() => {
      alphaTitleRuns += 1;
      void retainedAlpha.title;
    });

    await waitFor(() => retainedAlpha.botsFromScm.length === 2);

    expect({
      defaultPermissionMode: view.defaultPermissionMode,
      authorizationJson: view.authorizationJson,
      compactStrategy: view.compactStrategy,
      compactKeepTurns: view.compactKeepTurns,
      autoModeClassifier: view.autoModeClassifier,
      enabledPlugins: view.enabledPlugins,
      kvs: view.kvs,
      remoteStatus: view.remoteStatus,
      policyWarnings: view.policyWarnings,
      superKey: view.superKey,
      hideFloorTools: view.hideFloorTools,
      contextGlowRemaining: view.contextGlowRemaining,
      compactTriggers: view.compactTriggers,
      approvalAskThrottleMs: view.approvalAskThrottleMs,
      speculativePolicyProcessingTools: view.speculativePolicyProcessingTools,
      shellTailBytes: view.shellTailBytes,
      statusline: view.statusline,
      statuslineRefresh: view.statuslineRefresh,
      reActLoopIntentDetectedEnabled: view.reActLoopIntentDetectedEnabled,
      reActLoopIntentDetectedTrigger: view.reActLoopIntentDetectedTrigger,
      retryMaxAttempts: view.retryMaxAttempts,
      retryBackgroundMaxAttempts: view.retryBackgroundMaxAttempts,
      modelsUsage: view.modelsUsage,
      lastUsedConnectionModel: view.lastUsedConnectionModel,
      botsRoster: view.botsRoster,
      openaiDriver: {
        abilityClaim: view.drivers.openai?.abilityClaim,
        readyState: view.drivers.openai?.readyState,
      },
      conn1: {
        id: view.connections["conn-1"]?.id,
        driverName: view.connections["conn-1"]?.driverName,
        name: view.connections["conn-1"]?.name,
        readyState: view.connections["conn-1"]?.readyState,
        error: view.connections["conn-1"]?.error,
        issue: view.connections["conn-1"]?.issue,
        configuration: view.connections["conn-1"]?.configuration,
        live: view.connections["conn-1"]?.live,
        driverResolvedName: view.connections["conn-1"]?.driver?.name,
      },
      todoPlugin: {
        pluginName: view.plugins.todo?.pluginName,
        sourceVersion: view.plugins.todo?.sourceVersion,
      },
      pluginToolFound: view.pluginTool("todo__add"),
      pluginToolEmpty: view.pluginTool(""),
      shipCommandVerb: view.commands.ship?.verb,
      helperBotKeepAlive: view.bots.helper?.keepAlive,
      agentCall1: view.agentCalls["call-1"],
      projects: view.projects,
      projectPaths: view.projectPaths,
    }).toEqual({
      defaultPermissionMode: "auto",
      authorizationJson: '{"allow":["read"]}',
      compactStrategy: "@custom/compact.scm",
      compactKeepTurns: 3,
      autoModeClassifier: "@custom/judge.scm",
      enabledPlugins: ["todo", "search"],
      kvs: { theme: "dark" },
      remoteStatus: { connected: true },
      policyWarnings: ["warn-1"],
      superKey: "cmd",
      hideFloorTools: true,
      contextGlowRemaining: "42%",
      compactTriggers: { soft: "70%", hard: "88%" },
      approvalAskThrottleMs: 150,
      speculativePolicyProcessingTools: 4,
      shellTailBytes: 4096,
      statusline: "{{model}}",
      statuslineRefresh: "5s",
      reActLoopIntentDetectedEnabled: false,
      reActLoopIntentDetectedTrigger: { enabled: false },
      retryMaxAttempts: 5,
      retryBackgroundMaxAttempts: 2,
      modelsUsage: { "conn-1/gpt-5": 1234 },
      lastUsedConnectionModel: { "conn-1": "gpt-5" },
      botsRoster: { helper: "bot-helper" },
      openaiDriver: {
        abilityClaim: ["chat", "tools"],
        readyState: "ready",
      },
      conn1: {
        id: "conn-1",
        driverName: "openai",
        name: "OpenAI Primary",
        readyState: "failed",
        error: "boom",
        issue: "failed",
        configuration: { baseUrl: "https://api.openai.com/v1" },
        live: { models: ["gpt-5"] },
        driverResolvedName: "openai",
      },
      todoPlugin: {
        pluginName: "todo",
        sourceVersion: "1.2.3",
      },
      pluginToolFound: {
        name: "todo__add",
        caption: "Add task",
        question: "Add?",
        effect: "Adds",
      },
      pluginToolEmpty: undefined,
      shipCommandVerb: "ship",
      helperBotKeepAlive: true,
      agentCall1: {
        callId: "call-1",
        callerSessionId: "s-active",
        workerSessionId: "s-other",
        spec: "helper",
        oneShot: true,
        completed: false,
      },
      projects: { "/ws/alpha": "", "/ws/beta": "" },
      projectPaths: ["/ws/alpha", "/ws/beta"],
    });

    // activeSessions takes precedence over recentSessions for the same sessionId.
    const alphaView = view.projectFor("alpha");
    expect({
      found: alphaView !== null,
      projectId: alphaView?.projectId,
      path: alphaView?.path,
      title: alphaView?.title,
      kind: alphaView?.kind,
      defaultPermissionMode: alphaView?.defaultPermissionMode,
      authorizationJson: alphaView?.authorizationJson,
      repoAuthorizationJson: alphaView?.repoAuthorizationJson,
      trusted: alphaView?.trusted,
      kvs: alphaView?.kvs,
      lastUsedModel: alphaView?.lastUsedModel,
      enabledPlugins: alphaView?.enabledPlugins,
      pluginConfigs: alphaView?.pluginConfigs,
      policyWarnings: alphaView?.policyWarnings,
      botsRoster: alphaView?.botsRoster,
      reviewerBotDescription: alphaView?.bots.reviewer?.description,
      lintCommandDescription: alphaView?.commands.lint?.description,
      sessionIds: alphaView?.sessions.map((s) => s.sessionId).sort(),
      sessionMap: alphaView?.sessionMap,
      scmBotNames: alphaView?.botsFromScm.map((b) => b.name).sort(),
    }).toEqual({
      found: true,
      projectId: "alpha",
      path: "/ws/alpha",
      title: "Project alpha",
      kind: "local",
      defaultPermissionMode: "manual",
      authorizationJson: '{"allow":[]}',
      repoAuthorizationJson: '{"rules":[]}',
      trusted: true,
      kvs: { lang: "ts" },
      lastUsedModel: { model: "gpt-5" },
      enabledPlugins: ["git"],
      pluginConfigs: { git: { sign: true } },
      policyWarnings: ["proj-warn"],
      botsRoster: { reviewer: "bot-rev" },
      reviewerBotDescription: "Code reviewer",
      lintCommandDescription: "Run lint",
      sessionIds: ["s-active", "s-recent"],
      sessionMap: { "s-recent": "", "s-active": "" },
      scmBotNames: ["AlphaById", "AlphaByPath"],
    });

    // Inject active session overriding title on the same sessionId.
    await store.set("sessions", makeSession("s-recent", { projectId: "alpha", title: "Now Active", running: true }));
    await waitFor(() => view.sessionsById["s-recent"].title === "Now Active");
    expect(alphaView?.sessions.find((s) => s.sessionId === "s-recent")?.title).toBe("Now Active");

    const commandsRunsBefore = commandsRuns;
    const projectsRunsBefore = projectsRuns;
    const alphaTitleRunsBefore = alphaTitleRuns;

    // Updating connections synthesizes fallback entry for connections missing from projectionJson
    // and must NOT recompute commands or projectsByPath.
    await store.set("connections", makeConnection("conn-2", { status: "ready", modelsJson: '["gpt-5-mini"]' }));
    await waitFor(() => Object.hasOwn(view.connectionsById, "conn-2"));
    expect({
      conn2: {
        id: view.connections["conn-2"]?.id,
        driverName: view.connections["conn-2"]?.driverName,
        name: view.connections["conn-2"]?.name,
        readyState: view.connections["conn-2"]?.readyState,
        issue: view.connections["conn-2"]?.issue,
        driverResolvedName: view.connections["conn-2"]?.driver?.name,
        models: view.connections["conn-2"]?.live.models,
      },
      commandsRuns,
      projectsRuns,
    }).toEqual({
      conn2: {
        id: "conn-2",
        driverName: "openai",
        name: "Conn conn-2",
        readyState: "ready",
        issue: false,
        driverResolvedName: "openai",
        models: ["gpt-5-mini"],
      },
      commandsRuns: commandsRunsBefore,
      projectsRuns: projectsRunsBefore,
    });

    // Updating kernel_state.defaultModel must NOT recompute commands or projectsByPath.
    await store.set("kernel_state", makeKernelState({ defaultModel: "gpt-5", updatedAtMs: 2000 }));
    await waitFor(() => view.defaultModel === "gpt-5");
    expect({ commandsRuns, projectsRuns }).toEqual({
      commandsRuns: commandsRunsBefore,
      projectsRuns: projectsRunsBefore,
    });

    // Updating project beta must NOT recompute retained alpha ProjectProjectionView.title.
    await store.set("projects", makeProject("beta", { title: "Beta Updated", updatedAtMs: 2001 }));
    await waitFor(() => view.projectFor("/ws/beta")?.title === "Beta Updated");
    expect(alphaTitleRuns).toBe(alphaTitleRunsBefore);

    // Updating project alpha updates projectFor("/ws/alpha") and alphaProject.title cleanly.
    await store.set("projects", makeProject("alpha", { title: "Alpha Updated", updatedAtMs: 2002 }));
    await waitFor(() => view.projectFor("/ws/alpha")?.title === "Alpha Updated");
    expect({
      alphaTitleRuns,
      missingProject: view.projectFor("missing"),
    }).toEqual({
      alphaTitleRuns: alphaTitleRunsBefore + 1,
      missingProject: null,
    });

    stopAlphaTitle();
    stopScm();
    stopSessions();
    stopConnections();
    stopProjects();
    stopCommands();
    stopAlpha();
    plane.dispose();
  });

  it("supports partial sources and degrades safely on empty or malformed JSON", async () => {
    await store.set("kernel_state", {
      id: "tenant-1",
      kernelId: "tenant-1",
      defaultModel: "m1",
      permissionMode: "manual",
      enabledPluginsJson: "{bad",
      kvsJson: "[1,2,3]",
      remoteStatusJson: "null",
      policyWarningsJson: '{"not":"array"}',
      projectionJson: "{malformed",
      updatedAtMs: 1000,
    });

    const plane = createReadonlyPlane(createLocalShapeTransport(hub), { kernelId: "tenant-1" });
    const partialView = new KernelProjectionView({ kernelMeta: plane.kernelMeta });
    const stop = autorun(() => {
      void partialView.row;
    });

    await waitFor(() => partialView.synced);
    expect({
      defaultModel: partialView.defaultModel,
      enabledPlugins: partialView.enabledPlugins,
      kvs: partialView.kvs,
      remoteStatus: partialView.remoteStatus,
      policyWarnings: partialView.policyWarnings,
      superKey: partialView.superKey,
      hideFloorTools: partialView.hideFloorTools,
      compactTriggers: partialView.compactTriggers,
      approvalAskThrottleMs: partialView.approvalAskThrottleMs,
      reActLoopIntentDetectedTrigger: partialView.reActLoopIntentDetectedTrigger,
      drivers: partialView.drivers,
      connections: partialView.connections,
      connectionsById: partialView.connectionsById,
      projects: partialView.projects,
      projectsByPath: partialView.projectsByPath,
      projectPaths: partialView.projectPaths,
      sessionsById: partialView.sessionsById,
      agentCalls: partialView.agentCalls,
      projectForAnything: partialView.projectFor("anything"),
    }).toEqual({
      defaultModel: "m1",
      enabledPlugins: [],
      kvs: {},
      remoteStatus: {},
      policyWarnings: [],
      superKey: "ctrl",
      hideFloorTools: false,
      compactTriggers: { soft: "75%", hard: "95%" },
      approvalAskThrottleMs: 2000,
      reActLoopIntentDetectedTrigger: { enabled: true },
      drivers: {},
      connections: {},
      connectionsById: {},
      projects: {},
      projectsByPath: {},
      projectPaths: [],
      sessionsById: {},
      agentCalls: {},
      projectForAnything: null,
    });

    const brokenProject = new ProjectProjectionView({
      projectId: "p-bad",
      kernelId: "tenant-1",
      title: "Broken",
      kind: "virtual",
      workspacePath: null,
      defaultPermissionMode: "manual",
      authorizationJson: "",
      repoAuthorizationJson: "",
      policyWarningsJson: "{bad",
      kvsJson: '{"ok":"yes","skip":123}',
      lastUsedModelJson: "[]",
      enabledPluginsJson: '[1,"ok"]',
      pluginConfigsJson: "bad",
      botsRosterJson: "null",
      trusted: false,
      contentHash: null,
      revision: 0,
      updatedAtMs: 1000,
    });
    expect({
      path: brokenProject.path,
      kvs: brokenProject.kvs,
      lastUsedModel: brokenProject.lastUsedModel,
      enabledPlugins: brokenProject.enabledPlugins,
      pluginConfigs: brokenProject.pluginConfigs,
      policyWarnings: brokenProject.policyWarnings,
      botsRoster: brokenProject.botsRoster,
      bots: brokenProject.bots,
      commands: brokenProject.commands,
      sessions: brokenProject.sessions,
      sessionMap: brokenProject.sessionMap,
      botsFromScm: brokenProject.botsFromScm,
    }).toEqual({
      path: "p-bad",
      kvs: { ok: "yes" },
      lastUsedModel: {},
      enabledPlugins: ["ok"],
      pluginConfigs: {},
      policyWarnings: [],
      botsRoster: {},
      bots: {},
      commands: {},
      sessions: [],
      sessionMap: {},
      botsFromScm: [],
    });

    stop();
    plane.dispose();
  });

  it("exposes strictly read-only views with zero write methods", () => {
    const plane = createReadonlyPlane(createLocalShapeTransport(hub));
    const kernelView = new KernelProjectionView(plane);
    const projectView = new ProjectProjectionView({
      projectId: "p1",
      kernelId: "local",
      title: "P1",
      kind: "local",
      workspacePath: "/ws/p1",
      defaultPermissionMode: "manual",
      authorizationJson: "{}",
      repoAuthorizationJson: "",
      policyWarningsJson: "[]",
      kvsJson: "{}",
      lastUsedModelJson: "{}",
      enabledPluginsJson: "[]",
      pluginConfigsJson: "{}",
      botsRosterJson: "{}",
      trusted: false,
      contentHash: null,
      revision: 0,
      updatedAtMs: 1000,
    });

    const kernelMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(kernelView)).filter((name) => {
      const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(kernelView), name);
      return name !== "constructor" && typeof desc?.value === "function";
    });
    const projectMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(projectView)).filter((name) => {
      const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(projectView), name);
      return name !== "constructor" && typeof desc?.value === "function";
    });

    const checkNoSetters = (instance: object): string[] => {
      const proto = Object.getPrototypeOf(instance) as object;
      return Object.getOwnPropertyNames(proto).filter(
        (name) => Object.getOwnPropertyDescriptor(proto, name)?.set !== undefined,
      );
    };

    expect({
      kernelMethods,
      projectMethods,
      kernelSetters: checkNoSetters(kernelView),
      projectSetters: checkNoSetters(projectView),
      kernelOwnKeys: Object.keys(kernelView),
      projectOwnKeys: Object.keys(projectView),
    }).toEqual({
      kernelMethods: ["pluginTool", "projectFor"],
      projectMethods: [],
      kernelSetters: [],
      projectSetters: [],
      kernelOwnKeys: [],
      projectOwnKeys: [],
    });

    plane.dispose();
  });
});
