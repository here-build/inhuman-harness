import { ChunkedWebSocket } from "@inhuman.tools/chunked-websocket/client";
import {
  createHarnessClient,
  type HarnessClient,
  type HarnessClientOptions,
  type PlaneClient,
} from "@inhuman.tools/harness-client";
import { DisposableClass } from "@inhuman.tools/harness-commons";
import type {
  SessionSummaryRow,
  ShapeDeltaFrame,
  ShapeSubscribeFrame,
  UiSlotRow,
  UpdateLaneName,
} from "@inhuman.tools/harness-contract";
import type { UiActionTarget } from "@inhuman.tools/harness-core";
import {
  bindRoomAwareness,
  createDoc,
  destroyRoomConnection,
  detachLocalPresence,
  KERNEL_DOC_GUID,
  KernelDocument,
  ProjectDocument,
  publishKernelSeat,
  publishRevalidationDemand,
  RoomConnection,
  SessionDocument,
  waitForSync,
  type BlobAssetPort,
  type Doc,
} from "@inhuman.tools/harness-peer";
import type { AttachmentAssetPort, VisualAssetPort } from "@inhuman.tools/harness-ui";
import { localContract, type LocalContract } from "@inhuman.tools/rpc-local";
import {
  createReadonlyPlane,
  LiveShape,
  type ReadonlyHarnessPlane,
  type ReadonlyTableProjection,
  type ShapeTransport,
  type UiSlotIndexName,
} from "@inhuman.tools/scope-plane";
import { autorun, observable, runInAction } from "mobx";

import type { RouteTarget } from "../shell/path.js";
import { appLocation, type AppLocation } from "./location.js";
import { bindRelayFrames, isRefusal, linkForClose, startPing } from "./remote.js";
import { createBrowserSnapshotStore, type DialCacheSnapshot, type SnapshotStore } from "./snapshot-store.js";

const MAX_HELD_PROJECTS = 2;
const DEFAULT_PEEK_TTL_MS = 5 * 60_000;
const SNAPSHOT_PERSIST_DEBOUNCE_MS = 500;

export type DialContour = "local" | "server";

export type DialOptions = {
  readonly where?: AppLocation;
  readonly snapshotStore?: SnapshotStore | null;
  readonly contour?: DialContour;
  readonly token?: string;
  readonly headers?: HarnessClientOptions["headers"];
  readonly fetch?: HarnessClientOptions["fetch"];
  readonly client?: HarnessClient;
};

type Held = {
  readonly connection: RoomConnection;
  readonly doc: Doc;
  stop: () => void;
  /** Remote keepalive; stops with the room. */
  stopPing?: () => void;
};

/**
 * What the dial can say about its line to the daemon; `null` is attached and live.
 * Each kind is one thing the reader can know or do, not one exception.
 */
export type Link =
  /** No socket answered: the daemon is not running, or not at this origin. */
  | { readonly kind: "unreachable" }
  /** A socket answered but the room never synced in time. */
  | { readonly kind: "unanswered" }
  | { readonly kind: "cancelled" }
  /** The daemon refused a session the kernel does not list. */
  | { readonly kind: "missing"; readonly sessionId: string }
  /** The session lives in another project; it opens there. */
  | { readonly kind: "elsewhere"; readonly sessionId: string; readonly path: string }
  /** Attached, then a room dropped; the socket is redialing on its own. */
  | { readonly kind: "reconnecting" }
  /** The relay has no connection to the machine. Redialing says whether anything is still trying. */
  | { readonly kind: "offline"; readonly redialing: boolean }
  /** The machine refused the room. Redialing will not help. */
  | { readonly kind: "unavailable"; readonly reason: string };

class LinkError extends Error {
  constructor(readonly link: Link) {
    super(link.kind);
  }
}

/** `waitForSync` names a timeout in its own words; anything else failed before a socket answered. */
function attachLink(error: unknown): Link {
  if (error instanceof LinkError) return error.link;
  return error instanceof Error && error.message.includes("sync timeout")
    ? { kind: "unanswered" }
    : { kind: "unreachable" };
}

type Staged = {
  rooms: Map<string, Held>;
  projects: Map<string, ProjectDocument>;
  sessions: Map<string, SessionDocument>;
};

type TransportEntry = {
  readonly frame: ShapeSubscribeFrame;
  readonly onDelta: (delta: ShapeDeltaFrame) => void;
  unsub: (() => void) | null;
};

/**
 * Multiplexes `ReadonlyHarnessPlane` and active-session `ui_slots` subscriptions
 * onto the currently committed kernel and session `RoomConnection` transports.
 */
