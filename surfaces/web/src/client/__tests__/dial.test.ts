import type { ShapeDeltaFrame, ShapeSubscribeFrame } from "@inhuman.tools/harness-contract";
import { computed, isObservableProp, reaction } from "mobx";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Dial } from "../dial.js";
import { appLocation } from "../location.js";
import { MemorySnapshotStore } from "../snapshot-store.js";

type FakeDoc = {
  readonly guid: string;
  readonly isDestroyed: boolean;
  destroy(): void;
};

type FakeConnection = {
  readonly roomname: string;
  readonly doc: FakeDoc;
  readonly params: Record<string, string>;
  readonly options: { readonly subscribeRoomNodes?: boolean };
  readonly awareness: Record<string, unknown>;
  shouldConnect: boolean;
  wsconnected: boolean;
  subscribeLane: ReturnType<typeof vi.fn>;
  asShapeTransport(): {
    subscribe(frame: ShapeSubscribeFrame, onDelta: (delta: ShapeDeltaFrame) => void): () => void;
  };
  on(event: string, fn: (...args: unknown[]) => void): void;
  off(event: string, fn: (...args: unknown[]) => void): void;
  emit(event: string, ...args: unknown[]): void;
};

const peer = vi.hoisted(() => {
  const connections: FakeConnection[] = [];

  let deferNextKernelConnect: (() => void) | null = null;
  let onKernelDeferred: ((release: () => void) => void) | null = null;

  class FakeRoomConnection {
    readonly params: Record<string, string>;
    readonly options: { readonly subscribeRoomNodes?: boolean };
    readonly awareness: Record<string, unknown> = {};
    ws = null;
    shouldConnect = true;
    wsconnected = true;
    subscribeLane = vi.fn((_frame: ShapeSubscribeFrame, _onDelta: (delta: ShapeDeltaFrame) => void) => vi.fn());
    asShapeTransport() {
      return {
        subscribe: (frame: ShapeSubscribeFrame, onDelta: (delta: ShapeDeltaFrame) => void) =>
          this.subscribeLane(frame, onDelta) as () => void,
      };
    }
    readonly #listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    constructor(
      _origin: string,
      readonly roomname: string,
      readonly doc: FakeDoc,
      options: { params?: Record<string, string>; subscribeRoomNodes?: boolean } = {},
    ) {
      this.params = options.params ?? {};
      this.options = options;
      if (roomname === "kernel" && onKernelDeferred !== null) {
        const notify = onKernelDeferred;
        onKernelDeferred = null;
        this.wsconnected = false;
        deferNextKernelConnect = () => {
          this.wsconnected = true;
          this.emit("status", { status: "connected" });
        };
        notify(deferNextKernelConnect);
      }
      connections.push(this);
    }
    on(event: string, listener: (...args: unknown[]) => void): void {
      this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener]);
    }
    off(event: string, listener: (...args: unknown[]) => void): void {
      const prev = this.#listeners.get(event);
      if (!prev) return;
      this.#listeners.set(
        event,
        prev.filter((item) => item !== listener),
      );
    }
    emit(event: string, ...args: unknown[]): void {
      for (const listener of this.#listeners.get(event) ?? []) listener(...args);
    }
  }

  const createDoc = (opts?: { guid?: string }) => {
    let isDestroyed = false;
    return {
      guid: opts?.guid ?? "mock-doc-guid",
      revision: 0,
      clientID: 1,
      awareness: {},
      get isDestroyed() {
        return isDestroyed;
      },
      destroy() {
        isDestroyed = true;
      },
    };
  };

  return {
    waitForSync: vi.fn<() => Promise<void>>(),
    destroyRoomConnection: vi.fn(),
    sessionRoot: vi.fn((sessionId = "s1") => ({
      uuid: sessionId,
      sessionId,
      path: "/workspace",
      agent: { spec: { recipeScope: "project" } },
    })),
    connections,
    publish: vi.fn(),
    publishSeat: vi.fn(),
    createDoc: vi.fn(createDoc),
    RoomConnection: FakeRoomConnection,
    deferKernelConnect(cb: (release: () => void) => void) {
      onKernelDeferred = cb;
    },
    clearDeferredKernelConnect() {
      onKernelDeferred = null;
      deferNextKernelConnect = null;
    },
  };
});

vi.mock("@inhuman.tools/harness-peer", () => ({
  KERNEL_DOC_GUID: "harness:kernel",
  SessionDocument: {
    connect: vi.fn((_doc: FakeDoc) => {
      const opened = [...peer.connections].reverse().find((conn) => conn.roomname === "session");
      return { awareness: {}, root: peer.sessionRoot(opened?.params.sessionId ?? "s1") };
    }),
  },
  publishKernelSeat: peer.publishSeat,
  publishRevalidationDemand: peer.publish,
  bindTextFrames: vi.fn(),
  bindRoomAwareness: vi.fn(() => vi.fn()),
  detachLocalPresence: vi.fn(),
  destroyRoomConnection: peer.destroyRoomConnection,
  waitForSync: peer.waitForSync,
  createDoc: peer.createDoc,
  RoomConnection: peer.RoomConnection,
}));

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  return { promise, resolve, reject };
}

function holdNextSync() {
  const sync = deferred();
  const started = deferred();
  peer.waitForSync.mockImplementationOnce(() => {
    started.resolve();
    return sync.promise;
  });
  return { ...sync, started: started.promise };
}

const target = (sessionId: string, path = "/workspace") => ({
  kind: "project-session" as const,
  path,
  sessionId,
});

function sessionSummary(sessionId: string, workspacePath = "/workspace") {
  return {
    sessionId,
    kernelId: "local",
    projectId: workspacePath,
    title: `Title ${sessionId}`,
    workspacePath,
    mode: "assistant" as const,
    permissionMode: "manual",
    running: false,
    headTurnId: "t-1",
    parentSessionId: null,
    parentCallId: null,
    depth: 0,
    revision: 1,
    createdAtMs: 10,
    lastActiveAtMs: 20,
    archivedAtMs: null,
    pendingApprovalCount: 0,
    isActive: false,
  };
}

function seedRecentSessions(dial: Dial, ids: readonly string[]) {
  const kernelConnection = peer.connections.find((conn) => conn.roomname === "kernel")!;
  const recentSub = laneSubCall(kernelConnection, "recent_sessions");
  recentSub.handler({
    kind: "shape/delta",
    subscriptionId: recentSub.frame.subscriptionId,
    offset: 1,
    reset: true,
    upserts: ids.map((id) => sessionSummary(id)),
    deletes: [],
  });
  expect(dial.recentSessions.list.length).toBe(ids.length);
}

