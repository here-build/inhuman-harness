import { realpath } from "node:fs/promises";

import { DefaultedMap } from "@here.build/collections";
import { AsyncDisposableClass } from "@inhuman.tools/harness-commons";
import {
  revalidationDemandRefFromSpec,
  type RevalidationDemandSource,
  type RevalidationDemandSubject,
  collectRevalidationDemandRefs,
  publishRevalidationDemand,
  publishRevalidationDemandFocus,
} from "@inhuman.tools/harness-model/expectations";
import type {
  PendingApprovalRow,
  ShapeDeltaFrame,
  UpdateLaneName,
  UpdateLaneParamsMap,
} from "@inhuman.tools/harness-contract/schema";
import { trace } from "@inhuman.tools/harness-commons/diagnostics";
import {
  KernelDocument,
  ProjectDocument,
  publishKernelSeat,
  type KernelRoot,
  type ProjectRoot,
} from "@inhuman.tools/harness-model/kernel";
import {
  CallJob,
  delegatesPermissionMode,
  deskPermissionSnap,
  permissionDeskSessionId,
  ProgrammaticJob,
  projectWorkerPermissions,
  SessionDocument,
  SessionRoot,
  type SessionTurn,
} from "@inhuman.tools/harness-model/session";
import {
  bindRoomAwareness,
  destroyRoomConnection,
  encodePresenceQuery,
  RoomConnection,
  type LaneSubscribeRequest,
  type PlaneWireFrame,
} from "@inhuman.tools/harness-peer";
import type { DocumentContainer, ReactiveAwareness } from "@inhuman.tools/model";
import { controlContract, type ControlContract } from "@inhuman.tools/rpc/control";
import {
  flowContract,
  isRpcContractError,
  type AnyContractRouter,
  type FlowContract,
  type InferContractRouterInputs,
  type InferContractRouterOutputs,
  type SessionSettingsPatch,
  type TurnAttachmentRefInput,
  type TurnVisualInput,
} from "@inhuman.tools/rpc";
import { createRpcClient, type RpcClientOptions } from "@inhuman.tools/rpc/client";
import { createUnixSocketFetch } from "@inhuman.tools/rpc/node";
import { runtimeContract, type RuntimeContract } from "@inhuman.tools/rpc/runtime";
import {
  createReadonlyPlane,
  KernelProjectionView,
  LiveShape,
  ProjectProjectionView,
  type ReadonlyHarnessPlane,
  type ShapeTransport,
} from "@inhuman.tools/scope-plane";
import { comparer, computed, type IComputedValue, type IReactionDisposer, reaction } from "mobx";

import { ClientAgent, type AgentRosterRow, type AgentRosterScope } from "./client-agents.js";
import { daemonSocketPath, readDaemonTokenForSocket } from "@inhuman.tools/harness-commons/paths";
import { openUnixRoom, RoomNotFound, type OpenUnixRoomOptions, type UnixRoomName } from "./transport/unix.js";

function step(message: string): void {
  trace("harness:client", message);
}

const HTTP_LOCAL_BASE = "http://localhost";
const HTTP_RPC_BASE = `${HTTP_LOCAL_BASE}/rpc`;

export type AssetKind = "blobs" | "visuals" | "attachments";

export type PlaneClient<TContract extends AnyContractRouter> = ReturnType<typeof createRpcClient<TContract>>;

export type UnixRpcOptions = {
  /** Explicit bearer token; defaults to dynamically reading `<root>/daemon.token`. */
  readonly token?: string;
  /** Static headers, `Headers`, or async header factory merged with bearer auth. */
  readonly headers?: RpcClientOptions["headers"];
  /** Optional Fetch transport override (defaults to `createUnixSocketFetch`). */
  readonly fetch?: (request: Request) => Promise<Response>;
  /** Optional oRPC client interceptors forwarded to every plane client. */
  readonly interceptors?: RpcClientOptions["interceptors"];
};

export type HarnessRpc = {
  readonly runtime: PlaneClient<RuntimeContract>;
  readonly control: PlaneClient<ControlContract>;
  readonly flow: PlaneClient<FlowContract>;
  createPlaneClient<TContract extends AnyContractRouter>(contract: TContract): PlaneClient<TContract>;
  assetUrl(sessionId: string, kind: AssetKind, id: string): string;
  fetchAsset(sessionId: string, kind: AssetKind, id: string, init?: RequestInit): Promise<Response>;
};

/** HTTP oRPC v2 handle without session/project rooms. */
export type KernelRpc = HarnessRpc & AsyncDisposable;

/** Kernel room with the live `KernelDocument`, pure WS `RoomConnection`, and HTTP oRPC v2 clients. */
export type KernelHandle = KernelRpc & {
  readonly doc: KernelDocument;
  readonly provider: RoomConnection;
  readonly projectionOnlyScope: boolean;
  readonly plane: ReadonlyHarnessPlane | null;
  readonly kernelView: KernelProjectionView | null;
  subscribeLane<L extends UpdateLaneName>(
    request: LaneSubscribeRequest<L>,
    onDelta?: (delta: ShapeDeltaFrame) => void,
  ): () => void;
};

