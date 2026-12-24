import { prompt } from "@inhuman.tools/harness-commons";
import {
  type ConnectionRow,
  type KernelStateRow,
  projectScopeId,
  type ProjectRow,
  type ShapeDeltaFrame,
  type StoredGrantRow,
  type UiSlotRow,
} from "@inhuman.tools/harness-contract";
import {
  CompletionExpectation,
  CompletionJob,
  KernelDocument,
  KernelRoot,
  ProjectDocument,
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  STATUSLINE_NOTE_SEP,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import { Client, type HarnessRpc, type PlaneClient } from "@inhuman.tools/harness-sdk";
import type { ShapeTransport } from "@inhuman.tools/harness-sdk/readonly";
import type { ControlContract } from "@inhuman.tools/rpc-control";
import { localContract, type LocalContract } from "@inhuman.tools/rpc-local";
import type { RuntimeContract } from "@inhuman.tools/rpc-runtime";
import { runInAction } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openTuiLanes } from "../lanes.js";
import type { ComposerPaintInstance, StatuslinePaintInstance } from "../paint-dom.js";
import { createPaintReader } from "../paint-transport.js";
import { bootComposerDraft, Tea } from "../tea.js";

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function composerOf(reader: ReturnType<typeof createPaintReader>): ComposerPaintInstance {
  const node = reader.root?.children.find((child): child is ComposerPaintInstance => child.kind === "composer");
  if (node === undefined) throw new Error("missing composer node in paint tree");
  return node;
}

function statuslineOf(reader: ReturnType<typeof createPaintReader>): StatuslinePaintInstance {
  const node = reader.root?.children.find((child): child is StatuslinePaintInstance => child.kind === "statusline");
  if (node === undefined) throw new Error("missing statusline node in paint tree");
  return node;
}

function fakeRpc(): HarnessRpc {
  return {
    runtime: {
      policy: {
        explain: vi.fn(async () => ({
          tier: "ask" as const,
          classes: [],
          votes: [],
          resolver: { kind: "human" as const, layer: "dist" as const },
          grant: null,
          grantable: [],
          outcome: "prompts-you" as const,
          ack: null,
          reason: "",
        })),
      },
    } as unknown as PlaneClient<RuntimeContract>,
    control: {
      projects: {
        patch: vi.fn(async (input: { projectId: string }) => ({ projectId: input.projectId })),
      },
      grants: {
        revoke: vi.fn(async () => ({ revoked: true })),
      },
      bots: {
        delete: vi.fn(async () => ({ deleted: true })),
      },
    } as unknown as PlaneClient<ControlContract>,
    flow: {} as HarnessRpc["flow"],
    createPlaneClient: ((contract: unknown) => {
      if (contract === localContract) return {} as PlaneClient<LocalContract>;
      throw new Error("unexpected contract");
    }) as HarnessRpc["createPlaneClient"],
    assetUrl: () => "http://daemon.local/assets/stub",
    fetchAsset: async () => new Response(null, { status: 404 }),
  };
}

