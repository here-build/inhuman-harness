import { ChunkedWebSocket } from "@inhuman.tools/chunked-websocket/client";
import {
  createHarnessClient,
  type HarnessClient,
  type HarnessClientOptions,
  type PlaneClient,
} from "@inhuman.tools/harness-peer/client";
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
  publishKernelSeat,
  publishRevalidationDemand,
  RoomConnection,
  SessionDocument,
  waitForSync,
  type BlobAssetPort,
  type Doc,
} from "@inhuman.tools/harness-peer";
import type { AttachmentAssetPort, VisualAssetPort } from "@inhuman.tools/harness-ui";
import type { ReactiveAwareness } from "@inhuman.tools/model";
import { localContract, type LocalContract } from "@inhuman.tools/rpc/local";
import {
  createReadonlyPlane,
  KernelProjectionView,
  LiveShape,
  ProjectProjectionView,
  type ReadonlyHarnessPlane,
  type ReadonlyTableProjection,
  type ShapeTransport,
  type UiSlotIndexName,
} from "@inhuman.tools/scope-plane";
import { autorun, computed, observable, runInAction } from "mobx";

import type { RouteTarget } from "../shell/path.js";
import { appLocation, type AppLocation } from "./location.js";
import { bindRelayFrames, isRefusal, linkForClose, startPing } from "./remote.js";
import { createBrowserSnapshotStore, type DialCacheSnapshot, type SnapshotStore } from "./snapshot-store.js";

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
  /** Skip opening the `/kernel` WebSocket room (e.g. `role: "client"` connections that only attach to `/session` + oRPC). */
  readonly sessionOnly?: boolean;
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

/** `waitForSync` and `waitForConnected` name timeouts with `"sync timeout"`; anything else failed before a socket answered. */
function attachLink(error: unknown): Link {
  if (error instanceof LinkError) return error.link;
  return error instanceof Error && error.message.includes("sync timeout")
    ? { kind: "unanswered" }
    : { kind: "unreachable" };
}

function extractWsErrorDetail(event: unknown): string {
  if (event instanceof Error) return event.message;
  if (event != null && typeof event === "object") {
    if ("error" in event && event.error instanceof Error) return event.error.message;
    if ("message" in event && typeof event.message === "string") return event.message;
  }
  return "";
}

function isForbiddenError(error: unknown): boolean {
  if (error instanceof Error) {
    return /\b403\b/.test(error.message) || /\bforbidden\b/i.test(error.message);
  }
  return false;
}

function waitForConnected(connection: RoomConnection, room: string, timeoutMs?: number): Promise<void> {
  if (connection.wsconnected) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error): void => {
      if (timer !== undefined) clearTimeout(timer);
      connection.off("status", onStatus);
      connection.off("closed", onClosed);
      connection.off("connection-error", onError);
      if (error === undefined) resolve();
      else reject(error);
    };
    if (timeoutMs != null && timeoutMs > 0) {
      timer = setTimeout(() => {
        const ws = connection.ws;
        finish(
          new Error(
            `${room}: sync timeout connected=${String(connection.wsconnected)} state=${String(ws?.readyState ?? "none")}`,
          ),
        );
      }, timeoutMs);
    }
    const onStatus = (event: { readonly status?: string } | undefined): void => {
      if (event?.status === "connected" || connection.wsconnected) finish();
    };
    const onClosed = (): void => finish(new Error(`${room}: closed before connect`));
    const onError = (event?: unknown): void => {
      const detail = extractWsErrorDetail(event);
      if (/\b401\b/.test(detail)) {
        finish(new Error(`${room}: unauthorized (HTTP 401; check daemon.token)`));
        return;
      }
      if (/\b403\b/.test(detail)) {
        finish(new Error(`${room}: forbidden (HTTP 403)`));
        return;
      }
      finish(new Error(detail !== "" ? `${room}: websocket error (${detail})` : `${room}: websocket error`));
    };
    connection.on("status", onStatus);
    connection.on("closed", onClosed);
    connection.on("connection-error", onError);
  });
}