class DialShapeTransport implements ShapeTransport {
  readonly #subs = new Map<string, TransportEntry>();
  readonly #onKernelDelta: () => void;
  #kernel: ShapeTransport | null = null;
  #session: { readonly id: string; readonly transport: ShapeTransport; unsub: () => void } | null = null;

  constructor(onKernelDelta: () => void) {
    this.#onKernelDelta = onKernelDelta;
  }

  subscribe(frame: ShapeSubscribeFrame, onDelta: (delta: ShapeDeltaFrame) => void): () => void {
    const entry: TransportEntry = { frame, onDelta, unsub: null };
    this.#subs.set(frame.subscriptionId, entry);
    this.#attach(entry);
    return () => {
      if (!this.#subs.delete(frame.subscriptionId)) return;
      entry.unsub?.();
      entry.unsub = null;
    };
  }

  attachKernel(transport: ShapeTransport): void {
    if (this.#kernel === transport) return;
    this.detachKernel();
    this.#kernel = transport;
    for (const entry of this.#subs.values()) this.#attach(entry);
  }

  detachKernel(transport?: ShapeTransport): void {
    if (transport !== undefined && this.#kernel !== transport) return;
    this.#kernel = null;
    for (const entry of this.#subs.values()) {
      entry.unsub?.();
      entry.unsub = null;
    }
  }

  setSession(
    sessionId: string | null,
    transport: ShapeTransport | null,
    subscriptionId?: string,
    onDelta?: (delta: ShapeDeltaFrame) => void,
  ): void {
    if (this.#session?.id === sessionId && this.#session?.transport === transport) return;
    this.#session?.unsub();
    this.#session = null;
    if (sessionId === null || transport === null || subscriptionId === undefined || onDelta === undefined) return;
    const active = { id: sessionId, transport, unsub: (): void => undefined };
    this.#session = active;
    active.unsub = transport.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId,
        lane: "ui_slots",
        params: { sessionId },
      },
      (delta) => {
        if (this.#session === active) onDelta(delta);
      },
    );
  }

  seed(lane: UpdateLaneName, rows: readonly object[] | undefined): void {
    if (rows == null) return;
    for (const entry of this.#subs.values()) {
      if (entry.frame.lane !== lane) continue;
      entry.onDelta({
        kind: "shape/delta",
        subscriptionId: entry.frame.subscriptionId,
        offset: 0,
        reset: true,
        upserts: rows as unknown as Record<string, unknown>[],
        deletes: [],
      });
    }
  }

  #attach(entry: TransportEntry): void {
    if (entry.unsub !== null || this.#kernel === null) return;
    entry.unsub = this.#kernel.subscribe(entry.frame, (delta) => {
      entry.onDelta(delta);
      if (entry.frame.lane !== "child_sessions") this.#onKernelDelta();
    });
  }
}

export class Dial extends DisposableClass {
  @observable.ref accessor kernel: KernelDocument | null = null;
  /** Active + recently visited project rooms (bounded LRU). */
  @observable.shallow accessor projects = new Map<string, ProjectDocument>();
  @observable.ref accessor project: ProjectDocument | null = null;
  @observable.ref accessor session: SessionDocument | null = null;
  @observable.ref accessor target: RouteTarget = { kind: "kernel" };
  @observable.ref accessor requestedTarget: RouteTarget = { kind: "kernel" };
  @observable.ref accessor link: Link | null = null;
  @observable.ref accessor attaching = true;
  @observable accessor hydratedFromCache = false;

  readonly #transport = new DialShapeTransport(() => this.#schedulePersistSnapshot());
  readonly #plane: ReadonlyHarnessPlane = createReadonlyPlane(this.#transport, { connectAll: true });
  readonly #uiSlotsShape = new LiveShape<string, UiSlotRow, UiSlotRow, UiSlotIndexName>((row) => row.id, {
    indexes: {
      slotId: (row) => row.slotId,
      ownerId: (row) => row.ownerId,
    },
  });

  readonly kernelMeta = this.#plane.kernelMeta;
  readonly projectRows = this.#plane.projects;
  readonly connectionRows = this.#plane.connections;
  readonly activeSessions = this.#plane.activeSessions;
  readonly recentSessions = this.#plane.recentSessions;
  readonly pendingApprovals = this.#plane.pendingApprovals;
  readonly grants = this.#plane.grants;
  readonly scmResources = this.#plane.scmResources;
  readonly uiSlotsProjection: ReadonlyTableProjection<UiSlotRow, UiSlotIndexName> = this.#uiSlotsShape.asReadonly();

  readonly where: AppLocation;
  readonly client: HarnessClient;
  readonly runtime: HarnessClient["runtime"];
  readonly control: HarnessClient["control"];
  readonly flow: HarnessClient["flow"];

