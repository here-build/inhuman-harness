import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { ConnectionSpec, DriverSpec } from "@inhuman.tools/expectations";
import { prompt } from "@inhuman.tools/harness-commons";
import {
  type PendingApprovalRow,
  projectScopeId,
  type ScmResourceRow,
  type ShapeDeltaFrame,
  type StoredGrantRow,
} from "@inhuman.tools/harness-contract";
import {
  AgentCallJob,
  BotSpec,
  CommandSpec,
  InstalledPlugin,
  KernelDocument,
  KernelRoot,
  ProjectDocument,
  SessionAdmission,
  SessionDocument,
  SessionOverview,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import { Client, type HarnessRpc, type PlaneClient } from "@inhuman.tools/harness-sdk";
import {
  clearTermContinue,
  pickContinueSession,
  readTermContinue,
  stampTermContinue,
} from "@inhuman.tools/harness-sdk/launch";
import type { ControlContract } from "@inhuman.tools/rpc-control";
import type { FlowContract, FlowResult } from "@inhuman.tools/rpc-core";
import { localContract, type LocalContract } from "@inhuman.tools/rpc-local";
import type { RuntimeContract } from "@inhuman.tools/rpc-runtime";
import { runInAction } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clusterWidth, maybeVisualMotion } from "../input-primitives.js";
import type { ComposerPaintInstance } from "../paint-dom.js";
import { createPaintReader } from "../paint-transport.js";
import { Tea, type TeaDeps } from "../tea.js";

const DEFAULTS_COMMANDS_DIR = fileURLToPath(
  new URL("../../../../../packages/harness/src/server/defaults/commands/", import.meta.url),
);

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