async function attachedDial() {
  const dial = new Dial("ws://localhost");
  await dial.follow(target("old"));
  expect(dial.session).not.toBeNull();
  expect(dial.attachedSessionId).toBe("old");
  expect(dial.attaching).toBe(false);
  expect(peer.connections.filter((conn) => conn.roomname === "project")).toEqual([]);
  return dial;
}

function published(dial: Dial) {
  return { session: dial.session, target: dial.target };
}

function expectRetained(dial: Dial, old: ReturnType<typeof published>) {
  expect(dial.session).toBe(old.session);
  expect(dial.target).toBe(old.target);
  expect(dial.attachedSessionId).toBeNull();
}

function projectRoot(path: string, sessionId = "other") {
  return { uuid: sessionId, sessionId, path, agent: { spec: { recipeScope: "project" } } };
}

function latestConnection() {
  return peer.connections[peer.connections.length - 1]!;
}

function laneSubCall(
  connection: FakeConnection,
  lane: string,
): {
  readonly frame: ShapeSubscribeFrame;
  readonly handler: (delta: ShapeDeltaFrame) => void;
  readonly unsub: ReturnType<typeof vi.fn>;
} {
  const index = connection.subscribeLane.mock.calls.findIndex(
    (call) => (call[0] as { readonly lane?: string }).lane === lane,
  );
  if (index === -1) throw new Error(`Missing ${lane} subscription on ${connection.roomname}`);
  return {
    frame: connection.subscribeLane.mock.calls[index]![0] as ShapeSubscribeFrame,
    handler: connection.subscribeLane.mock.calls[index]![1] as (delta: ShapeDeltaFrame) => void,
    unsub: connection.subscribeLane.mock.results[index]!.value as ReturnType<typeof vi.fn>,
  };
}

function expectAlive(connections: typeof peer.connections) {
  for (const connection of connections) {
    expect(peer.destroyRoomConnection).not.toHaveBeenCalledWith(connection);
    expect(connection.doc.isDestroyed).toBe(false);
  }
}