function createProjectionHarness(args?: {
  readonly projectPath?: string;
  readonly sessionId?: string;
  readonly now?: () => number;
}) {
  const projectPath = args?.projectPath ?? "/workspace/proj";
  const sessionId = args?.sessionId ?? "s-proj";
  const laneCallbacks = new Map<string, ((delta: ShapeDeltaFrame) => void)[]>();
  const subscribeCounts = new Map<string, number>();
  const unsubCounts = new Map<string, number>();

  const subscribeLane = (request: { lane: string }, onDelta?: (delta: ShapeDeltaFrame) => void) => {
    subscribeCounts.set(request.lane, (subscribeCounts.get(request.lane) ?? 0) + 1);
    if (onDelta !== undefined) {
      const list = laneCallbacks.get(request.lane) ?? [];
      list.push(onDelta);
      laneCallbacks.set(request.lane, list);
    }
    return () => {
      unsubCounts.set(request.lane, (unsubCounts.get(request.lane) ?? 0) + 1);
    };
  };

  const sessionProvider = {
    on: () => undefined,
    off: () => undefined,
    subscribeLane,
    asShapeTransport: (): ShapeTransport => ({ subscribe: subscribeLane }),
  } as unknown as Client["sessionProvider"];
  const kernelProvider = {
    on: () => undefined,
    off: () => undefined,
    subscribeLane,
    asShapeTransport: (): ShapeTransport => ({ subscribe: subscribeLane }),
  } as unknown as Client["kernelProvider"];

  const client = new Client(
    "/tmp/k-proj",
    projectPath,
    sessionId,
    KernelDocument.bootstrap(new KernelRoot()),
    ProjectDocument.create(projectPath),
    SessionDocument.create(sessionId, projectPath),
    sessionProvider,
    kernelProvider,
    null,
    fakeRpc(),
    { projectionOnlyScope: true },
  );

  const emitLane = (lane: string, upserts: Record<string, unknown>[], offset = 1, reset = true) => {
    const callbacks = laneCallbacks.get(lane) ?? [];
    if (callbacks.length === 0) throw new Error(`lane ${lane} was not subscribed`);
    for (const cb of callbacks) {
      cb({
        kind: "shape/delta",
        subscriptionId: `sub-${lane}`,
        offset,
        reset,
        upserts,
        deletes: [],
      });
    }
  };

  return { client, subscribeCounts, unsubCounts, emitLane, projectPath, sessionId };
}