export type ClientStartOptions = {
  readonly sessionId?: string;
  readonly bot?: string;
  readonly title?: string;
  readonly settings?: SessionSettingsPatch;
  readonly token?: string;
  /** Defaults to true: skips `scope_nodes` subscriptions and the `project` WebSocket room, reading kernel/project state via `KernelProjectionView` / `ProjectProjectionView`. Set false to opt back into legacy scope docs. */
  readonly projectionOnlyScope?: boolean;
};

type RuntimeInputs = InferContractRouterInputs<RuntimeContract>;
type RuntimeOutputs = InferContractRouterOutputs<RuntimeContract>;

type HeaderSource = Exclude<RpcClientOptions["headers"], undefined>;
type HeaderFactory = Extract<HeaderSource, (...args: never[]) => unknown>;
type StaticHeaderValue = Exclude<HeaderSource, HeaderFactory>;

function appendHeaderValues(target: Headers, source: StaticHeaderValue): void {
  if (source instanceof Headers) {
    source.forEach((value, key) => {
      target.append(key, value);
    });
    return;
  }
  for (const [key, value] of Object.entries(source)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        target.append(key, item);
      }
    } else if (value !== undefined) {
      target.set(key, value);
    }
  }
}

/** Build typed HTTP-over-UDS oRPC v2 plane clients and `/assets/*` fetchers for a daemon socket. */
export function createUnixRpc(socketPath: string, options: UnixRpcOptions = {}): HarnessRpc {
  const resolveToken = (): string | undefined => {
    const explicit = options.token?.trim();
    if (explicit !== undefined && explicit !== "") return explicit;
    return readDaemonTokenForSocket(socketPath);
  };
  const fetchImpl = options.fetch ?? createUnixSocketFetch(socketPath, resolveToken);

  const resolveHeaders = async (args: Parameters<HeaderFactory>): Promise<Headers> => {
    const merged = new Headers();
    if (options.headers !== undefined) {
      const resolved = typeof options.headers === "function" ? await options.headers(...args) : options.headers;
      appendHeaderValues(merged, resolved);
    }
    const token = resolveToken();
    if (token !== undefined && token !== "" && !merged.has("authorization")) {
      merged.set("authorization", `Bearer ${token}`);
    }
    return merged;
  };

  const rpcOptions: RpcClientOptions = {
    baseUrl: HTTP_RPC_BASE,
    headers: (clientOptions, path, input) => resolveHeaders([clientOptions, path, input]),
    fetch: fetchImpl,
    ...(options.interceptors === undefined ? {} : { interceptors: options.interceptors }),
  };

  const createPlaneClient = <TContract extends AnyContractRouter>(contract: TContract): PlaneClient<TContract> =>
    createRpcClient(contract, rpcOptions);

  const assetPathOf = (sessionId: string, kind: AssetKind, id: string): string =>
    `/assets/sessions/${encodeURIComponent(sessionId)}/${kind}/${encodeURIComponent(id)}`;

  return {
    runtime: createPlaneClient(runtimeContract),
    control: createPlaneClient(controlContract),
    flow: createPlaneClient(flowContract),
    createPlaneClient,
    assetUrl(sessionId, kind, id) {
      return `${HTTP_LOCAL_BASE}${assetPathOf(sessionId, kind, id)}`;
    },
    async fetchAsset(sessionId, kind, id, init) {
      const mergedHeaders = await resolveHeaders([{ context: {} }, [], undefined]);
      if (init?.headers !== undefined) {
        new Headers(init.headers).forEach((value, key) => {
          mergedHeaders.set(key, value);
        });
      }
      const request = new Request(`${HTTP_LOCAL_BASE}${assetPathOf(sessionId, kind, id)}`, {
        ...init,
        headers: mergedHeaders,
      });
      return await fetchImpl(request);
    },
  };
}