type Staged = {
  rooms: Map<string, Held>;
  sessions: Map<string, SessionDocument>;
};

type KernelConnectResult =
  | { readonly status: "connected"; readonly awareness: ReactiveAwareness<Record<string, unknown>> }
  | { readonly status: "unavailable" }
  | { readonly status: "stale" };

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
  @observable accessor kernelConnected = false;
  @observable accessor kernelUnavailable = false;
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

  readonly kernelView: KernelProjectionView = new KernelProjectionView(this.#plane);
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
  readonly #sessionOnly: boolean;
  readonly #localCandidate: PlaneClient<LocalContract> | null;
  readonly #createdSessions = new Set<string>();
  readonly #snapshotStore: SnapshotStore | null;
  #kernelAwareness: ReactiveAwareness<Record<string, unknown>> | null = null;
  #persistTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #peeks = new Set<() => void>();
  readonly #rooms = new Map<string, Held>();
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
    this.#sessionOnly = options.sessionOnly === true;
    this.kernelUnavailable = this.#sessionOnly;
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

  /** Live awareness channel on the `"kernel"` room for seats and revalidation demand. */
  get awareness(): ReactiveAwareness<Record<string, unknown>> | null {
    return this.#kernelAwareness;
  }

  /** Read-only projection view for the committed project route or active session's project. */
  @computed
  get projectView(): ProjectProjectionView | null {
    const target = this.target;
    if (target.kind === "project" || target.kind === "project-session") {
      return this.kernelView.projectFor(target.path);
    }
    const sessionPath = this.session?.root.agent.spec.recipeScope === "global" ? "" : (this.session?.root.path ?? "");
    return sessionPath === "" ? null : this.kernelView.projectFor(sessionPath);
  }

  /** Read-only projection view for any project by workspace path or canonical `projectId`. */
  projectViewFor(pathOrId: string): ProjectProjectionView | null {
    return this.kernelView.projectFor(pathOrId);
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
        type ApprovalDecideGrant = NonNullable<Parameters<HarnessClient["runtime"]["approvals"]["decide"]>[0]["grant"]>;
        type ApprovalGrantSubject = ApprovalDecideGrant["subject"];
        const extractSubject = (json: string | undefined): ApprovalGrantSubject | undefined => {
          if (json === undefined || json.trim() === "") return undefined;
          try {
            const parsed: unknown = JSON.parse(json);
            if (!Array.isArray(parsed)) return undefined;
            for (const item of parsed) {
              if (item !== null && typeof item === "object" && "subject" in item) {
                const subject = (item as { readonly subject?: unknown }).subject;
                if (subject !== null && typeof subject === "object" && "kind" in subject) {
                  return subject as ApprovalGrantSubject;
                }
              }
            }
          } catch {
            return undefined;
          }
          return undefined;
        };
        let grant: ApprovalDecideGrant | undefined;
        if (target.decision === "allow_session" || target.decision === "allow_always") {
          const row = this.pendingApprovals.get(target.approval_id);
          if (row !== undefined) {
            const subject =
              extractSubject(row.grantOptionsJson) ??
              extractSubject(row.ackOptionsJson) ??
              (row.tool.trim() !== "" ? ({ kind: "tool", name: row.tool } as const) : undefined);
            if (subject !== undefined) {
              const scope: ApprovalDecideGrant["scope"] =
                target.decision === "allow_session"
                  ? "session"
                  : this.session?.root.agent.spec.recipeScope === "global"
                    ? "global"
                    : "project";
              grant = { scope, subject };
            }
          }
        }
        await this.runtime.approvals.decide({
          sessionId,
          approvalId: target.approval_id,
          decision: target.decision === "deny" ? "deny" : "allow",
          ...(grant === undefined ? {} : { grant }),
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
    if (this.#kernelAwareness == null) return;
    publishRevalidationDemand(this.#kernelAwareness, [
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
    this.#kernelAwareness = null;
    this.#transport.setSession(null, null);
    this.#transport.detachKernel();
    for (const room of this.#rooms.values()) this.#destroyRoom(room);
    this.#rooms.clear();
    this.#sessions.clear();
    this.#createdSessions.clear();
    runInAction(() => {
      this.#plane.dispose();
      this.#uiSlotsShape.dispose();
      this.kernelConnected = false;
      this.kernelUnavailable = this.#sessionOnly;
      this.session = null;
      this.hydratedFromCache = false;
    });
  }

  protected override dispose(): void {
    this.close();
  }

  async follow(target: RouteTarget, signal?: AbortSignal): Promise<void> {
    const generation = (this.#generation += 1);
    let cancelled = false;
    const stale = (): boolean => cancelled || generation !== this.#generation;
    // Only rooms owned by this attempt live here; stale attempts cannot drop committed rooms.
    const staged: Staged = { rooms: new Map(), sessions: new Map() };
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
    if (!this.kernelConnected && !this.kernelUnavailable && !this.#rooms.has("kernel") && this.#snapshotStore != null) {
      void this.#hydrateFromCache(generation);
    }
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (signal?.aborted) cancel();
      if (stale()) return;
      const kernel = await this.#kernel(staged, stale, signal);
      if (stale() || kernel.status === "stale") return;
      if (kernel.status === "connected") {
        // Publish the kernel transport before opening the session room so a refused
        // session never wipes the rail or blocks checking whether the kernel lists it.
        this.#publishKernel(staged, kernel.awareness);
      } else {
        runInAction(() => {
          this.kernelUnavailable = true;
          this.kernelConnected = false;
        });
      }
      let session: SessionDocument | null = null;
      const keep = new Set<string>();
      if (target.kind === "session" || target.kind === "project-session") {
        const opened = await this.#openSession(
          target.kind === "project-session" ? target.path : null,
          target.sessionId,
          staged,
          stale,
          signal,
        );
        if (opened == null) return;
        session = opened;
        keep.add(`session:${target.sessionId}`);
      }
      if (stale()) return;
      runInAction(() => {
        this.#dropExcept(keep);
        for (const [key, room] of staged.rooms) this.#rooms.set(key, room);
        for (const [id, held] of staged.sessions) this.#sessions.set(id, held);
        staged.rooms.clear();
        this.kernelConnected = kernel.status === "connected";
        this.kernelUnavailable = kernel.status === "unavailable";
        this.target = target;
        this.session = session;
        this.#setUiSlotsSession(
          session != null && (target.kind === "session" || target.kind === "project-session") ? target.sessionId : null,
        );
        if (this.#kernelAwareness != null) {
          publishKernelSeat(
            this.#kernelAwareness,
            target.kind === "session" || target.kind === "project-session" ? target.sessionId : null,
          );
        }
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

  async #kernel(staged: Staged, stale: () => boolean, signal?: AbortSignal): Promise<KernelConnectResult> {
    if (this.#sessionOnly || this.kernelUnavailable) return { status: "unavailable" };
    if (this.#rooms.has("kernel") && this.#kernelAwareness != null) {
      return { status: "connected", awareness: this.#kernelAwareness };
    }
    const roomDoc = createDoc({ guid: KERNEL_DOC_GUID });
    let room: Held | null;
    try {
      room = await this.#connect("kernel", {}, roomDoc, stale, signal, 8_000, { subscribeRoomNodes: false });
    } catch (error) {
      if (!stale() && isForbiddenError(error)) {
        return { status: "unavailable" };
      }
      throw error;
    }
    if (room == null) return { status: "stale" };
    staged.rooms.set("kernel", room);
    const awareness = room.connection.awareness as ReactiveAwareness<Record<string, unknown>>;
    const stopAwareness = bindRoomAwareness(awareness, room.connection);
    const transport = room.connection.asShapeTransport();
    room.stop = () => {
      this.#transport.detachKernel(transport);
      stopAwareness();
    };
    return { status: "connected", awareness };
  }

  async #openSession(
    path: string | null,
    sessionId: string,
    staged: Staged,
    stale: () => boolean,
    signal?: AbortSignal,
  ): Promise<SessionDocument | null> {
    let doc = this.#sessions.get(sessionId);
    if (doc == null) {
      const roomDoc = createDoc({ guid: `harness:session:${sessionId}` });
      const listed =
        this.activeSessions.has(sessionId) ||
        this.recentSessions.has(sessionId) ||
        this.#createdSessions.has(sessionId);
      // A listed session may still be replaying a long image before the socket opens.
      const room = await this.#connect("session", { sessionId }, roomDoc, stale, signal, listed ? 60_000 : 8_000).catch(
        (error: unknown) => {
          if (stale()) throw error;
          const link = attachLink(error);
          if (link.kind !== "unreachable") throw error;
          if (!this.kernelConnected) throw error;
          // The kernel has answered. Missing means its lanes do not list this id.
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
    return doc;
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
    options: { readonly subscribeRoomNodes?: boolean } = {},
  ): Promise<Held | null> {
    if (stale()) {
      doc.destroy();
      return null;
    }
    const remote = this.where.remote;
    const subscribeRoomNodes = options.subscribeRoomNodes !== false;
    const connection = new RoomConnection(this.origin, roomName, doc, {
      params: { ...params },
      ...(subscribeRoomNodes ? {} : { subscribeRoomNodes: false }),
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
      const ready = subscribeRoomNodes
        ? waitForSync(connection, roomName, timeoutMs)
        : waitForConnected(connection, roomName, timeoutMs);
      await Promise.race([ready, aborted]);
    } catch (error) {
      destroy();
      // The relay said why the socket never synced or connected.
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

  /** Move a staged kernel room into the live dial so a later session failure cannot drop it. */
  #publishKernel(staged: Staged, awareness: ReactiveAwareness<Record<string, unknown>>): void {
    const room = staged.rooms.get("kernel");
    if (room != null && !this.#rooms.has("kernel")) {
      staged.rooms.delete("kernel");
      this.#rooms.set("kernel", room);
    }
    this.#kernelAwareness = awareness;
    const liveKernelRoom = this.#rooms.get("kernel");
    if (liveKernelRoom != null) {
      this.#transport.attachKernel(liveKernelRoom.connection.asShapeTransport());
    }
    if (this.kernelConnected && !this.hydratedFromCache) return;
    runInAction(() => {
      this.kernelConnected = true;
      this.hydratedFromCache = false;
    });
    this.#schedulePersistSnapshot();
  }

  get #snapshotKey(): string {
    return `dial:v1:${this.origin}`;
  }

  async #hydrateFromCache(generation: number): Promise<void> {
    const store = this.#snapshotStore;
    if (store == null) return;
    const snap = await store.get(this.#snapshotKey);
    if (snap == null || generation !== this.#generation || this.#rooms.has("kernel")) return;
    runInAction(() => {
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
      if (
        snap.kernelMeta != null ||
        snap.projects != null ||
        snap.activeSessions != null ||
        snap.recentSessions != null
      ) {
        this.kernelConnected = true;
        this.hydratedFromCache = true;
      }
    });
  }

  #schedulePersistSnapshot(): void {
    if (this.#snapshotStore == null || !this.#rooms.has("kernel")) return;
    if (this.#persistTimer !== null) clearTimeout(this.#persistTimer);
    this.#persistTimer = setTimeout(() => {
      this.#persistTimer = null;
      const store = this.#snapshotStore;
      if (store == null || !this.#rooms.has("kernel")) return;
      const snapshot: DialCacheSnapshot = {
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
    for (const [key, room] of this.#rooms) {
      if (key === "kernel" || keys.has(key)) continue;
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
