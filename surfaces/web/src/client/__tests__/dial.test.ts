import type { ShapeDeltaFrame, ShapeSubscribeFrame } from "@inhuman.tools/harness-contract";
import { computed, isObservableProp, observable, reaction, runInAction } from "mobx";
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

  class FakeRoomConnection {
    readonly params: Record<string, string>;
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
      options: { params?: Record<string, string> } = {},
    ) {
      this.params = options.params ?? {};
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
    /** The kernel's glance rows. By default it lists every session a test opens. */
    kernelSessions: new Proxy({}, { get: () => ({}) }) as Record<string, unknown>,
    publish: vi.fn(),
    publishSeat: vi.fn(),
    createDoc: vi.fn(createDoc),
    RoomConnection: FakeRoomConnection,
  };
});

vi.mock("@inhuman.tools/harness-peer", () => ({
  KERNEL_DOC_GUID: "harness:kernel",
  KernelDocument: {
    connect: vi.fn(() => ({ awareness: {}, root: { projects: {}, sessions: peer.kernelSessions } })),
    fromSnapshot: vi.fn((snap: { root?: { nodes?: Record<string, unknown> } }) => ({
      awareness: {},
      root: { projects: { "/cached-project": "" }, sessions: {}, snap },
      destroy: vi.fn(),
    })),
  },
  ProjectDocument: {
    connect: vi.fn(() => {
      const opened = [...peer.connections].reverse().find((conn) => conn.roomname === "project");
      return { root: { path: opened?.params.path ?? "" } };
    }),
  },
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

async function attachedDial() {
  const dial = new Dial("ws://localhost");
  await dial.follow(target("old"));
  expect(dial.project).not.toBeNull();
  expect(dial.session).not.toBeNull();
  expect(dial.attachedSessionId).toBe("old");
  expect(dial.attaching).toBe(false);
  return dial;
}

function published(dial: Dial) {
  return { project: dial.project, session: dial.session, target: dial.target };
}

function expectRetained(dial: Dial, old: ReturnType<typeof published>) {
  expect(dial.project).toBe(old.project);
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

describe("Dial HTTP v2 client, contour detection, and Electric lanes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    peer.connections.length = 0;
    peer.waitForSync.mockReset().mockResolvedValue(undefined);
    peer.kernelSessions = new Proxy({}, { get: () => ({}) });
  });

  it("subscribes to kernel Electric lanes over WS without WS RPC ports and routes HTTP oRPC + assets under relay prefix", async () => {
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
    expect(peer.publishSeat).toHaveBeenLastCalledWith(dial.kernel?.awareness, null);

    await dial.follow(target("s1"));
    expect(peer.publishSeat).toHaveBeenLastCalledWith(dial.kernel?.awareness, "s1");

    // Failed route transition keeps the existing session and does not clear its seat.
    peer.waitForSync.mockRejectedValueOnce(new Error("session: sync timeout"));
    await dial.follow(target("broken"));
    expect(dial.session).not.toBeNull();
    expect(peer.publishSeat).toHaveBeenLastCalledWith(dial.kernel?.awareness, "s1");

    await dial.follow({ kind: "project", path: "/workspace" });
    expect(peer.publishSeat).toHaveBeenLastCalledWith(dial.kernel?.awareness, null);
  });
});

describe("Dial attachment safety", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    peer.connections.length = 0;
    peer.waitForSync.mockReset().mockResolvedValue(undefined);
    peer.sessionRoot.mockReset().mockImplementation((id = "s1") => projectRoot("/workspace", id));
    peer.kernelSessions = new Proxy({}, { get: () => ({}) });
  });

  it("exposes observable progress and requested/committed targets", async () => {
    const dial = new Dial("ws://localhost");
    for (const key of ["attaching", "target", "requestedTarget"]) {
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

  it("retains the actual project and session but clears attachedSessionId synchronously during transition", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    const projectConnection = peer.connections.find((conn) => conn.roomname === "project")!;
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
    expect(dial.project).toBe(old.project);
    expectAlive([projectConnection]);
    expect(peer.connections.filter((conn) => conn.roomname === "project")).toHaveLength(1);
    expect(dial.link).toBeNull();
  });

  it("retains content after rejection and retries the requested target", async () => {
    const dial = await attachedDial();
    const old = published(dial);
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

  it("does not publish a loose project session until its project attaches, and cleans both on failure", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    const oldConnections = [...peer.connections];
    peer.sessionRoot.mockReturnValueOnce(projectRoot("/other", "other"));
    peer.waitForSync.mockResolvedValueOnce(undefined);
    const projectSync = holdNextSync();
    const following = dial.follow({ kind: "session", sessionId: "other" });
    await projectSync.started;
    const failedProject = latestConnection();
    const stagedSession = peer.connections.find((conn) => conn.params.sessionId === "other")!;
    expect(failedProject.params).toEqual({ path: "/other" });
    expectRetained(dial, old);
    expect(dial.attaching).toBe(true);
    expectAlive(oldConnections);
    projectSync.reject(new Error("project unavailable"));
    await following;
    expectRetained(dial, old);
    expect(dial.attaching).toBe(false);
    expect(dial.link).not.toBeNull();
    expectAlive(oldConnections);
    for (const conn of [failedProject, stagedSession]) {
      expect(peer.destroyRoomConnection).toHaveBeenCalledWith(conn);
      expect(conn.doc.isDestroyed).toBe(true);
    }
  });

  it.each(["global", "empty path"])("commits a loose %s session with no unrelated project", async (scope) => {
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
    expect(dial.project).toBeNull();
    expect(dial.session).not.toBeNull();
    expect(dial.attachedSessionId).toBe("loose");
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

  it.each(["resolve", "reject"] as const)(
    "a stale staged project %s cannot publish or drop the newer committed rooms",
    async (outcome) => {
      const dial = await attachedDial();
      peer.sessionRoot.mockReturnValueOnce(projectRoot("/other", "older"));
      peer.waitForSync.mockResolvedValueOnce(undefined);
      const olderSync = holdNextSync();
      const older = dial.follow(target("older", "/other"));
      await olderSync.started;
      const stagedConnections = peer.connections.slice(-2);
      await dial.follow(target("newer"));
      const current = published(dial);
      const currentSessionId = dial.attachedSessionId;
      const currentConnections = peer.connections.filter(
        (conn) => conn.params.sessionId === "newer" || conn.params.path === "/workspace",
      );
      if (outcome === "resolve") olderSync.resolve();
      else olderSync.reject(new Error("stale project failed"));
      await older;
      expect(published(dial)).toEqual(current);
      expect(dial.attachedSessionId).toBe(currentSessionId);
      expect(dial.attaching).toBe(false);
      expect(dial.link).toBeNull();
      expectAlive(currentConnections);
      for (const conn of stagedConnections) expect(conn.doc.isDestroyed).toBe(true);
    },
  );

  it("publishes target, project, session, attachedSessionId and completion in one reaction", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    peer.sessionRoot.mockReturnValueOnce(projectRoot("/other", "other"));
    peer.waitForSync.mockResolvedValueOnce(undefined);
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
      expect(dial.project).not.toBe(old.project);
      expect(dial.project).not.toBeNull();
      expect(dial.session).not.toBe(old.session);
      expect(dial.attachedSessionId).toBe("other");
    } finally {
      stop();
    }
  });

  it("reattaches fresh rooms when switching away and back, without WS create parameters", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    const oldSession = peer.connections.find((conn) => conn.roomname === "session")!;
    await dial.follow({ kind: "kernel" });
    expect(dial.project).toBeNull();
    expect([...dial.projects.keys()]).toEqual(["/workspace"]);
    expect(dial.session).toBeNull();
    expect(oldSession.doc.isDestroyed).toBe(true);
    const sync = holdNextSync();
    const following = dial.follow(target("old"));
    await sync.started;
    expect(latestConnection().params).toEqual({ sessionId: "old" });
    expect(dial.attaching).toBe(true);
    sync.resolve();
    await following;
    expect(dial.project).toBe(old.project);
    expect(dial.session).not.toBe(old.session);
    expectAlive(peer.connections.slice(-1));
    expect(peer.waitForSync).toHaveBeenCalledTimes(4);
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

  it("aborts the staged session and pending project without touching committed rooms", async () => {
    const dial = await attachedDial();
    const old = published(dial);
    const oldConnections = [...peer.connections];
    peer.sessionRoot.mockReturnValueOnce(projectRoot("/other"));
    peer.waitForSync.mockResolvedValueOnce(undefined);
    const sync = holdNextSync();
    const controller = new AbortController();
    const following = dial.follow(target("cancelled", "/other"), controller.signal);
    await sync.started;
    const staged = peer.connections.slice(-2);
    controller.abort();
    for (const conn of staged) {
      expect(conn.doc.isDestroyed).toBe(true);
      expect(peer.destroyRoomConnection).toHaveBeenCalledWith(conn);
    }
    await following;
    expectRetained(dial, old);
    expectAlive(oldConnections);
    expect(dial.attaching).toBe(false);
    sync.resolve();
    await Promise.resolve();
    expectRetained(dial, old);
    expect(dial.link).toEqual({ kind: "cancelled" });
    expect(peer.destroyRoomConnection).toHaveBeenCalledTimes(2);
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

  it("does not greedily open every known project room and bounds held projects via LRU", async () => {
    const { KernelDocument } = await import("@inhuman.tools/harness-peer");
    vi.mocked(KernelDocument.connect).mockReturnValueOnce({
      awareness: {},
      root: { projects: { "/p1": "", "/p2": "", "/p3": "", "/p4": "" }, sessions: {} },
    } as never);
    const dial = new Dial("ws://localhost");
    await dial.follow({ kind: "kernel" });
    expect([...dial.projects.keys()]).toEqual([]);
    expect(peer.connections.filter((conn) => conn.roomname === "project")).toEqual([]);

    await dial.follow({ kind: "project", path: "/p1" });
    expect([...dial.projects.keys()]).toEqual(["/p1"]);

    await dial.follow({ kind: "project", path: "/p2" });
    expect([...dial.projects.keys()].sort()).toEqual(["/p1", "/p2"]);

    // Visiting a 3rd distinct project keeps only the active project + 1 LRU predecessor.
    await dial.follow({ kind: "project", path: "/p3" });
    expect([...dial.projects.keys()].sort()).toEqual(["/p2", "/p3"]);
    const p1Conn = peer.connections.find((conn) => conn.roomname === "project" && conn.params.path === "/p1")!;
    expect(peer.destroyRoomConnection).toHaveBeenCalledWith(p1Conn);
  });

  it("ignores unrelated project map updates on kernel without spawning O(N) project rooms", async () => {
    const { KernelDocument } = await import("@inhuman.tools/harness-peer");
    const projects = observable.object<Record<string, string>>({ "/workspace": "" });
    vi.mocked(KernelDocument.connect).mockReturnValueOnce({
      awareness: {},
      root: { projects, sessions: peer.kernelSessions },
    } as never);
    const dial = new Dial("ws://localhost");
    await dial.follow({ kind: "kernel" });
    runInAction(() => {
      projects["/another"] = "";
    });
    expect([...dial.projects.keys()]).toEqual([]);
  });

  it("creates sessions over HTTP runtime.sessions.create before opening WS /session without path param", async () => {
    peer.kernelSessions = {};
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
    peer.waitForSync.mockResolvedValueOnce(undefined);
    peer.waitForSync.mockRejectedValueOnce(new Error("session: websocket error"));
    await dial.follow(target("listed"));
    expect(dial.kernel).not.toBeNull();
    expect(dial.link).toEqual({ kind: "unanswered" });
    expect(peer.waitForSync).toHaveBeenCalledWith(expect.anything(), "session", 60_000);
  });

  it("says a session is missing only once the kernel has answered and does not list it", async () => {
    peer.kernelSessions = {};
    const dial = new Dial("ws://localhost");
    peer.waitForSync.mockResolvedValueOnce(undefined);
    peer.waitForSync.mockRejectedValueOnce(new Error("session: websocket error"));
    await dial.follow(target("gone"));
    expect(dial.link).toEqual({ kind: "missing", sessionId: "gone" });
    expect(dial.kernel).not.toBeNull();
    expect(peer.waitForSync).toHaveBeenCalledWith(expect.anything(), "session", 8_000);
  });

  it("calls a refused session the kernel does not list missing, and a slow sync unanswered", async () => {
    peer.kernelSessions = {};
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

  it("hydrates cold start from SnapshotStore before WS sync completes, then persists live updates", async () => {
    const store = new MemorySnapshotStore();
    await store.set("dial:v1:ws://localhost", {
      kernelDoc: { version: 1, rootId: "root", revision: 1, nodes: {} } as never,
      recentSessions: [
        {
          sessionId: "s-cached",
          kernelId: "local",
          projectId: "/cached-project",
          title: "Cached Session",
          workspacePath: "/cached-project",
          mode: "assistant",
          permissionMode: "manual",
          running: true,
          headTurnId: "t-1",
          parentSessionId: null,
          parentCallId: null,
          depth: 0,
          revision: 1,
          createdAtMs: 10,
          lastActiveAtMs: 20,
          archivedAtMs: null,
        },
      ],
      savedAtMs: 50,
    });

    const sync = holdNextSync();
    const dial = new Dial("ws://localhost", { snapshotStore: store });
    const pendingFollow = dial.follow({ kind: "kernel" });
    await sync.started;
    await vi.waitFor(() => expect(dial.hydratedFromCache).toBe(true));
    expect(dial.recentSessions.list.map((row) => row.sessionId)).toEqual(["s-cached"]);
    expect(dial.kernel).not.toBeNull();

    const cachedKernel = dial.kernel as unknown as { destroy: ReturnType<typeof vi.fn> };
    sync.resolve();
    await pendingFollow;
    expect(dial.hydratedFromCache).toBe(false);
    expect(cachedKernel.destroy).toHaveBeenCalledTimes(1);

    await vi.waitFor(
      async () => {
        const persisted = await store.get("dial:v1:ws://localhost");
        expect(persisted?.savedAtMs).toBeGreaterThan(50);
      },
      { timeout: 1_500 },
    );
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
          id: "s2:session_header:info",
          kernelId: "k1",
          sessionId: "s2",
          slotId: "session_header",
          ownerId: "info",
          revision: 1,
          nodeJson: JSON.stringify({ type: "badge", label: "S2" }),
          updatedAtMs: 200,
        },
      ],
      deletes: [],
    });
    expect(dial.uiSlots.map((row) => row.id)).toEqual(["s2:session_header:info"]);

    // Returning to kernel unsubscribes and clears uiSlots.
    await dial.follow({ kind: "kernel" });
    expect(s2Ui.unsub).toHaveBeenCalledTimes(1);
    expect(dial.uiSlots).toEqual([]);
  });
});