describe("projectionOnlyScope TUI migration", () => {
  const disposables: { dispose: () => Promise<void> | void }[] = [];

  afterEach(async () => {
    for (const item of disposables.splice(0).toReversed()) {
      await item.dispose();
    }
  });

  it("reuses client.plane without duplicating kernel lane subscriptions or disposing client.plane", () => {
    const harness = createProjectionHarness();
    disposables.push({ dispose: () => harness.client[Symbol.asyncDispose]() });

    const plane = harness.client.plane;
    expect(plane).not.toBeNull();

    const lanes = openTuiLanes(harness.client);
    expect(lanes.kernelMeta).toBe(plane!.kernelMeta);
    expect(lanes.projects).toBe(plane!.projects);
    expect(lanes.connections).toBe(plane!.connections);
    expect(lanes.grants).toBe(plane!.grants);
    expect(lanes.scmResources).toBe(plane!.scmResources);
    expect(lanes.activeSessions).toBe(plane!.activeSessions);
    expect(lanes.recentSessions).toBe(plane!.recentSessions);
    expect(lanes.kernelView).toBe(harness.client.kernelView);

    for (const sharedLane of [
      "kernel_meta",
      "projects",
      "connections",
      "grants",
      "scm_resources",
      "active_sessions",
      "recent_sessions",
    ]) {
      expect(harness.subscribeCounts.get(sharedLane)).toBe(1);
    }
    expect(harness.subscribeCounts.get("ui_slots")).toBe(1);

    lanes[Symbol.dispose]();
    expect(harness.unsubCounts.get("ui_slots")).toBe(1);
    expect(() => plane!.uiSlots("still-alive")).not.toThrow();
  });

  it("runs Tea purely from KernelProjectionView, ProjectProjectionView, grants, and ui_slots without reading kernelRoot or projectRoot", async () => {
    let clock = 10_000;
    const harness = createProjectionHarness({ now: () => clock });
    const { client, emitLane, projectPath, sessionId } = harness;
    const projectId = projectScopeId(projectPath);

    // Fail loudly if Tea ever falls back to scope_nodes document roots.
    Object.defineProperty(client, "kernelRoot", {
      get() {
        throw new Error("Tea must not read client.kernelRoot when projectionOnlyScope is true");
      },
    });
    Object.defineProperty(client, "projectRoot", {
      get() {
        throw new Error("Tea must not read client.projectRoot when projectionOnlyScope is true");
      },
    });

    const reader = createPaintReader();
    const tea = new Tea(
      client,
      (batch) => {
        for (const msg of batch) reader.apply(msg);
      },
      { now: () => clock },
    );
    disposables.push({ dispose: () => tea[Symbol.dispose]() }, { dispose: () => client[Symbol.asyncDispose]() });

    const kernelMeta: KernelStateRow = {
      id: "local",
      kernelId: "local",
      defaultModel: "gpt-5",
      permissionMode: "manual",
      enabledPluginsJson: JSON.stringify(["tasks"]),
      kvsJson: "{}",
      remoteStatusJson: "{}",
      policyWarningsJson: "[]",
      projectionJson: JSON.stringify({
        superKey: "cmd",
        hideFloorTools: true,
        compactTriggers: { soft: "60%", hard: "90%" },
        contextGlowRemaining: "80%",
        approvalAskThrottleMs: 1_500,
        drivers: {
          openai: {
            name: "openai",
            abilityClaim: ["completion"],
          },
        },
        connections: {
          "openai-1": {
            id: "openai-1",
            driverName: "openai",
            name: "OpenAI",
            readyState: "ready",
            live: { models: ["gpt-5"], windows: { "gpt-5": 100_000 } },
          },
        },
        plugins: {
          tasks: {
            pluginName: "tasks",
            enabled: true,
            foreground: true,
            problem: "failed to sync",
          },
        },
        commands: {
          custom: {
            verb: "custom",
            description: "Projected command",
            aliases: ["cu"],
            body: JSON.stringify({ kind: "choice", name: "custom" }),
          },
        },
        bots: {
          reviewer: {
            name: "reviewer",
            description: "Kernel bot",
          },
        },
        projectBots: {
          [projectId]: {
            scout: {
              name: "scout",
              description: "Project bot",
            },
          },
        },
      }),
      updatedAtMs: 1_000,
    };

    const projectRow: ProjectRow = {
      projectId,
      kernelId: "local",
      title: "Projected Repo",
      kind: "local",
      workspacePath: projectPath,
      defaultPermissionMode: "manual",
      authorizationJson: "",
      repoAuthorizationJson: "",
      policyWarningsJson: "[]",
      kvsJson: "{}",
      lastUsedModelJson: "{}",
      enabledPluginsJson: "[]",
      pluginConfigsJson: "{}",
      botsRosterJson: "{}",
      trusted: true,
      contentHash: null,
      revision: 1,
      updatedAtMs: 1_000,
    };

    const connectionRow: ConnectionRow = {
      id: "local:openai-1",
      kernelId: "local",
      connectionId: "openai-1",
      name: "OpenAI",
      driver: "openai",
      abilityClaimJson: JSON.stringify(["completion"]),
      enabled: true,
      status: "ready",
      toolCount: 0,
      error: "",
      settingsJson: JSON.stringify({ tools: ["!noisy"] }),
      modelsJson: JSON.stringify(["gpt-5"]),
      modelCapabilitiesJson: "{}",
      modelsError: "",
      updatedAtMs: 1_000,
    };

    const grantRow: StoredGrantRow = {
      id: "g-proj-1",
      kernelId: "local",
      scope: "project",
      scopeKey: projectId,
      sessionId: null,
      kind: "grant",
      subjectJson: JSON.stringify({ kind: "path", cluster: "read", path: "/etc", depth: "subtree" }),
      createdAtMs: 1_000,
      expiresAtMs: null,
      source: "prompt",
      label: "read /etc",
    };

    const statusSlot: UiSlotRow = {
      id: `${sessionId}:statusline_left:core`,
      kernelId: "local",
      sessionId,
      slotId: "statusline_left",
      ownerId: "core",
      revision: 1,
      nodeJson: JSON.stringify({ type: "text", content: `feat/proj${STATUSLINE_NOTE_SEP}live` }),
      updatedAtMs: 1_000,
    };

    emitLane("kernel_meta", [kernelMeta]);
    emitLane("projects", [projectRow]);
    emitLane("connections", [connectionRow]);
    emitLane("grants", [grantRow]);
    emitLane("scm_resources", []);
    emitLane("active_sessions", []);
    emitLane("recent_sessions", []);
    emitLane("ui_slots", [statusSlot]);

    runInAction(() => {
      client.sessionRoot.kvs.connection = "openai-1";
      client.sessionRoot.kvs.model = "gpt-5";
      const expectation = new CompletionExpectation({ connectionId: "openai-1", model: "gpt-5" });
      expectation.totalTokens = 30_000;
      expectation.contextLimit = 100_000;
      const turn = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`inspect projection`,
        doneWork: [new CompletionJob({ expectation })],
        queue: [],
      });
      client.sessionRoot.head = turn;
      client.sessionRoot.tip = turn;
    });
    tea.flushPaint();

    // Connection + plugin warning + compactTriggers + contextGlowRemaining + ui_slots
    const composer = composerOf(reader);
    expect(composer.statusItems).toEqual(["gpt-5", "OpenAI"]);
    expect(composer.errorLevel).toBe("warning");
    expect(composer.errorMessage).toBe("tasks: failed to sync");
    expect(composer.progressGlowAt).toBeCloseTo(0.8);
    expect(composer.progress).toBeCloseTo(0.5);
    expect(statuslineOf(reader).left).toBe("feat/proj");
    expect(statuslineOf(reader).note).toBe("live");

    // bootComposerDraft accepts ResolvedKernelConnectionView from KernelProjectionView
    expect(bootComposerDraft(undefined, Object.values(client.kernelView!.connections))).toBeUndefined();

    // Projected slash commands
    runInAction(() => {
      tea.draft = { draft: "/custom", cursor: 7, mark: null };
    });
    tea.flushPaint();
    expect(tea.commandChoices).toEqual([]);
    runInAction(() => {
      tea.draft = { draft: "/cu", cursor: 3, mark: null };
    });
    tea.flushPaint();
    expect(tea.commandChoices?.some((row) => row.name === "/custom")).toBe(true);

    // Projected kernel + project bots
    runInAction(() => {
      tea.draft = { draft: "/bots", cursor: 5, mark: null };
    });
    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();
    expect(tea.commandChoices?.map((row) => row.name)).toEqual(["Close", "reviewer [home]", "scout [project]"]);
    tea.handle({ kind: "input_events", events: [{ key: "Escape" }] });
    await flush();

    // Projected grants in /permissions
    runInAction(() => {
      tea.draft = { draft: "/permissions", cursor: 12, mark: null };
    });
    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();
    expect(tea.commandChoices?.some((row) => row.name.includes("read /etc"))).toBe(true);
    tea.handle({ kind: "input_events", events: [{ key: "Escape" }] });
    await flush();

    // superKey ("cmd") + approvalAskThrottleMs work purely from projection
    runInAction(() => {
      tea.draft = { draft: "draft in flight", cursor: 15, mark: null };
      const leaf = new SystemToolJob({
        toolCallId: "ask-throttle",
        name: "shell",
        argsJson: JSON.stringify({ command: "make deploy" }),
      });
      leaf.stampPolicy("ask", null, null, {
        classesJson: '["exec-unknown"]',
        votesJson: JSON.stringify([
          {
            disposition: "ask",
            class: "exec-unknown",
            ruleId: "r-shell",
            unit: { argv0: "make", spine: [], familyArgs: ["deploy"] },
          },
        ]),
      });
      const running = new SessionTurn({
        turnTail: client.sessionRoot.head ?? undefined,
        prompt: prompt.user`run`,
        doneWork: [],
        queue: [leaf],
      });
      client.sessionRoot.head = running;
      client.sessionRoot.tip = running;
    });
    tea.flushPaint();
    // While approvalAskThrottleMs (1500ms) is armed, the ask cover waits before isolating the draft,
    // and superKey ("cmd") is already reflected in painted hotkeys.
    expect(composerOf(reader).mode).toBe("normal");
    expect(composerOf(reader).hotkeys.some((hk) => hk.key.startsWith("Cmd+"))).toBe(true);
    clock += 1_550;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1_550);
    });
    tea.flushPaint();
    expect(composerOf(reader).mode).toBe("isolated");
    expect(composerOf(reader).hotkeys.some((hk) => hk.key.startsWith("Cmd+"))).toBe(true);
  });
});