  #generation = 0;
  readonly #explicitContour: DialContour | undefined;
  readonly #localCandidate: PlaneClient<LocalContract> | null;
  readonly #createdSessions = new Set<string>();
  readonly #snapshotStore: SnapshotStore | null;
  #cachedKernelDoc: KernelDocument | null = null;
  #persistTimer: ReturnType<typeof setTimeout> | null = null;
  #projectLru: string[] = [];
  readonly #peeks = new Set<() => void>();
  readonly #rooms = new Map<string, Held>();
  readonly #projects = new Map<string, ProjectDocument>();
  readonly #sessions = new Map<string, SessionDocument>();
  #stopKeepAlive: (() => void) | null = null;
  #uiSlotsSessionId: string | null = null;
  /** The last relay close code each room's socket saw, cleared when it connects. */
  readonly #closeCodes = new WeakMap<RoomConnection, number>();

  /**
   * `where` says whether rooms are reached through the relay; the default is a local daemon at `origin`.
   */
  constructor(
    readonly origin: string,
    options: DialOptions = {},
  ) {
    super();
    this.where = options.where ?? {
      remote: false,
      roomOrigin: origin,
      httpBase: origin.replace(/^ws/, "http"),
      basepath: undefined,
      fileUrl: (path) => `/file?path=${encodeURIComponent(path)}`,
    };
    this.client =
      options.client ??
      createHarnessClient({
        baseUrl: this.where.httpBase,
        ...(options.token === undefined ? {} : { token: options.token }),
        ...(options.headers === undefined ? {} : { headers: options.headers }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      });
    this.runtime = this.client.runtime;
    this.control = this.client.control;
    this.flow = this.client.flow;
    this.#explicitContour = options.contour;
    this.#localCandidate =
      !this.where.remote && options.contour !== "server" ? this.client.createPlaneClient(localContract) : null;
    this.#snapshotStore =
      options.snapshotStore === undefined
        ? typeof indexedDB !== "undefined"
          ? createBrowserSnapshotStore()
          : null
        : options.snapshotStore;
    // Keep core projections observed so LiveShape's idle grace timer never drops active room lanes on unmount.
    this.#stopKeepAlive = autorun(() => {
      void this.kernelMeta.synced;
      void this.projectRows.synced;
      void this.connectionRows.synced;
      void this.activeSessions.synced;
      void this.recentSessions.synced;
      void this.pendingApprovals.synced;
      void this.grants.synced;
      void this.scmResources.synced;
    });
  }

  /** Effective deployment contour detected from options, relay location, or `kernel_meta`. */
  get contour(): DialContour {
    if (this.#explicitContour !== undefined) return this.#explicitContour;
    if (this.where.remote) return "server";
    const meta = this.kernelMeta.list[0];
    if (meta != null) {
      try {
        const parsed = JSON.parse(meta.remoteStatusJson) as { readonly contour?: unknown };
        if (parsed?.contour === "server") return "server";
      } catch {
        // Ignore non-JSON remote status snapshots.
      }
    }
    return "local";
  }

  /** Whether this client connects through a remote relay machine path. */
  get isRemote(): boolean {
    return this.where.remote;
  }

  /** Local-only machine RPC plane (`null` on server contour or remote relay). */
  get local(): PlaneClient<LocalContract> | null {
    if (this.where.remote || this.contour !== "local") return null;
    return this.#localCandidate;
  }

  /** Attached active session ID, `null` while transitioning rooms or disconnected. */
  get attachedSessionId(): string | null {
    if (this.attaching || this.link != null || this.session == null) return null;
    return this.session.root.sessionId || this.session.root.uuid || null;
  }

  /** Strictly read-only projection of child sessions for a given parent session ID. */
  childSessionsOf(parentId: string): ReadonlyTableProjection<SessionSummaryRow> {
    return this.#plane.childSessions(parentId);
  }

  /** Declarative plugin UI slot rows for the active session. */
  get uiSlots(): readonly UiSlotRow[] {
    return this.uiSlotsProjection.list;
  }

  /** Dispatch a typed interactive action emitted by a declarative `UiNodeView`. */
  async dispatchUiAction(target: UiActionTarget): Promise<void> {
    const sessionId = this.attachedSessionId ?? this.session?.root.sessionId ?? this.session?.root.uuid ?? null;
    if (sessionId == null) return;
    switch (target.type) {
      case "plugin_invoke": {
        let input: Record<string, unknown> = {};
        if (target.args_json !== undefined && target.args_json.trim() !== "") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(target.args_json);
          } catch {
            return;
          }
          if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return;
          input = parsed as Record<string, unknown>;
        }
        await this.runtime.plugins.invoke({
          sessionId,
          plugin: target.plugin,
          action: target.action,
          input,
        });
        return;
      }
      case "approval_decide": {
        // rpc-runtime's approvalDecideInput accepts only "allow" | "deny";
        // UiActionTarget's finer allow_once/allow_session/allow_always collapse to "allow".
        await this.runtime.approvals.decide({
          sessionId,
          approvalId: target.approval_id,
          decision: target.decision === "deny" ? "deny" : "allow",
        });
        return;
      }
    }
  }

  /** Create a session over HTTP oRPC v2 BEFORE opening its WebSocket room. */
  async createSession(
    input: Parameters<HarnessClient["runtime"]["sessions"]["create"]>[0],
  ): Promise<{ readonly sessionId: string }> {
    const result = await this.runtime.sessions.create(input);
    this.#createdSessions.add(result.sessionId);
    return result;
  }

  assetUrl(sessionId: string, kind: "blobs" | "visuals" | "attachments", id: string): string {
    return this.client.assetUrl(sessionId, kind, id);
  }

  fetchAsset(
    sessionId: string,
    kind: "blobs" | "visuals" | "attachments",
    id: string,
    init?: RequestInit,
  ): Promise<Response> {
    return this.client.fetchAsset(sessionId, kind, id, init);
  }

  /** HTTP `BlobAssetPort` reading `/assets/sessions/:sessionId/blobs/:sha256` for the open session. */
  blobPort(): BlobAssetPort {
    return {
      baseUrl: this.where.httpBase,
      sessionId: () => this.session?.root.sessionId ?? this.session?.root.uuid ?? null,
      fetch: this.#assetFetch("blobs"),
    };
  }

  /** HTTP `VisualAssetPort` reading `/assets/sessions/:sessionId/visuals/:id` for the open session. */
  visualPort(): VisualAssetPort {
    return {
      baseUrl: this.where.httpBase,
      sessionId: () => this.session?.root.sessionId ?? this.session?.root.uuid ?? null,
      fetch: this.#assetFetch("visuals"),
    };
  }

  /** HTTP `AttachmentAssetPort` reading `/assets/sessions/:sessionId/attachments/:id` and blob thumbnails for the open session. */
  attachmentPort(): AttachmentAssetPort {
    return {
      baseUrl: this.where.httpBase,
      sessionId: () => this.session?.root.sessionId ?? this.session?.root.uuid ?? null,
      viewerUrl: () => (this.where.basepath ? `${this.where.basepath}/viewer.html` : "/viewer.html"),
      fetch: this.#assetFetch("attachments", "blobs"),
    };
  }

  #assetFetch(
    ...kinds: ReadonlyArray<"blobs" | "visuals" | "attachments">
  ): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
    const allowed = new Set(kinds);
    return (input, init) => {
      const rawUrl = input instanceof Request ? input.url : String(input);
      const match = /\/assets\/sessions\/([^/]+)\/(blobs|visuals|attachments)\/([^/?#]+)$/.exec(rawUrl);
      if (match != null && allowed.has(match[2] as "blobs" | "visuals" | "attachments")) {
        return this.client.fetchAsset(
          decodeURIComponent(match[1]!),
          match[2] as "blobs" | "visuals" | "attachments",
          decodeURIComponent(match[3]!),
          init,
        );
      }
      const url = input instanceof Request ? input : new Request(rawUrl, init);
      return globalThis.fetch(url);
    };
  }

  /**
   * What this tab is looking at, in one demand: connections the daemon keeps
   * live and polling their accounts, drivers it probes for offers (local
   * servers) only while someone looks. An empty look clears both.
   */
  look(connections: readonly string[], drivers: readonly string[] = []): void {
    if (this.kernel == null) return;
    publishRevalidationDemand(this.kernel.awareness, [
      ...connections.map((id) => ({ kind: "connection", id }) as const),
      ...drivers.map((name) => ({ kind: "driver", name }) as const),
    ]);
  }

  /**
   * Another session's room to read: synced and live, never seated, no port to
   * write through. Route changes do not drop it; bounded by `signal`, TTL, and `close()`.
   */
  async peek(
    sessionId: string,
    signal?: AbortSignal,
    options: { readonly ttlMs?: number } = {},
  ): Promise<{ doc: SessionDocument; release: () => void }> {
    const roomDoc = createDoc({ guid: `harness:session:${sessionId}` });
    const room = await this.#connect("session", { sessionId }, roomDoc, () => signal?.aborted === true, signal);
    if (room == null) throw new Error("Peek cancelled.");
    const doc = SessionDocument.connect(room.doc, { readOnly: true });
    room.stop = bindRoomAwareness(doc.awareness, room.connection);
    let released = false;
    let ttlTimer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void => release();
    const release = (): void => {
      if (released) return;
      released = true;
      if (ttlTimer !== null) {
        clearTimeout(ttlTimer);
        ttlTimer = null;
      }
      signal?.removeEventListener("abort", onAbort);
      this.#peeks.delete(release);
      this.#destroyRoom(room);
    };
    this.#peeks.add(release);
    signal?.addEventListener("abort", onAbort, { once: true });
    const ttlMs = options.ttlMs ?? DEFAULT_PEEK_TTL_MS;
    if (Number.isFinite(ttlMs) && ttlMs > 0) {
      ttlTimer = setTimeout(release, ttlMs);
    }
    if (signal?.aborted) release();
    return { doc, release };
  }

  close(): void {
    this.#generation += 1;
    if (this.#persistTimer !== null) {
      clearTimeout(this.#persistTimer);
      this.#persistTimer = null;
    }
    for (const release of Array.from(this.#peeks)) release();
    this.#peeks.clear();
    this.#stopKeepAlive?.();
    this.#stopKeepAlive = null;
    this.#uiSlotsSessionId = null;
    this.#transport.setSession(null, null);
    this.#transport.detachKernel();
    for (const room of this.#rooms.values()) this.#destroyRoom(room);
    this.#rooms.clear();
    this.#projects.clear();
    this.#sessions.clear();
    this.#createdSessions.clear();
    this.#projectLru = [];
    if (this.#cachedKernelDoc !== null) {
      this.#cachedKernelDoc.destroy();
      this.#cachedKernelDoc = null;
    }
    runInAction(() => {
      this.projects.clear();
      this.#plane.dispose();
      this.#uiSlotsShape.dispose();
      this.kernel = null;
      this.project = null;
      this.session = null;
      this.hydratedFromCache = false;
    });
    this.#lastPersistedKernelDoc = undefined;
    this.#lastPersistedKernelRevision = -1;
  }

  protected override dispose(): void {
    this.close();
  }

  async follow(target: RouteTarget, signal?: AbortSignal): Promise<void> {
    const generation = (this.#generation += 1);
    let cancelled = false;
    const stale = (): boolean => cancelled || generation !== this.#generation;
    // Only rooms owned by this attempt live here; stale attempts cannot drop committed rooms.
    const staged: Staged = { rooms: new Map(), projects: new Map(), sessions: new Map() };
    const cancel = (): void => {
      cancelled = true;
      for (const room of staged.rooms.values()) this.#destroyRoom(room);
      staged.rooms.clear();
      if (generation !== this.#generation) return;
      runInAction(() => {
        this.link = { kind: "cancelled" };
        this.attaching = false;
      });
    };
    runInAction(() => {
      this.requestedTarget = target;
      this.attaching = true;
      this.link = null;
    });
    if (this.kernel == null && !this.#rooms.has("kernel") && this.#snapshotStore != null) {
      void this.#hydrateFromCache(generation);
    }
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (signal?.aborted) cancel();
      if (stale()) return;
      const kernel = await this.#kernel(staged, stale, signal);
      if (stale() || kernel == null) return;
      // Publish the kernel before the session room. A cold load used to hold it
      // until the session synced, so a refused session wiped the rail and was
      // reported missing before the kernel's own list could be consulted.
      this.#publishKernel(staged, kernel);
      let project: ProjectDocument | null = null;
      let projectPath = "";
      let session: SessionDocument | null = null;
      const keep = new Set<string>();
      if (target.kind === "project") {
        project = await this.#project(target.path, staged, stale, signal);
        projectPath = target.path;
        keep.add(`project:${target.path}`);
      } else if (target.kind !== "kernel") {
        const opened = await this.#openSession(
          target.kind === "project-session" ? target.path : null,
          target.sessionId,
          staged,
          stale,
          signal,
        );
        if (opened == null) return;
        project = opened.project;
        projectPath = opened.projectPath;
        session = opened.session;
        keep.add(`session:${target.sessionId}`);
        if (opened.projectPath !== "") keep.add(`project:${opened.projectPath}`);
      }
      if (stale()) return;
      runInAction(() => {
        if (projectPath !== "") this.#touchProjectLru(projectPath);
        for (const path of staged.projects.keys()) this.#touchProjectLru(path);
        this.#dropExcept(keep);
        for (const [key, room] of staged.rooms) this.#rooms.set(key, room);
        for (const [path, projectDoc] of staged.projects) {
          this.#projects.set(path, projectDoc);
          this.projects.set(path, projectDoc);
        }
        for (const [id, held] of staged.sessions) this.#sessions.set(id, held);
        staged.rooms.clear();
        this.kernel = kernel;
        if (project != null && projectPath !== "") this.#holdProject(projectPath, project);
        this.target = target;
        this.project = project;
        this.session = session;
        this.#setUiSlotsSession(
          session != null && (target.kind === "session" || target.kind === "project-session") ? target.sessionId : null,
        );
        publishKernelSeat(
          kernel.awareness,
          target.kind === "session" || target.kind === "project-session" ? target.sessionId : null,
        );
        this.link = null;
        this.attaching = false;
      });
    } catch (error) {
      if (stale()) return;
      runInAction(() => {
        this.link = attachLink(error);
        this.attaching = false;
      });
    } finally {
      signal?.removeEventListener("abort", cancel);
      for (const room of staged.rooms.values()) this.#destroyRoom(room);
    }
  }

  async #kernel(staged: Staged, stale: () => boolean, signal?: AbortSignal): Promise<KernelDocument | null> {
    if (this.kernel != null && this.#rooms.has("kernel")) return this.kernel;
    const roomDoc = createDoc({ guid: KERNEL_DOC_GUID });
    const room = await this.#connect("kernel", {}, roomDoc, stale, signal);
    if (room == null) return null;
    staged.rooms.set("kernel", room);
    const doc = KernelDocument.connect(room.doc, { readOnly: true });
    const stopAwareness = bindRoomAwareness(doc.awareness, room.connection);
    const transport = room.connection.asShapeTransport();
    room.stop = () => {
      this.#transport.detachKernel(transport);
      stopAwareness();
    };
    return doc;
  }

  async #project(
    path: string,
    staged: Staged,
    stale: () => boolean,
    signal?: AbortSignal,
  ): Promise<ProjectDocument | null> {
    const cached = this.#projects.get(path);
    if (cached != null) return cached;
    const roomDoc = createDoc();
    const room = await this.#connect("project", { path }, roomDoc, stale, signal);
    if (room == null) return null;
    staged.rooms.set(`project:${path}`, room);
    const doc = ProjectDocument.connect(room.doc, { readOnly: true });
    staged.projects.set(path, doc);
    return doc;
  }

  async #openSession(
    path: string | null,
    sessionId: string,
    staged: Staged,
    stale: () => boolean,
    signal?: AbortSignal,
  ): Promise<{ project: ProjectDocument | null; projectPath: string; session: SessionDocument } | null> {
    let doc = this.#sessions.get(sessionId);
    if (doc == null) {
      const roomDoc = createDoc({ guid: `harness:session:${sessionId}` });
      const listed =
        Boolean(this.kernel?.root.sessions[sessionId]) ||
        this.activeSessions.has(sessionId) ||
        this.recentSessions.has(sessionId) ||
        this.#createdSessions.has(sessionId);
      // A listed session may still be replaying a long image before the socket opens.
      const room = await this.#connect("session", { sessionId }, roomDoc, stale, signal, listed ? 60_000 : 8_000).catch(
        (error: unknown) => {
          if (stale()) throw error;
          const link = attachLink(error);
          if (link.kind !== "unreachable") throw error;
          // The kernel has answered. Missing means its list does not have this id.
          if (!listed) throw new LinkError({ kind: "missing", sessionId });
          throw new LinkError({ kind: "unanswered" });
        },
      );
      if (room == null) return null;
      staged.rooms.set(`session:${sessionId}`, room);
      doc = SessionDocument.connect(room.doc, { readOnly: true });
      room.stop = bindRoomAwareness(doc.awareness, room.connection);
      staged.sessions.set(sessionId, doc);
    }
    if (stale()) return null;
    const projectPath = doc.root.agent.spec.recipeScope === "global" ? "" : doc.root.path;
    if (path != null && (projectPath === "" || path !== projectPath)) {
      throw new LinkError({ kind: "elsewhere", sessionId, path: projectPath });
    }
    const project = projectPath === "" ? null : await this.#project(projectPath, staged, stale, signal);
    if (stale()) return null;
    return { project, projectPath, session: doc };
  }

  /**
   * Connects one room.
   * `stale()` says another route change made this attempt obsolete; the room is destroyed immediately.
   */
  async #connect(
    roomName: string,
    params: Readonly<Record<string, string>>,
    doc: Doc,
    stale: () => boolean,
    signal?: AbortSignal,
    timeoutMs = 8_000,
  ): Promise<Held | null> {
    if (stale()) {
      doc.destroy();
      return null;
    }
    const remote = this.where.remote;
    const connection = new RoomConnection(this.origin, roomName, doc, {
      params: { ...params },
      ...(remote ? { WebSocketPolyfill: ChunkedWebSocket as unknown as typeof WebSocket, shouldReconnect } : {}),
    });
    detachLocalPresence(connection);
    let stopPing: (() => void) | undefined;
    const seen: { closed: { code: number; reason: string } | null } = { closed: null };
    if (remote) {
      bindRelayFrames(connection);
      stopPing = startPing(connection);
      connection.on("connection-close", (event: CloseEvent | null) => {
        if (event == null) return;
        seen.closed = { code: event.code, reason: event.reason };
        this.#closeCodes.set(connection, event.code);
        this.#relink();
      });
      connection.on("status", (event: { status: string }) => {
        if (event.status === "connected") seen.closed = null;
      });
    }
    let destroyed = false;
    const destroy = (): void => {
      if (destroyed) return;
      destroyed = true;
      stopPing?.();
      destroyRoomConnection(connection);
      doc.destroy();
    };
    let rejectAbort!: (error: Error) => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const cancel = (): void => {
      destroy();
      rejectAbort(new Error("Connection cancelled."));
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (signal?.aborted) cancel();
      await Promise.race([waitForSync(connection, roomName, timeoutMs), aborted]);
    } catch (error) {
      destroy();
      // The relay said why the socket never synced.
      const said = seen.closed;
      const link = said == null ? null : linkForClose(said.code, said.reason, false);
      throw link == null ? error : new LinkError(link);
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    if (stale()) {
      destroy();
      return null;
    }
    connection.on("status", () => this.#relink());
    // A permanent close ends the redial; the room is gone until a retry attaches again.
    connection.on("closed", (event: { code?: number; reason?: string } | undefined) => {
      if ([...this.#rooms.values()].some((room) => room.connection === connection)) {
        const link =
          remote && typeof event?.code === "number" ? linkForClose(event.code, event.reason ?? "", false) : null;
        runInAction(() => {
          this.link = link ?? { kind: "unreachable" };
        });
      }
    });
    return { connection, doc, stop: () => undefined, stopPing };
  }

  /** Any held room that wants its socket and lacks it: the line is down and redialing. */
  #relink(): void {
    const down = [...this.#rooms.values()].filter(
      (room) => room.connection.shouldConnect && !room.connection.wsconnected,
    );
    const offline = down.some((room) => this.#closeCodes.get(room.connection) === 4503);
    const here = this.link?.kind;
    runInAction(() => {
      if (down.length > 0 && (here == null || here === "reconnecting" || here === "offline")) {
        this.link = offline ? { kind: "offline", redialing: true } : { kind: "reconnecting" };
      } else if (down.length === 0 && (here === "reconnecting" || here === "offline")) this.link = null;
    });
  }

  #destroyRoom(room: Held): void {
    room.stopPing?.();
    room.stop();
    destroyRoomConnection(room.connection);
    room.doc.destroy();
  }

  /** Move a staged kernel into the live dial so a later session failure cannot drop it. */
  #publishKernel(staged: Staged, kernel: KernelDocument): void {
    const room = staged.rooms.get("kernel");
    if (room != null && !this.#rooms.has("kernel")) {
      staged.rooms.delete("kernel");
      this.#rooms.set("kernel", room);
    }
    const liveKernelRoom = this.#rooms.get("kernel");
    if (liveKernelRoom != null) {
      this.#transport.attachKernel(liveKernelRoom.connection.asShapeTransport());
    }
    if (this.kernel === kernel) return;
    const staleCached = this.#cachedKernelDoc;
    this.#cachedKernelDoc = null;
    runInAction(() => {
      this.kernel = kernel;
      this.hydratedFromCache = false;
    });
    if (staleCached != null && staleCached !== kernel) staleCached.destroy();
    this.#schedulePersistSnapshot();
  }

  #holdProject(path: string, projectDoc: ProjectDocument): void {
    this.#touchProjectLru(path);
    if (this.projects.has(path)) return;
    this.#projects.set(path, projectDoc);
    this.projects.set(path, projectDoc);
  }

  #touchProjectLru(path: string): void {
    if (path === "") return;
    this.#projectLru = [path, ...this.#projectLru.filter((item) => item !== path)];
  }

  get #snapshotKey(): string {
    return `dial:v1:${this.origin}`;
  }

  async #hydrateFromCache(generation: number): Promise<void> {
    const store = this.#snapshotStore;
    if (store == null) return;
    const snap = await store.get(this.#snapshotKey);
    if (snap == null || generation !== this.#generation || this.#rooms.has("kernel")) return;
    let cachedKernel: KernelDocument | null = null;
    if (snap.kernelDoc != null && typeof KernelDocument.fromSnapshot === "function") {
      try {
        cachedKernel = KernelDocument.fromSnapshot(snap.kernelDoc);
      } catch {
        cachedKernel = null;
      }
    }
    if (generation !== this.#generation || this.#rooms.has("kernel")) {
      cachedKernel?.destroy();
      return;
    }
    runInAction(() => {
      if (cachedKernel != null && this.kernel == null) {
        this.#cachedKernelDoc = cachedKernel;
        this.kernel = cachedKernel;
      } else {
        cachedKernel?.destroy();
      }
      const seedIfUnsynced = (
        lane: UpdateLaneName,
        projection: { readonly synced: boolean },
        rows: readonly object[] | undefined,
      ): void => {
        if (!projection.synced && rows != null) {
          this.#transport.seed(lane, rows);
        }
      };
      seedIfUnsynced("kernel_meta", this.kernelMeta, snap.kernelMeta);
      seedIfUnsynced("projects", this.projectRows, snap.projects);
      seedIfUnsynced("connections", this.connectionRows, snap.connections);
      seedIfUnsynced("active_sessions", this.activeSessions, snap.activeSessions);
      seedIfUnsynced("recent_sessions", this.recentSessions, snap.recentSessions);
      seedIfUnsynced("pending_approvals", this.pendingApprovals, snap.pendingApprovals);
      seedIfUnsynced("grants", this.grants, snap.grants);
      seedIfUnsynced("scm_resources", this.scmResources, snap.scmResources);
      if (this.kernel != null || snap.activeSessions != null || snap.recentSessions != null) {
        this.hydratedFromCache = true;
      }
    });
  }

  #lastPersistedKernelDoc: DialCacheSnapshot["kernelDoc"] = undefined;
  #lastPersistedKernelRevision = -1;

  #schedulePersistSnapshot(): void {
    if (this.#snapshotStore == null || !this.#rooms.has("kernel")) return;
    if (this.#persistTimer !== null) clearTimeout(this.#persistTimer);
    this.#persistTimer = setTimeout(() => {
      this.#persistTimer = null;
      const store = this.#snapshotStore;
      if (store == null || !this.#rooms.has("kernel")) return;
      const kernel = this.kernel;
      let kernelDoc: DialCacheSnapshot["kernelDoc"] = undefined;
      if (kernel != null && typeof kernel.toSnapshot === "function") {
        if (kernel.revision !== this.#lastPersistedKernelRevision || this.#lastPersistedKernelDoc === undefined) {
          this.#lastPersistedKernelDoc = kernel.toSnapshot();
          this.#lastPersistedKernelRevision = kernel.revision;
        }
        kernelDoc = this.#lastPersistedKernelDoc;
      }
      const snapshot: DialCacheSnapshot = {
        ...(kernelDoc === undefined ? {} : { kernelDoc }),
        kernelMeta: this.kernelMeta.list,
        projects: this.projectRows.list,
        connections: this.connectionRows.list,
        activeSessions: this.activeSessions.list,
        recentSessions: this.recentSessions.list,
        pendingApprovals: this.pendingApprovals.list,
        grants: this.grants.list,
        scmResources: this.scmResources.list,
        savedAtMs: Date.now(),
      };
      void store.set(this.#snapshotKey, snapshot);
    }, SNAPSHOT_PERSIST_DEBOUNCE_MS);
  }

  #setUiSlotsSession(sessionId: string | null): void {
    if (sessionId === this.#uiSlotsSessionId) return;
    this.#uiSlotsSessionId = sessionId;
    this.#uiSlotsShape.dispose();
    const room = sessionId == null ? undefined : this.#rooms.get(`session:${sessionId}`);
    this.#transport.setSession(
      sessionId,
      room?.connection.asShapeTransport() ?? null,
      this.#uiSlotsShape.subscriptionId,
      (delta) => this.#uiSlotsShape.applyDelta(delta),
    );
  }

  #dropExcept(keys: ReadonlySet<string>): void {
    const keepProjects = new Set<string>(this.#projectLru.slice(0, MAX_HELD_PROJECTS));
    for (const [key, room] of this.#rooms) {
      if (key === "kernel" || keys.has(key)) continue;
      if (key.startsWith("project:")) {
        const path = key.slice("project:".length);
        if (keepProjects.has(path)) continue;
        this.#destroyRoom(room);
        this.#rooms.delete(key);
        this.#projects.delete(path);
        this.projects.delete(path);
        this.#projectLru = this.#projectLru.filter((item) => item !== path);
        continue;
      }
      this.#destroyRoom(room);
      this.#rooms.delete(key);
      if (key.startsWith("session:")) this.#sessions.delete(key.slice("session:".length));
    }
  }
}

/** Remote mode redials unless the machine refused the room (the default would also stop on 4401 to 4499). */
function shouldReconnect(event: CloseEvent): boolean {
  return !isRefusal(event.code);
}

export function dialOrigin(location: Location): string {
  return appLocation(location).roomOrigin;
}