describe("Dial HTTP v2 client, contour detection, and readonly projections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    peer.connections.length = 0;
    peer.waitForSync.mockReset().mockResolvedValue(undefined);
  });

  it("connects kernel room with subscribeRoomNodes: false (no waitForSync), subscribes lanes, and routes HTTP oRPC + assets under relay prefix", async () => {
    const requests: Array<{ url: string; method: string; auth: string | null }> = [];
    const customFetch = vi.fn(async (req: Request) => {
      requests.push({ url: req.url, method: req.method, auth: req.headers.get("authorization") });
      if (req.url.includes("/assets/")) {
        return new Response("blob-text", { status: 200, headers: { "content-type": "text/plain" } });
      }
      if (req.url.endsWith("/rpc/runtime/sessions")) {
        return Response.json({ sessionId: "s-created" });
      }
      return Response.json({ ok: true });
    });

    const where = appLocation({
      pathname: "/m/mac-1/app/",
      protocol: "https:",
      host: "relay.example",
      search: "",
    });
    const dial = new Dial(where.roomOrigin, { where, token: "tok-1", fetch: customFetch });
    expect(dial.contour).toBe("server");
    expect(dial.local).toBeNull();

    await dial.follow({ kind: "kernel" });
    const kernelConnection = peer.connections.find((conn) => conn.roomname === "kernel")!;
    expect(kernelConnection).toBeDefined();
    expect(kernelConnection.options.subscribeRoomNodes).toBe(false);
    expect(peer.waitForSync).not.toHaveBeenCalled();
    expect(kernelConnection.subscribeLane.mock.calls.map((c) => (c[0] as { lane: string }).lane)).toEqual([
      "kernel_meta",
      "projects",
      "connections",
      "active_sessions",
      "recent_sessions",
      "pending_approvals",
      "grants",
      "scm_resources",
    ]);

    await dial.control.kernel.patchConfig({ defaultPermissionMode: "auto" });
    const created = await dial.createSession({ scope: { kind: "global" } });
    expect(created).toEqual({ sessionId: "s-created" });
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/m/mac-1/rpc/control/kernel/config",
      "/m/mac-1/rpc/runtime/sessions",
    ]);
    expect(requests[0]?.auth).toBe("Bearer tok-1");

    const assetRes = await dial.fetchAsset("s-created", "blobs", "a".repeat(64));
    expect(await assetRes.text()).toBe("blob-text");
    expect(requests.at(-1)?.url).toBe(
      `https://relay.example/m/mac-1/assets/sessions/s-created/blobs/${"a".repeat(64)}`,
    );
    expect(dial.assetUrl("s-created", "visuals", "v1")).toBe(
      "https://relay.example/m/mac-1/assets/sessions/s-created/visuals/v1",
    );
  });

  it("never opens project WebSocket rooms and reactively reflects kernelView and projectView deltas", async () => {
    const dial = new Dial("ws://localhost", { snapshotStore: null });
    await dial.follow({ kind: "project", path: "/p1" });
    expect(peer.connections.map((conn) => conn.roomname)).toEqual(["kernel"]);
    expect(dial.projectView).toBeNull();

    const kernelConnection = peer.connections.find((conn) => conn.roomname === "kernel")!;
    const metaSub = laneSubCall(kernelConnection, "kernel_meta");
    const projectsSub = laneSubCall(kernelConnection, "projects");
    const connectionsSub = laneSubCall(kernelConnection, "connections");
    const activeSub = laneSubCall(kernelConnection, "active_sessions");
    const recentSub = laneSubCall(kernelConnection, "recent_sessions");

    metaSub.handler({
      kind: "shape/delta",
      subscriptionId: metaSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          id: "local",
          kernelId: "local",
          defaultModel: "gpt-6.1-sol",
          permissionMode: "auto",
          enabledPluginsJson: "[]",
          kvsJson: JSON.stringify({ model: "gpt-6.1-sol", connection: "chatgpt" }),
          remoteStatusJson: "",
          policyWarningsJson: "[]",
          projectionJson: JSON.stringify({
            approvalAskThrottleMs: 750,
            botsRoster: { scribe: "bot-1" },
            drivers: {
              chatgpt: { name: "chatgpt", abilityClaim: ["completion"], offers: [] },
            },
            connections: {
              chatgpt: {
                id: "chatgpt",
                driverName: "chatgpt",
                name: "ChatGPT",
                readyState: "ready",
                configuration: {},
                live: { models: ["gpt-6.1-sol"] },
              },
            },
          }),
          updatedAtMs: 1,
        },
      ],
      deletes: [],
    });

    projectsSub.handler({
      kind: "shape/delta",
      subscriptionId: projectsSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          projectId: "proj-1",
          kernelId: "local",
          title: "P1",
          kind: "local",
          workspacePath: "/p1",
          defaultPermissionMode: "yolo",
          authorizationJson: "",
          repoAuthorizationJson: "",
          policyWarningsJson: "[]",
          kvsJson: JSON.stringify({ model: "grok-4.7" }),
          lastUsedModelJson: "{}",
          enabledPluginsJson: "[]",
          pluginConfigsJson: "{}",
          botsRosterJson: JSON.stringify({ helper: "bot-2" }),
          trusted: true,
          contentHash: null,
          revision: 1,
          updatedAtMs: 1,
        },
      ],
      deletes: [],
    });

    connectionsSub.handler({
      kind: "shape/delta",
      subscriptionId: connectionsSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          id: "local\u0000grok",
          kernelId: "local",
          connectionId: "grok",
          name: "Grok",
          driver: "grok",
          abilityClaimJson: "[]",
          enabled: true,
          status: "ready",
          toolCount: 0,
          error: "",
          settingsJson: "{}",
          modelsJson: JSON.stringify(["grok-4.7"]),
          modelCapabilitiesJson: "{}",
          modelsError: "",
          updatedAtMs: 2,
        },
      ],
      deletes: [],
    });

    activeSub.handler({
      kind: "shape/delta",
      subscriptionId: activeSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [{ ...sessionSummary("s-live", "/p1"), running: true }],
      deletes: [],
    });

    recentSub.handler({
      kind: "shape/delta",
      subscriptionId: recentSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [sessionSummary("s-old", "/p1")],
      deletes: [],
    });

    expect(dial.kernelView.defaultPermissionMode).toBe("auto");
    expect(dial.kernelView.approvalAskThrottleMs).toBe(750);
    expect(dial.kernelView.botsRoster).toEqual({ scribe: "bot-1" });
    expect(dial.kernelView.connections.chatgpt?.driver?.name).toBe("chatgpt");
    expect(dial.kernelView.connections.grok?.live.models).toEqual(["grok-4.7"]);
    expect(dial.kernelView.projectPaths).toEqual(["/p1"]);
    expect(dial.projectView?.projectId).toBe("proj-1");
    expect(dial.projectView?.defaultPermissionMode).toBe("yolo");
    expect(dial.projectView?.kvs).toEqual({ model: "grok-4.7" });
    expect(dial.projectView?.botsRoster).toEqual({ helper: "bot-2" });
    expect(dial.projectView?.sessions.map((row) => row.sessionId).sort()).toEqual(["s-live", "s-old"]);

    await dial.follow(target("s-live", "/p1"));
    expect(peer.connections.map((conn) => conn.roomname)).toEqual(["kernel", "session"]);
  });

  it("attaches local plane on local contour and drops it on server contour or kernel_meta server marker", async () => {
    const localDial = new Dial("ws://127.0.0.1:4000");
    expect(localDial.contour).toBe("local");
    expect(localDial.local).not.toBeNull();

    const serverDial = new Dial("ws://127.0.0.1:4000", { contour: "server" });
    expect(serverDial.contour).toBe("server");
    expect(serverDial.local).toBeNull();

    await localDial.follow({ kind: "kernel" });
    const kernelConnection = peer.connections.find((conn) => conn.roomname === "kernel")!;
    const metaSub = laneSubCall(kernelConnection, "kernel_meta");
    metaSub.handler({
      kind: "shape/delta",
      subscriptionId: metaSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          id: "k1",
          kernelId: "k1",
          defaultModel: "",
          permissionMode: "manual",
          enabledPluginsJson: "[]",
          kvsJson: "{}",
          remoteStatusJson: JSON.stringify({ contour: "server" }),
          policyWarningsJson: "[]",
          projectionJson: "{}",
          updatedAtMs: 1,
        },
      ],
      deletes: [],
    });
    expect(localDial.contour).toBe("server");
    expect(localDial.local).toBeNull();
  });

  it("publishes driver and connection refs in one demand, and clears both", async () => {
    const dial = new Dial("ws://localhost");
    dial.look(["a"], ["openai-compat"]);
    expect(peer.publish).not.toHaveBeenCalled();
    await dial.follow({ kind: "kernel" });
    dial.look(["a", "b"], ["openai-compat", "nous"]);
    dial.look([], []);
    expect(peer.publish.mock.calls.map(([, refs]) => refs)).toEqual([
      [
        { kind: "connection", id: "a" },
        { kind: "connection", id: "b" },
        { kind: "driver", name: "openai-compat" },
        { kind: "driver", name: "nous" },
      ],
      [],
    ]);
    dial.look(["a"]);
    expect(peer.publish.mock.lastCall?.[1]).toEqual([{ kind: "connection", id: "a" }]);
  });

  it("publishes a kernel seat for the attached session and clears it on non-session routes", async () => {
    const dial = new Dial("ws://localhost");
    await dial.follow({ kind: "kernel" });
    expect(peer.publishSeat).toHaveBeenLastCalledWith(dial.awareness, null);

    await dial.follow(target("s1"));
    expect(peer.publishSeat).toHaveBeenLastCalledWith(dial.awareness, "s1");

    // Failed route transition keeps the existing session and does not clear its seat.
    peer.waitForSync.mockRejectedValueOnce(new Error("session: sync timeout"));
    await dial.follow(target("broken"));
    expect(dial.session).not.toBeNull();
    expect(peer.publishSeat).toHaveBeenLastCalledWith(dial.awareness, "s1");

    await dial.follow({ kind: "project", path: "/workspace" });
    expect(peer.publishSeat).toHaveBeenLastCalledWith(dial.awareness, null);
  });
});