function createFakeRpc() {
  const runtime = {
    sessions: {
      create: vi.fn(async () => ({ sessionId: "s-created" })),
      rename: vi.fn(async (input: { title: string }) => ({ title: input.title })),
      patchSettings: vi.fn(async () => ({ ok: true as const })),
      compact: vi.fn(async () => ({ accepted: true })),
    },
    turns: {
      start: vi.fn(async () => ({ turnId: "t-new" })),
      steer: vi.fn(async () => ({ ok: true as const })),
      continue: vi.fn(async () => ({ ok: true as const })),
      cancel: vi.fn(async () => ({ ok: true as const })),
      rewind: vi.fn(async (input: { turnId: string }) => ({ turnId: input.turnId })),
      retry: vi.fn(async (input: { turnId: string }) => ({ turnId: input.turnId })),
    },
    queue: {
      enqueue: vi.fn(async () => ({ itemId: "q-new" })),
      steer: vi.fn(async () => ({ promoted: true })),
      remove: vi.fn(async () => ({ removed: true })),
    },
    approvals: {
      decide: vi.fn(async () => ({ settled: true })),
    },
    policy: {
      setMode: vi.fn(async (input: { mode: "manual" | "auto" | "yolo" }) => ({ mode: input.mode })),
      setClassMode: vi.fn(async (input: { mode: "manual" | "auto" | "always" | null }) => ({
        effectiveMode: input.mode,
      })),
      explain: vi.fn(async () => ({
        tier: "ask" as const,
        classes: [{ id: "file-read" as const, label: "File read" }],
        votes: [],
        resolver: { kind: "human" as const, layer: "dist" as const },
        grant: null,
        grantable: [],
        outcome: "prompts-you" as const,
        ack: null,
        reason: "outside workspace",
      })),
    },
    plugins: {
      invoke: vi.fn(async () => ({ ok: true as const, value: null })),
    },
  };

  const control = {
    kernel: {
      patchConfig: vi.fn(async () => ({ ok: true as const })),
    },
    projects: {
      create: vi.fn(async () => ({ projectId: projectScopeId("/tmp/p") })),
      patch: vi.fn(async (input: { projectId: string }) => ({ projectId: input.projectId })),
      delete: vi.fn(async () => ({ deleted: true })),
      setClassMode: vi.fn(async (input: { mode: "manual" | "auto" | "always" | null }) => ({
        effectiveMode: input.mode,
      })),
      skills: {
        upsert: vi.fn(async (input: { name: string }) => ({ skillId: `skill:${input.name}` })),
        delete: vi.fn(async () => ({ deleted: true })),
      },
      bots: {
        upsert: vi.fn(async (input: { name: string }) => ({ botId: `bot:${input.name}` })),
        delete: vi.fn(async () => ({ deleted: true })),
      },
      plugins: {
        invoke: vi.fn(async () => ({ ok: true as const, value: null })),
      },
    },
    sessions: {
      eval: vi.fn(async () => ({ evalId: "eval-1" })),
      cancelEval: vi.fn(async () => ({ cancelled: true })),
      setResident: vi.fn(async (input: { sessionId: string; resident: boolean }) => ({
        sessionId: input.sessionId,
        resident: input.resident,
      })),
      vacuumBlobs: vi.fn(async () => ({ deletedCount: 0, freedBytes: 0 })),
    },
    connections: {
      create: vi.fn(async (): Promise<FlowResult<{ connectionId: string }>> => ({
        status: "done",
        result: { connectionId: "conn-1" },
      })),
      patch: vi.fn(async () => ({ ok: true as const })),
      delete: vi.fn(async () => ({ deleted: true })),
      startAuth: vi.fn(async (): Promise<FlowResult<{ authenticated: true }>> => ({
        status: "done",
        result: { authenticated: true },
      })),
      logout: vi.fn(async () => ({ loggedOut: true })),
      refreshModels: vi.fn(async () => ({ ok: true as const })),
      refreshAllModels: vi.fn(async () => ({ refreshed: 0 })),
    },
    grants: {
      create: vi.fn(async () => ({
        grantId: "g-1",
        grant: {
          id: "g-1",
          scope: "session" as const,
          scopeKey: "s",
          subject: { kind: "tool" as const, name: "bash" },
          createdAtMs: 1,
          expiresAtMs: null,
          source: "prompt" as const,
          label: "bash",
        },
      })),
      revoke: vi.fn(async () => ({ revoked: true })),
    },
    plugins: {
      patch: vi.fn(async () => ({ ok: true as const })),
      invoke: vi.fn(async () => ({ ok: true as const, value: null })),
    },
    skills: {
      upsert: vi.fn(async (input: { name: string }) => ({ skillId: `skill:${input.name}` })),
      delete: vi.fn(async () => ({ deleted: true })),
    },
    bots: {
      upsert: vi.fn(async (input: { name: string }) => ({ botId: `bot:${input.name}` })),
      delete: vi.fn(async () => ({ deleted: true })),
    },
    registries: {
      searchMcp: vi.fn(async () => ({ servers: [] })),
    },
  };

  const flow = {
    submit: vi.fn(async (): Promise<FlowResult<unknown>> => ({
      status: "done",
      result: { authenticated: true },
    })),
    cancel: vi.fn(async () => ({ cancelled: true })),
  };

  const local = {
    daemon: {
      shutdown: vi.fn(async () => ({ shuttingDown: true })),
    },
    filesystem: {
      pickDirectory: vi.fn(async () => ({ path: "/tmp/p", cancelled: false })),
    },
    plugins: {
      install: vi.fn(async (input: { spec: string }) => ({ plugin: "tasks", npmName: input.spec })),
      remove: vi.fn(async () => ({ removed: true })),
    },
    remote: {
      startLogin: vi.fn(async (): Promise<FlowResult<{ email: string; machineId: string }>> => ({
        status: "done",
        result: { email: "dev@example.com", machineId: "m-1" },
      })),
      logout: vi.fn(async () => ({ wasLoggedIn: true })),
    },
  };

  const fetchAsset = vi.fn(async (sessionId: string, kind: "blobs" | "visuals", id: string) => {
    void sessionId;
    void kind;
    void id;
    return new Response(Uint8Array.from([0, 0, 0]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  });

  const rpc: HarnessRpc = {
    runtime: runtime as unknown as PlaneClient<RuntimeContract>,
    control: control as unknown as PlaneClient<ControlContract>,
    flow: flow as unknown as PlaneClient<FlowContract>,
    createPlaneClient: ((contract: unknown) => {
      if (contract === localContract) return local as unknown as PlaneClient<LocalContract>;
      throw new Error("unexpected plane contract in test");
    }) as HarnessRpc["createPlaneClient"],
    assetUrl: (sessionId, kind, id) => `http://daemon.local/assets/sessions/${sessionId}/${kind}/${id}`,
    fetchAsset,
  };

  return { rpc, runtime, control, flow, local, fetchAsset };
}

describe("HTTP oRPC v2 + Electric lanes TUI parity (#34 string-width, #35 features)", () => {
  const disposables: { dispose: () => Promise<void> | void }[] = [];

  afterEach(async () => {
    for (const item of disposables.splice(0).toReversed()) {
      await item.dispose();
    }
  });

  function openHarness(deps: TeaDeps = {}) {
    const mock = createFakeRpc();
    const laneCallbacks = new Map<string, (delta: ShapeDeltaFrame) => void>();
    const kernelProvider = {
      on: () => undefined,
      off: () => undefined,
      subscribeLane: (request: { lane: string }, onDelta?: (delta: ShapeDeltaFrame) => void) => {
        if (onDelta !== undefined) laneCallbacks.set(request.lane, onDelta);
        return () => undefined;
      },
    } as unknown as Client["kernelProvider"];
    const projectDoc = ProjectDocument.create("/tmp/p");
    const client = new Client(
      "/tmp/k",
      "/tmp/p",
      "s",
      KernelDocument.bootstrap(new KernelRoot()),
      projectDoc,
      SessionDocument.create("s", "/tmp/p"),
      null,
      kernelProvider,
      null,
      mock.rpc,
    );
    const watchAskSpy = vi.spyOn(client, "watchAsk").mockResolvedValue();
    const openSpy = vi.fn();
    const reader = createPaintReader();
    const tea = new Tea(
      client,
      (batch) => {
        for (const msg of batch) reader.apply(msg);
      },
      { open: openSpy, ...deps },
    );
    const emitLaneDelta = (lane: string, delta: ShapeDeltaFrame) => {
      const onDelta = laneCallbacks.get(lane);
      if (onDelta === undefined) throw new Error(`lane ${lane} was not subscribed`);
      onDelta(delta);
    };
    disposables.push({ dispose: () => tea[Symbol.dispose]() }, { dispose: () => client[Symbol.asyncDispose]() });
    return { client, tea, reader, watchAskSpy, openSpy, emitLaneDelta, ...mock };
  }

  function runSlash(tea: Tea, command: string): void {
    runInAction(() => {
      tea.draft = { draft: command, cursor: command.length, mark: null };
    });
    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
  }

  function typeText(tea: Tea, value: string): void {
    tea.handle({
      kind: "input_events",
      events: [...value].map((key) => ({ key })),
    });
  }

  async function dismissOverlay(tea: Tea): Promise<void> {
    tea.handle({ kind: "input_events", events: [{ key: "Escape" }] });
    await flush();
  }

  it("uses string-width in clusterWidth while keeping Quickdraw 2-column symbols", () => {
    expect({
      ascii: clusterWidth("a"),
      cjk: clusterWidth("漢"),
      zwjEmoji: clusterWidth("👨‍👩‍👧‍👦"),
      combining: clusterWidth("\u0301"),
      bell: clusterWidth("\u0007"),
      qdEnter: clusterWidth("⏎"),
      qdKeyO: clusterWidth("⒪"),
      qdKeyW: clusterWidth("⒲"),
    }).toEqual({
      ascii: 1,
      cjk: 2,
      zwjEmoji: 2,
      combining: 0,
      bell: 0,
      qdEnter: 2,
      qdKeyO: 2,
      qdKeyW: 2,
    });

    const op = maybeVisualMotion(
      { type: "move", to: "line_down" },
      { draft: "漢字abcdefg", cursor: 1, mark: null },
      12,
    );
    expect(op).toEqual({ type: "setCaret", cursor: 8, mark: null });
  });

  it("/agentic toggles when empty, honors on/off/true/false, and warns on bad args via control.sessions.setResident", async () => {
    const { client, tea, reader, control } = openHarness();

    runSlash(tea, "/agentic");
    await flush();
    expect(control.sessions.setResident).toHaveBeenCalledWith({ sessionId: "s", resident: true });
    expect(composerOf(reader).draft).toBe("agentic mode on");

    await dismissOverlay(tea);
    runInAction(() => {
      client.sessionRoot.agent.spec.resident = true;
    });

    runSlash(tea, "/agentic off");
    await flush();
    expect(control.sessions.setResident).toHaveBeenCalledWith({ sessionId: "s", resident: false });
    expect(composerOf(reader).draft).toBe("agentic mode off");

    await dismissOverlay(tea);
    control.sessions.setResident.mockClear();

    runSlash(tea, "/agentic maybe");
    await flush();
    expect(control.sessions.setResident).not.toHaveBeenCalled();
    expect(composerOf(reader).draft).toContain("usage: /agentic");
  });

  it("surfaces watchAsk stream errors instead of swallowing them", async () => {
    const { client, reader, watchAskSpy } = openHarness();
    watchAskSpy.mockRejectedValue(new Error("socket closed"));

    const ask = new AgentCallJob({
      toolCallId: "call-ask",
      name: "agent__ask",
      argsJson: JSON.stringify({ spec: "explore", message: "map repo" }),
      workerSessionId: "w-ask",
    });
    runInAction(() => {
      client.kernelRoot.sessions["w-ask"] = new SessionOverview({
        specName: "explore",
        oneShot: true,
        asking: true,
        unfinished: "ask",
      });
      client.sessionRoot.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`go`,
        doneWork: [ask],
        queue: [],
      });
    });

    await flush();
    expect(watchAskSpy).toHaveBeenCalledWith("w-ask");
    expect(composerOf(reader).draft).toContain("ask stream failed: socket closed");
  });

  it("/permissions supports mode, session/project class overrides, Electric grants lane, explain, and grants.revoke", async () => {
    const { tea, reader, runtime, control, emitLaneDelta } = openHarness();
    const expectedProjectId = projectScopeId("/tmp/p");

    runSlash(tea, "/permissions mode yolo");
    await flush();
    expect(runtime.policy.setMode).toHaveBeenCalledWith({ sessionId: "s", mode: "yolo" });
    expect(composerOf(reader).draft).toBe("permissions mode: yolo");

    await dismissOverlay(tea);
    control.projects.setClassMode.mockResolvedValueOnce({ effectiveMode: "auto" });

    runSlash(tea, "/permissions class package-install always project");
    await flush();
    expect(control.projects.setClassMode).toHaveBeenCalledWith({
      projectId: expectedProjectId,
      classId: "package-install",
      mode: "always",
    });
    expect(composerOf(reader).draft).toBe("class package-install (project): auto");

    await dismissOverlay(tea);
    runtime.policy.setClassMode.mockResolvedValueOnce({ effectiveMode: "always" });

    runSlash(tea, "/permissions class package-install always session");
    await flush();
    expect(runtime.policy.setClassMode).toHaveBeenCalledWith({
      sessionId: "s",
      classId: "package-install",
      mode: "always",
    });
    expect(composerOf(reader).draft).toBe("class package-install (session): always");

    await dismissOverlay(tea);
    runtime.policy.setClassMode.mockClear();
    control.projects.setClassMode.mockClear();

    runSlash(tea, "/permissions class invalid-class auto");
    await flush();
    expect(runtime.policy.setClassMode).not.toHaveBeenCalled();
    expect(control.projects.setClassMode).not.toHaveBeenCalled();
    expect(composerOf(reader).draft).toContain("usage: /permissions class");
    await dismissOverlay(tea);

    const grantRow: StoredGrantRow = {
      id: "grant-1",
      kernelId: "local",
      kind: "grant",
      scope: "session",
      scopeKey: "s",
      sessionId: "s",
      subjectJson: JSON.stringify({ kind: "path", cluster: "read", path: "/etc", depth: "subtree" }),
      label: "read /etc",
      source: "prompt",
      createdAtMs: 1,
      expiresAtMs: null,
    };
    emitLaneDelta("grants", {
      kind: "shape/delta",
      subscriptionId: "test-grants",
      offset: 1,
      reset: true,
      upserts: [grantRow],
      deletes: [],
    });

    runSlash(tea, "/permissions read /etc/passwd");
    await flush();
    expect(runtime.policy.explain).toHaveBeenCalledWith({
      sessionId: "s",
      probe: { kind: "path", cluster: "read", path: "/etc/passwd" },
    });
    expect(composerOf(reader).commandChoices.map((c: { readonly name: string }) => c.name)).toEqual([
      "Close",
      "Revoke read /etc",
    ]);

    tea.handle({ kind: "input_events", events: [{ key: "ArrowDown" }, { key: "Enter" }] });
    await flush();
    expect(control.grants.revoke).toHaveBeenCalledWith({ grantId: "grant-1" });
    await dismissOverlay(tea);
  });

  it("/skills reads Electric scm_resources lane and dispatches control.{skills,projects.skills}.{upsert,delete}", async () => {
    const { tea, reader, control, emitLaneDelta } = openHarness();
    const expectedProjectId = projectScopeId("/tmp/p");

    runSlash(tea, "/skills write project deploy | Deploy app | run deploy");
    await flush();
    expect(control.projects.skills.upsert).toHaveBeenCalledWith({
      projectId: expectedProjectId,
      name: "deploy",
      description: "Deploy app",
      body: "run deploy",
    });
    expect(composerOf(reader).draft).toBe("saved skill deploy (project)");

    await dismissOverlay(tea);

    const skillRow: ScmResourceRow = {
      id: `project:${expectedProjectId}:skill:deploy`,
      kernelId: "local",
      scope: "project",
      scopeId: expectedProjectId,
      kind: "skill",
      name: "deploy",
      source: "---\nname: deploy\ndescription: Deploy app\n---\n\nrun deploy\n",
      sha256: "abc",
      updatedAtMs: 1,
    };
    emitLaneDelta("scm_resources", {
      kind: "shape/delta",
      subscriptionId: "test-scm",
      offset: 1,
      reset: true,
      upserts: [skillRow],
      deletes: [],
    });

    runSlash(tea, "/skills list");
    await flush();
    expect(composerOf(reader).commandChoices.map((c: { readonly name: string }) => c.name)).toEqual([
      "Close",
      "deploy [project]",
    ]);

    tea.handle({ kind: "input_events", events: [{ key: "ArrowDown" }, { key: "Enter" }] });
    await flush();
    expect(control.projects.skills.delete).toHaveBeenCalledWith({
      projectId: expectedProjectId,
      name: "deploy",
    });
    await dismissOverlay(tea);

    runSlash(tea, "/skills remove home alpha");
    await flush();
    expect(control.skills.delete).toHaveBeenCalledWith({ name: "alpha" });
  });

  it("/bots lists home + project bots and dispatches control.{bots,projects.bots}.{upsert,delete}", async () => {
    const { client, tea, reader, control } = openHarness();
    const expectedProjectId = projectScopeId("/tmp/p");
    runInAction(() => {
      client.kernelRoot.bots.reviewer = new BotSpec({ name: "reviewer", description: "Code review" });
      client.projectRoot.bots.scout = new BotSpec({ name: "scout", description: "Repo scout" });
    });

    runSlash(tea, "/bots");
    await flush();
    expect(composerOf(reader).commandChoices.map((c: { readonly name: string }) => c.name)).toEqual([
      "Close",
      "reviewer [home]",
      "scout [project]",
    ]);

    await dismissOverlay(tea);

    runSlash(tea, "/bots write home helper | Assist | be brief");
    await flush();
    expect(control.bots.upsert).toHaveBeenCalledWith({
      name: "helper",
      description: "Assist",
      instructions: "be brief",
      recipeScope: "session",
      tools: [],
      skills: [],
      keepAlive: false,
    });
    expect(composerOf(reader).draft).toBe("saved bot helper (home)");

    await dismissOverlay(tea);

    runSlash(tea, "/bots remove project scout");
    await flush();
    expect(control.projects.bots.delete).toHaveBeenCalledWith({
      projectId: expectedProjectId,
      name: "scout",
    });
    expect(composerOf(reader).draft).toBe("removed bot scout (project)");
  });

  it("rewinds turns with pictures by fetching HTTP /assets/.../visuals before runtime.turns.rewind and reattaching on turns.start", async () => {
    const { client, tea, runtime, fetchAsset } = openHarness();
    const order: string[] = [];
    fetchAsset.mockImplementationOnce(async (sessionId, kind, id) => {
      order.push(`asset:${sessionId}:${kind}:${id}`);
      return new Response(Uint8Array.from([0, 0, 0]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    });
    runtime.turns.rewind.mockImplementationOnce(async (input: { turnId: string }) => {
      order.push(`rewind:${input.turnId}`);
      return { turnId: input.turnId };
    });

    const t1 = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`one`, queue: [] });
    const t2 = new SessionTurn({
      turnTail: t1,
      prompt: prompt.user`describe`,
      visualsJson: JSON.stringify([
        { id: "pic-1", mime: "image/png", width: 100, height: 80, resizedFrom: null, sourcePath: "/tmp/a.png" },
      ]),
      queue: [],
    });
    const t3 = new SessionTurn({ turnTail: t2, prompt: prompt.user`three`, queue: [] });
    runInAction(() => {
      client.sessionRoot.head = t3;
      client.sessionRoot.tip = t3;
    });

    runSlash(tea, "/rewind");
    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();

    expect(order).toEqual(["asset:s:visuals:pic-1", `rewind:${t1.uuid}`]);
    expect(tea.draft.draft).toBe("describe");

    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();

    expect(runtime.turns.start).toHaveBeenCalledWith({
      sessionId: "s",
      prompt: "describe",
      visuals: [{ mime: "image/png", bytesBase64: "AAAA", sourcePath: "/tmp/a.png" }],
    });
  });

  it("prompts in TUI before connections.delete, plugins.remove, and empty-spec plugins.install", async () => {
    const { client, tea, reader, control, local } = openHarness();
    runInAction(() => {
      const driver = new DriverSpec({ name: "openai", abilityClaim: ["completion"] });
      client.kernelRoot.drivers.openai = driver;
      client.kernelRoot.connections["openai-1"] = new ConnectionSpec({
        id: "openai-1",
        name: "OpenAI",
        driver,
      });
      client.kernelRoot.commands.connect = new CommandSpec({
        verb: "connect",
        body: JSON.stringify({ kind: "choice", context: "connect" }),
      });
      client.kernelRoot.plugins.tasks = new InstalledPlugin({
        pluginName: "tasks",
        sourceNpm: "@inhuman.tools/plugin-tasks",
        enabled: true,
        foreground: true,
      });
      client.kernelRoot.commands.plugins = new CommandSpec({
        verb: "plugins",
        body: readFileSync(`${DEFAULTS_COMMANDS_DIR}plugins.scm`, "utf8"),
      });
    });

    // 1. Pre-call confirmation on control.connections.delete
    runInAction(() => {
      tea.draft = { draft: "/connect", cursor: 8, mark: null };
    });
    tea.handle({ kind: "input_events", events: [{ key: "x", ctrl: true }] });
    await flush();
    expect(control.connections.delete).not.toHaveBeenCalled();
    expect(composerOf(reader).draft).toContain("Remove connection openai-1?");

    await dismissOverlay(tea);
    expect(control.connections.delete).not.toHaveBeenCalled();

    runInAction(() => {
      tea.draft = { draft: "/connect", cursor: 8, mark: null };
    });
    tea.handle({ kind: "input_events", events: [{ key: "x", ctrl: true }] });
    await flush();
    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();
    expect(control.connections.delete).toHaveBeenCalledWith({ connectionId: "openai-1" });

    // 2. Pre-call confirmation on local.plugins.remove
    runInAction(() => {
      tea.draft = { draft: "/plugins", cursor: 8, mark: null };
    });
    tea.handle({ kind: "input_events", events: [{ key: "x", ctrl: true }] });
    await flush();
    expect(local.plugins.remove).not.toHaveBeenCalled();
    expect(composerOf(reader).draft).toContain("Remove plugin tasks?");

    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();
    expect(local.plugins.remove).toHaveBeenCalledWith({ plugin: "tasks" });

    // 3. Pre-call package spec prompt when local.plugins.install has no spec
    runInAction(() => {
      tea.draft = { draft: "/plugins", cursor: 8, mark: null };
    });
    tea.handle({ kind: "input_events", events: [{ key: "n", ctrl: true }] });
    await flush();
    expect(local.plugins.install).not.toHaveBeenCalled();
    expect(tea.callbackSurface?.name).toBe("Install plugin");

    typeText(tea, "@inhuman.tools/plugin-custom");
    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();
    expect(local.plugins.install).toHaveBeenCalledWith({ spec: "@inhuman.tools/plugin-custom" });
  });

  it("drives multi-step FlowStep (open-url -> input) for connections.create and cancels via flow.cancel", async () => {
    const { client, tea, runtime, control, flow, openSpy } = openHarness();
    runInAction(() => {
      const driver = new DriverSpec({
        name: "openai",
        abilityClaim: ["completion"],
        multiplicity: "add-by-default",
        description: "OpenAI",
      });
      client.kernelRoot.drivers.openai = driver;
      client.kernelRoot.commands.connect = new CommandSpec({
        verb: "connect",
        body: JSON.stringify({ kind: "choice", context: "connect" }),
      });
    });

    control.connections.create.mockResolvedValueOnce({
      status: "needs_input",
      flowId: "flow-1",
      expiresAtMs: Date.now() + 60_000,
      step: {
        kind: "open-url",
        url: "https://auth.example.com/device",
        title: "Open browser to authorize",
        code: "ABCD-1234",
        input: "text",
      },
    });
    flow.submit
      .mockResolvedValueOnce({
        status: "needs_input",
        flowId: "flow-1",
        expiresAtMs: Date.now() + 60_000,
        step: {
          kind: "input",
          title: "Paste API Token",
          description: "Stored locally",
          secret: true,
        },
      })
      .mockResolvedValueOnce({
        status: "done",
        result: { connectionId: "openai-new" },
      });

    runSlash(tea, "/connect");
    await flush();

    // Empty Enter on open-url with input triggers openExternalUrl + FlowAnswer { kind: "opened" }.
    expect(tea.callbackSurface?.name).toBe("Open browser to authorize");
    expect(tea.callbackSurface?.description).toContain("Code: ABCD-1234");
    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();
    expect(openSpy).toHaveBeenCalledWith("https://auth.example.com/device");
    expect(flow.submit).toHaveBeenNthCalledWith(1, {
      flowId: "flow-1",
      answer: { kind: "opened", url: "https://auth.example.com/device" },
    });

    // Step 2: secret text input -> done -> patches session connectionId and moves to /model
    expect(tea.callbackSurface?.name).toBe("Paste API Token");
    expect(tea.callbackSurface?.secret).toBe(true);
    typeText(tea, "sk-test-99");
    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();
    expect(flow.submit).toHaveBeenNthCalledWith(2, {
      flowId: "flow-1",
      answer: { kind: "text", input: "sk-test-99" },
    });
    expect(runtime.sessions.patchSettings).toHaveBeenCalledWith({
      sessionId: "s",
      connectionId: "openai-new",
    });
    expect(tea.draft.draft).toBe("/model");

    // Esc cancellation during open-url flow calls flow.cancel
    control.connections.create.mockResolvedValueOnce({
      status: "needs_input",
      flowId: "flow-cancel-me",
      expiresAtMs: Date.now() + 60_000,
      step: {
        kind: "open-url",
        url: "https://auth.example.com/oauth",
        title: "Continue in browser",
      },
    });
    runSlash(tea, "/connect");
    await flush();
    expect(openSpy).toHaveBeenCalledWith("https://auth.example.com/oauth");
    await dismissOverlay(tea);
    expect(flow.cancel).toHaveBeenCalledWith({ flowId: "flow-cancel-me" });
  });

  it("reconciles slash kv/set & kv/clear definitions to runtime.sessions.patchSettings and control.kernel.patchConfig", async () => {
    const { client, tea, runtime, control } = openHarness();
    runInAction(() => {
      const driver = new DriverSpec({ name: "openai", abilityClaim: ["completion"] });
      client.kernelRoot.drivers.openai = driver;
      const conn = new ConnectionSpec({
        name: "OpenAI",
        driver,
      });
      conn.live = { models: ["gpt-5"] };
      client.kernelRoot.connections.openai = conn;
      client.kernelRoot.commands.model = new CommandSpec({
        verb: "model",
        body: JSON.stringify({
          kind: "choice",
          context: "model",
          action: [{ kind: "action", op: "kv/set", params: { key: "model", value: "" } }],
        }),
      });
      client.kernelRoot.commands.kernelmodel = new CommandSpec({
        verb: "kernelmodel",
        body: JSON.stringify({
          kind: "choice",
          action: [{ kind: "action", op: "kv/set", params: { key: "model", value: "gpt-5", scope: "kernel" } }],
        }),
      });
    });

    runSlash(tea, "/model gpt-5");
    await flush();
    expect(runtime.sessions.patchSettings).toHaveBeenCalledWith({
      sessionId: "s",
      connectionId: "openai",
      model: "gpt-5",
    });

    runSlash(tea, "/kernelmodel");
    await flush();
    expect(control.kernel.patchConfig).toHaveBeenCalledWith({
      defaultModel: "gpt-5",
    });
  });

  it("steers & removes explicit queue items and decides approvals with Electric pendingApprovals lane", async () => {
    const { client, tea, runtime } = openHarness();
    const q1 = new SessionAdmission({ text: prompt.user`first queued` });
    const q2 = new SessionAdmission({ text: prompt.user`second queued` });
    const approvalLeaf = new SystemToolJob({
      toolCallId: "call-1",
      name: "bash",
      argsJson: JSON.stringify({ command: "ls" }),
    });
    const running = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`running`,
      doneWork: [],
      queue: [approvalLeaf],
    });
    runInAction(() => {
      client.sessionRoot.head = running;
      client.sessionRoot.tip = running;
      client.sessionRoot.promptQueue.push(q1, q2);
    });

    // Busy queue hotkeys steer & remove explicit itemId / targetTurnId
    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();
    expect(runtime.queue.steer).toHaveBeenCalledWith({
      sessionId: "s",
      itemId: q1.uuid,
      targetTurnId: running.uuid,
    });

    tea.handle({ kind: "input_events", events: [{ key: "Escape" }] });
    await flush();
    expect(runtime.queue.remove).toHaveBeenCalledWith({
      sessionId: "s",
      itemId: q2.uuid,
    });

    // Now the queued job asks for human approval and lands in client.pendingApprovals
    runInAction(() => {
      approvalLeaf.stampPolicy("ask", null, null, {
        classesJson: '["exec-unknown"]',
        votesJson: JSON.stringify([{ disposition: "ask", class: "exec-unknown", ruleId: "r-shell" }]),
      });
    });

    const approvalRow: PendingApprovalRow = {
      approvalId: approvalLeaf.uuid,
      kernelId: "local",
      sessionId: "s",
      turnId: running.uuid,
      kind: "ask",
      tool: "bash",
      object: "ls",
      summary: "Run ls",
      detail: "",
      verdictJson: "{}",
      flagsJson: "[]",
      grantOptionsJson: "[]",
      ackOptionsJson: "[]",
      widenPath: null,
      escalatedFromSessionId: null,
      createdAtMs: 1,
    };
    client.pendingApprovals.applyFrame({
      kind: "shape/delta",
      subscriptionId: "approvals",
      offset: 1,
      reset: true,
      upserts: [approvalRow],
      deletes: [],
    });

    // Enter while ask cover is live settles the Electric approval row
    tea.handle({ kind: "input_events", events: [{ key: "Enter" }] });
    await flush();
    expect(runtime.approvals.decide).toHaveBeenCalledWith({
      sessionId: "s",
      approvalId: approvalLeaf.uuid,
      decision: "allow",
    });
  });

  it("persists local term-continue.json for --continue without RPC", async () => {
    const kernelRoot = await mkdtemp(`${tmpdir()}/tui-term-continue-`);
    try {
      const env = { TERM_SESSION_ID: "tab-42" };
      const doc = KernelDocument.bootstrap(new KernelRoot());
      doc.root.sessions["s-live"] = new SessionOverview({ title: "Live session" });
      const liveSession = SessionDocument.create("s-live", "/tmp/p");

      await stampTermContinue(kernelRoot, env, liveSession.root);
      expect(await readTermContinue(kernelRoot)).toEqual({ "emu=tab-42": "s-live" });

      const picked = await pickContinueSession({
        key: "emu=tab-42",
        termContinue: await readTermContinue(kernelRoot),
        sessions: doc.root.sessions,
        occupied: new Set(),
        sessionExists: async (id) => id === "s-stale-missing",
      });
      expect(picked.staleKeyToClear).toBe("emu=tab-42");

      if (picked.staleKeyToClear !== null) {
        await clearTermContinue(kernelRoot, picked.staleKeyToClear);
      }
      expect(await readTermContinue(kernelRoot)).toEqual({});
    } finally {
      await rm(kernelRoot, { recursive: true, force: true });
    }
  });
});
