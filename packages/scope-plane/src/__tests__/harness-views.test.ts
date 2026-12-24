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

    expect(view.defaultPermissionMode).toBe("auto");
    expect(view.authorizationJson).toBe('{"allow":["read"]}');
    expect(view.compactStrategy).toBe("@custom/compact.scm");
    expect(view.compactKeepTurns).toBe(3);
    expect(view.autoModeClassifier).toBe("@custom/judge.scm");
    expect(view.enabledPlugins).toEqual(["todo", "search"]);
    expect(view.kvs).toEqual({ theme: "dark" });
    expect(view.remoteStatus).toEqual({ connected: true });
    expect(view.policyWarnings).toEqual(["warn-1"]);
    expect(view.superKey).toBe("cmd");
    expect(view.hideFloorTools).toBe(true);
    expect(view.contextGlowRemaining).toBe("42%");
    expect(view.compactTriggers).toEqual({ soft: "70%", hard: "88%" });
    expect(view.approvalAskThrottleMs).toBe(150);
    expect(view.speculativePolicyProcessingTools).toBe(4);
    expect(view.shellTailBytes).toBe(4096);
    expect(view.statusline).toBe("{{model}}");
    expect(view.statuslineRefresh).toBe("5s");
    expect(view.reActLoopIntentDetectedEnabled).toBe(false);
    expect(view.reActLoopIntentDetectedTrigger).toEqual({ enabled: false });
    expect(view.retryMaxAttempts).toBe(5);
    expect(view.retryBackgroundMaxAttempts).toBe(2);
    expect(view.modelsUsage).toEqual({ "conn-1/gpt-5": 1234 });
    expect(view.lastUsedConnectionModel).toEqual({ "conn-1": "gpt-5" });
    expect(view.botsRoster).toEqual({ helper: "bot-helper" });
    expect(view.drivers.openai.abilityClaim).toEqual(["chat", "tools"]);
    expect(view.drivers.openai.readyState).toBe("ready");
    expect(view.connections["conn-1"]).toMatchObject({
      id: "conn-1",
      driverName: "openai",
      name: "OpenAI Primary",
      readyState: "failed",
      error: "boom",
      issue: "failed",
      configuration: { baseUrl: "https://api.openai.com/v1" },
      live: { models: ["gpt-5"] },
    });
    expect(view.connections["conn-1"]?.driver?.name).toBe("openai");
    expect(view.plugins.todo.pluginName).toBe("todo");
    expect(view.plugins.todo.sourceVersion).toBe("1.2.3");
    expect(view.pluginTool("todo__add")).toEqual({
      name: "todo__add",
      caption: "Add task",
      question: "Add?",
      effect: "Adds",
    });
    expect(view.pluginTool("")).toBeUndefined();
    expect(view.commands.ship.verb).toBe("ship");
    expect(view.bots.helper.keepAlive).toBe(true);
    expect(view.agentCalls["call-1"]).toEqual({
      callId: "call-1",
      callerSessionId: "s-active",
      workerSessionId: "s-other",
      spec: "helper",
      oneShot: true,
      completed: false,
    });
    expect(view.projects).toEqual({ "/ws/alpha": "", "/ws/beta": "" });
    expect(view.projectPaths).toEqual(["/ws/alpha", "/ws/beta"]);

    // activeSessions takes precedence over recentSessions for the same sessionId.
    const alphaView = view.projectFor("alpha");
    expect(alphaView).not.toBeNull();
    expect(alphaView?.projectId).toBe("alpha");
    expect(alphaView?.path).toBe("/ws/alpha");
    expect(alphaView?.title).toBe("Project alpha");
    expect(alphaView?.kind).toBe("local");
    expect(alphaView?.defaultPermissionMode).toBe("manual");
    expect(alphaView?.authorizationJson).toBe('{"allow":[]}');
    expect(alphaView?.repoAuthorizationJson).toBe('{"rules":[]}');
    expect(alphaView?.trusted).toBe(true);
    expect(alphaView?.kvs).toEqual({ lang: "ts" });
    expect(alphaView?.lastUsedModel).toEqual({ model: "gpt-5" });
    expect(alphaView?.enabledPlugins).toEqual(["git"]);
    expect(alphaView?.pluginConfigs).toEqual({ git: { sign: true } });
    expect(alphaView?.policyWarnings).toEqual(["proj-warn"]);
    expect(alphaView?.botsRoster).toEqual({ reviewer: "bot-rev" });
    expect(alphaView?.bots.reviewer?.description).toBe("Code reviewer");
    expect(alphaView?.commands.lint?.description).toBe("Run lint");
    expect(alphaView?.sessions.map((s) => s.sessionId).sort()).toEqual(["s-active", "s-recent"]);
    expect(alphaView?.sessionMap).toEqual({ "s-recent": "", "s-active": "" });
    expect(alphaView?.botsFromScm.map((b) => b.name).sort()).toEqual(["AlphaById", "AlphaByPath"]);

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
    expect(view.connections["conn-2"]).toMatchObject({
      id: "conn-2",
      driverName: "openai",
      name: "Conn conn-2",
      readyState: "ready",
      issue: false,
    });
    expect(view.connections["conn-2"]?.driver?.name).toBe("openai");
    expect(view.connections["conn-2"]?.live.models).toEqual(["gpt-5-mini"]);
    expect(commandsRuns).toBe(commandsRunsBefore);
    expect(projectsRuns).toBe(projectsRunsBefore);

    // Updating kernel_state.defaultModel must NOT recompute commands or projectsByPath.
    await store.set("kernel_state", makeKernelState({ defaultModel: "gpt-5", updatedAtMs: 2000 }));
    await waitFor(() => view.defaultModel === "gpt-5");
    expect(commandsRuns).toBe(commandsRunsBefore);
    expect(projectsRuns).toBe(projectsRunsBefore);

    // Updating project beta must NOT recompute retained alpha ProjectProjectionView.title.
    await store.set("projects", makeProject("beta", { title: "Beta Updated", updatedAtMs: 2001 }));
    await waitFor(() => view.projectFor("/ws/beta")?.title === "Beta Updated");
    expect(alphaTitleRuns).toBe(alphaTitleRunsBefore);

    // Updating project alpha updates projectFor("/ws/alpha") and alphaProject.title cleanly.
    await store.set("projects", makeProject("alpha", { title: "Alpha Updated", updatedAtMs: 2002 }));
    await waitFor(() => view.projectFor("/ws/alpha")?.title === "Alpha Updated");
    expect(alphaTitleRuns).toBe(alphaTitleRunsBefore + 1);
    expect(view.projectFor("missing")).toBeNull();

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
    expect(partialView.defaultModel).toBe("m1");
    expect(partialView.enabledPlugins).toEqual([]);
    expect(partialView.kvs).toEqual({});
    expect(partialView.remoteStatus).toEqual({});
    expect(partialView.policyWarnings).toEqual([]);
    expect(partialView.superKey).toBe("ctrl");
    expect(partialView.hideFloorTools).toBe(false);
    expect(partialView.compactTriggers).toEqual({ soft: "75%", hard: "95%" });
    expect(partialView.approvalAskThrottleMs).toBe(2000);
    expect(partialView.reActLoopIntentDetectedTrigger).toEqual({ enabled: true });
    expect(partialView.drivers).toEqual({});
    expect(partialView.connections).toEqual({});
    expect(partialView.connectionsById).toEqual({});
    expect(partialView.projects).toEqual({});
    expect(partialView.projectsByPath).toEqual({});
    expect(partialView.projectPaths).toEqual([]);
    expect(partialView.sessionsById).toEqual({});
    expect(partialView.agentCalls).toEqual({});
    expect(partialView.projectFor("anything")).toBeNull();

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
    expect(brokenProject.path).toBe("p-bad");
    expect(brokenProject.kvs).toEqual({ ok: "yes" });
    expect(brokenProject.lastUsedModel).toEqual({});
    expect(brokenProject.enabledPlugins).toEqual(["ok"]);
    expect(brokenProject.pluginConfigs).toEqual({});
    expect(brokenProject.policyWarnings).toEqual([]);
    expect(brokenProject.botsRoster).toEqual({});
    expect(brokenProject.bots).toEqual({});
    expect(brokenProject.commands).toEqual({});
    expect(brokenProject.sessions).toEqual([]);
    expect(brokenProject.sessionMap).toEqual({});
    expect(brokenProject.botsFromScm).toEqual([]);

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

    expect(kernelMethods).toEqual(["pluginTool", "projectFor"]);
    expect(projectMethods).toEqual([]);

    const checkNoSetters = (instance: object): string[] => {
      const proto = Object.getPrototypeOf(instance) as object;
      return Object.getOwnPropertyNames(proto).filter(
        (name) => Object.getOwnPropertyDescriptor(proto, name)?.set !== undefined,
      );
    };
    expect(checkNoSetters(kernelView)).toEqual([]);
    expect(checkNoSetters(projectView)).toEqual([]);
    expect(Object.keys(kernelView)).toEqual([]);
    expect(Object.keys(projectView)).toEqual([]);

    plane.dispose();
  });
});