describe("Dial attachment safety", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    peer.connections.length = 0;
    peer.waitForSync.mockReset().mockResolvedValue(undefined);
    peer.sessionRoot.mockReset().mockImplementation((id = "s1") => projectRoot("/workspace", id));
  });

  it("exposes observable progress and requested/committed targets", async () => {
    const dial = new Dial("ws://localhost");
    for (const key of ["attaching", "target", "requestedTarget", "kernelConnected"]) {
      expect(isObservableProp(dial, key)).toBe(true);
    }
    expect(dial.target).toEqual({ kind: "kernel" });
    expect(dial.requestedTarget).toEqual({ kind: "kernel" });
    expect(dial.attaching).toBe(true);
    const changes: boolean[] = [];
    const stop = reaction(
      () => dial.attaching,
      (value) => changes.push(value),
    );
    try {
      await dial.follow({ kind: "kernel" });
      const sync = holdNextSync();
      const next = target("new");
      const following = dial.follow(next);
      expect(dial.attaching).toBe(true);
      expect(dial.requestedTarget).toBe(next);
      expect(dial.target).toEqual({ kind: "kernel" });
      await sync.started;
      sync.resolve();
      await following;
      expect(dial.target).toBe(next);
      expect(changes).toEqual([false, true, false]);
    } finally {
      stop();
    }
  });

  it("retains the session during transition and clears attachedSessionId synchronously", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    const sync = holdNextSync();

    const following = dial.follow(target("new"));
    expectRetained(dial, old);
    expect(dial.attaching).toBe(true);
    expect(dial.link).toBeNull();
    await sync.started;
    expectRetained(dial, old);
    expectAlive(peer.connections);

    sync.resolve();
    await following;
    expect(dial.attaching).toBe(false);
    expect(dial.session).not.toBe(old.session);
    expect(dial.attachedSessionId).toBe("new");
    expect(peer.connections.filter((conn) => conn.roomname === "project")).toEqual([]);
    expect(dial.link).toBeNull();
  });

  it("retains content after rejection and retries the requested target", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    seedRecentSessions(dial, ["unavailable"]);
    const sync = holdNextSync();
    const next = target("unavailable");
    const following = dial.follow(next);
    await sync.started;
    const failed = latestConnection();
    sync.reject(new Error("socket refused"));

    await expect(following).resolves.toBeUndefined();
    expectRetained(dial, old);
    expect(dial.requestedTarget).toBe(next);
    expect(dial.attaching).toBe(false);
    expect(dial.link).toEqual({ kind: "unanswered" });
    expect(peer.destroyRoomConnection).toHaveBeenCalledExactlyOnceWith(failed);
    expect(failed.doc.isDestroyed).toBe(true);

    const retrySync = holdNextSync();
    const retry = dial.follow(dial.requestedTarget);
    expect(dial.link).toBeNull();
    expect(dial.attaching).toBe(true);
    expectRetained(dial, old);
    await retrySync.started;
    retrySync.resolve();
    await retry;
    expect(dial.target).toBe(next);
    expect(dial.attachedSessionId).toBe("unavailable");
    expect(dial.attaching).toBe(false);
  });

  it.each(["global", "empty path"])("commits a loose %s session with no project room", async (scope) => {
    const dial = await attachedDial();
    peer.sessionRoot.mockReturnValueOnce({
      uuid: "loose",
      sessionId: "loose",
      path: scope === "global" ? "/workspace" : "",
      agent: { spec: { recipeScope: scope === "global" ? "global" : "project" } },
    });
    const next = { kind: "session" as const, sessionId: "loose" };
    await dial.follow(next);
    expect(dial.target).toBe(next);
    expect(dial.session).not.toBeNull();
    expect(dial.attachedSessionId).toBe("loose");
    expect(peer.connections.filter((conn) => conn.roomname === "project")).toEqual([]);
  });

  it.each(["resolve", "reject"] as const)(
    "does not let an older attachment %s clear a newer attachment's progress",
    async (outcome) => {
      const dial = await attachedDial();
      const old = published(dial);
      const olderSync = holdNextSync();
      const older = dial.follow(target("older"));
      await olderSync.started;
      const olderConnection = latestConnection();
      const newerSync = holdNextSync();
      const newer = dial.follow(target("newer"));
      await newerSync.started;

      if (outcome === "resolve") olderSync.resolve();
      else olderSync.reject(new Error("old socket failed"));
      await older;
      expect(dial.attaching).toBe(true);
      expectRetained(dial, old);
      expect(dial.link).toBeNull();
      expect(olderConnection.doc.isDestroyed).toBe(true);

      newerSync.resolve();
      await newer;
      expect(dial.attaching).toBe(false);
      expect(dial.attachedSessionId).toBe("newer");
      expect(dial.target).toEqual(target("newer"));
      expect(dial.link).toBeNull();
    },
  );

  it("publishes target, session, attachedSessionId and completion in one reaction", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    peer.sessionRoot.mockReturnValueOnce(projectRoot("/other", "other"));
    const sync = holdNextSync();
    const snapshots: unknown[] = [];
    const stop = reaction(
      () => ({ ...published(dial), sessionId: dial.attachedSessionId, link: dial.link, attaching: dial.attaching }),
      (snapshot) => snapshots.push(snapshot),
    );
    try {
      const next = { kind: "session" as const, sessionId: "other" };
      const following = dial.follow(next);
      await sync.started;
      expect(snapshots).toEqual([{ ...old, sessionId: null, link: null, attaching: true }]);
      sync.resolve();
      await following;
      expect(snapshots).toEqual([
        { ...old, sessionId: null, link: null, attaching: true },
        { ...published(dial), sessionId: "other", link: null, attaching: false },
      ]);
      expect(dial.target).toBe(next);
      expect(dial.session).not.toBe(old.session);
      expect(dial.attachedSessionId).toBe("other");
    } finally {
      stop();
    }
  });

  it("reattaches fresh session rooms when switching away and back, without opening project rooms", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    const oldSession = peer.connections.find((conn) => conn.roomname === "session")!;
    await dial.follow({ kind: "kernel" });
    expect(dial.session).toBeNull();
    expect(oldSession.doc.isDestroyed).toBe(true);
    const sync = holdNextSync();
    const following = dial.follow(target("old"));
    await sync.started;
    expect(latestConnection().params).toEqual({ sessionId: "old" });
    expect(dial.attaching).toBe(true);
    sync.resolve();
    await following;
    expect(dial.session).not.toBe(old.session);
    expectAlive(peer.connections.slice(-1));
    expect(peer.connections.filter((conn) => conn.roomname === "project")).toEqual([]);
  });

  it.each(["other project", "global", "empty path"])(
    "rejects a nested session belonging to %s without replacing content",
    async (scope) => {
      const dial = await attachedDial();
      const old = published(dial);
      const oldConnections = [...peer.connections];
      peer.sessionRoot.mockReturnValueOnce({
        uuid: "rejected",
        sessionId: "rejected",
        path: scope === "empty path" ? "" : "/other",
        agent: { spec: { recipeScope: scope === "global" ? "global" : "project" } },
      });
      const next = target("mismatch");
      await dial.follow(next);
      expectRetained(dial, old);
      expect(dial.requestedTarget).toBe(next);
      expect(dial.attaching).toBe(false);
      expect(dial.link).toMatchObject({ kind: "elsewhere", sessionId: "mismatch" });
      expectAlive(oldConnections);
      expect(peer.connections).toHaveLength(oldConnections.length + 1);
      expect(latestConnection().doc.isDestroyed).toBe(true);
    },
  );

  it("validates cached sessions against the requested project too", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    await dial.follow(target("old", "/wrong"));
    expectRetained(dial, old);
    expect(dial.link).toEqual({ kind: "elsewhere", sessionId: "old", path: "/workspace" });
    expectAlive(peer.connections);
  });

  it.each(["resolve", "reject"] as const)("aborts during sync promptly and ignores later %s", async (outcome) => {
    const dial = await attachedDial();
    const old = published(dial);
    const oldConnections = [...peer.connections];
    const controller = new AbortController();
    const sync = holdNextSync();
    const following = dial.follow(target("cancelled"), controller.signal);
    await sync.started;
    const pending = latestConnection();
    controller.abort();
    expect(pending.doc.isDestroyed).toBe(true);
    expect(dial.attaching).toBe(false);
    expect(dial.link).toEqual({ kind: "cancelled" });
    expectRetained(dial, old);
    await following;
    expectAlive(oldConnections);
    if (outcome === "resolve") sync.resolve();
    else sync.reject(new Error("late failure"));
    await Promise.resolve();
    expectRetained(dial, old);
    expect(dial.link).toEqual({ kind: "cancelled" });
    expect(peer.destroyRoomConnection).toHaveBeenCalledExactlyOnceWith(pending);
  });

  it.each(["pending", "committed"])("aborting an old attempt cannot change a newer %s attachment", async (stage) => {
    const dial = await attachedDial();
    const controller = new AbortController();
    const olderSync = holdNextSync();
    const older = dial.follow(target("older"), controller.signal);
    await olderSync.started;
    const olderConnection = latestConnection();
    const newerSync = holdNextSync();
    const newer = dial.follow(target("newer"));
    await newerSync.started;
    if (stage === "committed") {
      newerSync.resolve();
      await newer;
    }
    const current = published(dial);
    const currentId = dial.attachedSessionId;
    controller.abort();
    await older;
    expect(published(dial)).toEqual(current);
    expect(dial.attachedSessionId).toBe(currentId);
    expect(dial.attaching).toBe(stage === "pending");
    expect(dial.link).toBeNull();
    expect(olderConnection.doc.isDestroyed).toBe(true);
    olderSync.resolve();
    newerSync.resolve();
    await newer;
    expect(dial.target).toEqual(target("newer"));
    expect(dial.attachedSessionId).toBe("newer");
  });

  it("does not open rooms for an already aborted attempt", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    const oldConnections = [...peer.connections];
    const controller = new AbortController();
    controller.abort();
    await dial.follow(target("cancelled"), controller.signal);
    expectRetained(dial, old);
    expect(dial.attaching).toBe(false);
    expect(dial.link).toEqual({ kind: "cancelled" });
    expect(peer.connections).toEqual(oldConnections);
    expectAlive(oldConnections);
  });

  it("removes abort listeners after success and failure", async () => {
    const dial = await attachedDial();
    const succeeded = new AbortController();
    const removed = vi.spyOn(succeeded.signal, "removeEventListener");
    await dial.follow(target("new"), succeeded.signal);
    const current = published(dial);
    const currentId = dial.attachedSessionId;
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
    succeeded.abort();
    expect(published(dial)).toEqual(current);
    expect(dial.attachedSessionId).toBe(currentId);
    expect(dial.link).toBeNull();
    const failed = new AbortController();
    const removedOnFailure = vi.spyOn(failed.signal, "removeEventListener");
    peer.waitForSync.mockRejectedValueOnce(new Error("failure"));
    await dial.follow(target("failed"), failed.signal);
    const link = dial.link;
    expect(removedOnFailure).toHaveBeenCalledWith("abort", expect.any(Function));
    failed.abort();
    expect(dial.link).toBe(link);
  });

  it("creates sessions over HTTP runtime.sessions.create before opening WS /session without path param", async () => {
    const customFetch = vi.fn(async () => Response.json({ sessionId: "http-minted" }));
    const dial = new Dial("ws://localhost", { fetch: customFetch });
    const created = await dial.createSession({ scope: { kind: "project", projectId: "proj-1" } });
    expect(created).toEqual({ sessionId: "http-minted" });
    expect(customFetch).toHaveBeenCalledTimes(1);

    await dial.follow(target("http-minted"));
    const sessionConn = peer.connections.find((conn) => conn.params.sessionId === "http-minted")!;
    expect(sessionConn.params).toEqual({ sessionId: "http-minted" });
    expect(dial.attachedSessionId).toBe("http-minted");
  });

  it("keeps a cold kernel when a listed session does not open, and waits longer for it", async () => {
    const dial = new Dial("ws://localhost");
    await dial.follow({ kind: "kernel" });
    seedRecentSessions(dial, ["listed"]);
    peer.waitForSync.mockRejectedValueOnce(new Error("session: websocket error"));
    await dial.follow(target("listed"));
    expect(dial.kernelConnected).toBe(true);
    expect(dial.link).toEqual({ kind: "unanswered" });
    expect(peer.waitForSync).toHaveBeenCalledWith(expect.anything(), "session", 60_000);
  });

  it("says a session is missing only once the kernel has answered and does not list it", async () => {
    const dial = new Dial("ws://localhost");
    peer.waitForSync.mockRejectedValueOnce(new Error("session: websocket error"));
    await dial.follow(target("gone"));
    expect(dial.link).toEqual({ kind: "missing", sessionId: "gone" });
    expect(dial.kernelConnected).toBe(true);
    expect(peer.waitForSync).toHaveBeenCalledWith(expect.anything(), "session", 8_000);
  });

  it("calls a refused session the kernel does not list missing, and a slow sync unanswered", async () => {
    const dial = await attachedDial();
    peer.waitForSync.mockRejectedValueOnce(new Error("session: websocket error"));
    await dial.follow(target("gone"));
    expect(dial.link).toEqual({ kind: "missing", sessionId: "gone" });

    peer.waitForSync.mockRejectedValueOnce(new Error("session: sync timeout connected=true state=1"));
    await dial.follow(target("slow"));
    expect(dial.link).toEqual({ kind: "unanswered" });
  });

  it("says reconnecting while a held room redials, and clears once every room is back", async () => {
    const dial = await attachedDial();
    const session = peer.connections.find((conn) => conn.roomname === "session")!;
    session.wsconnected = false;
    session.emit("status");
    expect(dial.link).toEqual({ kind: "reconnecting" });
    session.wsconnected = true;
    session.emit("status");
    expect(dial.link).toBeNull();

    // A permanent close ends the redial: only a retry attaches again.
    session.emit("closed");
    expect(dial.link).toEqual({ kind: "unreachable" });
  });

  it("ignores a room it already let go", async () => {
    const dial = await attachedDial();
    const old = peer.connections.find((conn) => conn.params.sessionId === "old")!;
    await dial.follow(target("next"));
    old.shouldConnect = false;
    old.wsconnected = false;
    old.emit("status");
    old.emit("closed");
    expect(dial.link).toBeNull();
  });

  it("keys pendingApprovals strictly by approvalId and connectionRows by id across upserts and deletes", async () => {
    const dial = new Dial("ws://localhost");
    await dial.follow({ kind: "kernel" });
    const kernelConnection = peer.connections.find((conn) => conn.roomname === "kernel")!;
    const approvalsSub = laneSubCall(kernelConnection, "pending_approvals");
    const connectionsSub = laneSubCall(kernelConnection, "connections");

    approvalsSub.handler({
      kind: "shape/delta",
      subscriptionId: approvalsSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          approvalId: "app-1",
          id: "wrong-id-1",
          kernelId: "local",
          sessionId: "s-1",
          turnId: "t-1",
          kind: "ask",
          tool: "shell",
          object: "shell",
          summary: "run test",
          detail: "",
          verdictJson: "{}",
          flagsJson: "[]",
          grantOptionsJson: "[]",
          ackOptionsJson: "[]",
          widenPath: null,
          escalatedFromSessionId: null,
          createdAtMs: 100,
        },
        {
          approvalId: "app-2",
          id: "wrong-id-2",
          kernelId: "local",
          sessionId: "s-2",
          turnId: "t-2",
          kind: "ack",
          tool: "write",
          object: "write",
          summary: "write file",
          detail: "",
          verdictJson: "{}",
          flagsJson: "[]",
          grantOptionsJson: "[]",
          ackOptionsJson: "[]",
          widenPath: null,
          escalatedFromSessionId: null,
          createdAtMs: 200,
        },
      ],
      deletes: [],
    });
    expect(dial.pendingApprovals.list.map((row) => row.approvalId)).toEqual(["app-1", "app-2"]);

    approvalsSub.handler({
      kind: "shape/delta",
      subscriptionId: approvalsSub.frame.subscriptionId,
      offset: 2,
      reset: false,
      upserts: [],
      deletes: ["app-1"],
    });
    expect(dial.pendingApprovals.list.map((row) => row.approvalId)).toEqual(["app-2"]);

    connectionsSub.handler({
      kind: "shape/delta",
      subscriptionId: connectionsSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          id: "local\u0000openai",
          kernelId: "local",
          connectionId: "openai",
          name: "OpenAI",
          driver: "openai",
          abilityClaimJson: "[]",
          enabled: true,
          status: "ready",
          toolCount: 0,
          error: "",
          settingsJson: "{}",
          modelsJson: "[]",
          modelCapabilitiesJson: "{}",
          modelsError: "",
          updatedAtMs: 10,
        },
      ],
      deletes: [],
    });
    expect(dial.connectionRows.list.map((row) => row.id)).toEqual(["local\u0000openai"]);
  });

  it("exposes strictly frozen readonly projections with isolated secondary indexes", async () => {
    const dial = new Dial("ws://localhost", { snapshotStore: null });
    for (const projection of [dial.projectRows, dial.pendingApprovals, dial.uiSlotsProjection]) {
      expect(Object.isFrozen(projection)).toBe(true);
      expect(Object.isFrozen(projection.rows)).toBe(true);
      const record = projection as unknown as Record<string, unknown>;
      expect(record.applyDelta).toBeUndefined();
      expect(record.applyFrame).toBeUndefined();
      expect(record.dispose).toBeUndefined();
      expect(record.connect).toBeUndefined();
    }

    await dial.follow({ kind: "kernel" });
    await dial.follow(target("s1"));
    const kernelConnection = peer.connections.find((conn) => conn.roomname === "kernel")!;
    const s1Connection = peer.connections.find(
      (conn) => conn.roomname === "session" && conn.params.sessionId === "s1",
    )!;
    const approvalsSub = laneSubCall(kernelConnection, "pending_approvals");
    const uiSub = laneSubCall(s1Connection, "ui_slots");

    let s1ApprovalRuns = 0;
    const s1Approvals = computed(() => {
      s1ApprovalRuns += 1;
      return dial.pendingApprovals.by("sessionId", "s1").map((row) => row.approvalId);
    });
    let progressSlotRuns = 0;
    const progressSlots = computed(() => {
      progressSlotRuns += 1;
      return dial.uiSlotsProjection.by("slotId", "turn_progress").map((row) => row.id);
    });

    const stopApprovals = reaction(
      () => s1Approvals.get(),
      () => undefined,
      { fireImmediately: true },
    );
    const stopSlots = reaction(
      () => progressSlots.get(),
      () => undefined,
      { fireImmediately: true },
    );
    try {
      expect(s1ApprovalRuns).toBe(1);
      expect(progressSlotRuns).toBe(1);

      approvalsSub.handler({
        kind: "shape/delta",
        subscriptionId: approvalsSub.frame.subscriptionId,
        offset: 1,
        reset: false,
        upserts: [
          {
            approvalId: "app-other",
            kernelId: "local",
            sessionId: "s-other",
            turnId: "t-other",
            kind: "ask",
            tool: "shell",
            object: "shell",
            summary: "unrelated",
            detail: "",
            verdictJson: "{}",
            flagsJson: "[]",
            grantOptionsJson: "[]",
            ackOptionsJson: "[]",
            widenPath: null,
            escalatedFromSessionId: null,
            createdAtMs: 1,
          },
        ],
        deletes: [],
      });
      uiSub.handler({
        kind: "shape/delta",
        subscriptionId: uiSub.frame.subscriptionId,
        offset: 1,
        reset: false,
        upserts: [
          {
            id: "s1:statusline_left:todo",
            kernelId: "k1",
            sessionId: "s1",
            slotId: "statusline_left",
            ownerId: "todo",
            revision: 1,
            nodeJson: JSON.stringify({ type: "badge", label: "unrelated" }),
            updatedAtMs: 1,
          },
        ],
        deletes: [],
      });
      expect(s1ApprovalRuns).toBe(1);
      expect(progressSlotRuns).toBe(1);

      approvalsSub.handler({
        kind: "shape/delta",
        subscriptionId: approvalsSub.frame.subscriptionId,
        offset: 2,
        reset: false,
        upserts: [
          {
            approvalId: "app-s1",
            kernelId: "local",
            sessionId: "s1",
            turnId: "t-1",
            kind: "ask",
            tool: "shell",
            object: "shell",
            summary: "matched",
            detail: "",
            verdictJson: "{}",
            flagsJson: "[]",
            grantOptionsJson: "[]",
            ackOptionsJson: "[]",
            widenPath: null,
            escalatedFromSessionId: null,
            createdAtMs: 2,
          },
        ],
        deletes: [],
      });
      uiSub.handler({
        kind: "shape/delta",
        subscriptionId: uiSub.frame.subscriptionId,
        offset: 2,
        reset: false,
        upserts: [
          {
            id: "s1:turn_progress:goal",
            kernelId: "k1",
            sessionId: "s1",
            slotId: "turn_progress",
            ownerId: "goal",
            revision: 1,
            nodeJson: JSON.stringify({ type: "status_item", label: "Goal", status: "active" }),
            updatedAtMs: 2,
          },
        ],
        deletes: [],
      });
      expect(s1ApprovalRuns).toBe(2);
      expect(s1Approvals.get()).toEqual(["app-s1"]);
      expect(progressSlotRuns).toBe(2);
      expect(progressSlots.get()).toEqual(["s1:turn_progress:goal"]);
    } finally {
      stopApprovals();
      stopSlots();
      dial.close();
    }
  });

  it("bounds peek() lifetime via AbortSignal, TTL timeout, and dial.close()", async () => {
    vi.useFakeTimers();
    try {
      const dial = new Dial("ws://localhost");
      const abort = new AbortController();
      const first = await dial.peek("s-abort", abort.signal, { ttlMs: 10_000 });
      const firstConn = latestConnection();
      abort.abort();
      expect(peer.destroyRoomConnection).toHaveBeenCalledWith(firstConn);
      expect(firstConn.doc.isDestroyed).toBe(true);
      first.release();

      await dial.peek("s-ttl", undefined, { ttlMs: 500 });
      const ttlConn = latestConnection();
      expect(peer.destroyRoomConnection).not.toHaveBeenCalledWith(ttlConn);
      vi.advanceTimersByTime(500);
      expect(peer.destroyRoomConnection).toHaveBeenCalledWith(ttlConn);
      expect(ttlConn.doc.isDestroyed).toBe(true);

      await dial.peek("s-close", undefined, { ttlMs: 60_000 });
      const closeConn = latestConnection();
      dial.close();
      expect(peer.destroyRoomConnection).toHaveBeenCalledWith(closeConn);
      expect(closeConn.doc.isDestroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hydrates cold start from readonly lanes in SnapshotStore before WS connect completes, ignoring legacy kernelDoc", async () => {
    const store = new MemorySnapshotStore();
    await store.set("dial:v1:ws://localhost", {
      kernelDoc: { version: 1, rootId: "root", revision: 1, nodes: {} },
      kernelMeta: [
        {
          id: "local",
          kernelId: "local",
          defaultModel: "gpt-6.1-sol",
          permissionMode: "auto",
          enabledPluginsJson: "[]",
          kvsJson: "{}",
          remoteStatusJson: "",
          policyWarningsJson: "[]",
          projectionJson: JSON.stringify({ approvalAskThrottleMs: 400 }),
          updatedAtMs: 50,
        },
      ],
      recentSessions: [sessionSummary("s-cached", "/cached-project")],
      savedAtMs: 50,
    });

    let connectKernel!: () => void;
    peer.deferKernelConnect((release) => {
      connectKernel = release;
    });

    try {
      const dial = new Dial("ws://localhost", { snapshotStore: store });
      const pendingFollow = dial.follow({ kind: "kernel" });
      await vi.waitFor(() => expect(dial.hydratedFromCache).toBe(true));
      expect(dial.recentSessions.list.map((row) => row.sessionId)).toEqual(["s-cached"]);
      expect(dial.kernelConnected).toBe(true);
      expect(dial.kernelView.approvalAskThrottleMs).toBe(400);

      connectKernel();
      await pendingFollow;
      expect(dial.hydratedFromCache).toBe(false);
      expect(dial.kernelConnected).toBe(true);

      await vi.waitFor(
        async () => {
          const persisted = await store.get("dial:v1:ws://localhost");
          expect(persisted?.savedAtMs).toBeGreaterThan(50);
          expect(persisted?.kernelDoc).toBeUndefined();
        },
        { timeout: 1_500 },
      );
    } finally {
      peer.clearDeferredKernelConnect();
    }
  });

  it("subscribes to session ui_slots lane, rewinds atomically, unsubscribes on switch/detach, and dispatches UI actions", async () => {
    const rpcCalls: Array<{ path: string; body: unknown }> = [];
    const customFetch = vi.fn(async (req: Request) => {
      const body = req.body == null ? null : await req.clone().json();
      rpcCalls.push({ path: new URL(req.url).pathname, body });
      if (new URL(req.url).pathname.endsWith("/decide")) {
        return Response.json({ settled: true });
      }
      return Response.json({ ok: true, value: null });
    });

    const dial = new Dial("ws://localhost", { fetch: customFetch });
    await dial.follow({ kind: "kernel" });

    await dial.follow(target("s1"));
    const s1Conn = peer.connections.find((conn) => conn.roomname === "session" && conn.params.sessionId === "s1")!;
    const s1Ui = laneSubCall(s1Conn, "ui_slots");
    expect(s1Ui.frame).toEqual({
      kind: "shape/subscribe",
      subscriptionId: expect.any(String),
      lane: "ui_slots",
      params: { sessionId: "s1" },
    });

    s1Ui.handler({
      kind: "shape/delta",
      subscriptionId: s1Ui.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          id: "s1:turn_progress:goal",
          kernelId: "k1",
          sessionId: "s1",
          slotId: "turn_progress",
          ownerId: "goal",
          revision: 1,
          nodeJson: JSON.stringify({ type: "status_item", label: "Goal", status: "active" }),
          updatedAtMs: 100,
        },
      ],
      deletes: [],
    });
    expect(dial.uiSlots.map((row) => row.id)).toEqual(["s1:turn_progress:goal"]);

    // Dispatch plugin_invoke and approval_decide against the attached session.
    await dial.dispatchUiAction({
      type: "plugin_invoke",
      plugin: "tasks",
      action: "toggle",
      args_json: JSON.stringify({ id: "t-1" }),
    });
    await dial.dispatchUiAction({
      type: "approval_decide",
      approval_id: "appr-1",
      decision: "allow_session",
    });
    await dial.dispatchUiAction({
      type: "approval_decide",
      approval_id: "appr-2",
      decision: "deny",
    });
    // When pendingApprovals carries grant options, allow_session and allow_always propagate grant scope & subject.
    const subject = { kind: "tool" as const, name: "Bash" };
    const kernelConn = peer.connections.find((conn) => conn.roomname === "kernel")!;
    const pendingSub = laneSubCall(kernelConn, "pending_approvals");
    pendingSub.handler({
      kind: "shape/delta",
      subscriptionId: pendingSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          approvalId: "appr-grant",
          kernelId: "local",
          sessionId: "s1",
          turnId: "t1",
          kind: "ask",
          tool: "Bash",
          object: "echo hi",
          summary: "Run echo",
          detail: "",
          verdictJson: "{}",
          flagsJson: "[]",
          grantOptionsJson: JSON.stringify([{ subject, label: "Allow Bash" }]),
          ackOptionsJson: "[]",
          widenPath: null,
          escalatedFromSessionId: null,
          createdAtMs: 100,
        },
      ],
      deletes: [],
    });
    await dial.dispatchUiAction({
      type: "approval_decide",
      approval_id: "appr-grant",
      decision: "allow_session",
    });
    await dial.dispatchUiAction({
      type: "approval_decide",
      approval_id: "appr-grant",
      decision: "allow_always",
    });
    // Malformed args_json is ignored without issuing an RPC call.
    await dial.dispatchUiAction({
      type: "plugin_invoke",
      plugin: "tasks",
      action: "bad",
      args_json: "{not-json",
    });

    expect(rpcCalls).toEqual([
      {
        path: "/rpc/runtime/sessions/s1/plugins/tasks/actions/toggle",
        body: { input: { id: "t-1" } },
      },
      {
        path: "/rpc/runtime/sessions/s1/approvals/appr-1/decide",
        body: { decision: "allow" },
      },
      {
        path: "/rpc/runtime/sessions/s1/approvals/appr-2/decide",
        body: { decision: "deny" },
      },
      {
        path: "/rpc/runtime/sessions/s1/approvals/appr-grant/decide",
        body: { decision: "allow", grant: { scope: "session", subject } },
      },
      {
        path: "/rpc/runtime/sessions/s1/approvals/appr-grant/decide",
        body: { decision: "allow", grant: { scope: "project", subject } },
      },
    ]);

    // Switching sessions unsubscribes from s1, clears s1 rows, and subscribes to s2.
    await dial.follow(target("s2"));
    expect(s1Ui.unsub).toHaveBeenCalledTimes(1);
    expect(dial.uiSlots).toEqual([]);
    const s2Conn = peer.connections.find((conn) => conn.roomname === "session" && conn.params.sessionId === "s2")!;
    const s2Ui = laneSubCall(s2Conn, "ui_slots");
    expect(s2Ui.frame).toEqual({
      kind: "shape/subscribe",
      subscriptionId: expect.any(String),
      lane: "ui_slots",
      params: { sessionId: "s2" },
    });
    s2Ui.handler({
      kind: "shape/delta",
      subscriptionId: s2Ui.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          id: "s2:statusline_left:mode",
          kernelId: "k1",
          sessionId: "s2",
          slotId: "statusline_left",
          ownerId: "mode",
          revision: 1,
          nodeJson: JSON.stringify({ type: "badge", label: "Auto" }),
          updatedAtMs: 101,
        },
      ],
      deletes: [],
    });
    expect(dial.uiSlots.map((row) => row.id)).toEqual(["s2:statusline_left:mode"]);

    // Detaching back to kernel unsubscribes from s2 and clears uiSlots.
    await dial.follow({ kind: "kernel" });
    expect(s2Ui.unsub).toHaveBeenCalledTimes(1);
    expect(dial.uiSlots).toEqual([]);
  });

  it("supports sessionOnly: true without opening /kernel while keeping /session sync and oRPC functional", async () => {
    const customFetch = vi.fn(async (req: Request) => {
      if (req.url.endsWith("/rpc/runtime/sessions")) {
        return Response.json({ sessionId: "s-client-1" });
      }
      return Response.json({ ok: true });
    });

    const dial = new Dial("ws://localhost", {
      snapshotStore: null,
      sessionOnly: true,
      token: "client-tok",
      fetch: customFetch,
    });
    expect(dial.kernelConnected).toBe(false);
    expect(dial.kernelUnavailable).toBe(true);
    expect(isObservableProp(dial, "kernelUnavailable")).toBe(true);

    const created = await dial.createSession({ scope: { kind: "global" } });
    expect(created).toEqual({ sessionId: "s-client-1" });

    await dial.follow({ kind: "session", sessionId: "s-client-1" });
    expect(peer.connections.map((conn) => conn.roomname)).toEqual(["session"]);
    expect(dial.kernelConnected).toBe(false);
    expect(dial.kernelUnavailable).toBe(true);
    expect(dial.link).toBeNull();
    expect(dial.attaching).toBe(false);
    expect(dial.attachedSessionId).toBe("s-client-1");
    expect(dial.session).not.toBeNull();
    expect(peer.publishSeat).not.toHaveBeenCalled();

    dial.close();
    expect(dial.kernelUnavailable).toBe(true);
  });

  it("falls back gracefully when /kernel upgrade is rejected with HTTP 403 (role: client) without blocking /session or oRPC", async () => {
    const customFetch = vi.fn(async (req: Request) => {
      if (req.url.endsWith("/rpc/runtime/sessions")) {
        return Response.json({ sessionId: "s-client-2" });
      }
      return Response.json({ ok: true });
    });

    peer.deferKernelConnect(() => {
      queueMicrotask(() => {
        const kernelConn = peer.connections.find((conn) => conn.roomname === "kernel")!;
        kernelConn.emit("connection-error", new Error("Unexpected server response: 403"));
      });
    });

    const dial = new Dial("ws://localhost", {
      snapshotStore: null,
      token: "client-tok",
      fetch: customFetch,
    });

    await dial.follow({ kind: "session", sessionId: "s-client-2" });

    const kernelConns = peer.connections.filter((conn) => conn.roomname === "kernel");
    const sessionConns = peer.connections.filter((conn) => conn.roomname === "session");
    expect(kernelConns).toHaveLength(1);
    expect(peer.destroyRoomConnection).toHaveBeenCalledWith(kernelConns[0]);
    expect(sessionConns).toHaveLength(1);
    expect(sessionConns[0]!.params.sessionId).toBe("s-client-2");
    expect(dial.kernelConnected).toBe(false);
    expect(dial.kernelUnavailable).toBe(true);
    expect(dial.link).toBeNull();
    expect(dial.attaching).toBe(false);
    expect(dial.attachedSessionId).toBe("s-client-2");

    // oRPC continues to work normally.
    const created = await dial.createSession({ scope: { kind: "global" } });
    expect(created).toEqual({ sessionId: "s-client-2" });

    // Subsequent route changes do not retry /kernel once marked unavailable.
    await dial.follow({ kind: "session", sessionId: "s-client-3" });
    expect(peer.connections.filter((conn) => conn.roomname === "kernel")).toHaveLength(1);
    expect(dial.attachedSessionId).toBe("s-client-3");
    expect(dial.link).toBeNull();

    // Verify 401 still fails fatally rather than falling back.
    peer.deferKernelConnect(() => {
      queueMicrotask(() => {
        const kernelConn = peer.connections.filter((conn) => conn.roomname === "kernel").at(-1)!;
        kernelConn.emit("connection-error", new Error("Unexpected server response: 401"));
      });
    });
    const unauthDial = new Dial("ws://localhost", { snapshotStore: null });
    await unauthDial.follow({ kind: "session", sessionId: "s-unauth" });
    expect(unauthDial.kernelUnavailable).toBe(false);
    expect(unauthDial.link).toEqual({ kind: "unreachable" });
    expect(unauthDial.session).toBeNull();
  });
});