function hasContractErrorCode(error: unknown, code: "NOT_FOUND" | "CONFLICT"): boolean {
  return (
    isRpcContractError(error) &&
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function isUnknownProjectError(error: unknown, hasBot: boolean): boolean {
  if (!hasContractErrorCode(error, "NOT_FOUND")) return false;
  if (!hasBot) return true;
  return error instanceof Error && error.message.includes("unknown project");
}

async function createProjectSession(
  rpc: HarnessRpc,
  projectPath: string,
  opts: {
    readonly sessionId?: string;
    readonly bot?: string;
    readonly title?: string;
    readonly settings?: SessionSettingsPatch;
  },
): Promise<string> {
  const invokeCreate = async (projectId: string): Promise<string> => {
    const created = await rpc.runtime.sessions.create({
      scope: { kind: "project", projectId },
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      ...(opts.bot !== undefined ? { bot: opts.bot } : {}),
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
    });
    return created.sessionId;
  };

  try {
    return await invokeCreate(projectPath);
  } catch (error) {
    if (!isUnknownProjectError(error, opts.bot !== undefined)) throw error;
    const { projectId } = await rpc.control.projects.create({
      kind: "local",
      workspacePath: projectPath,
    });
    return await invokeCreate(projectId);
  }
}

type SessionViewSlot = "peek" | "ask";

type SessionView = {
  readonly sessionId: string;
  readonly doc: SessionDocument;
  readonly stop: (() => void) | null;
};

/** sessionId-only upgrade 404. Daemon-down is not this. */
export class RestoreNotFound extends Error {
  constructor(readonly sessionId: string) {
    super(`session not found: ${sessionId}`);
    this.name = "RestoreNotFound";
  }
}

export class Client extends AsyncDisposableClass {
  static start(
    kernelPath: string,
    projectPath: string,
    phase?: (label: string) => void,
    options?: ClientStartOptions,
  ): Promise<Client> {
    return Client.#attach({
      kernelPath,
      projectPath,
      phase,
      sessionId: options?.sessionId,
      bot: options?.bot,
      title: options?.title,
      settings: options?.settings,
      token: options?.token,
      projectionOnlyScope: options?.projectionOnlyScope,
    });
  }

  static connect(
    kernelPath: string,
    projectPath: string,
    sessionId: string,
    phase?: (label: string) => void,
    options?: { readonly token?: string; readonly projectionOnlyScope?: boolean },
  ): Promise<Client> {
    return Client.#attach({
      kernelPath,
      projectPath,
      sessionId,
      connect: true,
      phase,
      token: options?.token,
      projectionOnlyScope: options?.projectionOnlyScope,
    });
  }

  static restore(
    kernelPath: string,
    sessionId: string,
    phase?: (label: string) => void,
    options?: { readonly token?: string; readonly projectionOnlyScope?: boolean },
  ): Promise<Client> {
    return Client.#attach({
      kernelPath,
      sessionId,
      restore: true,
      phase,
      token: options?.token,
      projectionOnlyScope: options?.projectionOnlyScope,
    });
  }

  /** HTTP oRPC v2 handle without opening any WebSocket room. */
  static async rpc(kernelPath: string, opts?: UnixRpcOptions): Promise<KernelRpc> {
    const kernel = await realpath(kernelPath);
    const socketPath = daemonSocketPath(kernel);
    const rpc = createUnixRpc(socketPath, opts);
    return {
      ...rpc,
      async [Symbol.asyncDispose](): Promise<void> {},
    };
  }

  /** Kernel room only. Caller must `ensure()` the daemon first — except completion, which must not spawn. */
  static async kernel(
    kernelPath: string,
    opts?: {
      readonly reconnect?: boolean;
      readonly syncTimeoutMs?: number;
      readonly awarenessWaitMs?: number;
      readonly token?: string;
      readonly projectionOnlyScope?: boolean;
    },
  ): Promise<KernelHandle> {
    step(`client kernel ${kernelPath}`);
    const kernel = await realpath(kernelPath);
    const socketPath = daemonSocketPath(kernel);
    const rpc = createUnixRpc(socketPath, opts?.token === undefined ? undefined : { token: opts.token });
    const projectionOnlyScope = opts?.projectionOnlyScope !== false;
    const providers: RoomConnection[] = [];
    const awarenessStops: Array<() => void> = [];
    try {
      const openOpts: OpenUnixRoomOptions | undefined =
        opts == null && !projectionOnlyScope
          ? undefined
          : {
              ...(opts?.reconnect === undefined ? {} : { reconnect: opts.reconnect }),
              ...(opts?.syncTimeoutMs === undefined ? {} : { syncTimeoutMs: opts.syncTimeoutMs }),
              ...(opts?.token === undefined ? {} : { token: opts.token }),
              ...(projectionOnlyScope ? { subscribeRoomNodes: false } : {}),
            };
      const doc = await Client.#open(
        socketPath,
        "kernel",
        {},
        KernelDocument.create(),
        (container) => KernelDocument.connect(container),
        providers,
        awarenessStops,
        openOpts,
        opts?.awarenessWaitMs,
      );
      const provider = providers.at(-1);
      if (provider == null) throw new Error("client kernel: no provider");
      const plane = projectionOnlyScope ? createReadonlyPlane(provider.asShapeTransport()) : null;
      const kernelView = plane !== null ? new KernelProjectionView(plane) : null;
      return {
        ...rpc,
        doc,
        provider,
        projectionOnlyScope,
        plane,
        kernelView,
        subscribeLane: (request, onDelta) => provider.subscribeLane(request, onDelta),
        async [Symbol.asyncDispose](): Promise<void> {
          plane?.dispose();
          for (const stop of awarenessStops.splice(0)) stop();
          for (const item of providers.splice(0)) destroyRoomConnection(item);
          doc.destroy();
        },
      };
    } catch (error) {
      for (const stop of awarenessStops) stop();
      for (const provider of providers) destroyRoomConnection(provider);
      throw error;
    }
  }

  /** sessionId-only upgrade. False on 404; other failures throw. */
  static async sessionExists(kernelPath: string, sessionId: string): Promise<boolean> {
    const id = sessionId.trim();
    if (id === "") return false;
    const kernel = await realpath(kernelPath);
    const socketPath = daemonSocketPath(kernel);
    const doc = SessionDocument.create({ sessionId: id });
    try {
      const provider = await openUnixRoom(socketPath, "session", { sessionId: id }, doc, {
        reconnect: false,
      });
      destroyRoomConnection(provider);
      doc.destroy();
      return true;
    } catch (error) {
      doc.destroy();
      if (error instanceof RoomNotFound) return false;
      throw error;
    }
  }

  static async #attach(opts: {
    readonly kernelPath: string;
    readonly projectPath?: string;
    readonly sessionId?: string;
    readonly connect?: boolean;
    readonly restore?: boolean;
    readonly bot?: string;
    readonly title?: string;
    readonly settings?: SessionSettingsPatch;
    readonly token?: string;
    readonly projectionOnlyScope?: boolean;
    readonly phase?: (label: string) => void;
  }): Promise<Client> {
    const restore = opts.restore === true;
    const connect = opts.connect === true;
    const projectionOnlyScope = opts.projectionOnlyScope !== false;
    step(`client ${restore ? "restore" : connect ? "connect" : "start"} ${opts.kernelPath}`);
    const kernel = await realpath(opts.kernelPath);
    const socketPath = daemonSocketPath(kernel);
    step(`client sock ${socketPath}`);
    const rpc = createUnixRpc(socketPath, opts.token === undefined ? undefined : { token: opts.token });
    const providers: RoomConnection[] = [];
    const awarenessStops: Array<() => void> = [];

    try {
      let project: string;
      let session: string;
      let sessionParams: Record<string, string>;
      let unixOpts: OpenUnixRoomOptions | undefined;

      if (restore) {
        session = opts.sessionId?.trim() ?? "";
        if (session === "") throw new Error("client restore: missing sessionId");
        sessionParams = { sessionId: session };
        unixOpts = {
          reconnect: false,
          ...(opts.token === undefined ? {} : { token: opts.token }),
        };
        project = "";
      } else {
        if (opts.projectPath == null) throw new Error("client attach: missing projectPath");
        project = await realpath(opts.projectPath);
        if (connect) {
          const requestedId = opts.sessionId?.trim() ?? "";
          if (requestedId === "") throw new Error("client connect: missing sessionId");
          try {
            session = await createProjectSession(rpc, project, { sessionId: requestedId });
          } catch (error) {
            if (!hasContractErrorCode(error, "CONFLICT")) throw error;
            session = requestedId;
          }
        } else {
          session = await createProjectSession(rpc, project, {
            sessionId: opts.sessionId,
            bot: opts.bot,
            title: opts.title,
            settings: opts.settings,
          });
        }
        sessionParams = { sessionId: session, path: project };
        if (opts.token !== undefined) {
          unixOpts = { token: opts.token };
        }
      }

      opts.phase?.("syncing the session...");
      const sessionDoc = await Client.#open(
        socketPath,
        "session",
        sessionParams,
        SessionDocument.create({ sessionId: session, path: project }),
        (container) => SessionDocument.connect(container, { readOnly: true }),
        providers,
        awarenessStops,
        unixOpts,
      );
      if (restore) {
        const path = sessionDoc.root.path;
        if (path === "") throw new Error("client restore: session has no path");
        project = await realpath(path);
      }
      const sessionProvider = providers.at(-1) ?? null;

      const tokenOpts: OpenUnixRoomOptions | undefined = opts.token === undefined ? undefined : { token: opts.token };
      const kernelOpts: OpenUnixRoomOptions | undefined = projectionOnlyScope
        ? { ...tokenOpts, subscribeRoomNodes: false }
        : tokenOpts;

      opts.phase?.("syncing the kernel...");
      const kernelDoc = await Client.#open(
        socketPath,
        "kernel",
        {},
        KernelDocument.create(),
        (container) => KernelDocument.connect(container),
        providers,
        awarenessStops,
        kernelOpts,
        undefined,
        () => opts.phase?.("reading kernel occupancy..."),
      );
      const kernelProvider = providers.at(-1) ?? null;

      let projectDoc: ProjectDocument;
      let projectProvider: RoomConnection | null;
      if (projectionOnlyScope) {
        projectDoc = ProjectDocument.create(project);
        projectProvider = null;
      } else {
        opts.phase?.("syncing the project...");
        projectDoc = await Client.#open(
          socketPath,
          "project",
          { path: project },
          ProjectDocument.create(project),
          (container) => ProjectDocument.connect(container),
          providers,
          awarenessStops,
          tokenOpts,
        );
        projectProvider = providers.at(-1) ?? null;
      }

      const client = new Client(
        kernel,
        project,
        sessionDoc.root.sessionId || session,
        kernelDoc,
        projectDoc,
        sessionDoc,
        sessionProvider,
        kernelProvider,
        projectProvider,
        rpc,
        { projectionOnlyScope },
      );
      client.#providers.push(...providers);
      client.#awarenessStops.push(...awarenessStops);
      return client;
    } catch (error) {
      for (const stop of awarenessStops) stop();
      for (const provider of providers) destroyRoomConnection(provider);
      if (restore && error instanceof RoomNotFound) {
        throw new RestoreNotFound(opts.sessionId ?? "");
      }
      throw error;
    }
  }

  // HTTPServer upgrades only after the host is ready. RoomConnection starts the handshake.
  static async #open<T, D extends DocumentContainer<any, any>>(
    socketPath: string,
    room: UnixRoomName,
    params: Record<string, string>,
    doc: D,
    attach: (doc: D) => T,
    providers: RoomConnection[],
    awarenessStops: Array<() => void>,
    unixOptions?: OpenUnixRoomOptions,
    awarenessWaitMs?: number,
    onAwareness?: () => void,
  ): Promise<T> {
    step(`client sync ${room}`);
    const provider = await openUnixRoom(socketPath, room, params, doc, unixOptions);
    providers.push(provider);
    step(`client synced ${room}`);
    const instance = attach(doc);
    const hub = (instance as { awareness?: ReactiveAwareness }).awareness;
    if (hub !== undefined) {
      awarenessStops.push(bindRoomAwareness(hub, provider));
      if (room === "kernel") {
        onAwareness?.();
        await awaitAwarenessDump(provider, awarenessWaitMs ?? 2000);
      }
    }
    return instance;
  }

  readonly #providers: RoomConnection[] = [];
  readonly #awarenessStops: Array<() => void> = [];
  readonly #rpc: HarnessRpc;
  #sessionLost: boolean;
  readonly #onSessionClosed: (() => void) | null = null;
  #attentionStop: IReactionDisposer | null = null;
  #revalidationDemandFocusStop: IReactionDisposer | null = null;
  /** Intern table for `ClientAgent` rows. Not observable. */
  readonly #agents = new DefaultedMap((id: string) => new ClientAgent(this, id));
  /** Viewer intern for sneak-peek. Does not publish a kernel seat. */
  #peek: SessionView | null = null;
  /** Approval intern for one-shot / session-scope workers. Does not seat. */
  #ask: SessionView | null = null;
  readonly #viewGen = { peek: 0, ask: 0 };
  #askDeskStop: IReactionDisposer | null = null;

  readonly runtime: PlaneClient<RuntimeContract>;
  readonly control: PlaneClient<ControlContract>;
  readonly flow: PlaneClient<FlowContract>;
  readonly pendingApprovals: LiveShape<string, PendingApprovalRow>;
  readonly projectionOnlyScope: boolean;
  readonly plane: ReadonlyHarnessPlane | null;
  readonly kernelView: KernelProjectionView | null;

  constructor(
    readonly kernelPath: string,
    readonly projectPath: string,
    readonly sessionId: string,
    readonly kernelDoc: KernelDocument,
    readonly projectDoc: ProjectDocument,
    readonly sessionDoc: SessionDocument,
    readonly sessionProvider: RoomConnection | null = null,
    readonly kernelProvider: RoomConnection | null = null,
    readonly projectProvider: RoomConnection | null = null,
    rpc?: HarnessRpc,
    options?: { readonly projectionOnlyScope?: boolean },
  ) {
    super();
    this.#rpc = rpc ?? createUnixRpc(daemonSocketPath(kernelPath));
    this.runtime = this.#rpc.runtime;
    this.control = this.#rpc.control;
    this.flow = this.#rpc.flow;
    this.projectionOnlyScope = options?.projectionOnlyScope === true;
    this.plane =
      this.projectionOnlyScope && this.kernelProvider !== null ? createReadonlyPlane(this.#asShapeTransport()) : null;
    this.kernelView = this.plane !== null ? new KernelProjectionView(this.plane) : null;
    this.#sessionLost = sessionProvider === null;
    if (sessionProvider !== null) {
      this.#onSessionClosed = () => {
        this.#sessionLost = true;
      };
      sessionProvider.on("closed", this.#onSessionClosed);
    }

    const approvalParams: UpdateLaneParamsMap["pending_approvals"] = sessionId.trim() === "" ? {} : { sessionId };
    this.pendingApprovals = new LiveShape<string, PendingApprovalRow>(
      "pending_approvals",
      approvalParams,
      "approvalId",
      undefined,
      {
        subscribe: (frame, onDelta) => {
          const provider = this.sessionProvider ?? this.kernelProvider;
          if (provider === null) return () => undefined;
          return provider.subscribeLane(
            {
              subscriptionId: frame.subscriptionId,
              lane: "pending_approvals",
              params: approvalParams,
              ...(frame.offset === undefined ? {} : { offset: frame.offset }),
            },
            onDelta,
          );
        },
      },
    );

    publishKernelSeat(this.kernelDoc.awareness, sessionId);
  }

  @computed
  get projectView(): ProjectProjectionView | null {
    return this.kernelView?.projectFor(this.projectPath) ?? null;
  }

  get kernelRoot(): KernelRoot {
    return this.kernelDoc.root;
  }

  get projectRoot(): ProjectRoot {
    return this.projectDoc.root;
  }

  get sessionRoot(): SessionRoot {
    return this.sessionDoc.root;
  }

  /** Peeked worker tape. Null when no sneak-peek is interned. */
  get peekDoc(): SessionDocument | null {
    return this.#peek?.doc ?? null;
  }

  /** Asking worker tape for the host cover. Null when none is interned. */
  get askDoc(): SessionDocument | null {
    return this.#ask?.doc ?? null;
  }

  createPlaneClient<TContract extends AnyContractRouter>(contract: TContract): PlaneClient<TContract> {
    return this.#rpc.createPlaneClient(contract);
  }

  assetUrl(sessionId: string, kind: AssetKind, id: string): string {
    return this.#rpc.assetUrl(sessionId, kind, id);
  }

  fetchAsset(sessionId: string, kind: AssetKind, id: string, init?: RequestInit): Promise<Response> {
    return this.#rpc.fetchAsset(sessionId, kind, id, init);
  }

  /** Subscribe to any of the 12 Electric LiveShape lanes over the appropriate WS room. */
  subscribeLane<L extends UpdateLaneName>(
    request: LaneSubscribeRequest<L>,
    onDelta?: (delta: ShapeDeltaFrame) => void,
  ): () => void {
    const provider = this.#providerForLane(request);
    if (provider === null) {
      throw new Error(`client.subscribeLane(${request.lane}): required room connection is not open`);
    }
    return provider.subscribeLane(request, onDelta);
  }

  #asShapeTransport(): ShapeTransport {
    return {
      subscribe: (frame, onDelta) => {
        const provider = this.#providerForLane(frame);
        if (provider === null) return () => undefined;
        return provider.subscribeLane(frame, onDelta);
      },
    };
  }

  #providerForLane(request: {
    readonly lane: UpdateLaneName;
    readonly params?: Readonly<Record<string, unknown>>;
  }): RoomConnection | null {
    const lane: UpdateLaneName = request.lane;
    const params = request.params;
    switch (lane) {
      case "session_nodes":
      case "child_sessions":
      case "pending_approvals":
      case "ui_slots": {
        const targetSessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
        if (targetSessionId !== undefined && targetSessionId !== this.sessionId && this.kernelProvider !== null) {
          return this.kernelProvider;
        }
        return this.sessionProvider ?? this.kernelProvider;
      }
      case "grants":
        if (params?.scope === "session") {
          const targetSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
          if (targetSessionId !== undefined && targetSessionId !== this.sessionId && this.kernelProvider !== null) {
            return this.kernelProvider;
          }
          return this.sessionProvider ?? this.kernelProvider;
        }
        return this.kernelProvider;
      case "scope_nodes":
        return this.kernelProvider ?? this.projectProvider;
      case "kernel_meta":
      case "projects":
      case "connections":
      case "active_sessions":
      case "recent_sessions":
      case "scm_resources":
        return this.kernelProvider;
      default: {
        const exhaustive: never = lane;
        throw new Error(`unsupported lane: ${String(exhaustive)}`);
      }
    }
  }

  patchSettings(patch: SessionSettingsPatch): Promise<RuntimeOutputs["sessions"]["patchSettings"]> {
    return this.runtime.sessions.patchSettings({ sessionId: this.sessionId, ...patch });
  }

  decideApproval(
    input: Omit<RuntimeInputs["approvals"]["decide"], "sessionId"> & { readonly sessionId?: string },
  ): Promise<RuntimeOutputs["approvals"]["decide"]> {
    return this.runtime.approvals.decide({
      ...input,
      sessionId: input.sessionId ?? this.sessionId,
    });
  }

  startTurn(
    prompt: string,
    options?: {
      readonly visuals?: TurnVisualInput[];
      readonly attachments?: TurnAttachmentRefInput[];
      readonly idempotencyKey?: string;
    },
  ): Promise<RuntimeOutputs["turns"]["start"]> {
    return this.runtime.turns.start({
      sessionId: this.sessionId,
      prompt,
      ...(options?.visuals === undefined ? {} : { visuals: options.visuals }),
      ...(options?.attachments === undefined ? {} : { attachments: options.attachments }),
      ...(options?.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
    });
  }

  steerTurn(turnId: string, prompt: string): Promise<RuntimeOutputs["turns"]["steer"]> {
    return this.runtime.turns.steer({ sessionId: this.sessionId, turnId, prompt });
  }

  continueTurn(turnId: string): Promise<RuntimeOutputs["turns"]["continue"]> {
    return this.runtime.turns.continue({ sessionId: this.sessionId, turnId });
  }

  cancelTurn(turnId: string): Promise<RuntimeOutputs["turns"]["cancel"]> {
    return this.runtime.turns.cancel({ sessionId: this.sessionId, turnId });
  }

  rewindTurn(turnId: string): Promise<RuntimeOutputs["turns"]["rewind"]> {
    return this.runtime.turns.rewind({ sessionId: this.sessionId, turnId });
  }

  retryTurn(turnId: string): Promise<RuntimeOutputs["turns"]["retry"]> {
    return this.runtime.turns.retry({ sessionId: this.sessionId, turnId });
  }

  enqueuePrompt(prompt: string): Promise<RuntimeOutputs["queue"]["enqueue"]> {
    return this.runtime.queue.enqueue({ sessionId: this.sessionId, prompt });
  }

  steerQueued(itemId: string, targetTurnId: string): Promise<RuntimeOutputs["queue"]["steer"]> {
    return this.runtime.queue.steer({ sessionId: this.sessionId, itemId, targetTurnId });
  }

  removeQueued(itemId: string): Promise<RuntimeOutputs["queue"]["remove"]> {
    return this.runtime.queue.remove({ sessionId: this.sessionId, itemId });
  }

  /** Local intern. Tests / already-open doc. Does not own destroy. */
  adoptPeek(doc: SessionDocument): void {
    this.#adoptView("peek", doc);
  }

  /** Local intern for the host cover. Tests / already-open doc. */
  adoptAsk(doc: SessionDocument): void {
    this.#adoptView("ask", doc);
  }

  /**
   * Open the worker session room without seating. No-op on a local test
   * Client (`sessionProvider == null`) — those use {@link adoptPeek}.
   */
  watchPeek(sessionId: string): Promise<void> {
    return this.#watchView("peek", sessionId);
  }

  /**
   * Open the asking worker without seating. Local tests use {@link adoptAsk}.
   */
  watchAsk(sessionId: string): Promise<void> {
    return this.#watchView("ask", sessionId);
  }

  releasePeek(): void {
    this.#releaseView("peek");
  }

  releaseAsk(): void {
    this.#releaseView("ask");
  }

  #adoptView(slot: SessionViewSlot, doc: SessionDocument): void {
    this.#releaseView(slot);
    this.#setView(slot, { sessionId: doc.root.sessionId, doc, stop: null });
  }

  #releaseView(slot: SessionViewSlot): void {
    this.#viewGen[slot] += 1;
    const view = slot === "peek" ? this.#peek : this.#ask;
    this.#setView(slot, null);
    view?.stop?.();
  }

  #setView(slot: SessionViewSlot, view: SessionView | null): void {
    if (slot === "peek") this.#peek = view;
    else {
      this.#ask = view;
      this.#bindAskDesk();
    }
  }

  /** Host cover intern: project remainder inputs when this session is the desk. */
  #bindAskDesk(): void {
    this.#askDeskStop?.();
    this.#askDeskStop = null;
    const askDoc = this.#ask?.doc;
    if (askDoc == null || askDoc.readOnly) return;
    const worker = askDoc.root;
    this.#askDeskStop = reaction(
      () => {
        if (!delegatesPermissionMode(worker)) return null;
        const deskId = permissionDeskSessionId(worker, this.kernelView ?? this.kernelRoot);
        if (deskId !== "" && deskId !== this.sessionId) return null;
        return deskPermissionSnap(this.sessionRoot);
      },
      (snap) => {
        if (snap == null) return;
        projectWorkerPermissions(worker, this.sessionRoot);
      },
      { equals: comparer.structural, fireImmediately: true },
    );
  }

  async #watchView(slot: SessionViewSlot, sessionId: string): Promise<void> {
    const id = sessionId.trim();
    const current = slot === "peek" ? this.#peek : this.#ask;
    if (id === "" || current?.sessionId === id) return;
    this.#releaseView(slot);
    if (this.sessionProvider == null) return;
    const gen = this.#viewGen[slot];
    const kernel = await realpath(this.kernelPath);
    const providers: RoomConnection[] = [];
    const awarenessStops: Array<() => void> = [];
    const drop = (): void => {
      for (const stop of awarenessStops.splice(0)) stop();
      for (const provider of providers.splice(0)) destroyRoomConnection(provider);
    };
    try {
      const doc = await Client.#open(
        daemonSocketPath(kernel),
        "session",
        { sessionId: id },
        SessionDocument.create({ sessionId: id }),
        (container) => SessionDocument.connect(container, { readOnly: true }),
        providers,
        awarenessStops,
        { reconnect: false },
      );
      if (gen !== this.#viewGen[slot]) {
        drop();
        doc.destroy();
        return;
      }
      this.#setView(slot, {
        sessionId: id,
        doc,
        stop: () => {
          drop();
          doc.destroy();
        },
      });
    } catch (error) {
      drop();
      throw error;
    }
  }

  @computed.struct
  get botsRoster(): readonly AgentRosterRow[] {
    if (this.kernelView !== null) {
      return [
        ...rosterRows("session", this.sessionRoot.botsRoster),
        ...rosterRows("project", this.projectView?.botsRoster ?? {}),
        ...rosterRows("global", this.kernelView.botsRoster),
      ];
    }
    return [
      ...rosterRows("session", this.sessionRoot.botsRoster),
      ...rosterRows("project", this.projectRoot.botsRoster),
      ...rosterRows("global", this.kernelRoot.botsRoster),
    ];
  }

  @computed
  get agentCalls(): readonly CallJob[] {
    const out: CallJob[] = [];
    const seen = new Set<CallJob>();
    const take = (job: CallJob): void => {
      if (seen.has(job) || job.workerSessionId.trim() === "") return;
      seen.add(job);
      out.push(job);
    };
    for (const turn of this.sessionRoot.liveTurns) {
      for (const job of turnCallJobs(turn)) take(job);
    }
    return out;
  }

  @computed
  get programs(): readonly ProgrammaticJob[] {
    const out: ProgrammaticJob[] = [];
    const seen = new Set<ProgrammaticJob>();
    for (const turn of this.sessionRoot.liveTurns) {
      for (const node of turn.openBackgroundWork) {
        if (!(node instanceof ProgrammaticJob) || seen.has(node)) continue;
        seen.add(node);
        out.push(node);
      }
    }
    return out;
  }

  @computed.struct
  get #workerIds(): readonly string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (id: string): void => {
      if (id === "" || seen.has(id)) return;
      seen.add(id);
      ids.push(id);
    };
    for (const row of this.botsRoster) add(row.sessionId);
    for (const call of this.agentCalls) {
      if (!call.completed) add(call.workerSessionId.trim());
    }
    return ids;
  }

  @computed
  get agents(): readonly ClientAgent[] {
    return this.#workerIds.map((id) => this.#agents.get(id));
  }

  @computed
  get sessionAgents(): readonly ClientAgent[] {
    return this.agents.filter((agent) => agent.scope === "session");
  }

  @computed
  get projectAgents(): readonly ClientAgent[] {
    return this.agents.filter((agent) => agent.scope === "project");
  }

  @computed
  get globalAgents(): readonly ClientAgent[] {
    return this.agents.filter((agent) => agent.scope === "global");
  }

  @computed
  get oneShotAgents(): readonly ClientAgent[] {
    return this.agents.filter((agent) => agent.oneShot);
  }

  /**
   * Ambient looking: specs currently in a list. Tracked as a MobX computed —
   * occupancy retracts when the getter stops returning them. Kernel-plane:
   * interned connections outlive a session wrap.
   */
  setComputedAttention(fn: () => RevalidationDemandSource): void {
    this.#attentionStop?.();
    this.#attentionStop = reaction(
      () => collectRevalidationDemandRefs(fn()),
      (refs) => publishRevalidationDemand(this.kernelDoc.awareness, refs),
      { equals: comparer.structural, fireImmediately: true },
    );
  }

  /**
   * Focused looking: the one-of-a-kind spec in the UI. Tracked as a MobX
   * computed — occupancy retracts when the getter returns null. Kernel-plane:
   * interned connections outlive a session wrap.
   */
  setComputedAttentionFocus(fn: () => RevalidationDemandSubject | null | undefined): void {
    this.#revalidationDemandFocusStop?.();
    this.#revalidationDemandFocusStop = reaction(
      () => {
        const spec = fn();
        return spec == null ? null : revalidationDemandRefFromSpec(spec);
      },
      (ref) => publishRevalidationDemandFocus(this.kernelDoc.awareness, ref),
      { equals: comparer.structural, fireImmediately: true },
    );
  }

  get lost(): boolean {
    return this.closed || this.#sessionLost;
  }

  protected override async disposeAsync(): Promise<void> {
    this.#sessionLost = true;
    if (this.sessionProvider !== null && this.#onSessionClosed !== null) {
      this.sessionProvider.off("closed", this.#onSessionClosed);
    }
    this.pendingApprovals.dispose();
    this.plane?.dispose();
    this.releasePeek();
    this.releaseAsk();
    this.#askDeskStop?.();
    this.#askDeskStop = null;
    this.#attentionStop?.();
    this.#attentionStop = null;
    this.#revalidationDemandFocusStop?.();
    this.#revalidationDemandFocusStop = null;
    publishKernelSeat(this.kernelDoc.awareness, null);
    publishRevalidationDemand(this.kernelDoc.awareness, []);
    publishRevalidationDemandFocus(this.kernelDoc.awareness, null);
    for (const stop of this.#awarenessStops.splice(0)) stop();
    for (const provider of this.#providers.splice(0)) {
      destroyRoomConnection(provider);
    }
    this.#agents.clear();
    this.kernelDoc.destroy();
    this.projectDoc.destroy();
    this.sessionDoc.destroy();
  }
}

const turnCallJobsCache = new WeakMap<SessionTurn, IComputedValue<readonly CallJob[]>>();

function turnCallJobs(turn: SessionTurn): readonly CallJob[] {
  let box = turnCallJobsCache.get(turn);
  if (box === undefined) {
    box = computed(
      () => {
        const out: CallJob[] = [];
        const seen = new Set<CallJob>();
        const take = (job: CallJob): void => {
          if (seen.has(job) || job.workerSessionId.trim() === "") return;
          seen.add(job);
          out.push(job);
        };
        for (const chunk of turn.doneWork) {
          if (chunk instanceof CallJob) take(chunk);
        }
        for (const chunk of turn.queue) {
          if (chunk instanceof CallJob) take(chunk);
        }
        for (const node of turn.subtreeWork) {
          if (node instanceof CallJob) take(node);
        }
        return out;
      },
      { equals: comparer.shallow },
    );
    turnCallJobsCache.set(turn, box);
  }
  return box.get();
}

function rosterRows(scope: AgentRosterScope, record: Readonly<Record<string, string>>): AgentRosterRow[] {
  const out: AgentRosterRow[] = [];
  for (const [name, sessionId] of Object.entries(record)) {
    const id = sessionId.trim();
    if (name.trim() === "" || id === "") continue;
    out.push({ scope, name, sessionId: id });
  }
  return out;
}

/** Join snapshot can arrive before bind; QUERY fetches occupancy for `--continue`. */
async function awaitAwarenessDump(connection: RoomConnection, ms = 2000): Promise<void> {
  if (!connection.wsconnected) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      connection.off("presence", onPresence);
      connection.off("closed", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const onPresence = (frame: PlaneWireFrame): void => {
      if (frame.kind === "presence/state" || frame.kind === "presence/update") finish();
    };
    connection.on("presence", onPresence);
    connection.on("closed", finish);
    connection.sendText(encodePresenceQuery());
  });
}
