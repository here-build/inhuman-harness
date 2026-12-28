import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";

import { DefaultedMap } from "@here.build/collections";
import {
  createGitVerifyAnchorHook,
  createInMemoryPluginStorageBacking,
  InMemoryHarnessPluginStorage,
  memoryDataDir,
  workspaceId as computeMemoryWorkspaceId,
  type HarnessPluginStoragePort,
} from "@inhuman.tools/env-capability-harness-plugin-storage";
import { disposeKernelConnections, dropConnection } from "@inhuman.tools/harness-model/expectations/executor";
import { asSystemPrompt, asUserPrompt, disposableGuard } from "@inhuman.tools/harness-commons";
import { KERNEL_SCOPE_ID, projectScopeId } from "@inhuman.tools/harness-contract";
import {
  rowPairId,
  splitRowPairId,
  type ConnectionRow,
  type KernelAgentCallView,
  type KernelBotView,
  type KernelCommandView,
  type KernelConnectionView,
  type KernelDriverView,
  type KernelPluginToolView,
  type KernelPluginView,
  type KernelProjection,
  type KernelStateRow,
  type ProjectKind,
  type ProjectRow,
  type ProjectRowInsert,
  type ScmResourceKind,
  type ScmResourceRow,
  type SessionRow,
  type ShapeSubscribeFrame,
  type StoredGrantRowInsert,
} from "@inhuman.tools/harness-contract/schema";
import { fail, step } from "@inhuman.tools/harness-commons/diagnostics";
import {
  DEFAULT_COMPACT_STRATEGY,
  DEFAULT_COMPACT_TRIGGERS,
  DEFAULT_COMPACT_KEEP_TURNS,
  bindSessionProjections,
  capClassMode,
  clampPermissionMode,
  fencedSubtree,
  grantLabel,
  InstalledPlugin,
  KernelDocument,
  HOST_QUEUE_VERBS,
  layerConfig,
  layerErrors,
  parseAllowedPermissionModes,
  parseAuthorizationConfig,
  parseGrantRows,
  parseUserAttachment,
  PluginProjectionRegistry,
  ProjectDocument,
  projectBotSpecs,
  projectPluginSpec,
  ProjectRoot,
  rowKind,
  SessionDocument,
  SessionTurn,
  sessionIsOccupied,
  SHA256_HEX,
  withClassMode,
  type AuthorizationConfig,
  type GrantRow,
  type GrantScope,
  type SessionRoot,
} from "@inhuman.tools/harness-model";
import { applyKv, type KvProposal, type PermissionMode } from "@inhuman.tools/harness-model/shared";
import {
  runWithAttachmentReader,
  runWithBlobReader,
  runWithVisualReader,
  type ConnectionDecisionRequest,
  type ConnectionEmbedRequest,
  type DecisionQuestion,
  type DecisionResult,
  type EmbedPurpose,
  type EmbedResult,
} from "@inhuman.tools/turn/provider-sdk";
import { liveModelsOf } from "@inhuman.tools/harness-scheme";
import { daemonSocketPath } from "@inhuman.tools/harness-commons/paths";
import type { DocumentContainer, ModelNodeDelta, SerializedModelRow } from "@inhuman.tools/model";
import {
  joinTightenOnlyTier,
  type ActionFn,
  type InhumanPlugin,
  type NormalizedPluginDefinition,
  type PolicyEnrichFinding,
  type PolicyEnrichInput,
  type PolicyEnrichResult,
  type PolicyTier,
} from "@inhuman.tools/plugin-sdk";
import { parseSkillMarkdown, qualifySkills, type DiscoveredSkill } from "@inhuman.tools/project-instructions/skills";
import type { ControlContract } from "@inhuman.tools/rpc/control";
import type { InferContractRouterInputs, InferContractRouterOutputs } from "@inhuman.tools/rpc";
import {
  FlowCancelledError,
  isFlowCancelled,
  type FlowPromptFn,
  type RpcRequestContext,
} from "@inhuman.tools/rpc/server";
import type { RuntimeContract } from "@inhuman.tools/rpc/runtime";
import {
  CommitDiffShapeSource,
  commitSessionNodesInBatch,
  insertSessionBlobInBatch,
  loadScopeNodesFromKv,
  loadSessionNodesFromKv,
  loadSessionRuntimeMetaFromKv,
  MemoryKvStore,
  normalizeHarnessRow,
  type HarnessKvStore,
  type LoadedNodeRows,
  type ShapeSource,
  upsertSessionEffectInBatch,
} from "@inhuman.tools/scope-plane";
import {
  bootstrapHarnessPostgres,
  PostgresBlobBucket,
  PostgresHarnessPluginStorage,
  PostgresKvStore,
  type PgDriverPort,
  type PgPoolLike,
} from "@inhuman.tools/scope-plane/postgres";
import { openPgliteDriver } from "@inhuman.tools/scope-plane/pglite";
import {
  sessionColumns,
  sessionSummary,
  observeSessionSummary,
  type SessionSummary,
} from "@inhuman.tools/turn/runtime";
import {
  collectPendingApprovals,
  type SessionCheckpoint,
  type SessionReceipt,
} from "@inhuman.tools/turn/session-runtime";
import { bindWorkerSessionLoader, runWithBlobWriter } from "@inhuman.tools/turn/tool-runtime";
import fs from "fs-extra";
import { autorun, comparer, observable, reaction, runInAction } from "mobx";
import type { WebSocketServer } from "ws";

import { allocateConnectionId, openDriverRegistry, type DriverRegistry } from "#harness/connections/index.js";
import {
  BehaviorKernel,
  DbStateStore,
  KernelStateStore,
  PackPluginCatalogHost,
  PluginArtifactCache,
  readBundledPluginInventory,
  readPluginText,
  Refusal,
  resolvePluginSkills,
  runWithPluginArtifactCache,
  toJS,
  type PackPluginRow,
} from "#harness/extensions/index.js";
import { pluginManifestSchema } from "#harness/extensions/schemas/index.js";
import { scopes, type DescribeToolCallHook } from "#harness/policy-processor/scope.js";
import {
  adoptMcp,
  MCP_STDIO_DRIVER,
  logoutMcpHttp,
  parseMcpToolRules,
  searchOfficialRegistry,
} from "#harness/providers/mcp/index.js";
import { currentEgressPolicy, publicHttpUrl, runWithEgressPolicy, type EgressPolicy } from "#harness/providers/ssrf.js";
import { runWithUpstreamHeaders, type UpstreamHeaderPolicy } from "#harness/providers/upstream-headers.js";
import { DisposableBag, KeyedHandles, type Disposer } from "#harness/runtime/hba/index.js";
import {
  graphEligibleSessionIds,
  isConversationSession,
  isPrivatePluginConnection,
  ProductionRuntime,
} from "#harness/runtime/index.js";
import type { CatalogEntry } from "#harness/tool-catalog/index.js";

import { callDecisionsEndpoint, callEmbeddingsEndpoint } from "../../../auxiliary-models/index.js";
import { AsyncCachedBlobBucket } from "../../blobs/async-cached-bucket.js";
import { blobKeyOf, type BlobBucketSync } from "../../blobs/bucket.js";
import { FsBlobBucket } from "../../blobs/fs-bucket.js";
import { MemoryBlobBucket } from "../../blobs/memory-bucket.js";
import { BlobStore } from "../../blobs/store.js";
import { providersForContour } from "../../composition.js";
import { defaultCompactSource, resolveCompactStrategyPath } from "../../defaults/index.js";
import {
  WEB_EXTRACT_PIN_KV,
  WEB_SEARCH_KEYLESS_FALLBACK_KV,
  WEB_SEARCH_PIN_KV,
} from "../../drivers/web-search/types.js";
import { isAbortError, rpcBadRequest, rpcConflict, rpcInvariant } from "../../rpc/errors.js";
import type { HarnessUsageEvent } from "../../usage-webhook.js";
import { createKernelHttpRpc, type ExtraRpcPlanesFactory, type KernelHttpRpc } from "../../rpc/handler.js";
import { parseConfigJson, parseKvBag, connectionSliceSchema, type ConfigJson } from "../../schemas/well-known.js";
import {
  FsSecretsVault,
  MemorySecretsVault,
  PrivateOverlaySecretsVault,
  type SecretsVaultPort,
} from "../../secrets.js";
import {
  HOST_PLUGINS,
  SERVER_DISALLOWED_PLUGINS,
  SYSTEM_PLUGIN_NAMES,
  projectHostPluginSpecs,
} from "../../system-plugins/index.js";
import {
  compilePluginInstall,
  SYSTEM_BOT_PLUGIN_NAMES,
  type InstalledPluginRecord,
} from "../../toolkit/plugin-registry.js";
import { catalogEntryFromTool } from "../../toolkit/tool-entry.js";
import { KernelToolCatalog } from "../../toolkit/tool-table.js";
import { acceptPlane, type AcceptOptions } from "../../transport/accept.js";
import { PlaneHost } from "../../transport/plane-host.js";
import { attachPlane, PresenceRoom } from "../../transport/plane.js";
import { InMemoryScopeShapeBridge } from "../../transport/scope-shape-bridge.js";
import { adjustJson } from "../../util/adjust-json.js";
import {
  botChangeNotice,
  BotsWatcher,
  defaultBotsHome,
  overlayBotDir,
  overlayBotSources,
  projectBotsDir,
  queueBotNotice,
  type BotMarkdownSource,
} from "../bots/index.js";
import { formatBotMarkdown } from "../bots/parse-bot-markdown.js";
import { DbProjectResources, LocalProjectResources, type ProjectResourcesPort } from "../project/project-resources.js";
import { hydrateProjectRootFromRow, projectRowFromRoot } from "../project/project-state.js";
import { ProjectDaemon } from "../project/ProjectDaemon.js";
import {
  DEFAULT_INLINE_TEXT_MAX_BYTES,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  extractAttachmentSha256,
  type AttachmentEnricher,
  type SessionAttachmentHostPort,
} from "../session/attachment-host.js";
import { type ImageProcessorPort } from "../session/image-processor.js";
import { pluginAbiCatalog } from "../session/plugin-abi.js";
import { botRevisions, pluginBotRecipes, reportProblem, type PluginProblems } from "../session/plugin-bots.js";
import { readProjectAuthorization } from "../session/project-authorization.js";
import type { SessionDaemon } from "../session/SessionDaemon.js";
import { defaultSharpImageProcessor } from "../session/sharp-image-processor.js";
import {
  BlobBackedVisualStore,
  extractVisualSha256,
  FsVisualStore,
  type VisualStorePort,
} from "../session/visual-store.js";
import { internLookedAt, probeCompletionCatalog, warmCompletionCatalog } from "./completion-catalog.js";
import { duplicateConnectionOf, loginConnection, requireConnection, settingsBag, toListRow } from "./connection-rpc.js";
import { KernelReflector } from "./fs-reflection/KernelReflector.js";
import { projectKernelConfigToRoot, reflectKernel } from "./fs-reflection/reflectKernel.js";
import {
  healKernelDependencies,
  KERNEL_SEED_PACKAGES,
  linkSeedPackage,
  readRemovedSeeds,
  resolveSeedPackageRoot,
} from "./kernel-package.js";
import {
  hydrateKernelRootFromState,
  kernelStateDigest,
  parseAgentSpecMeta,
  projectRowContentEqual,
  type SessionAgentMeta,
} from "./kernel-state.js";
import { RemoteAccess, remoteLoggedIn, type RemoteStatus } from "./remote-access.js";
import { RemoteConnector } from "./remote-connector.js";
import { WEB_STATIC_DIR_ENV } from "./remote-http.js";
import { applyConfigSet, applyPluginSet } from "./settings-config.js";
import {
  formatBotAuthoringMarkdown,
  formatSkillMarkdown,
  listSkillFiles,
  readBotAuthoring,
  readBotAuthoringFromSource,
  removeBotFile,
  removeSkillFile,
  type SkillFile,
  skillsHome,
  validateBotName,
  validateSkillName,
  writeBotFile,
  writeSkillFile,
} from "./settings-files.js";

type RuntimeInputs = InferContractRouterInputs<RuntimeContract>;
type RuntimeOutputs = InferContractRouterOutputs<RuntimeContract>;
type ControlInputs = InferContractRouterInputs<ControlContract>;
type ControlOutputs = InferContractRouterOutputs<ControlContract>;

const KERNEL_PACKAGE = {
  name: "harness-kernel",
  private: true,
  dependencies: {} as Record<string, string>,
};

/** Shutdown waits this long for parks and pending writes before tearing down anyway. */
const SHUTDOWN_DEADLINE_MS = 5_000;

/** Bounded concurrency for parallel project and resident session hydration on kernel startup. */
const BOOT_HYDRATION_CONCURRENCY = 6;

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  shouldStop: () => boolean,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!shouldStop()) {
        const index = nextIndex++;
        if (index >= items.length) return;
        await worker(items[index]!);
      }
    }),
  );
}

/** Drivers forbidden on `"server"` contour: host subprocess (`mcp-stdio`), local ML runtime (`local-ml`), and client-only loopback OAuth (`chatgpt`, `grok`) (#01, #05). */
const SERVER_BLOCKED_DRIVERS = new Set<string>([MCP_STDIO_DRIVER, "local-ml", "chatgpt", "grok"]);

function serverSkillLocation(scope: "home" | "project", scopeId: string, name: string): string {
  return scope === "home"
    ? `server://skill/home/${encodeURIComponent(name)}`
    : `server://skill/project/${encodeURIComponent(scopeId)}/${encodeURIComponent(name)}`;
}

async function createOnly(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
  }
}

function assertServerConnectionUrls(
  contour: KernelContour,
  settings: Readonly<Record<string, unknown>> | undefined,
  allowlist: readonly string[] | undefined,
): void {
  if (contour !== "server" || settings === undefined) return;
  for (const key of ["baseUrl", "url", "apiUrl"] as const) {
    const value = settings[key];
    if (typeof value !== "string" || value.trim() === "") continue;
    try {
      publicHttpUrl(value.trim(), { allowlist });
    } catch (error) {
      throw rpcBadRequest(error instanceof Error ? error.message : String(error));
    }
  }
}

function serializeManagedAuthLayer(label: string, config: AuthorizationConfig | undefined): string {
  if (config === undefined) return "";
  const raw = JSON.stringify(config);
  const parsed = parseAuthorizationConfig(raw);
  if (!parsed.ok) {
    throw new Error(`KernelDaemon: invalid managedAuthorization.${label}: ${parsed.errors.join("; ")}`);
  }
  return raw;
}

function toStoredGrantRow(kernelId: string, row: GrantRow): StoredGrantRowInsert {
  return {
    id: row.id,
    kernelId,
    kind: rowKind(row),
    scope: row.scope,
    scopeKey: row.scopeKey,
    sessionId: row.scope === "session" ? row.scopeKey : null,
    subjectJson: JSON.stringify(row.subject),
    label: row.label,
    source: row.source,
    createdAtMs: row.createdAtMs,
    expiresAtMs: row.expiresAtMs,
  };
}

export type KernelContour = "local" | "server";

export type ManagedAuthorizationOptions = {
  readonly set?: AuthorizationConfig;
  readonly require?: AuthorizationConfig;
  readonly allowedPermissionModes?: readonly PermissionMode[];
  readonly allowedGrantScopes?: readonly GrantScope[];
};

export type KernelClientPolicy = {
  readonly allowedKvKeys?: readonly string[];
};

export type KernelProviderPolicy = {
  /** Connection abilities `role: "client"` may create/patch/delete (e.g. `["completion"]`). Default: `[]` (operator-only). */
  readonly allowedClientAbilities?: readonly string[];
  /** Optional driver allowlist for `role: "client"` connection creation (e.g. `["openai-compat", "openrouter"]`). */
  readonly allowedClientDrivers?: readonly string[];
  /** Connection IDs managed by operator / external config that `role: "client"` cannot modify or delete. */
  readonly managedConnectionIds?: readonly string[];
};

export type KernelSystemPromptConfig = {
  readonly systemPrompt?: string | null;
  readonly mode?: "replace" | "append";
  readonly byProvider?: Readonly<Record<string, string>>;
};

export type KernelDaemonOptions = {
  readonly contour?: KernelContour;
  readonly tenantId?: string;
  readonly kernelId?: string;
  readonly root?: string;
  readonly db?: HarnessKvStore;
  readonly ownsDb?: boolean;
  /** Optional PostgreSQL driver/pool override for `harness/plugin-storage` on `"server"` contour. */
  readonly memoryPgExecutor?: PgDriverPort | PgPoolLike;
  readonly memoryPgSchema?: string;
  readonly memoryPgVector?: boolean;
  readonly laneHub?: ShapeSource;
  readonly ownsLaneHub?: boolean;
  readonly registry?: DriverRegistry;
  readonly secrets?: SecretsVaultPort;
  readonly ownsSecrets?: boolean;
  readonly blobBucket?: BlobBucketSync;
  readonly ownsBlobs?: boolean;
  readonly visuals?: VisualStorePort;
  readonly ownsVisuals?: boolean;
  readonly imageProcessor?: ImageProcessorPort;
  readonly attachmentHost?: SessionAttachmentHostPort;
  readonly enrichAttachment?: AttachmentEnricher;
  readonly maxAttachmentBytes?: number;
  readonly inlineTextAttachmentMaxBytes?: number;
  readonly bundledPlugins?: ReadonlyArray<{ readonly npmName: string; readonly rootPath: string }>;
  readonly runtimePlugins?: Readonly<Record<string, InhumanPlugin>>;
  readonly pluginCache?: PluginArtifactCache;
  readonly nativeMcpToolConnection?: string;
  readonly nativeMcpToolConnections?: readonly string[];
  readonly managedAuthorization?: ManagedAuthorizationOptions;
  readonly clientPolicy?: KernelClientPolicy;
  readonly providerPolicy?: KernelProviderPolicy;
  /** Default product system prompt layered after `HARNESS_CONSTITUTION` (distinct from constitution). */
  readonly defaultSystemPrompt?: string;
  /** Optional provider- or connection-specific system prompt addenda keyed by driver name or connectionId. */
  readonly systemPromptByProvider?: Readonly<Record<string, string>>;
  readonly describeToolCall?: DescribeToolCallHook;
  /** Optional callback receiving normalized token usage events after each model completion. */
  readonly onUsage?: (event: HarnessUsageEvent) => void;
  /** In-memory bearer token used by RemoteConnector to prove remote role to local HTTPServer (#03). */
  readonly remoteDaemonToken?: () => string;
  /** Operator-configured internal hostnames, wildcards, or CIDRs permitted on `"server"` contour (#06). */
  readonly egressAllowlist?: readonly string[];
  /** Optional host-composed extra RPC planes (e.g. `@inhuman.tools/rpc/local` on CLI local daemons). */
  readonly extraRpcPlanes?: ExtraRpcPlanesFactory;
  /** Process shutdown hook invoked by host-mounted `local.daemon.shutdown`. */
  readonly onShutdown?: () => void;
  /** Maximum milliseconds to wait for graceful parks/flushes during `disposeAsync` before forcing teardown. Default: 5000. */
  readonly shutdownDeadlineMs?: number;
};

export class KernelDaemon extends PlaneHost {
  readonly contour: KernelContour;
  readonly tenantId: string;
  readonly kernelId: string;
  readonly root: string;
  readonly db: HarnessKvStore;
  readonly laneHub: ShapeSource;
  readonly secrets: SecretsVaultPort;
  readonly blobs: BlobStore;
  readonly visuals: VisualStorePort;
  readonly imageProcessor: ImageProcessorPort;
  readonly attachmentHost: SessionAttachmentHostPort | undefined;
  readonly enrichAttachment: AttachmentEnricher | undefined;
  readonly maxAttachmentBytes: number;
  readonly inlineTextAttachmentMaxBytes: number;
  readonly runtimePlugins: Readonly<Record<string, InhumanPlugin>>;
  readonly pluginCache: PluginArtifactCache;
  readonly managedAuthSetJson: string;
  readonly managedAuthRequireJson: string;
  readonly allowedPermissionModesJson: string;
  readonly allowedPermissionModes: readonly PermissionMode[] | undefined;
  readonly allowedGrantScopes: readonly GrantScope[] | undefined;
  readonly clientPolicy: KernelClientPolicy | undefined;
  readonly describeToolCall: DescribeToolCallHook | undefined;
  #providerPolicy: KernelProviderPolicy | undefined;
  readonly #managedConnectionIds = new Set<string>();
  readonly #defaultSystemPrompt: string;
  readonly #defaultSystemPromptByProvider: Readonly<Record<string, string>>;
  #userSystemPrompt: string | null = null;
  #userSystemPromptMode: "replace" | "append" = "replace";
  #userSystemPromptByProvider: Readonly<Record<string, string>> = {};
  readonly #egressPolicy: EgressPolicy | undefined;
  readonly #onUsage: ((event: HarnessUsageEvent) => void) | undefined;
  #upstreamHeaders: UpstreamHeaderPolicy | undefined;
  readonly #extraRpcPlanes: ExtraRpcPlanesFactory | undefined;
  readonly #onShutdown: (() => void) | undefined;
  readonly #shutdownDeadlineMs: number;
  readonly #ownsDb: boolean;
  readonly #localDbToBootstrap: PostgresKvStore | undefined;
  readonly #ownsLaneHub: boolean;
  readonly #scopePlaneHub: InMemoryScopeShapeBridge;
  readonly #ownsSecrets: boolean;
  readonly #ownsBlobs: boolean;
  readonly #ownsVisuals: boolean;
  readonly #bundledPlugins?: ReadonlyArray<{ readonly npmName: string; readonly rootPath: string }>;
  readonly projectResources: ProjectResourcesPort;
  readonly #pendingProjectKinds = new Map<string, ProjectKind>();
  readonly #pendingProjectIds = new Map<string, string>();
  doc!: KernelDocument;
  #room!: PresenceRoom;
  #rpc: KernelHttpRpc | null = null;
  readonly #flushStops = new KeyedHandles<string, Disposer>(() => () => {});
  /** In-flight document writers; shutdown waits for them before releasing. */
  readonly #drains = new Set<Promise<void>>();
  readonly #sessionRooms = new Map<string, PresenceRoom>();
  readonly #projectDocs = new Map<string, ProjectDocument>();
  readonly #glanceWatch = new KeyedHandles<string, Disposer>(() => () => {});
  readonly #occupancyWatch = new KeyedHandles<string, Disposer>(() => () => {});
  readonly #liveWatchBag = new DisposableBag();
  readonly #pluginWatchBag = new DisposableBag();
  readonly #attaching = new Set<string>();
  readonly #reservations = observable.set<string>();
  readonly #sessionSocketSeats = observable.map<string, number>();
  readonly #eligibilityEpoch = observable.box(0);
  #eligibilityWatched = false;
  #globalHost: ProjectDaemon | undefined;
  readonly #projects = new DefaultedMap((path: string) => new ProjectDaemon(this, path));
  #homeWatcher: BotsWatcher | null = null;
  #homeSnapshot = new Map<string, string>();
  readonly catalog = new KernelToolCatalog();
  readonly projections = new PluginProjectionRegistry();
  readonly runtime: ProductionRuntime<SessionDocument>;
  /** Plugin behavior: the state directory and note log every agent's pin attaches to. */
  readonly behavior: BehaviorKernel;
  /** Remote-access login and tokens; durable in the kernel's secret vault. */
  readonly #remote: RemoteAccess;
  /**
   * Dials the relay while logged in. The static directory is the CLI's to
   * name (the daemon does not depend on the web app); file roots are the
   * projects this kernel knows.
   */
  readonly #connector: RemoteConnector | null = null;
  readonly ready: Promise<void>;
  readonly #daemons = new Map<string, SessionDaemon>();
  readonly #acquiring = new Map<string, Promise<SessionDocument | undefined>>();
  #activated = false;
  #reflector: KernelReflector | null = null;
  #packPluginHost: PackPluginCatalogHost | null = null;
  #botRevisionEpoch = 0;
  #pluginBotErrors = "";
  /** Bot-load, ABI-load, and pack-load text stay apart. `plugin.problem` is the merge. */
  readonly #pluginBotProblem = new Map<string, string>();
  readonly #pluginAbiProblem = new Map<string, string>();
  readonly #pluginPackProblem = new Map<string, string>();
  readonly #lastAbiEntriesByPlugin = new Map<string, readonly CatalogEntry[]>();
  #syncCleaned = false;
  readonly #dbStateStore: DbStateStore | null = null;
  readonly #projectsCache = new Map<string, ProjectRow>();
  readonly #scmCache = new Map<string, ScmResourceRow>();
  #kernelStateCache: KernelStateRow | undefined;
  #lastKernelStateDigest = "";
  #lastProjectCatalogDigest = "";
  readonly #sessionsCache = new Map<string, SessionRow>();
  readonly #sessionApprovalsDigest = new Map<string, string>();
  readonly #sessionGrantsDigest = new Map<string, string>();
  readonly #storedSessionIds = new Set<string>();
  readonly #sessionNodeRowLengths = new Map<string, Map<string, number>>();
  readonly #bootProjectScopeIds = new Set<string>();
  readonly #syncedPersistentGrantIds = new Set<string>();
  readonly #approvalCreatedAt = new Map<string, Map<string, number>>();
  readonly #recordedBlobs = new Set<string>();
  #connectionsSyncDigest = "";
  readonly #writeChains = new Map<string, Promise<void>>();
  readonly #loginAttempts = new Map<string, object>();
  readonly #oauthHolders = new Map<string, () => void>();
  readonly #memoryPgExecutor: PgDriverPort | PgPoolLike | undefined;
  readonly #memoryPgSchema: string | undefined;
  readonly #localPluginStorageDrivers = new Map<string, Promise<PgDriverPort>>();
  readonly #inMemoryPluginStorageBacking = createInMemoryPluginStorageBacking();

  httpRpc(): KernelHttpRpc {
    this.#rpc ??= createKernelHttpRpc(this, {
      ...(this.#extraRpcPlanes === undefined ? {} : { extraRpcPlanes: this.#extraRpcPlanes }),
      ...(this.#onShutdown === undefined ? {} : { requestShutdown: this.#onShutdown }),
    });
    return this.#rpc;
  }

  setUpstreamHeaders(policy: UpstreamHeaderPolicy | undefined): void {
    this.#upstreamHeaders = policy;
  }

  emitUsage(
    round: {
      readonly connectionId?: string;
      readonly model?: string;
      readonly purpose?: string;
      readonly inputTokens?: number | null;
      readonly outputTokens?: number | null;
      readonly totalTokens?: number | null;
      readonly cachedInputTokens?: number | null;
      readonly reasoningTokens?: number | null;
    },
    sessionId: string,
  ): void {
    if (this.#onUsage === undefined) return;
    const inputTokens = typeof round.inputTokens === "number" && Number.isFinite(round.inputTokens) ? round.inputTokens : 0;
    const outputTokens = typeof round.outputTokens === "number" && Number.isFinite(round.outputTokens) ? round.outputTokens : 0;
    const totalTokens =
      typeof round.totalTokens === "number" && Number.isFinite(round.totalTokens)
        ? round.totalTokens
        : inputTokens + outputTokens;
    if (inputTokens <= 0 && outputTokens <= 0 && totalTokens <= 0) return;
    try {
      this.#onUsage({
        tenantId: this.tenantId,
        kernelId: this.kernelId,
        sessionId,
        connectionId: round.connectionId ?? "",
        model: round.model ?? "",
        purpose: round.purpose ?? "turn",
        inputTokens,
        outputTokens,
        totalTokens,
        ...(typeof round.cachedInputTokens === "number" ? { cachedInputTokens: round.cachedInputTokens } : {}),
        ...(typeof round.reasoningTokens === "number" ? { reasoningTokens: round.reasoningTokens } : {}),
        timestampMs: Date.now(),
      });
    } catch {
      // Usage reporting must never break session execution.
    }
  }

  handleRpcRequest(request: Request, context: RpcRequestContext): Promise<Response | undefined> {
    const effectiveContext: RpcRequestContext =
      context.principal.role === "client" && this.allowsClientConnections()
        ? {
            ...context,
            clientCapabilities: new Set([...(context.clientCapabilities ?? []), "connections"]),
          }
        : context;
    return runWithEgressPolicy(this.#effectiveEgressPolicy(), () =>
      runWithUpstreamHeaders(this.#upstreamHeaders, () => this.httpRpc().handleRpc(request, effectiveContext)),
    );
  }

  get providerPolicy(): KernelProviderPolicy | undefined {
    return this.#providerPolicy;
  }

  setProviderPolicy(policy: KernelProviderPolicy | undefined): void {
    this.#providerPolicy = policy;
  }

  allowsClientConnections(): boolean {
    return (this.#providerPolicy?.allowedClientAbilities?.length ?? 0) > 0;
  }

  isManagedConnection(connectionId: string): boolean {
    if (this.#managedConnectionIds.has(connectionId)) return true;
    if (this.#providerPolicy?.managedConnectionIds?.includes(connectionId) === true) return true;
    const row = this.#config().connections[connectionId];
    return row?.settings?.__managed === true;
  }

  assertClientConnectionAllowed(
    method: string,
    options: {
      readonly role?: "client" | "operator";
      readonly driver?: string;
      readonly connectionId?: string;
      readonly isMcpSource?: boolean;
    },
  ): void {
    if (options.role !== "client") return;
    const policy = this.#providerPolicy;
    const allowedAbilities = policy?.allowedClientAbilities ?? [];
    rpcInvariant(allowedAbilities.length > 0, `${method}: client connection management is disabled`, "FORBIDDEN");
    const allowedSet = new Set(allowedAbilities);

    if (options.connectionId !== undefined) {
      rpcInvariant(
        !this.isManagedConnection(options.connectionId),
        `${method}: cannot modify managed connection "${options.connectionId}"`,
        "FORBIDDEN",
      );
    }

    if (options.isMcpSource === true) {
      rpcInvariant(allowedSet.has("mcp"), `${method}: MCP connections are not allowed for client role`, "FORBIDDEN");
      return;
    }

    const driverName =
      options.driver ??
      (options.connectionId !== undefined
        ? (this.connections[options.connectionId]?.driver.name ?? this.#config().connections[options.connectionId]?.driver)
        : undefined);

    if (driverName === undefined || driverName.trim() === "") return;

    if (policy?.allowedClientDrivers !== undefined && !policy.allowedClientDrivers.includes(driverName)) {
      rpcInvariant(false, `${method}: driver "${driverName}" is not allowed for client role`, "FORBIDDEN");
    }

    const spec = this.doc.root.drivers[driverName];
    const abilities = spec?.abilityClaim ?? [];
    rpcInvariant(
      abilities.length > 0 && abilities.every((ability) => allowedSet.has(ability)),
      `${method}: driver "${driverName}" abilities [${abilities.join(", ")}] are not allowed for client role`,
      "FORBIDDEN",
    );
  }

  setSystemPromptConfig(config: KernelSystemPromptConfig): void {
    if (config.systemPrompt !== undefined) {
      this.#userSystemPrompt = config.systemPrompt === null ? null : config.systemPrompt.trim();
    }
    if (config.mode !== undefined) {
      this.#userSystemPromptMode = config.mode;
    }
    if (config.byProvider !== undefined) {
      this.#userSystemPromptByProvider = { ...config.byProvider };
    }
  }

  /**
   * Resolves the layered product system prompt (distinct from `HARNESS_CONSTITUTION`):
   * global default -> per-user override (`replace` or `append`) -> provider/connection addendum.
   */
  resolveSystemPrompt(ctx?: { readonly connectionId?: string; readonly model?: string }): string {
    const baseDefault = this.#defaultSystemPrompt.trim();
    const userPrompt = this.#userSystemPrompt?.trim() ?? "";
    let resolved: string;
    if (userPrompt !== "") {
      resolved =
        this.#userSystemPromptMode === "append" && baseDefault !== ""
          ? `${baseDefault}\n\n${userPrompt}`
          : userPrompt;
    } else {
      resolved = baseDefault;
    }

    const connId = ctx?.connectionId?.trim() ?? "";
    if (connId !== "") {
      const driverName = this.connections[connId]?.driver.name ?? this.#config().connections[connId]?.driver ?? "";
      const mergedByProvider: Record<string, string> = {
        ...this.#defaultSystemPromptByProvider,
        ...this.#userSystemPromptByProvider,
      };
      const providerAddendum = (mergedByProvider[connId] ?? (driverName !== "" ? mergedByProvider[driverName] : undefined))?.trim() ?? "";
      if (providerAddendum !== "") {
        resolved = resolved !== "" ? `${resolved}\n\n${providerAddendum}` : providerAddendum;
      }
    }
    return resolved;
  }

  async upsertManagedConnection(input: {
    readonly id: string;
    readonly driver: string;
    readonly name?: string;
    readonly settings?: Readonly<Record<string, unknown>>;
    readonly secrets?: Readonly<Record<string, string>>;
    readonly enabled?: boolean;
  }): Promise<void> {
    await this.ready;
    const id = input.id.trim();
    rpcInvariant(id !== "", "upsertManagedConnection: id is required");
    assertServerConnectionUrls(this.contour, input.settings, this.#effectiveEgressPolicy()?.allowlist);
    this.#managedConnectionIds.add(id);
    const nextSettings: Record<string, unknown> = {
      ...(input.settings ?? {}),
      __managed: true,
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
    };
    this.adjustConfig((config) => {
      config.connections[id] = connectionSliceSchema.parse({
        driver: input.driver,
        name: (input.name ?? id).trim() || id,
        settings: nextSettings,
      });
    });
    if (input.secrets !== undefined && Object.keys(input.secrets).length > 0) {
      this.secrets.writeConnectionSecrets(id, { ...input.secrets });
    }
    warmCompletionCatalog(this, this, id);
    await this.#syncConnectionsToDbAsync();
  }

  handleAssetRequest(request: Request): Promise<Response> {
    return this.httpRpc().handleAsset(request);
  }

  async resolveSession(sessionId: string): Promise<SessionDaemon | undefined> {
    await this.ready;
    if (!this.hasStoredSession(sessionId)) {
      const row = await this.db.get("sessions", sessionId);
      if (row !== undefined && row.kernelId !== this.kernelId) return undefined;
      if (row === undefined) {
        const nodeRows = await this.db.scan("session_nodes", { where: { sessionId }, limit: 1 });
        if (nodeRows[0] === undefined || nodeRows[0].kernelId !== this.kernelId) return undefined;
      }
    }
    const doc = this.sessionDoc(sessionId) ?? (await this.acquireSession(sessionId));
    if (doc == null) return undefined;
    if (doc.root.agent.spec.recipeScope === "global") {
      return await this.globalSession(sessionId);
    }
    const project = this.project(doc.root.path);
    await project.ready;
    return await project.session(sessionId);
  }

  async createSession(
    input: RuntimeInputs["sessions"]["create"],
    options?: { readonly isClient?: boolean },
  ): Promise<RuntimeOutputs["sessions"]["create"]> {
    await this.ready;
    const requestedId = input.sessionId?.trim();
    const sessionId = requestedId !== undefined && requestedId !== "" ? requestedId : randomUUID();
    if (this.hasStoredSession(sessionId) || this.sessionDoc(sessionId) !== undefined) {
      throw rpcConflict(`session "${sessionId}" already exists`);
    }
    const existingRow = await this.db.get("sessions", sessionId);
    if (existingRow !== undefined) {
      throw rpcConflict(`session "${sessionId}" already exists`);
    }
    const existingNodes = await this.db.scan("session_nodes", { where: { sessionId }, limit: 1 });
    if (existingNodes.length > 0) {
      throw rpcConflict(`session "${sessionId}" already exists`);
    }

    let project: ProjectDaemon;
    if (input.scope.kind === "global") {
      rpcInvariant(this.#globalHost !== undefined, "global host missing");
      project = this.#globalHost;
    } else {
      const projectKey = this.resolveProjectKey(input.scope.projectId);
      rpcInvariant(projectKey !== undefined, `unknown project ${input.scope.projectId}`, "NOT_FOUND");
      const cached = this.getCachedProject(projectKey);
      rpcInvariant(
        cached === undefined || cached.kernelId === this.kernelId,
        `unknown project ${input.scope.projectId}`,
        "NOT_FOUND",
      );
      project = this.project(projectKey);
      await project.ready;
    }

    const session = await project.session(sessionId);
    if (input.bot !== undefined) {
      const recipe = (input.scope.kind === "global" ? this.catalog : project.effectiveCatalog)
        .allRecipes()
        .find((entry) => entry.spec.name === input.bot);
      rpcInvariant(recipe !== undefined, `unknown bot ${input.bot}`, "NOT_FOUND");
      const scopeValue =
        recipe.spec.recipeScope === "global" || recipe.spec.recipeScope === "project"
          ? recipe.spec.recipeScope
          : "session";
      runInAction(() => {
        session.root.agent.spec.adoptNamedRecipe({
          name: recipe.spec.name,
          recipeScope: scopeValue,
          keepAlive: recipe.spec.keepAlive,
          description: recipe.spec.description,
          instructions: asSystemPrompt(
            recipe.spec.instructions || recipe.spec.description || session.root.agent.spec.instructions,
          ),
          reasoningEffort: recipe.spec.reasoningEffort,
          behaviorPinJson: recipe.spec.behavior == null ? null : JSON.stringify(recipe.spec.behavior),
        });
      });
    }
    if (input.title !== undefined) {
      await session.rename(input.title);
    }
    if (input.settings !== undefined) {
      await session.patchSettings(input.settings, { isClient: options?.isClient });
    }
    await this.flushSession(session.doc, { force: true });
    return { sessionId };
  }

  async patchConfig(input: ControlInputs["kernel"]["patchConfig"]): Promise<ControlOutputs["kernel"]["patchConfig"]> {
    await this.ready;
    if (this.contour === "server") {
      rpcInvariant(
        input.statusline === undefined && input.statuslineRefresh === undefined,
        "kernel.patchConfig: statusline is not allowed on server contour",
      );
      if (input.compact !== undefined && input.compact.trim() !== "") {
        try {
          resolveCompactStrategyPath(input.compact, this.root, { allowExternalPaths: false });
        } catch (error) {
          throw rpcBadRequest(`kernel.patchConfig: compact: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (input.autoModeClassifier !== undefined && input.autoModeClassifier.trim() !== "") {
        try {
          resolveCompactStrategyPath(input.autoModeClassifier, this.root, { allowExternalPaths: false });
        } catch (error) {
          throw rpcBadRequest(
            `kernel.patchConfig: autoModeClassifier: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    if (input.defaultPermissionMode !== undefined) {
      rpcInvariant(
        this.isPermissionModeAllowed(input.defaultPermissionMode),
        `kernel.patchConfig: permission mode "${input.defaultPermissionMode}" is not allowed`,
      );
    }
    if (input.authorization != null) {
      const parsed = parseAuthorizationConfig(input.authorization);
      if (!parsed.ok) throw rpcBadRequest(`kernel.patchConfig: authorization: ${parsed.errors.join("; ")}`);
    }
    this.adjustConfig((config) => applyConfigSet(config, input));

    const kvProposals: KvProposal[] = [];
    const pushKv = (key: string, value: string | null | undefined): void => {
      if (value === undefined) return;
      kvProposals.push(value === null ? { form: "kv-clear", key } : { form: "kv-set", key, value });
    };
    pushKv("model", input.defaultModel);
    pushKv("connection", input.defaultConnectionId);
    pushKv("reasoningEffort", input.defaultReasoningEffort);
    pushKv("context", input.defaultContext);
    pushKv("judgeConnection", input.judgeConnectionId ?? input.decisionConnectionId);
    pushKv("judgeModel", input.judgeModel ?? input.decisionModel);
    pushKv("decisionConnection", input.decisionConnectionId);
    pushKv("decisionModel", input.decisionModel);
    pushKv("embeddingMode", input.embeddingMode);
    pushKv("embeddingConnection", input.embeddingConnectionId);
    pushKv("embeddingModel", input.embeddingModel);
    pushKv("summaryConnection", input.summaryConnectionId);
    pushKv("summaryModel", input.summaryModel);
    pushKv("models.summarizer", input.summaryModel);
    if (input.auxiliaryOnboardingDone !== undefined) {
      pushKv(
        "auxiliaryOnboardingDone",
        input.auxiliaryOnboardingDone === null ? null : input.auxiliaryOnboardingDone ? "true" : "false",
      );
    }
    pushKv(WEB_SEARCH_PIN_KV, input.webSearchConnectionId);
    pushKv(WEB_EXTRACT_PIN_KV, input.webExtractConnectionId);
    if (input.webKeylessFallback !== undefined) {
      pushKv(
        WEB_SEARCH_KEYLESS_FALLBACK_KV,
        input.webKeylessFallback === null ? null : input.webKeylessFallback ? "true" : "false",
      );
    }
    if (kvProposals.length > 0) {
      this.writeKvs(kvProposals);
    }
    await this.flushKernel();
    return { ok: true };
  }

  #resolveAuxiliaryHttpFallback(connectionId: string): { readonly baseUrl: string; readonly apiKey?: string } | null {
    const spec = this.doc.root.connections[connectionId];
    if (spec === undefined) return null;
    const rawBaseUrl =
      typeof spec.configuration.baseUrl === "string" && spec.configuration.baseUrl.trim() !== ""
        ? spec.configuration.baseUrl.trim()
        : spec.driver.name === "openrouter"
          ? "https://openrouter.ai/api/v1"
          : "";
    if (rawBaseUrl === "") return null;
    const secrets = this.secrets.readConnectionSecrets(connectionId);
    const apiKey =
      typeof secrets?.apiKey === "string" && secrets.apiKey.trim() !== "" ? secrets.apiKey.trim() : undefined;
    return { baseUrl: rawBaseUrl, ...(apiKey === undefined ? {} : { apiKey }) };
  }

  /**
   * Executes vector embedding against the configured `embeddingConnection` / `embeddingModel`.
   * Returns `null` when `embeddingMode === "off"` or no embedding model is configured.
   */
  async embedTexts(input: {
    readonly inputs: readonly string[];
    readonly purpose?: EmbedPurpose;
    readonly dimensions?: number;
    readonly connectionId?: string;
    readonly model?: string;
    readonly signal?: AbortSignal;
  }): Promise<EmbedResult | null> {
    await this.ready;
    if (input.inputs.length === 0) return { vectors: [], dimensions: input.dimensions ?? 0, model: "" };
    const mode = (this.doc.root.kvs.embeddingMode ?? "").trim();
    if (mode === "off") return null;
    const connectionId = (input.connectionId ?? this.doc.root.kvs.embeddingConnection ?? "").trim();
    const model = (input.model ?? this.doc.root.kvs.embeddingModel ?? "").trim();
    if (connectionId === "" || model === "") return null;

    return runWithEgressPolicy(this.#effectiveEgressPolicy(), async () => {
      const instance = (await this.runtime.internDiscovery(this.doc.root, this, connectionId, {
        secrets: {
          read: (id) => this.secrets.readConnectionSecrets(id),
          write: (id, bag) => this.secrets.writeConnectionSecrets(id, { ...bag }),
        },
        awareness: this.doc.awareness,
      })) as unknown as {
        embed?: (req: ConnectionEmbedRequest) => Promise<EmbedResult>;
      };
      if (typeof instance.embed === "function") {
        return await instance.embed({
          model,
          inputs: input.inputs,
          purpose: input.purpose,
          dimensions: input.dimensions,
          signal: input.signal,
        });
      }
      const fallback = this.#resolveAuxiliaryHttpFallback(connectionId);
      if (fallback === null) {
        throw rpcBadRequest(
          `embedTexts: connection "${connectionId}" does not support embedding requests. Configure a local-ml or auxiliary-api connection.`,
        );
      }
      return await callEmbeddingsEndpoint({
        baseUrl: fallback.baseUrl,
        apiKey: fallback.apiKey,
        model,
        inputs: input.inputs,
        purpose: input.purpose,
        dimensions: input.dimensions,
        signal: input.signal,
      });
    });
  }

  /**
   * Executes calibrated structured decision scoring (`choice` / `noul` / `score` / `ranking`)
   * against the configured `decisionConnection` / `decisionModel` (no implicit fallback).
   */
  async decideQuestions(input: {
    readonly state: string;
    readonly images?: readonly string[];
    readonly questions: Readonly<Record<string, DecisionQuestion>>;
    readonly connectionId?: string;
    readonly model?: string;
    readonly signal?: AbortSignal;
  }): Promise<DecisionResult> {
    await this.ready;
    const connectionId = (
      input.connectionId ??
      this.doc.root.kvs.decisionConnection ??
      this.doc.root.kvs.judgeConnection ??
      ""
    ).trim();
    const model = (input.model ?? this.doc.root.kvs.decisionModel ?? this.doc.root.kvs.judgeModel ?? "").trim();
    if (connectionId === "" || model === "") {
      throw rpcBadRequest(
        "DECISION_MODEL_UNCONFIGURED: Explicit Decision model is required for auto-policy and structured scripts. Configure decisionConnectionId + decisionModel in Onboarding / Settings or via kernel.patchConfig.",
      );
    }

    return runWithEgressPolicy(this.#effectiveEgressPolicy(), async () => {
      const instance = (await this.runtime.internDiscovery(this.doc.root, this, connectionId, {
        secrets: {
          read: (id) => this.secrets.readConnectionSecrets(id),
          write: (id, bag) => this.secrets.writeConnectionSecrets(id, { ...bag }),
        },
        awareness: this.doc.awareness,
      })) as unknown as {
        decide?: (req: ConnectionDecisionRequest) => Promise<DecisionResult>;
      };
      if (typeof instance.decide === "function") {
        return await instance.decide({
          model,
          state: input.state,
          images: input.images,
          questions: input.questions,
          signal: input.signal,
        });
      }
      const fallback = this.#resolveAuxiliaryHttpFallback(connectionId);
      if (fallback === null) {
        throw rpcBadRequest(
          `decideQuestions: connection "${connectionId}" does not support decision scoring. Choose a local-ml, auxiliary-api, or OpenAI-compatible connection.`,
        );
      }
      const out = await callDecisionsEndpoint({
        baseUrl: fallback.baseUrl,
        apiKey: fallback.apiKey,
        model,
        state: input.state,
        images: input.images,
        questions: input.questions,
        signal: input.signal,
      });
      return {
        answers: out.answers,
        model: out.model,
      };
    });
  }

  /**
   * Resolves the contour-appropriate `HarnessPluginStoragePort` for a workspace + session:
   * - `PostgresHarnessPluginStorage` over explicit `memoryPgExecutor` when configured (zero runtime DDL),
   * - `PostgresHarnessPluginStorage` over embedded PGlite (`memoryDataDir`) on `"local"` contour,
   * - `PostgresHarnessPluginStorage` over `this.db.driver` when `this.db` is `PostgresKvStore` (zero runtime DDL),
   * - `InMemoryHarnessPluginStorage` otherwise (e.g. `"server"` tests over `MemoryKvStore`).
   */
  async pluginStorageFor(input: {
    readonly workspaceKey: string;
    readonly sessionId?: string;
    readonly pluginId?: string;
  }): Promise<HarnessPluginStoragePort> {
    const normalizedKey = input.workspaceKey.trim() || "default";
    const isLocalDirectory = this.contour === "local" && existsSync(normalizedKey);
    const wsId = isLocalDirectory
      ? computeMemoryWorkspaceId(normalizedKey)
      : createHash("sha256").update(normalizedKey).digest("hex").slice(0, 16);
    const verifyAnchor = isLocalDirectory ? createGitVerifyAnchorHook(normalizedKey) : undefined;

    if (this.#memoryPgExecutor !== undefined) {
      return new PostgresHarnessPluginStorage(this.#memoryPgExecutor, {
        tenantId: this.tenantId,
        kernelId: this.kernelId,
        workspaceId: wsId,
        sessionId: input.sessionId,
        pluginId: input.pluginId,
        ...(this.#memoryPgSchema === undefined ? {} : { schema: this.#memoryPgSchema }),
        ...(verifyAnchor === undefined ? {} : { verifyAnchor }),
      });
    }

    if (isLocalDirectory) {
      let localDriverPromise = this.#localPluginStorageDrivers.get(wsId);
      if (localDriverPromise === undefined) {
        localDriverPromise = (async () => {
          const driver = openPgliteDriver(memoryDataDir(normalizedKey));
          await bootstrapHarnessPostgres({ driver });
          return driver;
        })();
        this.#localPluginStorageDrivers.set(wsId, localDriverPromise);
      }
      const localDriver = await localDriverPromise;
      return new PostgresHarnessPluginStorage(localDriver, {
        tenantId: this.tenantId,
        kernelId: this.kernelId,
        workspaceId: wsId,
        sessionId: input.sessionId,
        pluginId: input.pluginId,
        ...(verifyAnchor === undefined ? {} : { verifyAnchor }),
      });
    }

    if (this.db instanceof PostgresKvStore) {
      return new PostgresHarnessPluginStorage(this.db.driver, {
        tenantId: this.tenantId,
        kernelId: this.kernelId,
        workspaceId: wsId,
        sessionId: input.sessionId,
        pluginId: input.pluginId,
        schema: this.#memoryPgSchema ?? this.db.schema,
        ...(verifyAnchor === undefined ? {} : { verifyAnchor }),
      });
    }

    return new InMemoryHarnessPluginStorage({
      backing: this.#inMemoryPluginStorageBacking,
      tenantId: this.tenantId,
      kernelId: this.kernelId,
      workspaceId: wsId,
      sessionId: input.sessionId,
      pluginId: input.pluginId,
      ...(verifyAnchor === undefined ? {} : { verifyAnchor }),
    });
  }

  async createProject(input: ControlInputs["projects"]["create"]): Promise<ControlOutputs["projects"]["create"]> {
    await this.ready;
    const rawWorkspace = (input.workspacePath ?? input.projectId ?? "").trim();
    rpcInvariant(rawWorkspace !== "", "projects.create: workspacePath or projectId is required");
    const requestedId = input.projectId?.trim();
    const existingById =
      requestedId !== undefined && requestedId !== "" ? this.getCachedProject(requestedId) : undefined;
    if (existingById !== undefined) {
      rpcInvariant(
        existingById.kernelId === this.kernelId,
        `projects.create: project ${requestedId} belongs to another kernel`,
        "FORBIDDEN",
      );
    }
    const existingRow =
      existingById ??
      this.listCachedProjects().find((row) => row.workspacePath === rawWorkspace || row.projectId === rawWorkspace);
    if (this.contour === "server") {
      rpcInvariant(input.kind !== "local", 'projects.create: kind "local" is not allowed on server contour');
    }
    const kind: ProjectKind = this.contour === "server" ? "virtual" : (input.kind ?? existingRow?.kind ?? "local");
    const resolvedWorkspace = this.#resolveConfiguredWorkspace(rawWorkspace, kind);
    const { validatedConfigs } = this.#validateProjectPluginInput(input.enabledPlugins, input.pluginConfigs);

    this.#pendingProjectKinds.set(resolvedWorkspace, kind);
    if (requestedId !== undefined && requestedId !== "") {
      this.#pendingProjectIds.set(resolvedWorkspace, requestedId);
    }
    let project: ProjectDaemon;
    try {
      project = this.project(resolvedWorkspace);
      await project.ready;
    } finally {
      this.#pendingProjectKinds.delete(resolvedWorkspace);
      if (requestedId !== undefined && requestedId !== "") {
        this.#pendingProjectIds.delete(resolvedWorkspace);
      }
    }

    const projectId = requestedId || existingRow?.projectId || project.projectId || projectScopeId(project.path);
    const title = input.title ?? project.title ?? "";
    const pluginsConfigured = input.enabledPlugins !== undefined ? true : project.root.pluginsConfigured;
    const enabledPlugins =
      input.enabledPlugins !== undefined ? [...input.enabledPlugins] : [...project.root.enabledPlugins];
    const nextPluginConfigs = validatedConfigs ?? this.#readExistingPluginConfigs(project);
    this.#assertEnabledProjectPluginConfigs(pluginsConfigured, enabledPlugins, nextPluginConfigs);

    await project.applyConfiguration({
      projectId,
      kind,
      title,
      pluginsConfigured,
      enabledPlugins,
      pluginConfigs: nextPluginConfigs,
    });
    return { projectId };
  }

  async patchProject(input: ControlInputs["projects"]["patch"]): Promise<ControlOutputs["projects"]["patch"]> {
    await this.ready;
    const project = await this.#requireProjectDaemon(input.projectId);
    const nextWorkspace =
      input.workspacePath !== undefined
        ? this.#resolveConfiguredWorkspace(input.workspacePath, project.kind)
        : undefined;
    const { validatedConfigs } = this.#validateProjectPluginInput(input.enabledPlugins, input.pluginConfigs);
    const pluginsConfigured = input.enabledPlugins !== undefined ? true : project.root.pluginsConfigured;
    const enabledPlugins =
      input.enabledPlugins !== undefined ? [...input.enabledPlugins] : [...project.root.enabledPlugins];
    const nextPluginConfigs = validatedConfigs ?? this.#readExistingPluginConfigs(project);
    this.#assertEnabledProjectPluginConfigs(pluginsConfigured, enabledPlugins, nextPluginConfigs);

    if (input.defaultPermissionMode !== undefined && input.defaultPermissionMode !== null) {
      rpcInvariant(
        this.isPermissionModeAllowed(input.defaultPermissionMode),
        `projects.patch: permission mode "${input.defaultPermissionMode}" is not allowed`,
      );
    }

    await project.applyConfiguration({
      projectId: project.projectId || projectScopeId(project.path),
      kind: project.kind,
      title: input.title ?? project.title,
      pluginsConfigured,
      enabledPlugins,
      pluginConfigs: nextPluginConfigs,
    });

    if (input.defaultPermissionMode !== undefined) {
      const nextPermissionMode = input.defaultPermissionMode;
      runInAction(() => {
        project.root.defaultPermissionMode =
          nextPermissionMode === null ? "" : this.clampPermissionMode(nextPermissionMode);
      });
    }
    const kvProposals: KvProposal[] = [];
    const pushKv = (key: string, value: string | null | undefined): void => {
      if (value === undefined) return;
      kvProposals.push(value === null ? { form: "kv-clear", key } : { form: "kv-set", key, value });
    };
    pushKv("model", input.defaultModel);
    pushKv("connection", input.defaultConnectionId);
    pushKv("reasoningEffort", input.defaultReasoningEffort);
    pushKv("context", input.defaultContext);
    if (kvProposals.length > 0) {
      project.writeKvs(kvProposals);
    }
    if (nextWorkspace !== undefined && nextWorkspace !== project.path && project.kind !== "local") {
      runInAction(() => {
        project.root.path = nextWorkspace;
      });
    }
    await this.flushProjectDoc(project.path, { force: true });
    return { ok: true };
  }

  async deleteProject(projectRef: string): Promise<ControlOutputs["projects"]["delete"]> {
    await this.ready;
    const resolvedKey = this.resolveProjectKey(projectRef);
    const cachedRow =
      this.getCachedProject(projectRef) ?? (resolvedKey !== undefined ? this.getCachedProject(resolvedKey) : undefined);
    const workspaceKey = resolvedKey ?? cachedRow?.workspacePath ?? undefined;
    if (workspaceKey === undefined && cachedRow === undefined) {
      return { deleted: false };
    }
    if (this.#globalHost !== undefined && workspaceKey === this.#globalHost.path) {
      throw rpcBadRequest("projects.delete: cannot delete global host");
    }

    const projectId = cachedRow?.projectId ?? (workspaceKey !== undefined ? projectScopeId(workspaceKey) : projectRef);
    if (workspaceKey !== undefined) {
      const liveProject = this.#projects.has(workspaceKey) ? this.#projects.get(workspaceKey) : undefined;
      if (liveProject !== undefined) {
        this.#projects.delete(workspaceKey);
        await liveProject[Symbol.asyncDispose]();
      }
      const doc = this.#projectDocs.get(workspaceKey);
      if (doc !== undefined) {
        this.#flushStops.delete(`scope:${projectScopeId(workspaceKey)}`);
        this.#projectDocs.delete(workspaceKey);
        doc.awareness.destroy();
        doc.destroy();
      }
      runInAction(() => {
        delete this.doc.root.projects[workspaceKey];
      });
    }
    for (const row of this.#projectsCache.values()) {
      if (row.projectId === projectId || (workspaceKey !== undefined && row.workspacePath === workspaceKey)) {
        this.#projectsCache.delete(row.projectId);
      }
    }
    const scopeIds = new Set<string>([projectScopeId(projectId)]);
    if (workspaceKey !== undefined) scopeIds.add(projectScopeId(workspaceKey));
    const scopeNodes = (
      await Promise.all(
        [...scopeIds].map((scopeId) => this.db.scan("scope_nodes", { where: { kernelId: this.kernelId, scopeId } })),
      )
    ).flat();
    await this.#enqueueWrite(`meta:project-delete:${projectId}`, "project delete", async () => {
      await this.db.batch((tx) => {
        tx.delete("projects", projectId);
        if (cachedRow !== undefined && cachedRow.projectId !== projectId) {
          tx.delete("projects", cachedRow.projectId);
        }
        for (const node of scopeNodes) {
          tx.delete("scope_nodes", node.id);
        }
      });
    });
    await this.flushKernel();
    return { deleted: true };
  }

  async setProjectClassMode(
    projectRef: string,
    classId: ControlInputs["projects"]["setClassMode"]["classId"],
    mode: ControlInputs["projects"]["setClassMode"]["mode"],
  ): Promise<ControlOutputs["projects"]["setClassMode"]> {
    await this.ready;
    const project = await this.#requireProjectDaemon(projectRef);
    step(`projects.setClassMode ${project.projectId} ${classId} ${mode ?? "clear"}`);
    const effectiveMode = mode === null ? null : capClassMode(classId, mode);
    const next = withClassMode(layerConfig(project.root.authorizationJson), classId, effectiveMode);
    const json = Object.keys(next).length === 0 ? "" : JSON.stringify(next);
    project.writeAuthorizationOverlay(json);
    await this.flushProjectDoc(project.path, { force: true });
    return { effectiveMode };
  }

  async createConnection(
    input: ControlInputs["connections"]["create"],
    prompt: FlowPromptFn,
    signal: AbortSignal,
    callerRole: "client" | "operator" = "operator",
  ): Promise<{ readonly connectionId: string }> {
    await this.ready;
    assertServerConnectionUrls(this.contour, input.settings, this.#effectiveEgressPolicy()?.allowlist);

    let driver: string;
    let adoptedName: string | undefined;
    let adoptedSettings: Record<string, unknown>;
    let adoptedSecrets: Record<string, string>;

    if (input.source.kind === "driver") {
      driver = input.source.driver;
      step(`connections.create driver=${driver}`);
      rpcInvariant(
        !(this.contour === "server" && SERVER_BLOCKED_DRIVERS.has(driver)),
        `connections.create: ${driver} driver is not allowed on server contour`,
        "FORBIDDEN",
      );
      this.assertClientConnectionAllowed("connections.create", { role: callerRole, driver });
      const spec = this.doc.root.drivers[driver];
      rpcInvariant(spec !== undefined && spec.importPath.trim() !== "", `connections.create: unknown driver ${driver}`);
      try {
        const bags = await this.runtime.adopt(
          driver,
          this.doc.root.drivers,
          {
            name: input.name,
            settings: input.settings,
            signal,
            secrets: input.secrets,
            allowLoopback: this.contour === "local",
            oauthHolders: this.#oauthHolders,
          },
          prompt,
        );
        adoptedName = bags.name;
        adoptedSettings = bags.settings ?? {};
        adoptedSecrets = bags.secrets ?? {};
      } catch (error) {
        if (isFlowCancelled(error) || signal.aborted) {
          throw error instanceof FlowCancelledError ? error : new FlowCancelledError();
        }
        if (error instanceof Error && "code" in error) throw error;
        fail(`${driver} adopt`, error);
        throw rpcBadRequest(error instanceof Error ? error.message : `${driver} adopt failed`);
      }
    } else {
      step("connections.create mcp");
      this.assertClientConnectionAllowed("connections.create", { role: callerRole, isMcpSource: true });
      try {
        const bags = await adoptMcp(
          {
            name: input.name,
            settings: input.settings,
            input: input.source.input,
            signal,
            allowStdio: this.contour === "local",
            allowLoopback: this.contour === "local",
            oauthHolders: this.#oauthHolders,
          },
          prompt,
        );
        driver = bags.driver;
        adoptedName = bags.name;
        adoptedSettings = bags.settings ?? {};
        adoptedSecrets = bags.secrets ?? {};
      } catch (error) {
        if (isFlowCancelled(error) || signal.aborted) {
          throw error instanceof FlowCancelledError ? error : new FlowCancelledError();
        }
        if (error instanceof Error && "code" in error) throw error;
        fail("mcp-server adopt", error);
        throw rpcBadRequest(error instanceof Error ? error.message : "mcp-server adopt failed");
      }
      rpcInvariant(
        !(this.contour === "server" && driver === MCP_STDIO_DRIVER),
        `connections.create: ${MCP_STDIO_DRIVER} driver is not allowed on server contour`,
        "FORBIDDEN",
      );
      rpcInvariant(this.doc.root.drivers[driver] !== undefined, `connections.create: unknown driver ${driver}`);
    }

    if (signal.aborted) {
      throw new FlowCancelledError();
    }
    assertServerConnectionUrls(this.contour, adoptedSettings, this.#effectiveEgressPolicy()?.allowlist);
    const mergedSecrets = { ...adoptedSecrets, ...(input.secrets ?? {}) };
    this.rejectDuplicateConnection("connections.create", driver, adoptedSettings, mergedSecrets);

    let connectionId = "";
    this.adjustConfig((config) => {
      const slice = connectionSliceSchema.parse({
        driver,
        name: (adoptedName ?? input.name ?? driver).trim() || driver,
        settings: adoptedSettings,
      });
      connectionId = allocateConnectionId(new Set(Object.keys(config.connections)), slice.name);
      config.connections[connectionId] = slice;
    });
    if (Object.keys(mergedSecrets).length > 0) {
      this.secrets.writeConnectionSecrets(connectionId, mergedSecrets);
    }
    if (input.source.kind === "driver") {
      warmCompletionCatalog(this, this, connectionId);
    }
    await this.#syncConnectionsToDbAsync();
    return { connectionId };
  }

  async patchConnection(
    input: ControlInputs["connections"]["patch"],
    callerRole: "client" | "operator" = "operator",
  ): Promise<ControlOutputs["connections"]["patch"]> {
    await this.ready;
    rpcInvariant(
      !isPrivatePluginConnection(input.connectionId),
      "connections.patch: cannot modify private plugin connection",
      "FORBIDDEN",
    );
    this.assertClientConnectionAllowed("connections.patch", { role: callerRole, connectionId: input.connectionId });
    this.adjustConfig((config) => {
      const row = config.connections[input.connectionId];
      rpcInvariant(row !== undefined, `connections.patch: unknown connection ${input.connectionId}`, "NOT_FOUND");
      rpcInvariant(
        !(this.contour === "server" && row.driver === MCP_STDIO_DRIVER),
        `connections.patch: ${MCP_STDIO_DRIVER} driver is not allowed on server contour`,
        "FORBIDDEN",
      );
      if (input.name !== undefined) {
        row.name = input.name;
      }
      let nextSettings = { ...row.settings };
      if (input.settings !== undefined) {
        nextSettings = { ...nextSettings, ...input.settings };
      }
      if (input.enabled !== undefined) {
        nextSettings.enabled = input.enabled;
      }
      if (input.excludedTools !== undefined) {
        const existingRules = parseMcpToolRules(nextSettings.tools) ?? [];
        const positive = existingRules.filter((rule) => !rule.trim().startsWith("!"));
        const excludes = input.excludedTools.map((tool) => `!${tool}`);
        const combined = [...positive, ...excludes];
        if (combined.length === 0) {
          delete nextSettings.tools;
        } else {
          nextSettings.tools = combined;
        }
      }
      if (input.settings !== undefined || input.enabled !== undefined || input.excludedTools !== undefined) {
        assertServerConnectionUrls(this.contour, nextSettings, this.#effectiveEgressPolicy()?.allowlist);
        const schema = this.runtime.registry.get(row.driver)?.connection.configurationSchema;
        if (schema !== undefined) {
          const parsed = schema.safeParse(nextSettings);
          rpcInvariant(
            parsed.success,
            `connections.patch: invalid settings for ${row.driver}: ${
              parsed.success ? "" : parsed.error.issues.map((issue) => issue.message).join("; ")
            }`,
          );
        }
        row.settings = nextSettings;
      }
    });
    await this.#syncConnectionsToDbAsync();
    return { ok: true };
  }

  async deleteConnection(
    connectionId: string,
    callerRole: "client" | "operator" = "operator",
  ): Promise<ControlOutputs["connections"]["delete"]> {
    await this.ready;
    rpcInvariant(
      !isPrivatePluginConnection(connectionId),
      "connections.delete: cannot delete private plugin connection",
      "FORBIDDEN",
    );
    this.assertClientConnectionAllowed("connections.delete", { role: callerRole, connectionId });
    if (this.connections[connectionId] === undefined && !(connectionId in this.#config().connections)) {
      return { deleted: false };
    }
    this.adjustConfig((config) => {
      if (connectionId in config.connections) {
        delete config.connections[connectionId];
      }
    });
    this.secrets.deleteConnectionSecrets(connectionId);
    step(`memo-clear: connection=${connectionId}`);
    await dropConnection(this.doc.root, connectionId);
    await this.#syncConnectionsToDbAsync();
    return { deleted: true };
  }

  async startConnectionAuth(
    connectionId: string,
    prompt: FlowPromptFn,
    signal: AbortSignal,
    callerRole: "client" | "operator" = "operator",
  ): Promise<{ readonly authenticated: true }> {
    await this.ready;
    rpcInvariant(
      !isPrivatePluginConnection(connectionId),
      "connections.startAuth: cannot authenticate private plugin connection",
      "FORBIDDEN",
    );
    this.assertClientConnectionAllowed("connections.startAuth", { role: callerRole, connectionId });
    step(`connections.startAuth ${connectionId}`);
    let attempt: object | undefined;
    try {
      const spec = requireConnection(this.connections, connectionId, "connections.startAuth");
      attempt = {};
      this.#loginAttempts.set(connectionId, attempt);
      const driver = spec.driver.name;
      rpcInvariant(
        !(this.contour === "server" && SERVER_BLOCKED_DRIVERS.has(driver)),
        `connections.startAuth: ${driver} driver is not allowed on server contour`,
        "FORBIDDEN",
      );
      const settings = settingsBag(spec);
      const beforeSettings = structuredClone(settings);
      const assertCurrent = (config = this.#config()): void => {
        if (signal.aborted) throw new FlowCancelledError("Sign-in cancelled");
        rpcInvariant(
          this.#loginAttempts.get(connectionId) === attempt,
          "A newer sign-in attempt replaced this one. Try again.",
          "CONFLICT",
        );
        const row = config.connections[connectionId];
        rpcInvariant(
          row?.driver === driver &&
            this.connections[connectionId] === spec &&
            isDeepStrictEqual(row.settings, beforeSettings),
          "Connection changed during sign-in. Try again.",
          "CONFLICT",
        );
      };
      if (spec.driver.abilityClaim.includes("completion")) {
        const bags = await this.runtime.adopt(
          driver,
          this.doc.root.drivers,
          {
            name: spec.name,
            settings,
            signal,
            reauthenticate: true,
            allowLoopback: this.contour === "local",
            oauthHolders: this.#oauthHolders,
          },
          prompt,
        );
        if (signal.aborted) throw new FlowCancelledError();
        this.adjustConfig((config) => {
          assertCurrent(config);
          const row = config.connections[connectionId]!;
          row.settings = { ...row.settings, ...bags.settings };
        });
        this.secrets.writeConnectionSecrets(connectionId, { ...bags.secrets });
        await dropConnection(this.doc.root, connectionId);
        await probeCompletionCatalog(this, this, connectionId);
        await this.#syncConnectionsToDbAsync();
        return { authenticated: true };
      }
      rpcInvariant(
        this.contour === "local",
        "connections.startAuth: OAuth browser callback is only available in local contour",
        "FORBIDDEN",
      );
      await loginConnection(connectionId, this.connections, {
        signal,
        allowLoopback: this.contour === "local",
        oauthHolders: this.#oauthHolders,
        ui: prompt,
        writeSecrets: (id, secrets) => {
          assertCurrent();
          this.secrets.writeConnectionSecrets(id, { ...secrets });
        },
        readSecrets: (id) => this.secrets.readConnectionSecrets(id),
      });
      assertCurrent();
      step(`memo-clear: connection=${connectionId}`);
      await dropConnection(this.doc.root, connectionId);
      await this.#syncConnectionsToDbAsync();
      return { authenticated: true };
    } catch (error) {
      if (isFlowCancelled(error) || isAbortError(error) || signal.aborted) {
        throw error instanceof FlowCancelledError ? error : new FlowCancelledError();
      }
      if (error instanceof Error && "code" in error) throw error;
      fail("connections.startAuth", error);
      throw rpcBadRequest(error instanceof Error ? error.message : "connections.startAuth failed");
    } finally {
      if (attempt != null && this.#loginAttempts.get(connectionId) === attempt) {
        this.#loginAttempts.delete(connectionId);
      }
    }
  }

  async logoutConnection(
    connectionId: string,
    callerRole: "client" | "operator" = "operator",
  ): Promise<ControlOutputs["connections"]["logout"]> {
    await this.ready;
    rpcInvariant(
      !isPrivatePluginConnection(connectionId),
      "connections.logout: cannot log out private plugin connection",
      "FORBIDDEN",
    );
    this.assertClientConnectionAllowed("connections.logout", { role: callerRole, connectionId });
    step(`connections.logout ${connectionId}`);
    requireConnection(this.connections, connectionId, "connections.logout");
    logoutMcpHttp(connectionId, {
      writeSecrets: (id, secrets) => this.secrets.writeConnectionSecrets(id, { ...secrets }),
    });
    step(`memo-clear: connection=${connectionId}`);
    await dropConnection(this.doc.root, connectionId).catch((error: unknown) => fail("connections.logout", error));
    await this.#syncConnectionsToDbAsync();
    return { ok: true };
  }

  async refreshConnectionModels(
    connectionId: string,
    callerRole: "client" | "operator" = "operator",
  ): Promise<ControlOutputs["connections"]["refreshModels"]> {
    await this.ready;
    rpcInvariant(
      !isPrivatePluginConnection(connectionId),
      "connections.refreshModels: cannot probe private plugin connection",
      "FORBIDDEN",
    );
    this.assertClientConnectionAllowed("connections.refreshModels", { role: callerRole, connectionId });
    step(`connections.refreshModels ${connectionId}`);
    const spec = this.doc.root.connections[connectionId];
    rpcInvariant(spec !== undefined, `connections.refreshModels: unknown connection ${connectionId}`, "NOT_FOUND");
    const can = spec.driver.abilityClaim;
    if (!can.includes("completion") && (can.includes("embedding") || can.includes("decision"))) {
      // Remint so a failed local-ml weights download restarts from its `.part` resume point.
      await dropConnection(this.doc.root, connectionId);
      warmCompletionCatalog(this, this, connectionId);
      await this.#syncConnectionsToDbAsync();
      return { probed: true };
    }
    await probeCompletionCatalog(this, this, connectionId);
    await this.#syncConnectionsToDbAsync();
    return { probed: true };
  }

  async refreshAllConnectionModels(): Promise<ControlOutputs["connections"]["refreshAllModels"]> {
    await this.ready;
    step("connections.refreshAllModels");
    const rows = await probeCompletionCatalog(this, this);
    await this.#syncConnectionsToDbAsync();
    return { probedIds: rows.map((row) => row.id) };
  }

  async createGrant(input: ControlInputs["grants"]["create"]): Promise<ControlOutputs["grants"]["create"]> {
    await this.ready;
    const result = this.#addGrant({
      kind: input.kind ?? "grant",
      scope: input.scope,
      scopeKey: input.scopeKey,
      subject: input.subject,
      ttlMs: input.ttlMs,
    });
    if (!result.ok) return result;
    return { ok: true, grantId: result.row.id, row: result.row };
  }

  async revokeGrantById(grantId: string): Promise<ControlOutputs["grants"]["revoke"]> {
    await this.ready;
    return { revoked: this.revokeGrant(grantId) };
  }

  async patchPlugin(input: ControlInputs["plugins"]["patch"]): Promise<ControlOutputs["plugins"]["patch"]> {
    await this.ready;
    if (this.contour === "server") {
      rpcInvariant(
        !SERVER_DISALLOWED_PLUGINS.has(input.plugin),
        `plugins.patch: plugin ${input.plugin} is not allowed on server contour`,
        "FORBIDDEN",
      );
    }
    const known = this.doc.root.plugins[input.plugin] != null || Object.hasOwn(this.runtimePlugins, input.plugin);
    rpcInvariant(known, `plugins.patch: unknown plugin ${input.plugin}`, "NOT_FOUND");
    this.adjustConfig((config) =>
      applyPluginSet(config, {
        name: input.plugin,
        enabled: input.enabled,
        foreground: input.foreground,
      }),
    );
    await this.#packPluginHost?.flush();
    await this.#reconcileOpenProjects();
    return { ok: true };
  }

  async invokePluginAction(
    scope: "global" | "project",
    projectId: string | undefined,
    plugin: string,
    actionName: string,
    input: Record<string, unknown>,
  ): Promise<ControlOutputs["plugins"]["invoke"]> {
    await this.ready;
    const project = scope === "project" ? await this.#requireProjectDaemon(projectId ?? "") : this.#globalHost;
    try {
      const enabled =
        project?.doc?.root.pluginsConfigured === true
          ? project.effectiveEnabledPlugins
          : this.effectiveEnabledPluginNames();
      const compiledAction = this.catalog.pluginInstall.plugins
        .get(plugin)
        ?.definition.actions.find((entry) => entry.name === actionName);
      const runtimeAction = this.runtimePlugins[plugin]?.actions.find((entry) => entry.name === actionName);
      const action = compiledAction ?? runtimeAction;
      if (action !== undefined) {
        if (!enabled.has(plugin)) {
          return { ok: false, error: `plugin ${plugin} is not enabled` };
        }
        const parsedInput = action.input != null ? action.input.parse(input) : input;
        const runAction = action.run as ActionFn;
        const result = await runAction(parsedInput, {
          sessionId: "",
          projectId: scope === "project" ? project?.projectId || project?.path || "" : "",
          workspacePath: scope === "project" ? (project?.path ?? "") : "",
          scope,
        });
        if (result instanceof Refusal) return { ok: false, error: result.message };
        return { ok: true, value: result };
      }
      if (!enabled.has(plugin)) {
        return { ok: false, error: `plugin ${plugin} is not enabled` };
      }
      const value = await this.behavior.callState({
        plugin,
        scope,
        agentId: "",
        projectId: scope === "project" ? project?.projectId || project?.path || "" : "",
        method: actionName,
        args: { ...input },
      });
      if (value instanceof Refusal) return { ok: false, error: value.message };
      return { ok: true, value: toJS(value) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async upsertSkill(
    scope: "home" | "project",
    projectRef: string | undefined,
    name: string,
    body: { readonly description: string; readonly body: string },
  ): Promise<{ readonly skillId: string }> {
    await this.ready;
    if (this.contour === "server") {
      const validName = validateSkillName(name);
      const project = scope === "project" ? this.#knownProject(projectRef) : null;
      if (scope === "project") {
        rpcInvariant(project != null, "skills.upsert: project not found", "NOT_FOUND");
      }
      const canonicalProjectId =
        project == null ? this.kernelId : (this.getCachedProject(project)?.projectId ?? project);
      const scmScope = scope === "home" ? "kernel" : "project";
      const scmScopeId = scope === "home" ? this.kernelId : canonicalProjectId;
      const source = formatSkillMarkdown(validName, body.description, body.body);
      await this.writeServerScmRow(scmScope, scmScopeId, "skill", validName, source);
      this.#syncOpenSessionSkills();
      return { skillId: this.#scopedScmId(scmScope, scmScopeId, "skill", validName) };
    }
    const root = scope === "home" ? this.#skillsHome() : this.#knownProject(projectRef);
    rpcInvariant(root != null, "skills.upsert: no directory for that scope");
    writeSkillFile(root, name, body.description, body.body);
    const validName = validateSkillName(name);
    const source = formatSkillMarkdown(validName, body.description, body.body);
    const scmScope = scope === "home" ? "kernel" : "project";
    const scmScopeId =
      scope === "home" ? this.kernelId : (this.getCachedProject(root)?.projectId ?? projectScopeId(root));
    await this.writeServerScmRow(scmScope, scmScopeId, "skill", validName, source, { swallowError: true });
    this.#syncOpenSessionSkills();
    return { skillId: this.#scopedScmId(scmScope, scmScopeId, "skill", validName) };
  }

  async deleteSkill(
    scope: "home" | "project",
    projectRef: string | undefined,
    name: string,
  ): Promise<{ readonly deleted: boolean }> {
    await this.ready;
    const validName = validateSkillName(name);
    if (this.contour === "server") {
      const project = scope === "project" ? this.#knownProject(projectRef) : null;
      if (scope === "project") {
        rpcInvariant(project != null, "skills.delete: project not found", "NOT_FOUND");
      }
      const canonicalProjectId =
        project == null ? this.kernelId : (this.getCachedProject(project)?.projectId ?? project);
      const scmScope = scope === "home" ? "kernel" : "project";
      const scmScopeId = scope === "home" ? this.kernelId : canonicalProjectId;
      const existed = this.readServerScmRow(scmScope, scmScopeId, "skill", validName) !== undefined;
      await this.deleteServerScmRow(scmScope, scmScopeId, "skill", validName);
      this.#syncOpenSessionSkills();
      return { deleted: existed };
    }
    const root = scope === "home" ? this.#skillsHome() : this.#knownProject(projectRef);
    rpcInvariant(root != null, "skills.delete: no directory for that scope");
    const scmScope = scope === "home" ? "kernel" : "project";
    const scmScopeId =
      scope === "home" ? this.kernelId : (this.getCachedProject(root)?.projectId ?? projectScopeId(root));
    const existed =
      this.readServerScmRow(scmScope, scmScopeId, "skill", validName) !== undefined ||
      listSkillFiles(scope === "project" ? root : null, scope === "home" ? root : skillsHome()).some(
        (s) => s.name === validName && s.scope === scope,
      );
    removeSkillFile(root, validName);
    await this.deleteServerScmRow(scmScope, scmScopeId, "skill", validName);
    this.#syncOpenSessionSkills();
    return { deleted: existed };
  }

  async upsertBot(
    scope: "home" | "project",
    projectRef: string | undefined,
    name: string,
    args: ControlInputs["bots"]["upsert"] extends infer U ? Omit<U, "name"> : never,
  ): Promise<{ readonly botId: string }> {
    await this.ready;
    if (this.contour === "server") {
      const stem = validateBotName(name);
      const { scmScope, scmScopeId, projectKey } = this.#serverBotScope(scope, projectRef);
      const existingSource = (
        this.readServerScmRow(scmScope, scmScopeId, "bot", stem) ??
        (projectKey !== undefined && projectKey !== scmScopeId
          ? this.readServerScmRow(scmScope, projectKey, "bot", stem)
          : undefined)
      )?.source;
      const prior = existingSource == null ? null : readBotAuthoringFromSource(stem, existingSource);
      const markdown = formatBotAuthoringMarkdown({
        name: stem,
        description: args.description ?? "",
        instructions: args.instructions ?? "",
        recipeScope: args.recipeScope ?? "session",
        tools: args.tools ?? [],
        skills: args.skills ?? [],
        keepAlive: args.keepAlive ?? false,
        invokes: args.invokes ?? prior?.invokes ?? [],
        reasoningEffort: args.reasoningEffort === undefined ? (prior?.reasoningEffort ?? null) : args.reasoningEffort,
        modelPreferences: args.modelPreferences ?? prior?.modelPreferences ?? [],
        behavior: prior?.behavior ?? null,
        mcp: args.mcp ?? prior?.mcp ?? [],
      });
      await this.writeServerScmRow(scmScope, scmScopeId, "bot", stem, markdown);
      if (scope === "home") this.#syncHomeBots(true);
      else if (projectKey !== undefined && this.#projects.has(projectKey)) {
        this.#projects.get(projectKey).syncBotsFromServer(true);
      }
      return { botId: this.#scopedScmId(scmScope, scmScopeId, "bot", stem) };
    }
    const stem = validateBotName(name);
    const dir = this.#botDir(scope, projectRef);
    const prior = readBotAuthoring(dir, stem);
    writeBotFile(dir, {
      name: stem,
      description: args.description ?? "",
      instructions: args.instructions ?? "",
      recipeScope: args.recipeScope ?? "session",
      tools: args.tools ?? [],
      skills: args.skills ?? [],
      keepAlive: args.keepAlive ?? false,
      invokes: args.invokes ?? prior?.invokes ?? [],
      reasoningEffort: args.reasoningEffort === undefined ? (prior?.reasoningEffort ?? null) : args.reasoningEffort,
      modelPreferences: args.modelPreferences ?? prior?.modelPreferences ?? [],
      behavior: prior?.behavior ?? null,
      mcp: args.mcp ?? prior?.mcp ?? [],
    });
    const projectKey = scope === "project" ? this.#knownProject(projectRef) : null;
    const scmScope = scope === "home" ? "kernel" : "project";
    const scmScopeId =
      scope === "home" ? this.kernelId : (this.getCachedProject(projectKey!)?.projectId ?? projectScopeId(projectKey!));
    if (scope === "home") this.#syncHomeBots(false);
    else if (projectKey != null && this.#projects.has(projectKey)) {
      this.#projects.get(projectKey).syncBotsFromServer(false);
    }
    return { botId: this.#scopedScmId(scmScope, scmScopeId, "bot", stem) };
  }

  async deleteBot(
    scope: "home" | "project",
    projectRef: string | undefined,
    name: string,
  ): Promise<{ readonly deleted: boolean }> {
    await this.ready;
    const stem = validateBotName(name);
    if (this.contour === "server") {
      const { scmScope, scmScopeId, projectKey } = this.#serverBotScope(scope, projectRef);
      const existed =
        this.readServerScmRow(scmScope, scmScopeId, "bot", stem) !== undefined ||
        (projectKey !== undefined && this.readServerScmRow(scmScope, projectKey, "bot", stem) !== undefined);
      await this.deleteServerScmRow(scmScope, scmScopeId, "bot", stem);
      if (projectKey !== undefined && projectKey !== scmScopeId) {
        await this.deleteServerScmRow(scmScope, projectKey, "bot", stem);
      }
      if (scope === "home") this.#syncHomeBots(true);
      else if (projectKey !== undefined && this.#projects.has(projectKey)) {
        this.#projects.get(projectKey).syncBotsFromServer(true);
      }
      return { deleted: existed };
    }
    const dir = this.#botDir(scope, projectRef);
    const existed = readBotAuthoring(dir, stem) !== null || existsSync(join(dir, `${stem}.md`));
    removeBotFile(dir, stem);
    const projectKey = scope === "project" ? this.#knownProject(projectRef) : null;
    const scmScope = scope === "home" ? "kernel" : "project";
    const scmScopeId =
      scope === "home" ? this.kernelId : (this.getCachedProject(projectKey!)?.projectId ?? projectScopeId(projectKey!));
    await this.deleteServerScmRow(scmScope, scmScopeId, "bot", stem);
    return { deleted: existed };
  }

  async searchMcpRegistry(query: string, limit?: number): Promise<ControlOutputs["registries"]["searchMcp"]> {
    await this.ready;
    step("registries.searchMcp");
    try {
      return { servers: await searchOfficialRegistry(query, { limit }) };
    } catch (error) {
      if (isAbortError(error)) return { servers: [] };
      fail("registries.searchMcp", error);
      throw rpcBadRequest(error instanceof Error ? error.message : "The registry didn’t answer.");
    }
  }

  remoteStatus(): RemoteStatus {
    return this.#remote.status(this.#connector?.connected ?? false);
  }

  async startRemoteLogin(
    prompt: FlowPromptFn,
    signal: AbortSignal,
    machineName?: string,
  ): Promise<{ readonly email: string; readonly machineId: string }> {
    await this.ready;
    rpcInvariant(
      this.contour === "local" && this.#connector != null,
      "remote: only available in local contour",
      "FORBIDDEN",
    );
    step("local.remote.startLogin");
    try {
      const done = await this.#remote.login(prompt, {
        signal,
        ...(machineName === undefined ? {} : { name: machineName }),
      });
      this.#connector.start();
      this.#syncKernelStateToDb();
      return done;
    } catch (error) {
      if (isFlowCancelled(error) || isAbortError(error) || signal.aborted) {
        throw error instanceof FlowCancelledError ? error : new FlowCancelledError();
      }
      fail("local.remote.startLogin", error);
      throw rpcBadRequest(error instanceof Error ? error.message : "remote login failed");
    }
  }

  async logoutRemote(): Promise<{ readonly wasLoggedIn: boolean }> {
    await this.ready;
    rpcInvariant(
      this.contour === "local" && this.#connector != null,
      "remote: only available in local contour",
      "FORBIDDEN",
    );
    step("local.remote.logout");
    const done = this.#remote.logout();
    await this.#connector.stop();
    this.#syncKernelStateToDb();
    return done;
  }

  async reloadAfterPluginMutation(): Promise<void> {
    await this.ready;
    this.adjustConfig(() => {});
    await this.#packPluginHost?.flush();
    await this.#reconcileOpenProjects();
    this.#syncKernelStateToDb();
  }

  async syncLocalScmEntries(
    scope: "kernel" | "project",
    scopeId: string,
    kind: ScmResourceKind,
    entries: ReadonlyArray<{ readonly name: string; readonly source: string }>,
  ): Promise<void> {
    if (this.closed) return;
    const byName = new Map<string, string>();
    for (const entry of entries) {
      byName.set(entry.name, entry.source);
    }
    const existingRows = this.listServerScmRows(scope, scopeId, kind);
    const deleteIds: string[] = [];
    for (const row of existingRows) {
      if (!byName.has(row.name)) {
        deleteIds.push(row.id);
        this.#scmCache.delete(row.id);
      }
    }
    const upserts: ScmResourceRow[] = [];
    const now = Date.now();
    for (const [name, source] of byName) {
      const id = this.#scopedScmId(scope, scopeId, kind, name);
      const sha256 = createHash("sha256").update(source).digest("hex");
      const prev = this.#scmCache.get(id);
      if (prev !== undefined && prev.sha256 === sha256) continue;
      const next: ScmResourceRow = {
        id,
        kernelId: this.kernelId,
        scope,
        scopeId,
        kind,
        name,
        source,
        sha256,
        updatedAtMs: now,
      };
      this.#scmCache.set(id, next);
      upserts.push(next);
    }
    if (deleteIds.length === 0 && upserts.length === 0) return;
    await this.#enqueueWrite(
      `scm-sync:${scope}:${scopeId}:${kind}`,
      "local scm sync",
      () =>
        this.db
          .batch((tx) => {
            for (const id of deleteIds) tx.delete("scm_resources", id);
            if (upserts.length > 0) tx.setMany("scm_resources", upserts);
          })
          .then(() => undefined),
      { swallowError: true },
    );
  }

  #syncLocalHomeSkillsScm(): void {
    if (this.contour !== "local") return;
    const home = this.#skillsHome();
    if (home == null) return;
    const files = listSkillFiles(null, home, this.#reservedSkillCommands());
    const entries: Array<{ readonly name: string; readonly source: string }> = [];
    for (const file of files) {
      if (file.scope !== "home") continue;
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const source = fs.readFileSync(file.location, "utf8");
        entries.push({ name: file.name, source });
      } catch {
        /* ignore transiently unreadable skill */
      }
    }
    void this.syncLocalScmEntries("kernel", this.kernelId, "skill", entries);
  }

  #syncPersistentGrantsToDb(): void {
    if (this.closed || this.doc == null) return;
    const rows = this.persistentGrants().map((row) => toStoredGrantRow(this.kernelId, row));
    const nextIds = new Set(rows.map((row) => row.id));
    const staleIds = [...this.#syncedPersistentGrantIds].filter((id) => !nextIds.has(id));
    if (staleIds.length === 0 && rows.length === 0) return;
    this.#syncedPersistentGrantIds.clear();
    for (const id of nextIds) this.#syncedPersistentGrantIds.add(id);
    void this.#enqueueWrite(
      "meta:persistent_grants",
      "persistent grants sync",
      () =>
        this.db
          .batch((tx) => {
            for (const staleId of staleIds) tx.delete("grants", staleId);
            if (rows.length > 0) tx.setMany("grants", rows);
          })
          .then(() => undefined),
      { swallowError: true },
    );
  }

  #buildConnectionRows(): ConnectionRow[] {
    if (this.doc == null || this.doc.isDestroyed) return [];
    const now = Date.now();
    const out: ConnectionRow[] = [];
    for (const [connectionId, spec] of Object.entries(this.doc.root.connections)) {
      if (spec == null || isPrivatePluginConnection(connectionId)) continue;
      const listRow = toListRow(connectionId, spec);
      out.push(
        normalizeHarnessRow("connections", {
          id: rowPairId(this.kernelId, connectionId),
          kernelId: this.kernelId,
          connectionId,
          name: listRow.name,
          driver: listRow.driver,
          abilityClaimJson: JSON.stringify(listRow.abilityClaim),
          enabled: listRow.enabled,
          status: listRow.status,
          toolCount: listRow.toolCount,
          error: listRow.error,
          settingsJson: JSON.stringify(settingsBag(spec)),
          modelsJson: JSON.stringify(liveModelsOf(spec)),
          modelCapabilitiesJson: JSON.stringify(spec.live.modelCapabilities ?? {}),
          modelsError: typeof spec.live.modelsError === "string" ? spec.live.modelsError : "",
          updatedAtMs: now,
        }),
      );
    }
    return out;
  }

  #syncConnectionsToDbAsync(): Promise<void> {
    if (this.closed || this.doc == null) return Promise.resolve();
    const rows = this.#buildConnectionRows();
    const digest = JSON.stringify(rows.map(({ updatedAtMs: _ts, ...rest }) => rest));
    if (digest === this.#connectionsSyncDigest) {
      return this.#writeChains.get("meta:connections") ?? Promise.resolve();
    }
    this.#connectionsSyncDigest = digest;
    return this.#enqueueWrite("meta:connections", "connections sync", () =>
      this.db
        .batch((tx) => {
          tx.retainOnly(
            "connections",
            { kernelId: this.kernelId },
            rows.map((row) => row.id),
          );
          if (rows.length > 0) tx.setMany("connections", rows);
        })
        .then(() => undefined),
    );
  }

  #resolveConfiguredWorkspace(rawWorkspace: string, kind: ProjectKind): string {
    if (kind !== "local") return rawWorkspace;
    try {
      rpcInvariant(existsSync(rawWorkspace), `projects: local directory does not exist: ${rawWorkspace}`);
      const resolvedWorkspace = realpathSync(rawWorkspace);
      rpcInvariant(statSync(resolvedWorkspace).isDirectory(), `projects: not a directory: ${rawWorkspace}`);
      return resolvedWorkspace;
    } catch (error) {
      if (error instanceof Error && "code" in error) throw error;
      throw rpcBadRequest(`projects: invalid local directory: ${rawWorkspace}`);
    }
  }

  #validateProjectPluginInput(
    enabledPlugins: readonly string[] | undefined,
    pluginConfigs: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
  ): { readonly validatedConfigs?: Record<string, Record<string, unknown>> } {
    const disallowedOnServer = (name: string): boolean => SERVER_DISALLOWED_PLUGINS.has(name);
    const allPlugins = this.allRuntimePlugins();
    const knownServerPlugins = new Set<string>([
      ...Object.keys(allPlugins).filter((name) => !disallowedOnServer(name)),
      ...[...SYSTEM_PLUGIN_NAMES].filter((name) => !disallowedOnServer(name)),
      ...Object.keys(this.doc.root.plugins).filter((name) => !disallowedOnServer(name)),
    ]);

    if (this.contour === "server" && enabledPlugins !== undefined) {
      for (const name of enabledPlugins) {
        rpcInvariant(
          !disallowedOnServer(name) && knownServerPlugins.has(name),
          `projects: unknown or disallowed plugin ${name} on server contour`,
          "FORBIDDEN",
        );
      }
    }

    let validatedConfigs: Record<string, Record<string, unknown>> | undefined;
    if (pluginConfigs !== undefined) {
      validatedConfigs = {};
      for (const [pluginName, rawCfg] of Object.entries(pluginConfigs)) {
        if (this.contour === "server") {
          rpcInvariant(
            !disallowedOnServer(pluginName),
            `projects: unknown or disallowed plugin config ${pluginName} on server contour`,
            "FORBIDDEN",
          );
        }
        const plugin = allPlugins[pluginName];
        if (this.contour === "server" && plugin == null && !knownServerPlugins.has(pluginName)) {
          throw rpcBadRequest(`projects: unknown plugin config ${pluginName}`);
        }
        if (plugin?.projectConfigSchema !== undefined) {
          const parsed = plugin.projectConfigSchema.safeParse(rawCfg);
          rpcInvariant(
            parsed.success,
            `projects: invalid config for ${pluginName}: ${
              parsed.success ? "" : parsed.error.issues.map((issue) => issue.message).join("; ")
            }`,
          );
          validatedConfigs[pluginName] = parsed.data as Record<string, unknown>;
        } else {
          validatedConfigs[pluginName] = { ...rawCfg };
        }
      }
    }
    return { validatedConfigs };
  }

  #readExistingPluginConfigs(project: ProjectDaemon): Record<string, Record<string, unknown>> {
    const existingConfigs: Record<string, Record<string, unknown>> = {};
    for (const [k, raw] of Object.entries(project.root.pluginConfigs)) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) {
          existingConfigs[k] = { ...(parsed as Record<string, unknown>) };
        }
      } catch {
        // Ignore malformed persisted plugin config JSON when merging.
      }
    }
    return existingConfigs;
  }

  #assertEnabledProjectPluginConfigs(
    pluginsConfigured: boolean,
    enabledPlugins: readonly string[],
    pluginConfigs: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  ): void {
    if (!pluginsConfigured) return;
    const allPlugins = this.allRuntimePlugins();
    for (const pluginName of enabledPlugins) {
      const plugin = allPlugins[pluginName];
      if (plugin?.projectConfigSchema === undefined) continue;
      const rawForPlugin = pluginConfigs[pluginName] ?? {};
      const parsed = plugin.projectConfigSchema.safeParse(rawForPlugin);
      rpcInvariant(
        parsed.success,
        `projects: missing or invalid config for enabled plugin ${pluginName}: ${
          parsed.success ? "" : parsed.error.issues.map((issue) => issue.message).join("; ")
        }`,
      );
    }
  }

  async #requireProjectDaemon(projectRef: string): Promise<ProjectDaemon> {
    const key = this.resolveProjectKey(projectRef);
    rpcInvariant(key !== undefined, `unknown project ${projectRef}`, "NOT_FOUND");
    const cached = this.getCachedProject(key);
    rpcInvariant(
      cached === undefined || cached.kernelId === this.kernelId,
      `unknown project ${projectRef}`,
      "NOT_FOUND",
    );
    const project = this.project(key);
    await project.ready;
    return project;
  }

  constructor(root: string, registry?: DriverRegistry);
  constructor(options: KernelDaemonOptions);
  constructor(
    rootOrOptions: string | KernelDaemonOptions,
    // Fixture drivers (park-mcp) join the product roster here; no mutable global table.
    registry?: DriverRegistry,
  ) {
    super();
    const options: KernelDaemonOptions =
      typeof rootOrOptions === "string" ? { root: rootOrOptions, registry } : rootOrOptions;
    const contour: KernelContour = options.contour ?? "local";
    const kernelId = options.kernelId ?? "local";
    const resolvedRoot = options.root ?? (contour === "server" ? `server://kernel/${kernelId}` : "");
    if (contour === "local" && resolvedRoot === "") {
      throw new Error("KernelDaemon(local): root directory is required");
    }
    this.contour = contour;
    this.tenantId = options.tenantId?.trim() || "local";
    this.kernelId = kernelId;
    this.root = resolvedRoot;
    this.#memoryPgExecutor = options.memoryPgExecutor;
    this.#memoryPgSchema = options.memoryPgSchema;
    this.projectResources =
      contour === "server"
        ? new DbProjectResources((scope, scopeId, kind) => this.listServerScmRows(scope, scopeId, kind))
        : new LocalProjectResources();
    this.runtimePlugins = options.runtimePlugins ?? {};
    if (contour === "server") {
      for (const name of Object.keys(this.runtimePlugins)) {
        if (SERVER_DISALLOWED_PLUGINS.has(name)) {
          throw new Error(`KernelDaemon(server): plugin ${name} is not allowed on server contour`);
        }
      }
    }
    this.pluginCache = options.pluginCache ?? new PluginArtifactCache();
    this.#bundledPlugins = options.bundledPlugins;
    this.managedAuthSetJson = serializeManagedAuthLayer("set", options.managedAuthorization?.set);
    this.managedAuthRequireJson = serializeManagedAuthLayer("require", options.managedAuthorization?.require);
    const rawAllowedModes = options.managedAuthorization?.allowedPermissionModes;
    if (rawAllowedModes !== undefined) {
      const parsedModes = parseAllowedPermissionModes(JSON.stringify(rawAllowedModes));
      if (parsedModes === null) {
        throw new Error(
          "KernelDaemon: managedAuthorization.allowedPermissionModes must be a non-empty array of valid permission modes",
        );
      }
      this.allowedPermissionModes = parsedModes;
      this.allowedPermissionModesJson = JSON.stringify(parsedModes);
    } else {
      this.allowedPermissionModes = undefined;
      this.allowedPermissionModesJson = "";
    }
    this.allowedGrantScopes = options.managedAuthorization?.allowedGrantScopes;
    this.clientPolicy = options.clientPolicy;
    this.#providerPolicy = options.providerPolicy;
    this.#defaultSystemPrompt = options.defaultSystemPrompt?.trim() ?? "";
    this.#defaultSystemPromptByProvider = options.systemPromptByProvider ? { ...options.systemPromptByProvider } : {};
    this.describeToolCall = options.describeToolCall;
    this.#onUsage = options.onUsage;
    this.#shutdownDeadlineMs = options.shutdownDeadlineMs ?? SHUTDOWN_DEADLINE_MS;
    this.#egressPolicy =
      contour === "server"
        ? {
            blockPrivateNetwork: true,
            ...(options.egressAllowlist === undefined ? {} : { allowlist: options.egressAllowlist }),
          }
        : undefined;
    if (contour === "local") {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
    }
    const localDb =
      options.db === undefined && contour === "local"
        ? new PostgresKvStore(openPgliteDriver(join(this.root, "pgdata")), { ownsDriver: true })
        : undefined;
    this.db = options.db ?? localDb ?? new MemoryKvStore();
    this.#localDbToBootstrap = localDb;
    this.#ownsDb = options.ownsDb ?? options.db === undefined;
    this.laneHub = options.laneHub ?? new CommitDiffShapeSource(this.db, { defaultKernelId: this.kernelId });
    this.#ownsLaneHub = options.ownsLaneHub ?? options.laneHub === undefined;
    this.#scopePlaneHub = new InMemoryScopeShapeBridge({
      base: this.laneHub,
      defaultKernelId: this.kernelId,
      resolveDoc: (scopeId) => this.#resolveScopeDoc(scopeId),
    });
    const innerSecrets =
      options.secrets ?? (contour === "server" ? new MemorySecretsVault() : new FsSecretsVault(this.root));
    this.secrets = new PrivateOverlaySecretsVault(innerSecrets);
    this.#ownsSecrets = options.ownsSecrets ?? options.secrets === undefined;
    const defaultServerBucket = (): BlobBucketSync => {
      if (this.db instanceof PostgresKvStore) {
        const pgDriver: PgDriverPort = this.db.driver;
        return new AsyncCachedBlobBucket({
          remote: new PostgresBlobBucket(pgDriver, {
            schema: this.db.schema,
            tenantId: this.tenantId,
          }),
        });
      }
      return new MemoryBlobBucket();
    };
    const bucket = options.blobBucket ?? (contour === "server" ? defaultServerBucket() : new FsBlobBucket(this.root));
    this.blobs = new BlobStore(bucket, {
      ownsBucket: options.ownsBlobs ?? options.blobBucket === undefined,
    });
    this.#ownsBlobs = true;
    this.visuals =
      options.visuals ??
      (contour === "server"
        ? new BlobBackedVisualStore({
            blobs: this.blobs,
            recordSessionBlob: (sessionId, sha256, byteSize) => this.recordSessionBlob(sessionId, sha256, byteSize),
          })
        : new FsVisualStore(this.root));
    this.#ownsVisuals = options.ownsVisuals ?? options.visuals === undefined;
    this.imageProcessor = options.imageProcessor ?? defaultSharpImageProcessor;
    this.attachmentHost = options.attachmentHost;
    this.enrichAttachment = options.enrichAttachment;
    this.maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.inlineTextAttachmentMaxBytes = options.inlineTextAttachmentMaxBytes ?? DEFAULT_INLINE_TEXT_MAX_BYTES;
    const dbStateStore =
      contour === "server"
        ? new DbStateStore({
            db: this.db,
            kernelId: this.kernelId,
            sessionRoot: (sessionId) => this.runtime.replica(sessionId)?.root,
          })
        : null;
    this.#dbStateStore = dbStateStore;
    this.behavior = new BehaviorKernel({
      packages: () =>
        Object.values(this.doc.root.plugins)
          .filter((plugin) => plugin.enabled && plugin.rootPath !== "")
          .map((plugin) => ({
            name: plugin.pluginName,
            root: plugin.rootPath,
            foreground: this.#config().plugins[plugin.pluginName]?.foreground !== false,
            immutable: contour === "server",
          })),
      approved: (plugin) => new Set(this.#config().plugins[plugin]?.guards),
      store:
        dbStateStore ??
        new KernelStateStore(
          () => this.root,
          (sessionId) => this.runtime.replica(sessionId)?.root,
        ),
    });
    this.#remote = new RemoteAccess({
      credentials: {
        read: (id) => this.secrets.readConnectionSecrets(id),
        write: (id, secrets) => this.secrets.writeConnectionSecrets(id, { ...secrets }),
      },
    });
    this.#extraRpcPlanes = options.extraRpcPlanes;
    this.#onShutdown = options.onShutdown;
    this.#connector =
      contour === "local"
        ? new RemoteConnector({
            access: this.#remote,
            sockPath: daemonSocketPath(realpathOrSelf(this.root)),
            ...(options.remoteDaemonToken !== undefined ? { localToken: options.remoteDaemonToken } : {}),
            http: {
              staticDir: process.env[WEB_STATIC_DIR_ENV],
              fileRoots: () => Object.keys(this.doc.root.projects),
              handleRpc: async (request) => {
                const response = await this.handleRpcRequest(request, {
                  requestId: randomUUID(),
                  contour: "local",
                  remote: true,
                  principal: { tenantId: "local", kernelId: this.kernelId, role: "operator" },
                });
                return (
                  response ??
                  new Response(JSON.stringify({ error: "not found" }), {
                    status: 404,
                    headers: { "content-type": "application/json; charset=utf-8" },
                  })
                );
              },
              handleAsset: (request) => this.handleAssetRequest(request),
            },
          })
        : null;
    const effectiveRegistry = options.registry ?? registry ?? openDriverRegistry(providersForContour(contour));
    this.runtime = new ProductionRuntime({
      registry: effectiveRegistry,
      catalog: this.catalog,
      ...(this.#egressPolicy === undefined ? {} : { egressPolicy: this.#egressPolicy }),
      ...(options.nativeMcpToolConnection !== undefined
        ? { nativeMcpToolConnection: options.nativeMcpToolConnection }
        : {}),
      ...(options.nativeMcpToolConnections !== undefined
        ? { nativeMcpToolConnections: options.nativeMcpToolConnections }
        : {}),
    });
    // A failed boot must not keep the watchers and autoruns it already built.
    this.ready = runWithPluginArtifactCache(this.pluginCache, () =>
      runWithEgressPolicy(this.#egressPolicy, () => this.#boot()),
    ).catch((error: unknown) => {
      this[Symbol.dispose]();
      throw error;
    });
  }

  #effectiveEgressPolicy(): EgressPolicy | undefined {
    const outer = currentEgressPolicy();
    if (this.#egressPolicy === undefined) return outer;
    if (this.#egressPolicy.allowlist !== undefined) return this.#egressPolicy;
    if (outer?.allowlist !== undefined) {
      return { ...this.#egressPolicy, allowlist: outer.allowlist };
    }
    return this.#egressPolicy;
  }

  readonly runInContext = <T>(fn: () => T): T => this.runInStoreContext(fn);

  runInStoreContext<T>(fn: () => T, sessionId?: string): T {
    const writeBlob =
      sessionId === undefined
        ? this.blobs.write
        : (bytes: Uint8Array, mime: string) => {
            const ref = this.blobs.write(bytes, mime);
            this.recordSessionBlob(sessionId, ref.sha256, bytes.byteLength);
            return ref;
          };
    return runWithEgressPolicy(this.#effectiveEgressPolicy(), () =>
      runWithUpstreamHeaders(this.#upstreamHeaders, () =>
        runWithPluginArtifactCache(this.pluginCache, () =>
          runWithBlobWriter(writeBlob, () =>
            runWithBlobReader(this.blobs.readBytes, () =>
              runWithVisualReader(
                (sid, id) => this.visuals.read(sid, id),
                () => runWithAttachmentReader((sid, id) => this.readAttachmentBytesSync(sid, id), fn),
              ),
            ),
          ),
        ),
      ),
    );
  }

  /** Dispose can land at any await; each one bails rather than build on a closed kernel. */
  async #boot(): Promise<void> {
    if (this.#localDbToBootstrap !== undefined) {
      await this.#localDbToBootstrap.bootstrap();
      if (this.closed) return;
    }
    await this.secrets.warm?.();
    if (this.closed) return;
    await this.#dbStateStore?.warm();
    if (this.closed) return;
    const distinctStore =
      "distinctValues" in this.db && typeof this.db.distinctValues === "function"
        ? (this.db as unknown as {
            distinctValues(
              table: "session_nodes" | "scope_nodes",
              column: "sessionId" | "scopeId",
              where: { readonly kernelId: string },
            ): Promise<readonly string[]>;
          })
        : undefined;
    const [kernelState, projects, scmResources, sessions, sessionNodeDiscovery, persistentGrants, pendingApprovals] =
      await Promise.all([
        this.db.get("kernel_state", this.kernelId),
        this.db.scan("projects", { where: { kernelId: this.kernelId } }),
        this.db.scan("scm_resources", { where: { kernelId: this.kernelId } }),
        this.db.scan("sessions", { where: { kernelId: this.kernelId } }),
        distinctStore !== undefined
          ? distinctStore.distinctValues("session_nodes", "sessionId", { kernelId: this.kernelId })
          : this.db.keys("session_nodes", { kernelId: this.kernelId }),
        this.db.scan("grants", { where: { kernelId: this.kernelId } }),
        this.db.scan("pending_approvals", { where: { kernelId: this.kernelId } }),
      ]);
    if (this.closed) return;
    // One-time legacy fallback when upgrading a pre-relational DB with no `projects` / `kernel_state` rows yet.
    const [legacyScopeNodeDiscovery, legacyKernelNodes, agentSpecNodes] = await Promise.all([
      projects.length === 0
        ? distinctStore !== undefined
          ? distinctStore.distinctValues("scope_nodes", "scopeId", { kernelId: this.kernelId })
          : this.db.keys("scope_nodes", { kernelId: this.kernelId })
        : Promise.resolve<readonly string[]>([]),
      kernelState === undefined
        ? loadScopeNodesFromKv(this.db, KERNEL_SCOPE_ID, this.kernelId)
        : Promise.resolve<LoadedNodeRows | undefined>(undefined),
      sessions.length > 0
        ? Promise.all([
            this.db.scan("session_nodes", { where: { kernelId: this.kernelId, tag: "harness:session:agent-spec" } }),
            this.db.scan("session_nodes", {
              where: { kernelId: this.kernelId, tag: "harness:session:ask-agent-spec" },
            }),
          ]).then(([a, b]) => [...a, ...b])
        : Promise.resolve([]),
    ]);
    if (this.closed) return;
    const agentSpecBySession = new Map<string, SessionAgentMeta>();
    for (const node of agentSpecNodes) {
      const meta = parseAgentSpecMeta(node.tag, node.rowJson);
      if (meta !== null) agentSpecBySession.set(node.sessionId, meta);
    }
    this.#kernelStateCache = kernelState;
    for (const row of projects) {
      this.#projectsCache.set(row.projectId, row);
    }
    for (const row of scmResources) {
      this.#scmCache.set(row.id, row);
    }
    for (const row of sessions) {
      this.#sessionsCache.set(row.sessionId, row);
      this.#storedSessionIds.add(row.sessionId);
    }
    for (const row of persistentGrants) {
      if (row.sessionId === null) {
        this.#syncedPersistentGrantIds.add(row.id);
      }
    }
    for (const row of pendingApprovals) {
      let map = this.#approvalCreatedAt.get(row.sessionId);
      if (map === undefined) {
        map = new Map();
        this.#approvalCreatedAt.set(row.sessionId, map);
      }
      map.set(row.approvalId, row.createdAtMs);
    }
    if (distinctStore !== undefined) {
      for (const sessionId of sessionNodeDiscovery) {
        if (sessionId !== "") this.#storedSessionIds.add(sessionId);
      }
      for (const scopeId of legacyScopeNodeDiscovery) {
        if (scopeId.startsWith("project:")) {
          this.#bootProjectScopeIds.add(scopeId.slice("project:".length));
        }
      }
    } else {
      for (const key of sessionNodeDiscovery) {
        const pair = splitRowPairId(key);
        if (pair !== null) this.#storedSessionIds.add(pair[0]);
      }
      const kernelScopePrefix = `${this.kernelId}:`;
      for (const key of legacyScopeNodeDiscovery) {
        const pair = splitRowPairId(key);
        if (pair === null) continue;
        const owner = pair[0];
        const scopeId =
          this.kernelId !== "local" && owner.startsWith(kernelScopePrefix)
            ? owner.slice(kernelScopePrefix.length)
            : owner;
        if (scopeId.startsWith("project:")) {
          this.#bootProjectScopeIds.add(scopeId.slice("project:".length));
        }
      }
    }
    this.doc = this.#hydrateKernel(kernelState, projects, sessions, agentSpecBySession, legacyKernelNodes);
    if (this.closed) return;
    runInAction(() => {
      const clamped = this.clampPermissionMode(this.doc.root.defaultPermissionMode);
      if (this.doc.root.defaultPermissionMode !== clamped) {
        this.doc.root.defaultPermissionMode = clamped;
      }
    });
    const kernel = this.doc;
    this.runtime.bind(kernel.root, this.contour === "local" ? { moduleRoot: this.root } : undefined);
    this.#room = new PresenceRoom(kernel.awareness);
    if (this.contour === "local") {
      await mkdir(this.root, { recursive: true });
      if (this.closed) return;
      await createOnly(() =>
        fs.writeJson(join(this.root, "package.json"), KERNEL_PACKAGE, {
          spaces: 2,
          flag: "wx",
        }),
      );
      const pkgPath = join(this.root, "package.json");
      const pkg = fs.readJsonSync(pkgPath) as { dependencies?: Record<string, string>; inhumanRemovedSeeds?: unknown };
      const removedSeeds = readRemovedSeeds(pkg);
      const deps = { ...pkg.dependencies };
      if (healKernelDependencies(deps, undefined, removedSeeds)) {
        fs.writeJsonSync(pkgPath, { ...pkg, dependencies: deps }, { spaces: 2 });
      }
      for (const npm of KERNEL_SEED_PACKAGES) {
        if (removedSeeds.has(npm)) continue;
        const spec = deps[npm];
        if (spec == null || spec.startsWith("file:") || spec.startsWith("link:")) continue;
        const packageRoot = resolveSeedPackageRoot(npm);
        if (packageRoot !== null) linkSeedPackage(this.root, npm, packageRoot);
      }
      await createOnly(() =>
        fs.writeJson(
          join(this.root, "config.json"),
          {
            connections: {},
            compact: DEFAULT_COMPACT_STRATEGY,
            compactTriggers: { ...DEFAULT_COMPACT_TRIGGERS },
          },
          { spaces: 2, flag: "wx" },
        ),
      );
      // Existing files (and the fresh seed above) get the keep floor healed:
      // 0 or absent puts the whole eat in the prefix and orphans the in-flight exchange.
      this.adjustConfig((config) => {
        if (!Number.isInteger(config.compactKeepTurns) || (config.compactKeepTurns as number) < 1) {
          config.compactKeepTurns = DEFAULT_COMPACT_KEEP_TURNS;
        }
      });
      await createOnly(() =>
        fs.writeFile(join(this.root, "compact.scm"), defaultCompactSource(), {
          flag: "wx",
        }),
      );
    } else {
      if (this.#readServerScm("policy", "config.json") === undefined) {
        this.#writeServerScm(
          "policy",
          "config.json",
          JSON.stringify(
            {
              connections: {},
              compact: DEFAULT_COMPACT_STRATEGY,
              compactTriggers: { ...DEFAULT_COMPACT_TRIGGERS },
              compactKeepTurns: DEFAULT_COMPACT_KEEP_TURNS,
            },
            null,
            2,
          ),
        );
      }
      this.adjustConfig((config) => {
        if (!Number.isInteger(config.compactKeepTurns) || (config.compactKeepTurns as number) < 1) {
          config.compactKeepTurns = DEFAULT_COMPACT_KEEP_TURNS;
        }
      });
      if (this.#readServerScm("command", "compact.scm") === undefined) {
        this.#writeServerScm("command", "compact.scm", defaultCompactSource());
      }
      this.#syncServerReflection();
    }
    if (this.closed) return;
    projectHostPluginSpecs(kernel.root);
    this.projections.install({ ...HOST_PLUGINS, ...this.runtimePlugins });
    this.#packPluginHost = new PackPluginCatalogHost({
      catalog: this.catalog,
      kernelRoot: this.root,
      kernel: kernel.root,
      projections: this.projections,
      runtimePlugins: this.runtimePlugins,
      allowDynamicImport: this.contour === "local",
      onError: (pluginName, error) => fail(`pack plugin ${pluginName}`, error),
      onProblems: (problems) => {
        runInAction(() => {
          this.#applyPluginProblems(this.#pluginPackProblem, problems);
        });
      },
    });
    this.#pluginWatchBag.add(this.#packPluginHost);
    this.#pluginWatchBag.add(
      autorun(() => {
        const rows: PackPluginRow[] = [];
        for (const [key, spec] of Object.entries(this.doc.root.plugins)) {
          rows.push({
            pluginName: spec.pluginName.trim() === "" ? key : spec.pluginName,
            enabled: spec.enabled,
            rootPath: spec.rootPath,
            modules: [...spec.modules],
          });
        }
        void runWithPluginArtifactCache(this.pluginCache, () => this.#packPluginHost?.sync(rows));
      }),
    );
    this.#pluginWatchBag.add(internLookedAt(this, this));
    let initialAbi: Promise<void> = Promise.resolve();
    this.#pluginWatchBag.add(
      autorun(() => {
        void this.catalog.compiledRecipes;
        runWithPluginArtifactCache(this.pluginCache, () => {
          this.#syncPluginBots();
          initialAbi = this.#syncPluginAbi();
        });
      }),
    );
    let initialRevisions: Promise<void> = Promise.resolve();
    this.#pluginWatchBag.add(
      reaction(
        () => this.behavior.packages().map((plugin) => `${plugin.name}\0${plugin.root}`),
        (keys) => {
          const enabled = new Set(keys);
          const packages = this.behavior.packages().filter((plugin) => enabled.has(`${plugin.name}\0${plugin.root}`));
          const epoch = ++this.#botRevisionEpoch;
          initialRevisions = runWithPluginArtifactCache(this.pluginCache, () => botRevisions(packages))
            .then((revisions) => {
              if (this.closed || epoch !== this.#botRevisionEpoch) return;
              runInAction(() => {
                this.catalog.botRevisions = revisions;
              });
              return undefined;
            })
            .catch((error: unknown) => fail("plugin bot revisions", error));
        },
        { fireImmediately: true },
      ),
    );
    if (this.contour === "local") {
      this.#reflector = new KernelReflector(this.root, kernel.root, this.runtime.registry, () => {
        runWithPluginArtifactCache(this.pluginCache, () => {
          this.#syncHostAndRuntimePlugins();
          void this.#reconcileOpenProjects().catch((error: unknown) => fail("plugin reflect reconcile", error));
        });
      });
      this.#pluginWatchBag.add(this.#reflector);
      await this.#reflector.ready;
      if (this.closed) return;
      await Promise.all([initialAbi, initialRevisions, this.#packPluginHost.flush()]);
      if (this.closed) return;
      this.#syncHostAndRuntimePlugins();
      this.#bootHomeBots();
      warmCompletionCatalog(this, this);
      this.#homeWatcher = new BotsWatcher(defaultBotsHome(this.root), () => this.#syncHomeBots(true));
      this.#pluginWatchBag.add(this.#homeWatcher);
    } else {
      await Promise.all([initialAbi, initialRevisions, this.#packPluginHost.flush()]);
      if (this.closed) return;
      this.#syncHostAndRuntimePlugins();
      this.#syncHomeBots(false);
      warmCompletionCatalog(this, this);
    }
    this.#syncLocalHomeSkillsScm();
    await this.#syncConnectionsToDbAsync();
    this.#syncPersistentGrantsToDb();
    this.#liveWatchBag.add(
      autorun(() => {
        // Touch reactive connection & live catalog fields so Electric `connections` tracks updates.
        const entries = Object.entries(this.doc.root.connections);
        for (const [, spec] of entries) {
          if (spec == null) continue;
          void spec.name;
          void spec.driver.name;
          void spec.readyState;
          void spec.issue;
          void spec.error;
          void spec.configuration;
          void spec.live.tools;
          void spec.live.models;
          void spec.live.modelCapabilities;
          void spec.live.modelsError;
        }
        if (!this.closed) {
          void this.#syncConnectionsToDbAsync().catch((error: unknown) => fail("connections sync", error));
        }
      }),
    );
    this.#globalHost = new ProjectDaemon(this, this.root, true);
    await this.#globalHost.ready;
    if (this.closed) return;
    const storedWorkspaces = new Set<string>(Object.keys(kernel.root.projects));
    const projectKindsByWorkspace = new Map<string, ProjectKind>();
    for (const row of this.listCachedProjects()) {
      const workspace = row.workspacePath?.trim() || row.projectId;
      if (workspace === "") continue;
      storedWorkspaces.add(workspace);
      projectKindsByWorkspace.set(workspace, row.kind);
    }
    for (const workspace of this.#bootProjectScopeIds) {
      storedWorkspaces.add(workspace);
    }
    const workspacesToHydrate: string[] = [];
    for (const workspace of storedWorkspaces) {
      if (workspace === "" || workspace === this.#globalHost.path) continue;
      const storedKind = projectKindsByWorkspace.get(workspace);
      const mustExistOnDisk = this.contour === "local" && (storedKind === "local" || storedKind === undefined);
      if (mustExistOnDisk && !existsSync(workspace)) continue;
      workspacesToHydrate.push(workspace);
    }
    await runBounded(
      workspacesToHydrate,
      BOOT_HYDRATION_CONCURRENCY,
      () => this.closed,
      async (workspace) => {
        // One unloadable project is that project's failure, not the kernel's.
        await this.project(workspace).ready.catch((error: unknown) => fail(`project ${workspace}`, error));
      },
    );
    if (this.closed) return;
    const prunedSessions = new Set<string>();
    const touchedProjectPaths = new Set<string>();
    runInAction(() => {
      for (const id of Object.keys(kernel.root.sessions)) {
        if (!this.hasStoredSession(id)) {
          prunedSessions.add(id);
          delete kernel.root.sessions[id];
          kernel.root.reconcileAgentRelations(id, []);
        }
      }
      for (const [name, id] of Object.entries(kernel.root.botsRoster)) {
        if (!this.hasStoredSession(id)) {
          prunedSessions.add(id);
          delete kernel.root.botsRoster[name];
        }
      }
      for (const project of [this.#globalHost, ...this.#projects.values()]) {
        if (project?.doc == null) continue;
        let projectTouched = false;
        for (const id of Object.keys(project.root.sessions)) {
          if (!this.hasStoredSession(id)) {
            prunedSessions.add(id);
            delete project.root.sessions[id];
            projectTouched = true;
          }
        }
        for (const [name, id] of Object.entries(project.root.botsRoster)) {
          if (!this.hasStoredSession(id)) {
            prunedSessions.add(id);
            delete project.root.botsRoster[name];
            projectTouched = true;
          }
        }
        if (projectTouched) touchedProjectPaths.add(project.path);
      }
      if (prunedSessions.size > 0) {
        for (const [callId, rel] of Object.entries(kernel.root.agentCalls)) {
          if (prunedSessions.has(rel.callerSessionId) || prunedSessions.has(rel.workerSessionId)) {
            delete kernel.root.agentCalls[callId];
          }
        }
      }
    });
    if (prunedSessions.size > 0) {
      for (const path of touchedProjectPaths) {
        await this.flushProjectDoc(path);
      }
      await this.flushKernel();
    }
    const residentSessionIds = Object.entries(kernel.root.sessions)
      .filter(([, glance]) => glance?.resident === true)
      .map(([id]) => id);
    await runBounded(
      residentSessionIds,
      BOOT_HYDRATION_CONCURRENCY,
      () => this.closed,
      async (id) => {
        await this.attachSession(id).catch((error: unknown) => fail(`resident ${id}`, error));
      },
    );
    // An attach in flight when dispose ran may have registered a daemon after it.
    if (!this.closed) {
      this.#activate();
      if (this.contour === "local" && remoteLoggedIn(this.secrets)) this.#connector?.start();
      if (this.#drains.size > 0) {
        await Promise.allSettled(this.#drains);
      }
    }
  }

  /** Occupancy attach starts after needed replicas are interned. */
  #activate(): void {
    if (this.#activated) return;
    this.#activated = true;
    this.runtime.activate();
    for (const [id, session] of this.runtime.replicaEntries()) {
      this.#watchSessionOccupancy(id, session);
    }
    this.#watchEligibility();
  }

  get connections() {
    return this.doc.root.connections;
  }

  /** Write missing stdlib stems only. Existing files are the operator's. */
  #bootHomeBots(): void {
    const home = defaultBotsHome(this.root);
    mkdirSync(home, { recursive: true });
    for (const record of this.catalog.pluginInstall.plugins.values()) {
      if (!SYSTEM_BOT_PLUGIN_NAMES.has(record.pluginName)) continue;
      for (const bot of record.definition.bots) {
        try {
          writeFileSync(join(home, `${bot.name}.md`), formatBotMarkdown(bot), {
            flag: "wx",
          });
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
          throw error;
        }
      }
    }
    this.#syncHomeBots(false);
  }

  #syncHomeBots(notice: boolean): void {
    const sources = this.contour === "server" ? this.listServerBotSources("kernel", this.kernelId) : [];
    const { recipes, faces, snap } =
      this.contour === "server"
        ? overlayBotSources(sources, this.catalog.compiledRecipes)
        : overlayBotDir(defaultBotsHome(this.root), this.catalog.compiledRecipes);
    if (this.contour === "local") {
      void this.syncLocalScmEntries(
        "kernel",
        this.kernelId,
        "bot",
        [...snap].map(([stem, source]) => ({ name: stem, source })),
      );
    }
    projectBotSpecs(this.doc.root, faces);
    try {
      this.catalog.replaceRecipes(recipes);
    } catch (error) {
      fail("home bots", error);
      return;
    }
    if (notice) {
      const text = botChangeNotice(this.#homeSnapshot, snap);
      if (text !== "") {
        for (const session of this.liveSessionRoots()) queueBotNotice(session, text);
      }
    }
    this.#homeSnapshot = new Map(snap);
  }

  /** Resolves when the home bots watcher is listening (or the ready cap elapses). */
  get homeBotsReady(): Promise<void> {
    return this.#homeWatcher?.ready ?? Promise.resolve();
  }

  liveSessionRoots(): SessionRoot[] {
    const out: SessionRoot[] = [];
    for (const daemon of this.#daemons.values()) {
      if (daemon.interpreting) out.push(daemon.root);
    }
    return out;
  }

  #abiEpoch = 0;

  /** Never rejects: a failed load is a plugin problem, not a daemon crash. */
  async #syncPluginAbi(): Promise<void> {
    try {
      await this.#loadPluginAbi();
    } catch (error) {
      fail("plugin abi", error);
    }
  }

  /**
   * Replace catalog rows that came from a plugin ABI.
   * Host rows stay. An enabled plugin that failed to load keeps its previous
   * rows and tool faces. A plugin that is not enabled drops its non-host rows
   * and tool faces.
   */
  async #loadPluginAbi(): Promise<void> {
    const epoch = ++this.#abiEpoch;
    const problems: PluginProblems = new Map();
    const loaded = await runWithPluginArtifactCache(this.pluginCache, () =>
      pluginAbiCatalog(this.behavior.packages(), this.behavior, problems),
    );
    if (this.closed || epoch !== this.#abiEpoch) return;
    const plugins = new Set(this.behavior.packages().map((plugin) => plugin.name));
    runInAction(() => {
      for (const existingName of [...this.#lastAbiEntriesByPlugin.keys()]) {
        if (!plugins.has(existingName)) {
          this.#lastAbiEntriesByPlugin.delete(existingName);
          this.doc.root.replacePluginTools(existingName, []);
        }
      }
      for (const row of loaded) {
        this.#lastAbiEntriesByPlugin.set(row.plugin, row.entries);
        this.doc.root.replacePluginTools(
          row.plugin,
          row.entries.map((entry) => ({
            name: entry.wireName,
            question: entry.question ?? null,
            effect: entry.effect ?? null,
            caption: entry.caption ?? null,
          })),
        );
      }
      this.catalog.replaceAbiPack([...this.#lastAbiEntriesByPlugin.values()].flat());
      this.#applyPluginProblems(this.#pluginAbiProblem, problems);
    });
    const text = [...problems].map(([plugin, list]) => `${plugin}: ${list.join("; ")}`).join("; ");
    if (text !== "") fail("plugin abi", text);
  }

  #syncPluginBots(): void {
    const problems: PluginProblems = new Map();
    const packages = this.behavior.packages();
    const slotOwners = new Map<string, string[]>();
    for (const pkg of packages) {
      try {
        const manifest = pluginManifestSchema.safeParse(
          JSON.parse(readPluginText(join(pkg.root, "plugin.json"), pkg.immutable)),
        );
        if (manifest.success) {
          for (const slot of manifest.data.extensions["tools.inhuman"].exclusiveSlots) {
            const list = slotOwners.get(slot);
            if (list === undefined) slotOwners.set(slot, [pkg.name]);
            else list.push(pkg.name);
          }
        }
      } catch {
        /* invalid plugin.json is already reported by resolvePackageSurface */
      }
    }
    for (const [slot, owners] of slotOwners) {
      if (owners.length <= 1) continue;
      const msg = `exclusive slot "${slot}" claimed by both ${owners.map((o) => `"${o}"`).join(" and ")}`;
      for (const owner of owners) reportProblem(problems, owner, msg);
    }
    const bots = runWithPluginArtifactCache(this.pluginCache, () => pluginBotRecipes(packages, problems));
    for (const name of this.catalog.replaceSurfaceRecipes(bots.map((row) => row.recipe))) {
      const owner = bots.find((row) => row.recipe.spec.name === name)?.plugin ?? "";
      reportProblem(problems, owner, `bot ${name} is shadowed by a recipe of the same name`);
    }
    runInAction(() => {
      this.#applyPluginProblems(this.#pluginBotProblem, problems);
    });
    this.#syncOpenSessionSkills();
    const text = [...problems].map(([plugin, list]) => `${plugin}: ${list.join("; ")}`).join("; ");
    if (text === this.#pluginBotErrors) return;
    this.#pluginBotErrors = text;
    if (text !== "") fail("plugin bots", text);
  }

  async flushPackPlugins(): Promise<void> {
    await this.#packPluginHost?.flush();
  }

  /** Each channel writes its own sentence, including null; all channels merge onto `plugin.problem`. */
  #applyPluginProblems(channel: Map<string, string>, problems: ReadonlyMap<string, readonly string[]>): void {
    for (const plugin of Object.values(this.doc.root.plugins)) {
      const joined = (problems.get(plugin.pluginName) ?? []).join("; ");
      if (joined === "") channel.delete(plugin.pluginName);
      else channel.set(plugin.pluginName, joined);
      const text = this.#mergedPluginProblem(plugin.pluginName);
      if (plugin.problem !== text) plugin.problem = text;
    }
  }

  #mergedPluginProblem(pluginName: string): string | null {
    const parts = [
      this.#pluginBotProblem.get(pluginName),
      this.#pluginAbiProblem.get(pluginName),
      this.#pluginPackProblem.get(pluginName),
    ].filter((part): part is string => part != null && part !== "");
    return parts.length === 0 ? null : parts.join("; ");
  }

  /** Empty means "not asking for a project". An unknown project reference is refused. */
  #knownProject(project: string | undefined): string | null {
    if (project == null || project.trim() === "") return null;
    const resolved = this.resolveProjectKey(project);
    rpcInvariant(resolved !== undefined, `unknown project ${project.trim()}`, "NOT_FOUND");
    return resolved;
  }

  #reservedSkillCommands(): ReadonlySet<string> {
    const reserved = new Set<string>(HOST_QUEUE_VERBS);
    for (const [key, spec] of Object.entries(this.doc.root.commands)) {
      if (key !== "") reserved.add(key);
      if (spec == null) continue;
      if (spec.verb !== "") reserved.add(spec.verb);
      for (const alias of spec.aliases) {
        if (alias !== "") reserved.add(alias);
      }
    }
    return reserved;
  }

  #skillsHome(): string | null {
    return this.contour === "server" ? null : skillsHome();
  }

  #botDir(scope: "home" | "project", project: string | undefined): string {
    rpcInvariant(this.contour === "local", "bot directory is only available on local contour");
    if (scope === "home") return defaultBotsHome(this.root);
    const path = this.#knownProject(project);
    rpcInvariant(path != null, "project is required");
    return projectBotsDir(path);
  }

  #serverBotScope(
    scope: "home" | "project",
    project: string | undefined,
  ): {
    readonly scmScope: "kernel" | "project";
    readonly scmScopeId: string;
    readonly projectKey?: string;
  } {
    if (scope === "home") return { scmScope: "kernel", scmScopeId: this.kernelId };
    const projectKey = this.#knownProject(project);
    rpcInvariant(projectKey != null, "project is required");
    const liveProject = this.#projects.has(projectKey) ? this.#projects.get(projectKey) : undefined;
    const canonicalId = this.getCachedProject(projectKey)?.projectId ?? liveProject?.projectId ?? projectKey;
    return { scmScope: "project", scmScopeId: canonicalId, projectKey };
  }

  #syncOpenSessionSkills(): void {
    for (const daemon of this.#daemons.values()) {
      daemon.syncSkills();
    }
  }

  listCachedProjects(): ProjectRow[] {
    return [...this.#projectsCache.values()];
  }

  getCachedProject(ref: string): ProjectRow | undefined {
    const direct = this.#projectsCache.get(ref);
    if (direct !== undefined) return direct;
    for (const row of this.#projectsCache.values()) {
      if (row.workspacePath === ref) return row;
    }
    if (this.contour === "local") {
      try {
        if (existsSync(ref)) {
          const resolved = realpathSync(ref);
          for (const row of this.#projectsCache.values()) {
            if (row.workspacePath === resolved) return row;
          }
        }
      } catch {
        // Ignore non-FS / invalid path refs during cache lookup.
      }
    }
    return undefined;
  }

  #staleProjectIdsForRow(row: ProjectRow): string[] {
    if (row.workspacePath === null || row.workspacePath === "") return [];
    const stale: string[] = [];
    for (const existing of this.#projectsCache.values()) {
      if (
        existing.kernelId === row.kernelId &&
        existing.workspacePath === row.workspacePath &&
        existing.projectId !== row.projectId
      ) {
        stale.push(existing.projectId);
      }
    }
    return stale;
  }

  async upsertProjectRow(row: ProjectRowInsert): Promise<void> {
    const normalized = normalizeHarnessRow("projects", row);
    const staleIds = this.#staleProjectIdsForRow(normalized);
    const queueKey =
      normalized.workspacePath != null && normalized.workspacePath !== ""
        ? `scope:${projectScopeId(normalized.workspacePath)}`
        : "meta:projects";
    for (const staleId of staleIds) {
      this.#projectsCache.delete(staleId);
    }
    this.#projectsCache.set(normalized.projectId, normalized);
    await this.#enqueueWrite(queueKey, "project upsert", async () => {
      await this.db.batch((tx) => {
        for (const staleId of staleIds) {
          tx.delete("projects", staleId);
        }
        tx.set("projects", normalized);
      });
    });
  }

  #scopedScmId(scope: "kernel" | "project", scopeId: string, kind: ScmResourceKind, name: string): string {
    return scope === "kernel"
      ? JSON.stringify([this.kernelId, "kernel", kind, name])
      : JSON.stringify([this.kernelId, "project", scopeId, kind, name]);
  }

  #readServerScm(kind: ScmResourceKind, name: string): string | undefined {
    return this.readServerScmRow("kernel", this.kernelId, kind, name)?.source;
  }

  #writeServerScm(kind: ScmResourceKind, name: string, source: string): void {
    void this.writeServerScmRow("kernel", this.kernelId, kind, name, source, { swallowError: true });
  }

  listServerScmRows(scope: "kernel" | "project", scopeId: string, kind: ScmResourceKind): ScmResourceRow[] {
    return [...this.#scmCache.values()]
      .filter(
        (row) => row.kernelId === this.kernelId && row.scope === scope && row.scopeId === scopeId && row.kind === kind,
      )
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  readServerScmRow(
    scope: "kernel" | "project",
    scopeId: string,
    kind: ScmResourceKind,
    name: string,
  ): ScmResourceRow | undefined {
    return this.#scmCache.get(this.#scopedScmId(scope, scopeId, kind, name));
  }

  async writeServerScmRow(
    scope: "kernel" | "project",
    scopeId: string,
    kind: ScmResourceKind,
    name: string,
    source: string,
    options?: { readonly swallowError?: boolean },
  ): Promise<void> {
    const row: ScmResourceRow = {
      id: this.#scopedScmId(scope, scopeId, kind, name),
      kernelId: this.kernelId,
      scope,
      scopeId,
      kind,
      name,
      source,
      sha256: createHash("sha256").update(source).digest("hex"),
      updatedAtMs: Date.now(),
    };
    this.#scmCache.set(row.id, row);
    await this.#enqueueWrite(
      `scm:${row.id}`,
      "scm write",
      () => this.db.set("scm_resources", row).then(() => undefined),
      options,
    );
  }

  async deleteServerScmRow(
    scope: "kernel" | "project",
    scopeId: string,
    kind: ScmResourceKind,
    name: string,
  ): Promise<void> {
    const id = this.#scopedScmId(scope, scopeId, kind, name);
    this.#scmCache.delete(id);
    await this.#enqueueWrite(`scm:${id}`, "scm delete", () =>
      this.db.delete("scm_resources", id).then(() => undefined),
    );
  }

  listPluginSkills(enabledPlugins?: ReadonlySet<string>): readonly DiscoveredSkill[] {
    if (this.doc == null || this.doc.isDestroyed) return [];
    const packages =
      enabledPlugins === undefined
        ? this.behavior.packages()
        : this.behavior.packages().filter((pkg) => enabledPlugins.has(pkg.name));
    return runWithPluginArtifactCache(this.pluginCache, () =>
      resolvePluginSkills(packages).map((row) => ({
        name: row.name,
        description: row.description,
        location: row.location,
        invoke: row.name,
      })),
    );
  }

  readPluginSkillSource(location: string): string | null {
    if (!location.startsWith("plugin://") || this.doc == null || this.doc.isDestroyed) return null;
    return runWithPluginArtifactCache(this.pluginCache, () => {
      const match = resolvePluginSkills(this.behavior.packages()).find((row) => row.location === location);
      return match?.source ?? null;
    });
  }

  listServerSkills(
    projectRef: string | null,
    reserved: ReadonlySet<string> = this.#reservedSkillCommands(),
  ): SkillFile[] {
    const collect = (scope: "project" | "kernel", scopeId: string) =>
      this.listServerScmRows(scope, scopeId, "skill").flatMap((row) => {
        const parsed = parseSkillMarkdown(row.source, row.name);
        if (parsed == null) return [];
        const skillScope = scope === "kernel" ? "home" : "project";
        return [
          {
            name: parsed.name,
            description: parsed.description,
            location: serverSkillLocation(skillScope, scopeId, parsed.name),
            invoke: parsed.name,
          },
        ];
      });
    const projectSkills: ReturnType<typeof collect> = [];
    if (projectRef != null && projectRef.trim() !== "") {
      const projectKey = this.resolveProjectKey(projectRef) ?? projectRef.trim();
      if (this.#globalHost == null || projectKey !== this.#globalHost.path) {
        const liveProject = this.#projects.has(projectKey) ? this.#projects.get(projectKey) : undefined;
        const canonicalId = this.getCachedProject(projectKey)?.projectId ?? liveProject?.projectId ?? projectKey;
        const seenNames = new Set<string>();
        for (const item of collect("project", canonicalId)) {
          seenNames.add(item.name);
          projectSkills.push(item);
        }
        if (canonicalId !== projectKey) {
          for (const item of collect("project", projectKey)) {
            if (!seenNames.has(item.name)) projectSkills.push(item);
          }
        }
      }
    }
    const raw = [...projectSkills, ...collect("kernel", this.kernelId)];
    return qualifySkills(raw, reserved).map((row) => ({
      ...row,
      scope: row.location.startsWith("server://skill/home/") ? ("home" as const) : ("project" as const),
    }));
  }

  readServerSkillSource(location: string): string | null {
    const homePrefix = "server://skill/home/";
    if (location.startsWith(homePrefix)) {
      const name = decodeURIComponent(location.slice(homePrefix.length));
      return this.readServerScmRow("kernel", this.kernelId, "skill", name)?.source ?? null;
    }
    const projectPrefix = "server://skill/project/";
    if (location.startsWith(projectPrefix)) {
      const rest = location.slice(projectPrefix.length);
      const slash = rest.indexOf("/");
      if (slash <= 0) return null;
      const scopeId = decodeURIComponent(rest.slice(0, slash));
      const name = decodeURIComponent(rest.slice(slash + 1));
      const direct = this.readServerScmRow("project", scopeId, "skill", name);
      if (direct !== undefined) return direct.source;
      const key = this.resolveProjectKey(scopeId);
      if (key !== undefined) {
        const canonicalId = this.getCachedProject(key)?.projectId ?? key;
        return (
          this.readServerScmRow("project", canonicalId, "skill", name)?.source ??
          this.readServerScmRow("project", key, "skill", name)?.source ??
          null
        );
      }
      return null;
    }
    return null;
  }

  listServerBotSources(scope: "kernel" | "project", scopeId: string): BotMarkdownSource[] {
    return this.listServerScmRows(scope, scopeId, "bot").map((row) => ({
      stem: row.name,
      label: `server://bot/${scope}/${row.name}`,
      source: row.source,
    }));
  }

  #readServerGrantRows(): GrantRow[] {
    const raw = this.#readServerScm("policy", "grants.json");
    if (raw === undefined) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return parseGrantRows(
        JSON.stringify(Array.isArray(parsed) ? parsed : ((parsed as { rows?: unknown })?.rows ?? [])),
      );
    } catch {
      return [];
    }
  }

  #syncServerReflection(): void {
    let config: ConfigJson | undefined;
    const rawConfig = this.#readServerScm("policy", "config.json");
    if (rawConfig !== undefined) {
      try {
        config = parseConfigJson(JSON.parse(rawConfig));
      } catch (error) {
        config = undefined;
        fail("config.json", error);
      }
    }
    const disabled = new Set<string>();
    if (config !== undefined) {
      for (const [name, policy] of Object.entries(config.plugins)) {
        if (policy.enabled === false) disabled.add(name);
      }
    }
    const grants = this.#readServerGrantRows();
    const grantsJson = grants.length === 0 ? "" : JSON.stringify(grants);
    const compactBody = this.#readServerScm("command", "compact.scm") ?? defaultCompactSource();
    let kvBag: Record<string, string> = {};
    try {
      const state = this.#kernelStateCache;
      kvBag = state !== undefined ? parseKvBag(JSON.parse(state.kvsJson)) : { ...this.doc.root.kvs };
    } catch {
      kvBag = { ...this.doc.root.kvs };
    }
    const packages =
      this.#bundledPlugins ??
      KERNEL_SEED_PACKAGES.flatMap((npmName) => {
        const rootPath = resolveSeedPackageRoot(npmName);
        return rootPath === null ? [] : [{ npmName, rootPath }];
      });
    projectKernelConfigToRoot(this.doc.root, {
      config,
      grantsJson,
      kvBag,
      compactBody,
      compactSource: "scm://kernel/compact.scm",
      inventory: runWithPluginArtifactCache(this.pluginCache, () =>
        readBundledPluginInventory(packages, disabled, { immutable: true }),
      ),
      registry: this.runtime.registry,
    });
    runInAction(() => {
      const clamped = this.clampPermissionMode(this.doc.root.defaultPermissionMode);
      if (this.doc.root.defaultPermissionMode !== clamped) {
        this.doc.root.defaultPermissionMode = clamped;
      }
    });
  }

  #config(): ConfigJson {
    if (this.contour === "server") {
      try {
        const raw = this.#readServerScm("policy", "config.json");
        return parseConfigJson(raw === undefined ? {} : JSON.parse(raw));
      } catch {
        return parseConfigJson({});
      }
    }
    try {
      return parseConfigJson(fs.readJsonSync(join(this.root, "config.json")));
    } catch {
      return parseConfigJson({});
    }
  }

  /** Refuses a second connection to the same endpoint with the same (or no) static token. */
  private rejectDuplicateConnection(
    method: string,
    driver: string,
    settings: Readonly<Record<string, unknown>>,
    secrets: Readonly<Record<string, string>>,
  ): void {
    const stored = Object.fromEntries(
      Object.entries(this.connections).map(([id, spec]) => [
        id,
        { driver: spec.driver.name, settings: settingsBag(spec), secrets: this.secrets.readConnectionSecrets(id) },
      ]),
    );
    const twin = duplicateConnectionOf({ driver, settings, secrets }, stored);
    rpcInvariant(
      twin === null,
      `${method}: already connected as ${twin ?? ""} (same endpoint and token); sign in with OIDC or use another token for a second connection`,
      "CONFLICT",
    );
  }

  adjustConfig(update: (config: ConfigJson) => ConfigJson | void): ConfigJson {
    if (this.contour === "server") {
      const current = this.#config();
      const next = parseConfigJson(update(current) ?? current);
      this.#writeServerScm("policy", "config.json", `${JSON.stringify(next, null, 2)}\n`);
      this.#syncServerReflection();
      if (this.doc != null) this.#syncHostAndRuntimePlugins(next);
      return next;
    }
    const next = adjustJson<ConfigJson>(join(this.root, "config.json"), (raw) => {
      const config = parseConfigJson(raw);
      return parseConfigJson(update(config) ?? config);
    });
    reflectKernel(this.root, this.doc.root, this.runtime.registry);
    if (this.doc != null) this.#syncHostAndRuntimePlugins(next);
    this.#syncPersistentGrantsToDb();
    return next;
  }

  pendingKindFor(workspacePath: string): ProjectKind | undefined {
    return this.#pendingProjectKinds.get(workspacePath);
  }

  pendingProjectIdFor(workspacePath: string): string | undefined {
    return this.#pendingProjectIds.get(workspacePath);
  }

  allRuntimePlugins(): Readonly<Record<string, NormalizedPluginDefinition>> {
    const merged: Record<string, NormalizedPluginDefinition> = {};
    for (const [name, plugin] of Object.entries(HOST_PLUGINS)) {
      merged[name] = plugin.definition;
    }
    for (const [name, record] of this.catalog.pluginInstall.plugins) {
      merged[name] = record.definition;
    }
    for (const [name, plugin] of Object.entries(this.runtimePlugins)) {
      merged[name] = plugin.definition;
    }
    return merged;
  }

  async evaluatePluginPolicyEnrichment(
    call: PolicyEnrichInput,
    enabledPluginNames?: ReadonlySet<string>,
  ): Promise<PolicyEnrichResult> {
    const activeNames = enabledPluginNames ?? this.effectiveEnabledPluginNames();
    let tier: PolicyTier = "allow";
    const reasons: string[] = [];
    const findings: PolicyEnrichFinding[] = [];

    for (const [pluginName, plugin] of Object.entries(this.allRuntimePlugins())) {
      if (!activeNames.has(pluginName)) continue;
      if (this.contour === "server" && SERVER_DISALLOWED_PLUGINS.has(pluginName)) continue;
      if (plugin.enrichPolicy === undefined) continue;
      try {
        const result = await plugin.enrichPolicy(call);
        if (result == null) continue;
        tier = joinTightenOnlyTier(tier, result.tier);
        if (result.reason !== undefined && result.reason.trim() !== "") {
          reasons.push(result.reason.trim());
        }
        if (result.findings !== undefined && result.findings.length > 0) {
          findings.push(...result.findings);
        }
      } catch (error) {
        fail(`policy enrich ${pluginName}`, error);
        tier = joinTightenOnlyTier(tier, "ask");
        const detail = error instanceof Error ? error.message : String(error);
        reasons.push(`${pluginName}: policy enrichment error (${detail})`);
      }
    }

    return {
      ...(tier === "allow" ? {} : { tier }),
      ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
      ...(findings.length > 0 ? { findings } : {}),
    };
  }

  effectiveEnabledPluginNames(config: ConfigJson = this.#config()): Set<string> {
    const enabled = new Set<string>();
    if (this.doc != null) {
      for (const [key, spec] of Object.entries(this.doc.root.plugins)) {
        const name = spec.pluginName.trim() === "" ? key : spec.pluginName;
        if (Object.hasOwn(this.runtimePlugins, name)) continue;
        if (this.contour === "server" && SERVER_DISALLOWED_PLUGINS.has(name)) continue;
        if (spec.enabled) enabled.add(name);
      }
    }
    for (const name of Object.keys(this.runtimePlugins)) {
      if (this.contour === "server" && SERVER_DISALLOWED_PLUGINS.has(name)) continue;
      if (config.plugins[name]?.enabled !== false) {
        enabled.add(name);
      }
    }
    return enabled;
  }

  #syncHostAndRuntimePlugins(config: ConfigJson = this.#config()): void {
    if (this.doc == null || this.doc.isDestroyed) return;
    const enabledSet = this.effectiveEnabledPluginNames(config);
    const runtimeNames = new Set(Object.keys(this.runtimePlugins));
    const candidateRecords: InstalledPluginRecord[] = [];
    for (const [name, plugin] of Object.entries(this.runtimePlugins)) {
      if (!enabledSet.has(name)) continue;
      candidateRecords.push(compilePluginInstall(name, plugin.definition));
    }
    const usedSlots = new Set<string>();
    const usedBots = new Set<string>();
    for (const existing of this.catalog.pluginInstall.plugins.values()) {
      if (runtimeNames.has(existing.pluginName)) continue;
      for (const slot of existing.definition.exclusiveSlots) usedSlots.add(slot);
      for (const recipe of existing.compiledRecipes) usedBots.add(recipe.spec.name);
    }
    const runtimeInstallRecords: InstalledPluginRecord[] = [];
    const activeRuntimeNames = new Set<string>();
    for (const record of candidateRecords) {
      const slotClash = record.definition.exclusiveSlots.find((slot) => usedSlots.has(slot));
      if (slotClash !== undefined) {
        fail(`runtime plugin ${record.pluginName}`, new Error(`exclusive slot "${slotClash}" already claimed`));
        continue;
      }
      const botClash = record.compiledRecipes.find((recipe) => usedBots.has(recipe.spec.name));
      if (botClash !== undefined) {
        fail(`runtime plugin ${record.pluginName}`, new Error(`compiled bot "${botClash.spec.name}" collides`));
        continue;
      }
      for (const slot of record.definition.exclusiveSlots) usedSlots.add(slot);
      for (const recipe of record.compiledRecipes) usedBots.add(recipe.spec.name);
      runtimeInstallRecords.push(record);
      activeRuntimeNames.add(record.pluginName);
    }
    const runtimeEntries = Object.entries(this.runtimePlugins).flatMap(([name, plugin]) =>
      activeRuntimeNames.has(name)
        ? plugin.tools.map((tool) => catalogEntryFromTool(tool, { kind: "pack", pluginName: name }))
        : [],
    );

    runInAction(() => {
      for (const [name, plugin] of Object.entries(this.runtimePlugins)) {
        const pluginEnabled = enabledSet.has(name);
        if (activeRuntimeNames.has(name)) {
          projectPluginSpec(this.doc.root, name, plugin.tools);
        } else {
          this.doc.root.replacePluginTools(name, []);
          delete this.doc.root.pluginSpecs[name];
        }
        const existing = this.doc.root.plugins[name];
        const pluginForeground = config.plugins[name]?.foreground !== false;
        if (existing === undefined) {
          this.doc.root.plugins[name] = new InstalledPlugin({
            pluginName: name,
            description: "",
            sourceNpm: "",
            sourceVersion: "",
            rootPath: "",
            enabled: pluginEnabled,
            foreground: pluginForeground,
            modules: [],
          });
        } else {
          if (existing.pluginName !== name) existing.pluginName = name;
          if (existing.enabled !== pluginEnabled) existing.enabled = pluginEnabled;
          if (existing.foreground !== pluginForeground) existing.foreground = pluginForeground;
        }
      }
      const nextEnabled = [...enabledSet];
      const current = this.doc.root.enabledPlugins;
      const sameEnabled =
        current.length === nextEnabled.length && current.every((value, idx) => value === nextEnabled[idx]);
      if (!sameEnabled) {
        this.doc.root.enabledPlugins = nextEnabled;
      }
      const clampedMode = this.clampPermissionMode(this.doc.root.defaultPermissionMode);
      if (this.doc.root.defaultPermissionMode !== clampedMode) {
        this.doc.root.defaultPermissionMode = clampedMode;
      }
    });

    this.catalog.syncHostAndRuntimePlugins(runtimeNames, runtimeEntries, runtimeInstallRecords);
    this.#syncHomeBots(false);
  }

  async #reconcileOpenProjects(): Promise<void> {
    const seen = new Set<ProjectDaemon>();
    if (this.#globalHost != null && this.#globalHost.doc != null) seen.add(this.#globalHost);
    for (const project of this.#projects.values()) {
      if (project.doc != null) seen.add(project);
    }
    await Promise.all([...seen].map((project) => project.reconcileProjectPlugins()));
  }

  /** Stored grants of project, bot and global scope (`grants.json`). Session grants live on their session. */
  persistentGrants(): GrantRow[] {
    return parseGrantRows(this.doc.root.grantsJson);
  }

  /** Write one more stored grant (a human's "remember", or a settings grant). */
  addPersistentGrant(row: GrantRow): void {
    if (this.contour === "server") {
      const rows = this.#readServerGrantRows();
      this.#writeServerScm("policy", "grants.json", `${JSON.stringify([...rows, row], null, 2)}\n`);
      this.#syncServerReflection();
      this.#syncPersistentGrantsToDb();
      this.#reconcileGrants();
      return;
    }
    adjustJson<GrantRow[]>(join(this.root, "grants.json"), (raw) => {
      const rows = parseGrantRows(JSON.stringify(Array.isArray(raw) ? raw : []));
      return [...rows, row];
    });
    reflectKernel(this.root, this.doc.root, this.runtime.registry);
    this.#syncPersistentGrantsToDb();
    this.#reconcileGrants();
  }

  /** Revoke a stored grant by id, in the kernel file or on a session. Re-floors the unlicensed asks it covered. */
  revokeGrant(id: string, sessionId?: string): boolean {
    let removed = false;
    const rows = this.persistentGrants();
    if (rows.some((row) => row.id === id)) {
      const remaining = rows.filter((row) => row.id !== id);
      if (this.contour === "server") {
        this.#writeServerScm("policy", "grants.json", `${JSON.stringify(remaining, null, 2)}\n`);
        this.#syncServerReflection();
      } else {
        adjustJson<GrantRow[]>(join(this.root, "grants.json"), () => remaining);
        reflectKernel(this.root, this.doc.root, this.runtime.registry);
      }
      this.#syncPersistentGrantsToDb();
      removed = true;
    }
    for (const session of this.liveSessionRoots()) {
      if (sessionId !== undefined && session.sessionId !== sessionId) continue;
      const own = parseGrantRows(session.grantsJson);
      if (!own.some((row) => row.id === id)) continue;
      runInAction(() => session.replaceGrantsJson(JSON.stringify(own.filter((row) => row.id !== id))));
      const sessionDoc = this.sessionDoc(session.sessionId);
      if (sessionDoc !== undefined) {
        void this.#flushSession(sessionDoc).catch((error: unknown) => fail("grant flush", error));
      }
      removed = true;
    }
    if (removed) this.#reconcileGrants();
    return removed;
  }

  /** Drop expired rows from the file so the permissions view stays honest. Returns how many went. */
  sweepGrants(now: number = Date.now()): number {
    const rows = this.persistentGrants();
    const live = rows.filter((row) => row.expiresAtMs === null || row.expiresAtMs > now);
    if (live.length === rows.length) return 0;
    if (this.contour === "server") {
      this.#writeServerScm("policy", "grants.json", `${JSON.stringify(live, null, 2)}\n`);
      this.#syncServerReflection();
    } else {
      adjustJson<GrantRow[]>(join(this.root, "grants.json"), () => live);
      reflectKernel(this.root, this.doc.root, this.runtime.registry);
    }
    this.#syncPersistentGrantsToDb();
    this.#reconcileGrants();
    return rows.length - live.length;
  }

  /** Every live session re-checks which grant covers each ask that is still waiting. */
  #reconcileGrants(): void {
    for (const session of this.liveSessionRoots()) scopes.get(session).reconcileGrants();
  }

  #addGrant(args: {
    readonly kind: "grant" | "ack";
    readonly scope: GrantRow["scope"];
    readonly scopeKey?: string;
    readonly subject: GrantRow["subject"];
    readonly ttlMs?: number;
  }):
    | { readonly ok: true; readonly row: GrantRow }
    | {
        readonly ok: false;
        readonly reason: "fenced-path" | "invalid-scope" | "unknown-session" | "subject-not-allowed";
      } {
    const key = args.scopeKey ?? "";
    // "Any call of this class" is an acknowledgement subject; a grant is never that broad.
    if (args.subject.kind === "class" && args.kind !== "ack") return { ok: false, reason: "subject-not-allowed" };
    if (args.scope !== "global" && key === "") return { ok: false, reason: "invalid-scope" };
    if (
      args.subject.kind === "path" &&
      args.subject.depth === "subtree" &&
      fencedSubtree(args.subject.cluster, args.subject.path)
    ) {
      return { ok: false, reason: "fenced-path" };
    }
    const now = Date.now();
    const row: GrantRow = {
      id: `g-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      ...(args.kind === "ack" ? { kind: "ack" as const } : {}),
      scope: args.scope,
      scopeKey: args.scope === "global" ? "" : key,
      subject: args.subject,
      createdAtMs: now,
      // Grants written in the settings file do not expire unless the caller asks for a TTL.
      expiresAtMs: args.ttlMs === undefined ? null : now + args.ttlMs,
      source: "settings",
      label: grantLabel(args.subject),
    };
    if (args.scope === "session") {
      const session = this.liveSessionRoots().find((root) => root.sessionId === key);
      if (session === undefined) return { ok: false, reason: "unknown-session" };
      runInAction(() => session.replaceGrantsJson(JSON.stringify([...parseGrantRows(session.grantsJson), row])));
      const sessionDoc = this.sessionDoc(session.sessionId);
      if (sessionDoc !== undefined) {
        void this.#flushSession(sessionDoc).catch((error: unknown) => fail("grant flush", error));
      }
      this.#reconcileGrants();
    } else {
      this.addPersistentGrant(row);
    }
    return { ok: true, row };
  }

  adjustKv(update: (bag: Record<string, string>) => Record<string, string> | void): Record<string, string> {
    if (this.contour === "server") {
      let current: Record<string, string> = {};
      try {
        const state = this.#kernelStateCache;
        current = parseKvBag(state !== undefined ? JSON.parse(state.kvsJson) : { ...this.doc?.root.kvs });
      } catch {
        current = parseKvBag({ ...this.doc?.root.kvs });
      }
      const next = parseKvBag(update(current) ?? current);
      const nextState: KernelStateRow = {
        id: this.kernelId,
        kernelId: this.kernelId,
        defaultModel: next.model ?? "",
        permissionMode: this.doc?.root.defaultPermissionMode ?? "manual",
        enabledPluginsJson: JSON.stringify(this.doc?.root.enabledPlugins ?? []),
        kvsJson: JSON.stringify(next),
        remoteStatusJson: JSON.stringify(this.remoteStatus()),
        policyWarningsJson: JSON.stringify(this.#kernelPolicyWarnings()),
        projectionJson:
          this.doc != null
            ? JSON.stringify(this.#buildKernelProjection(this.doc))
            : (this.#kernelStateCache?.projectionJson ?? "{}"),
        updatedAtMs: Date.now(),
      };
      this.#kernelStateCache = nextState;
      void this.#enqueueWrite(
        "meta:kernel_state",
        "kernel state write",
        () => this.#persistKernelStateIfChanged(nextState),
        {
          swallowError: true,
        },
      );
      return next;
    }
    return adjustJson(join(this.root, "kv.json"), (raw) => {
      const bag = parseKvBag(raw);
      return update(bag) ?? bag;
    });
  }

  writeKvs(proposals: readonly KvProposal[]): void {
    this.adjustKv((bag) => {
      applyKv(bag, proposals);
    });
    this.doc.root.applyKvs(proposals);
  }

  rememberModelChoice(connection: string, model: string): void {
    this.doc.root.stampModelUsage(connection, model);
  }

  clampPermissionMode(mode: PermissionMode): PermissionMode {
    return clampPermissionMode(mode, this.allowedPermissionModes);
  }

  isPermissionModeAllowed(mode: PermissionMode): boolean {
    return this.allowedPermissionModes === undefined || this.allowedPermissionModes.includes(mode);
  }

  writeDefaultPermissionMode(policy: PermissionMode): void {
    const clamped = this.clampPermissionMode(policy);
    this.adjustConfig((config) => {
      config.defaultPermissionMode = clamped;
    });
  }

  readonly authorizePlaneSubscribe = (frame: ShapeSubscribeFrame): ShapeSubscribeFrame | null => {
    const requestedKernel = frame.params.kernelId;
    if (requestedKernel !== undefined && requestedKernel !== this.kernelId) {
      return null;
    }
    const withKernel = <T extends ShapeSubscribeFrame>(f: T): T => ({
      ...f,
      params: { ...f.params, kernelId: this.kernelId },
    });
    switch (frame.lane) {
      case "kernel_meta":
        return withKernel(frame);
      case "projects":
        return withKernel(frame);
      case "connections":
        return withKernel(frame);
      case "scope_nodes":
        return withKernel(frame);
      case "session_nodes":
        return withKernel(frame);
      case "active_sessions":
        return withKernel(frame);
      case "recent_sessions":
        return withKernel(frame);
      case "child_sessions":
        return withKernel(frame);
      case "pending_approvals":
        return withKernel(frame);
      case "grants":
        return withKernel(frame);
      case "scm_resources":
        return withKernel(frame);
      case "ui_slots":
        return withKernel(frame);
    }
  };

  scopePlaneHub(): ShapeSource {
    return this.#scopePlaneHub;
  }

  #resolveScopeDoc(scopeId: string): DocumentContainer<any, any> | undefined {
    if (scopeId === KERNEL_SCOPE_ID) {
      return this.doc != null && !this.doc.isDestroyed ? this.doc : undefined;
    }
    if (scopeId.startsWith("project:")) {
      const doc = this.#projectDocs.get(scopeId.slice("project:".length));
      return doc !== undefined && !doc.isDestroyed ? doc : undefined;
    }
    return undefined;
  }

  override accept(
    socket: Duplex,
    request: IncomingMessage,
    head: Buffer,
    wss: WebSocketServer,
    _options?: AcceptOptions,
  ): void {
    acceptPlane(socket, request, head, wss, (plane, connectionId) =>
      attachPlane({
        socket: plane,
        connectionId,
        laneHub: this.scopePlaneHub(),
        room: this.#room,
        authorizeSubscribe: this.authorizePlaneSubscribe,
      }),
    );
  }

  internSession(sessionId: string, session: SessionDocument, daemon?: SessionDaemon): void {
    bindSessionProjections(session.root, this.projections);
    bindWorkerSessionLoader(session.root, {
      peek: (id) => this.sessionDoc(id)?.root,
      load: async (id) => this.sessionDoc(id) ?? (await this.acquireSession(id)),
    });
    this.runtime.intern(sessionId, session);
    this.sessionRoom(sessionId, session.awareness);
    this.#bindSessionFlush(sessionId, session);
    if (daemon != null && daemon.interpreting) this.#daemons.set(sessionId, daemon);
    this.#rememberConversation(sessionId, session);
    this.#watchSessionGlance(sessionId, session);
    runInAction(() => this.#eligibilityEpoch.set(this.#eligibilityEpoch.get() + 1));
    if (this.#activated) this.#watchSessionOccupancy(sessionId, session);
  }

  retainSessionSeat(sessionId: string): () => void {
    runInAction(() => {
      this.#sessionSocketSeats.set(sessionId, (this.#sessionSocketSeats.get(sessionId) ?? 0) + 1);
      this.#eligibilityEpoch.set(this.#eligibilityEpoch.get() + 1);
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.closed) return;
      runInAction(() => {
        const next = (this.#sessionSocketSeats.get(sessionId) ?? 0) - 1;
        if (next <= 0) {
          this.#sessionSocketSeats.delete(sessionId);
        } else {
          this.#sessionSocketSeats.set(sessionId, next);
        }
        this.#eligibilityEpoch.set(this.#eligibilityEpoch.get() + 1);
      });
    };
  }

  #isSessionOccupied(sessionId: string, session?: SessionDocument): boolean {
    const doc = session ?? this.runtime.replica(sessionId);
    return (
      sessionIsOccupied(this.doc.awareness, sessionId) ||
      (this.#sessionSocketSeats.get(sessionId) ?? 0) > 0 ||
      (doc != null && sessionIsOccupied(doc.awareness, sessionId))
    );
  }

  /** Mint-until-first-seat. Dropped on occupancy or park; workers are not conversation roots. */
  reserveAttachment(sessionId: string): void {
    if (this.#isSessionOccupied(sessionId)) {
      this.dropReservation(sessionId);
      return;
    }
    runInAction(() => this.#reservations.add(sessionId));
  }

  dropReservation(sessionId: string): void {
    runInAction(() => this.#reservations.delete(sessionId));
  }

  graphEligibleSessionIds(): ReadonlySet<string> {
    return graphEligibleSessionIds(this.#eligibilitySnapshot());
  }

  foregroundSessionIds(): ReadonlySet<string> {
    const snap = this.#eligibilitySnapshot();
    return graphEligibleSessionIds({ ...snap, resident: new Set(), reserved: new Set(), running: new Set() });
  }

  #eligibilitySnapshot() {
    this.#eligibilityEpoch.get();
    const occupied = new Set<string>();
    const running = new Set<string>();
    for (const id of this.runtime.acquired) {
      if (this.#isSessionOccupied(id)) occupied.add(id);
      const live = this.liveSession(id);
      if (live?.orchestrator.activated === true) {
        for (const turn of live.root.liveTurns) {
          if ((!turn.reducerExited && !turn.completed) || turn.openBackgroundWork.length > 0) {
            running.add(id);
            break;
          }
        }
      }
    }
    return this.runtime.eligibilitySnapshot({
      occupied,
      reserved: new Set(this.#reservations),
      running,
    });
  }

  /** Interpreting daemon for this id, if any. Parked daemons are not live. */
  liveSession(sessionId: string): SessionDaemon | undefined {
    const daemon = this.#daemons.get(sessionId);
    return daemon != null && daemon.interpreting ? daemon : undefined;
  }

  dropDaemon(sessionId: string): void {
    this.#daemons.delete(sessionId);
  }

  /** Synchronous session lookup. Never disk or network I/O. */
  sessionDoc(sessionId: string): SessionDocument | undefined {
    return this.runtime.replica(sessionId);
  }

  sessionRoom(sessionId: string, awareness: SessionDocument["awareness"]): PresenceRoom {
    const held = this.#sessionRooms.get(sessionId);
    if (held != null) return held;
    const room = new PresenceRoom(awareness);
    this.#sessionRooms.set(sessionId, room);
    return room;
  }

  #enqueueWrite<T>(
    channel: string,
    label: string,
    fn: () => Promise<T>,
    options?: { readonly swallowError?: boolean },
  ): Promise<T> {
    const prev = this.#writeChains.get(channel);
    const run = prev === undefined ? fn() : prev.then(fn, fn);
    const drain = run
      .then(
        () => undefined,
        (error: unknown) => {
          if (options?.swallowError) fail(label, error);
        },
      )
      .finally(() => {
        if (this.#writeChains.get(channel) === drain) {
          this.#writeChains.delete(channel);
        }
        this.#drains.delete(drain);
      });
    this.#writeChains.set(channel, drain);
    this.#drains.add(drain);
    return options?.swallowError === true ? (drain as Promise<T>) : run;
  }

  #recordSessionNodeRows(
    sessionId: string,
    rows: readonly { readonly uuid: string }[],
    options?: {
      readonly replaceAll?: boolean;
      readonly deletes?: readonly string[];
      readonly lengths?: ReadonlyMap<string, number>;
    },
  ): void {
    let map = this.#sessionNodeRowLengths.get(sessionId);
    if (options?.replaceAll || map === undefined) {
      map = new Map<string, number>();
      this.#sessionNodeRowLengths.set(sessionId, map);
    }
    if (options?.deletes !== undefined) {
      for (const deletedId of options.deletes) {
        map.delete(deletedId);
      }
    }
    if (options?.lengths !== undefined) {
      for (const [uuid, len] of options.lengths) {
        map.set(uuid, len);
      }
    } else {
      for (const row of rows) {
        map.set(row.uuid, JSON.stringify(row).length);
      }
    }
  }

  #bindScopeFlush(scopeId: string, doc: DocumentContainer<any, any>, afterFlush?: () => void): void {
    const slot = `scope:${scopeId}`;
    if (this.#flushStops.has(slot)) return;
    let scheduled = false;
    const flushNow = (): void => {
      scheduled = false;
      if (this.closed) return;
      void this.#flushScope(scopeId, doc).then(
        () => {
          if (!this.closed) afterFlush?.();
          return undefined;
        },
        (error: unknown) => {
          fail("scope flush", error);
        },
      );
    };
    const unsub = doc.onPatch(() => {
      if (scheduled || this.closed) return;
      scheduled = true;
      queueMicrotask(flushNow);
    });
    this.#flushStops.set(slot, () => {
      scheduled = false;
      unsub();
    });
  }

  #bindSessionFlush(sessionId: string, session: SessionDocument): void {
    const slot = `session:${sessionId}`;
    if (this.#flushStops.has(slot)) return;
    const bag = new DisposableBag();
    let timerActive = false;
    const flushNow = (): void => {
      timerActive = false;
      if (this.closed) return;
      const delta = session.peekNodeDelta();
      if (delta.upserts.length === 0 && delta.deletes.length === 0) return;
      void this.#flushSession(session).catch((error: unknown) => {
        fail("session flush", error);
      });
    };
    bag.add(
      session.onPatch(() => {
        if (timerActive || this.closed) return;
        timerActive = true;
        bag.setTimeout(flushNow, 50, { unref: true });
      }),
    );
    this.#flushStops.set(slot, () => bag.dispose());
  }

  /**
   * Persist the session's nodes and normalized tables in the backing KV store.
   * `force` replaces all stored `session_nodes` rows for this session after pruning unreachable nodes.
   */
  async flushSession(
    session: SessionDocument,
    options?: { readonly force?: boolean; readonly checkpoint?: SessionCheckpoint },
  ): Promise<void> {
    if (options?.checkpoint != null) {
      await this.commitCheckpoint(options.checkpoint, { force: options.force, session });
      return;
    }
    await this.#flushSession(session, options);
  }

  async commitCheckpoint(
    checkpoint: SessionCheckpoint,
    options?: { readonly force?: boolean; readonly session?: SessionDocument },
  ): Promise<SessionReceipt> {
    await this.#enqueueWrite(`session:${checkpoint.sessionId}`, "checkpoint commit", async () => {
      const row = checkpoint.sessionRow;
      const prev =
        this.#sessionsCache.get(checkpoint.sessionId) ??
        (await this.db.get("sessions", checkpoint.sessionId, { kernelId: this.kernelId }));
      const now = Date.now();
      const sessionDoc = options?.session != null && !options.session.isDestroyed ? options.session : undefined;
      const isStale = options?.force !== true && prev !== undefined && prev.revision > checkpoint.revision;
      const nextSessionRow: SessionRow =
        isStale && prev !== undefined
          ? {
              ...prev,
              ...(sessionDoc !== undefined
                ? {
                    ...sessionColumns(sessionDoc.root),
                    revision: Math.max(prev.revision, sessionDoc.revision),
                  }
                : {}),
              lastActiveAtMs: now,
            }
          : {
              sessionId: checkpoint.sessionId,
              kernelId: this.kernelId,
              projectId: row.projectId ?? prev?.projectId ?? "",
              title: row.title ?? prev?.title ?? "",
              workspacePath: row.workspacePath ?? prev?.workspacePath ?? "",
              mode: row.mode ?? prev?.mode ?? "assistant",
              permissionMode: row.permissionMode ?? prev?.permissionMode ?? "manual",
              running: row.running ?? prev?.running ?? false,
              headTurnId: row.headTurnId !== undefined ? row.headTurnId : (prev?.headTurnId ?? null),
              parentSessionId: row.parentSessionId ?? prev?.parentSessionId ?? null,
              parentCallId: row.parentCallId ?? prev?.parentCallId ?? null,
              depth: row.depth || (prev?.depth ?? 0),
              revision: checkpoint.revision,
              createdAtMs: row.createdAtMs ?? prev?.createdAtMs ?? now,
              lastActiveAtMs: row.lastActiveAtMs ?? now,
              archivedAtMs: row.archivedAtMs !== undefined ? row.archivedAtMs : (prev?.archivedAtMs ?? null),
              pendingApprovalCount: prev?.pendingApprovalCount ?? 0,
              isActive:
                (row.archivedAtMs !== undefined ? row.archivedAtMs : (prev?.archivedAtMs ?? null)) === null &&
                ((row.running ?? prev?.running ?? false) || (prev?.pendingApprovalCount ?? 0) > 0),
            };
      const deletedNodeIds =
        isStale && sessionDoc !== undefined
          ? checkpoint.deletedNodeIds.filter((id) => sessionDoc.getNode(id) === undefined)
          : checkpoint.deletedNodeIds;
      const pendingApprovals = isStale
        ? sessionDoc !== undefined
          ? collectPendingApprovals(sessionDoc.root, {
              kernelId: this.kernelId,
              now,
              previousCreatedAt: this.#approvalCreatedAt.get(checkpoint.sessionId),
            })
          : undefined
        : checkpoint.pendingApprovals.map((entry) => ({ ...entry, kernelId: this.kernelId }));
      const sessionGrants =
        sessionDoc !== undefined
          ? parseGrantRows(sessionDoc.root.grantsJson).map((entry) => toStoredGrantRow(this.kernelId, entry))
          : undefined;

      let nodeLengths: Map<string, number> | undefined;
      await this.db.batch((tx) => {
        tx.set("sessions", nextSessionRow);
        nodeLengths = commitSessionNodesInBatch(
          tx,
          checkpoint.sessionId,
          {
            rootId: checkpoint.rootNodeId,
            revision: checkpoint.revision,
            upserts: checkpoint.upsertedNodes,
            deletes: deletedNodeIds,
            replaceAll: options?.force === true,
            monotonicRevision: options?.force !== true,
          },
          this.kernelId,
        );
        if (!isStale) {
          for (const turn of checkpoint.dirtyTurns) {
            tx.set("session_turns", { ...turn, kernelId: this.kernelId });
          }
        }
        if (pendingApprovals !== undefined) {
          tx.retainOnly(
            "pending_approvals",
            { kernelId: this.kernelId, sessionId: checkpoint.sessionId },
            pendingApprovals.map((entry) => entry.approvalId),
          );
          if (pendingApprovals.length > 0) {
            tx.setMany("pending_approvals", pendingApprovals);
          }
        }
        if (sessionGrants !== undefined) {
          tx.retainOnly(
            "grants",
            { kernelId: this.kernelId, sessionId: checkpoint.sessionId },
            sessionGrants.map((entry) => entry.id),
          );
          if (sessionGrants.length > 0) {
            tx.setMany("grants", sessionGrants);
          }
        }
        for (const eff of checkpoint.effectRecords) {
          upsertSessionEffectInBatch(tx, eff, this.kernelId);
        }
      });

      if (pendingApprovals !== undefined) {
        this.#recordApprovalTimes(checkpoint.sessionId, pendingApprovals);
      }

      this.#sessionsCache.set(checkpoint.sessionId, nextSessionRow);
      this.#storedSessionIds.add(checkpoint.sessionId);
      this.#recordSessionNodeRows(checkpoint.sessionId, checkpoint.upsertedNodes, {
        replaceAll: options?.force === true,
        deletes: deletedNodeIds,
        lengths: nodeLengths,
      });
      if (sessionDoc !== undefined) {
        sessionDoc.commitNodeDelta({
          revision: checkpoint.revision,
          upserts: checkpoint.upsertedNodes,
          deletes: deletedNodeIds,
        });
      }
    });

    return {
      sessionId: checkpoint.sessionId,
      incarnation: checkpoint.incarnation,
      revision: checkpoint.revision,
    };
  }

  async flushKernel(options?: { readonly force?: boolean }): Promise<void> {
    if (this.doc == null) return;
    await this.#flushScope(KERNEL_SCOPE_ID, this.doc, { ...options, checkState: true });
  }

  async #flushAllDirtyBeforeCloseAsync(): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const session of this.runtime.replicaValues()) {
      if (session.isDestroyed) continue;
      const delta = session.peekNodeDelta();
      if (delta.upserts.length > 0 || delta.deletes.length > 0) {
        tasks.push(this.#flushSession(session).catch(() => undefined));
      }
    }
    for (const [path, projectDoc] of this.#projectDocs) {
      if (projectDoc.isDestroyed) continue;
      tasks.push(this.#flushScope(projectScopeId(path), projectDoc).catch(() => undefined));
    }
    if (this.doc != null && !this.doc.isDestroyed) {
      tasks.push(this.#flushScope(KERNEL_SCOPE_ID, this.doc, { checkState: true }).catch(() => undefined));
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  #flushAllDirtyBeforeClose(): void {
    for (const session of this.runtime.replicaValues()) {
      if (session.isDestroyed) continue;
      try {
        const delta = session.peekNodeDelta();
        if (delta.upserts.length > 0 || delta.deletes.length > 0) {
          void this.#flushSession(session).catch(() => undefined);
        }
      } catch {
        // Best-effort drain on shutdown; read-only or unbooted DBs must not fail dispose.
      }
    }
    for (const [path, projectDoc] of this.#projectDocs) {
      if (projectDoc.isDestroyed) continue;
      try {
        void this.#flushScope(projectScopeId(path), projectDoc).catch(() => undefined);
      } catch {
        // Ignore shutdown flush failures.
      }
    }
    if (this.doc != null && !this.doc.isDestroyed) {
      try {
        void this.#flushScope(KERNEL_SCOPE_ID, this.doc, { checkState: true }).catch(() => undefined);
      } catch {
        // Ignore shutdown flush failures.
      }
    }
  }

  #isPersistableProjectRoot(root: ProjectRoot): boolean {
    const path = root.path.trim();
    if (path === "") return false;
    if (this.#globalHost != null && path === this.#globalHost.path) return false;
    return root.projectId.trim() !== "" || this.#projects.has(path) || this.getCachedProject(path) !== undefined;
  }

  #prepareProjectRowForBatch(root: ProjectRoot): {
    readonly nextRow: ProjectRow;
    readonly staleIds: readonly string[];
  } {
    const prevRow =
      (root.projectId.trim() !== "" ? this.#projectsCache.get(root.projectId.trim()) : undefined) ??
      (root.path.trim() !== "" ? this.getCachedProject(root.path.trim()) : undefined);
    const trimmedPath = root.path.trim();
    const liveProject =
      trimmedPath !== "" && this.#projects.has(trimmedPath) ? this.#projects.get(trimmedPath) : undefined;
    const repoAuthorizationJson =
      liveProject !== undefined
        ? liveProject.repoAuthorizationJson()
        : root.kind === "local" && root.path.trim() !== ""
          ? readProjectAuthorization(root.path.trim())
          : (prevRow?.repoAuthorizationJson ?? "");
    const warnings = liveProject !== undefined ? liveProject.policyWarnings() : [];
    const nextRow = normalizeHarnessRow(
      "projects",
      projectRowFromRoot(this.kernelId, root, prevRow, {
        repoAuthorizationJson,
        policyWarningsJson: JSON.stringify(warnings),
      }),
    );
    return {
      nextRow,
      staleIds: this.#staleProjectIdsForRow(nextRow),
    };
  }

  #flushScope(
    scopeId: string,
    doc: DocumentContainer<any, any>,
    options?: { readonly force?: boolean; readonly checkState?: boolean },
  ): Promise<void> {
    if (scopeId === KERNEL_SCOPE_ID) {
      return this.#enqueueWrite("meta:kernel_state", "kernel state sync", async () => {
        if (doc.isDestroyed) return;
        const kernelDoc = doc as KernelDocument;
        if (options?.force === true) {
          kernelDoc.pruneUnreachableNodes();
          const capturedRevision = kernelDoc.revision;
          const rows = kernelDoc.toNodeRows();
          const nextState = this.#buildKernelStateRow(kernelDoc);
          this.#kernelStateCache = nextState;
          await this.#persistKernelStateIfChanged(nextState);
          if (!kernelDoc.isDestroyed) {
            kernelDoc.commitSnapshot({
              revision: capturedRevision,
              upserts: rows,
              replaceAll: true,
            });
          }
          return;
        }
        const delta = kernelDoc.peekNodeDelta();
        const hasDelta = delta.upserts.length > 0 || delta.deletes.length > 0;
        if (!hasDelta && options?.checkState !== true) return;
        const nextState = this.#buildKernelStateRow(kernelDoc);
        this.#kernelStateCache = nextState;
        await this.#persistKernelStateIfChanged(nextState);
        if (hasDelta && !kernelDoc.isDestroyed) {
          kernelDoc.commitNodeDelta(delta);
        }
      });
    }

    const syncProjectIfChanged = async (): Promise<void> => {
      if (!(doc.root instanceof ProjectRoot) || !this.#isPersistableProjectRoot(doc.root)) return;
      const prepared = this.#prepareProjectRowForBatch(doc.root);
      const prevRow = this.#projectsCache.get(prepared.nextRow.projectId);
      if (
        prepared.staleIds.length === 0 &&
        prevRow !== undefined &&
        projectRowContentEqual(prevRow, prepared.nextRow)
      ) {
        return;
      }
      await this.db.batch((tx) => {
        for (const staleId of prepared.staleIds) {
          tx.delete("projects", staleId);
        }
        tx.set("projects", prepared.nextRow);
      });
      for (const staleId of prepared.staleIds) {
        this.#projectsCache.delete(staleId);
      }
      this.#projectsCache.set(prepared.nextRow.projectId, prepared.nextRow);
    };

    if (options?.force === true) {
      return this.#enqueueWrite(`scope:${scopeId}`, "scope flush", async () => {
        if (doc.isDestroyed) return;
        doc.pruneUnreachableNodes();
        const capturedRevision = doc.revision;
        const rows = doc.toNodeRows();
        await syncProjectIfChanged();
        if (!doc.isDestroyed) {
          doc.commitSnapshot({
            revision: capturedRevision,
            upserts: rows,
            replaceAll: true,
          });
        }
      });
    }
    return this.#enqueueWrite(`scope:${scopeId}`, "scope flush", async () => {
      if (doc.isDestroyed) return;
      const delta = doc.peekNodeDelta();
      if (delta.upserts.length === 0 && delta.deletes.length === 0) return;
      await syncProjectIfChanged();
      if (!doc.isDestroyed) {
        doc.commitNodeDelta(delta);
      }
    });
  }

  #kernelPolicyWarnings(): string[] {
    if (this.doc == null) return [];
    return layerErrors(this.doc.root.authorizationJson).map((error) => `user layer: ${error}`);
  }

  #serializeCommandSpec(key: string, cmd: ProjectRoot["commands"][string]): KernelCommandView {
    return {
      verb: cmd.verb || key,
      description: cmd.description,
      aliases: [...cmd.aliases],
      source: cmd.source,
      body: cmd.body,
    };
  }

  #serializeBotSpec(key: string, bot: ProjectRoot["bots"][string]): KernelBotView {
    return {
      name: bot.name || key,
      description: bot.description,
      recipeScope: bot.recipeScope,
      keepAlive: bot.keepAlive,
      instructions: typeof bot.instructions === "string" ? bot.instructions : String(bot.instructions ?? ""),
      tools: [...bot.tools],
      invokes: [...bot.invokes],
      reasoningEffort: bot.reasoningEffort ?? null,
      skills: [...bot.skills],
      modelPreferences: [...bot.modelPreferences],
      behaviorJson: bot.behaviorJson ?? null,
      mcpJson: bot.mcpJson,
      error: bot.error ?? null,
    };
  }

  #buildProjectCatalogs(): {
    readonly projectBots: Record<string, Record<string, KernelBotView>>;
    readonly projectCommands: Record<string, Record<string, KernelCommandView>>;
  } {
    const projectBots: Record<string, Record<string, KernelBotView>> = {};
    const projectCommands: Record<string, Record<string, KernelCommandView>> = {};
    for (const [path, projectDoc] of this.#projectDocs) {
      if (this.#globalHost !== undefined && path === this.#globalHost.path) continue;
      if (projectDoc.isDestroyed) continue;
      const root = projectDoc.root;
      const key = root.projectId.trim() || this.getCachedProject(path)?.projectId || projectScopeId(path);
      const botEntries = Object.entries(root.bots);
      if (botEntries.length > 0) {
        const bots: Record<string, KernelBotView> = {};
        for (const [botKey, bot] of botEntries) {
          bots[botKey] = this.#serializeBotSpec(botKey, bot);
        }
        projectBots[key] = bots;
      }
      const commandEntries = Object.entries(root.commands);
      if (commandEntries.length > 0) {
        const commands: Record<string, KernelCommandView> = {};
        for (const [cmdKey, cmd] of commandEntries) {
          commands[cmdKey] = this.#serializeCommandSpec(cmdKey, cmd);
        }
        projectCommands[key] = commands;
      }
    }
    return { projectBots, projectCommands };
  }

  #buildKernelProjection(kernel: KernelDocument): KernelProjection {
    const root = kernel.root;
    const drivers: Record<string, KernelDriverView> = {};
    for (const [key, driver] of Object.entries(root.drivers)) {
      let offers: Record<string, unknown>[] = [];
      try {
        offers = driver.offers
          .filter(
            (entry): entry is Record<string, unknown> =>
              typeof entry === "object" && entry !== null && !Array.isArray(entry),
          )
          .map((entry) => ({ ...entry }));
      } catch {
        offers = [];
      }
      drivers[key] = {
        name: driver.name || key,
        description: driver.description,
        importPath: driver.importPath,
        abilityClaim: [...driver.abilityClaim],
        multiplicity: driver.multiplicity,
        readyState: driver.readyState ?? null,
        error: driver.error,
        offers,
        live: { ...driver.live },
      };
    }

    const connections: Record<string, KernelConnectionView> = {};
    for (const [key, conn] of Object.entries(root.connections)) {
      connections[key] = {
        id: conn.id || key,
        driverName: conn.driver?.name ?? "",
        name: conn.name,
        annotation: conn.annotation,
        readyState: conn.readyState ?? null,
        error: conn.error,
        configuration: { ...conn.configuration },
        live: { ...conn.live },
      };
    }

    const plugins: Record<string, KernelPluginView> = {};
    for (const [key, plugin] of Object.entries(root.plugins)) {
      plugins[key] = {
        pluginName: plugin.pluginName || key,
        description: plugin.description,
        sourceNpm: plugin.sourceNpm,
        sourceVersion: plugin.sourceVersion,
        rootPath: plugin.rootPath,
        enabled: plugin.enabled,
        foreground: plugin.foreground,
        hasForegroundBot: plugin.hasForegroundBot,
        modules: [...plugin.modules],
        installedAt: plugin.installedAt,
        problem: plugin.problem ?? null,
      };
    }

    const pluginTools: Record<string, KernelPluginToolView> = {};
    for (const spec of Object.values(root.pluginSpecs)) {
      for (const [wireName, tool] of Object.entries(spec.tools)) {
        if (wireName === "" || Object.hasOwn(pluginTools, wireName)) continue;
        pluginTools[wireName] = {
          name: tool.name || wireName,
          question: tool.question ?? null,
          effect: tool.effect ?? null,
          caption: tool.caption ?? null,
        };
      }
    }

    const commands: Record<string, KernelCommandView> = {};
    for (const [key, cmd] of Object.entries(root.commands)) {
      commands[key] = this.#serializeCommandSpec(key, cmd);
    }

    const bots: Record<string, KernelBotView> = {};
    for (const [key, bot] of Object.entries(root.bots)) {
      bots[key] = this.#serializeBotSpec(key, bot);
    }

    const agentCalls: Record<string, KernelAgentCallView> = {};
    for (const [callId, rel] of Object.entries(root.agentCalls)) {
      agentCalls[callId] = {
        callId: rel.callId || callId,
        callerSessionId: rel.callerSessionId,
        workerSessionId: rel.workerSessionId,
        spec: rel.spec,
        oneShot: rel.oneShot,
        completed: rel.completed,
      };
    }

    const { projectBots, projectCommands } = this.#buildProjectCatalogs();
    this.#lastProjectCatalogDigest = JSON.stringify({ projectBots, projectCommands });

    return {
      authorizationJson: root.authorizationJson,
      compactStrategy: root.compactStrategy,
      compactTriggers: {
        soft: root.compactTriggers?.soft ?? DEFAULT_COMPACT_TRIGGERS.soft,
        hard: root.compactTriggers?.hard ?? DEFAULT_COMPACT_TRIGGERS.hard,
      },
      compactKeepTurns: root.compactKeepTurns,
      autoModeClassifier: root.autoModeClassifier,
      contextGlowRemaining: root.contextGlowRemaining,
      approvalAskThrottleMs: root.approvalAskThrottleMs,
      speculativePolicyProcessingTools: root.speculativePolicyProcessingTools,
      shellTailBytes: root.shellTailBytes,
      statusline: root.statusline,
      statuslineRefresh: root.statuslineRefresh,
      superKey: root.superKey,
      hideFloorTools: root.hideFloorTools,
      reActLoopIntentDetectedEnabled: root.reActLoopIntentDetectedTrigger?.enabled ?? true,
      retryMaxAttempts: root.retryMaxAttempts,
      retryBackgroundMaxAttempts: root.retryBackgroundMaxAttempts,
      modelsUsage: { ...root.modelsUsage },
      lastUsedConnectionModel: { ...root.lastUsedConnectionModel },
      botsRoster: { ...root.botsRoster },
      drivers,
      connections,
      plugins,
      pluginTools,
      commands,
      bots,
      agentCalls,
      projectBots,
      projectCommands,
    };
  }

  #syncProjectCatalogIfChanged(): void {
    if (this.doc == null || this.doc.isDestroyed) return;
    const digest = JSON.stringify(this.#buildProjectCatalogs());
    if (digest === this.#lastProjectCatalogDigest) return;
    this.#syncKernelStateToDb(this.doc);
  }

  #buildKernelStateRow(kernel: KernelDocument): KernelStateRow {
    const root = kernel.root;
    return {
      id: this.kernelId,
      kernelId: this.kernelId,
      defaultModel: root.kvs.model ?? "",
      permissionMode: root.defaultPermissionMode,
      enabledPluginsJson: JSON.stringify(root.enabledPlugins),
      kvsJson: JSON.stringify(root.kvs),
      remoteStatusJson: JSON.stringify(this.remoteStatus()),
      policyWarningsJson: JSON.stringify(this.#kernelPolicyWarnings()),
      projectionJson: JSON.stringify(this.#buildKernelProjection(kernel)),
      updatedAtMs: Date.now(),
    };
  }

  async #persistKernelStateIfChanged(nextState: KernelStateRow): Promise<void> {
    const digest = kernelStateDigest(nextState);
    if (digest === this.#lastKernelStateDigest) return;
    await this.db.set("kernel_state", nextState);
    this.#lastKernelStateDigest = digest;
  }

  #syncKernelStateToDb(kernel: KernelDocument = this.doc): void {
    const nextState = this.#buildKernelStateRow(kernel);
    this.#kernelStateCache = nextState;
    void this.#enqueueWrite(
      "meta:kernel_state",
      "kernel state sync",
      () => this.#persistKernelStateIfChanged(nextState),
      { swallowError: true },
    );
  }

  #syncKernelStateToDbAsync(kernel: KernelDocument = this.doc): Promise<void> {
    const nextState = this.#buildKernelStateRow(kernel);
    this.#kernelStateCache = nextState;
    return this.#enqueueWrite("meta:kernel_state", "kernel state sync", () =>
      this.#persistKernelStateIfChanged(nextState),
    );
  }

  #recordApprovalTimes(
    sessionId: string,
    rows: ReadonlyArray<{ readonly approvalId: string; readonly createdAtMs: number }>,
  ): void {
    if (rows.length === 0) {
      this.#approvalCreatedAt.delete(sessionId);
      return;
    }
    const next = new Map<string, number>();
    for (const row of rows) {
      next.set(row.approvalId, row.createdAtMs);
    }
    this.#approvalCreatedAt.set(sessionId, next);
  }

  #flushSession(session: SessionDocument, options?: { readonly force?: boolean }): Promise<void> {
    if (session.isDestroyed) return Promise.resolve();
    const sessionId = session.root.sessionId;
    const force = options?.force === true;
    return this.#enqueueWrite(`session:${sessionId}`, "session flush", async () => {
      if (session.isDestroyed) return;
      const root = session.root;
      const now = Date.now();
      const face = sessionColumns(root);
      const pendingApprovals = collectPendingApprovals(root, {
        kernelId: this.kernelId,
        now,
        previousCreatedAt: this.#approvalCreatedAt.get(sessionId),
      });
      const approvalsDigest = pendingApprovals.length === 0 ? "" : JSON.stringify(pendingApprovals);
      const approvalsChanged = force || this.#sessionApprovalsDigest.get(sessionId) !== approvalsDigest;
      const grantsDigest = root.grantsJson;
      const grantsChanged = force || this.#sessionGrantsDigest.get(sessionId) !== grantsDigest;
      const sessionGrants = grantsChanged
        ? parseGrantRows(grantsDigest).map((row) => toStoredGrantRow(this.kernelId, row))
        : [];

      let revision: number;
      let capturedRevision = session.revision;
      let forceRows: SerializedModelRow[] = [];
      let nodeDelta: ModelNodeDelta | undefined;
      if (force) {
        session.pruneUnreachableNodes();
        capturedRevision = session.revision;
        forceRows = session.toNodeRows();
        revision = Math.max(capturedRevision, 1);
      } else {
        nodeDelta = session.peekNodeDelta();
        revision = nodeDelta.revision;
      }
      const hasNodeDelta =
        !force && nodeDelta !== undefined && (nodeDelta.upserts.length > 0 || nodeDelta.deletes.length > 0);

      const prev = this.#sessionsCache.get(sessionId);
      if (!force) {
        revision = Math.max(revision, prev?.revision ?? 0);
      }
      const candidateRow: SessionRow = {
        archivedAtMs: prev?.archivedAtMs ?? null,
        ...face,
        parentSessionId: face.parentSessionId ?? prev?.parentSessionId ?? null,
        parentCallId: face.parentCallId ?? prev?.parentCallId ?? null,
        depth: face.depth || (prev?.depth ?? 0),
        sessionId,
        kernelId: this.kernelId,
        projectId: root.projectId,
        revision,
        createdAtMs: prev?.createdAtMs ?? now,
        lastActiveAtMs: now,
        pendingApprovalCount: prev?.pendingApprovalCount ?? 0,
        isActive:
          (prev?.archivedAtMs ?? null) === null &&
          (face.running || (prev?.pendingApprovalCount ?? 0) > 0),
      };
      const sessionMetaChanged =
        force ||
        prev === undefined ||
        now - prev.lastActiveAtMs >= 5_000 ||
        Object.keys(candidateRow).some((k) => {
          if (k === "lastActiveAtMs" || k === "revision") return false;
          return (
            (candidateRow as unknown as Record<string, unknown>)[k] !== (prev as unknown as Record<string, unknown>)[k]
          );
        });
      const sessionRow: SessionRow = sessionMetaChanged
        ? candidateRow
        : { ...candidateRow, lastActiveAtMs: prev.lastActiveAtMs };

      let nodeLengths: Map<string, number> | undefined;
      if (force || hasNodeDelta || sessionMetaChanged || approvalsChanged || grantsChanged) {
        await this.db.batch((tx) => {
          if (sessionMetaChanged) {
            tx.set("sessions", sessionRow);
          }
          if (force) {
            nodeLengths = commitSessionNodesInBatch(
              tx,
              sessionId,
              {
                rootId: root.uuid,
                revision,
                upserts: forceRows,
                deletes: [],
                replaceAll: true,
              },
              this.kernelId,
            );
          } else if (hasNodeDelta && nodeDelta !== undefined) {
            nodeLengths = commitSessionNodesInBatch(
              tx,
              sessionId,
              { ...nodeDelta, monotonicRevision: true },
              this.kernelId,
            );
          }
          if (approvalsChanged) {
            tx.retainOnly(
              "pending_approvals",
              { kernelId: this.kernelId, sessionId },
              pendingApprovals.map((row) => row.approvalId),
            );
            if (pendingApprovals.length > 0) {
              tx.setMany("pending_approvals", pendingApprovals);
            }
          }
          if (grantsChanged) {
            tx.retainOnly(
              "grants",
              { kernelId: this.kernelId, sessionId },
              sessionGrants.map((row) => row.id),
            );
            if (sessionGrants.length > 0) {
              tx.setMany("grants", sessionGrants);
            }
          }
        });
      }
      if (approvalsChanged) {
        this.#recordApprovalTimes(sessionId, pendingApprovals);
        this.#sessionApprovalsDigest.set(sessionId, approvalsDigest);
      }
      if (grantsChanged) {
        this.#sessionGrantsDigest.set(sessionId, grantsDigest);
      }
      this.#sessionsCache.set(sessionId, sessionRow);
      this.#storedSessionIds.add(sessionId);
      if (force) {
        this.#recordSessionNodeRows(sessionId, forceRows, { replaceAll: true, lengths: nodeLengths });
        if (!session.isDestroyed) {
          session.commitSnapshot({
            revision: capturedRevision,
            upserts: forceRows,
            replaceAll: true,
          });
        }
      } else if (hasNodeDelta && nodeDelta !== undefined) {
        this.#recordSessionNodeRows(sessionId, nodeDelta.upserts, { deletes: nodeDelta.deletes, lengths: nodeLengths });
        if (!session.isDestroyed) {
          session.commitNodeDelta(nodeDelta);
        }
      }
    });
  }

  recordSessionBlob(sessionId: string, blobId: string, _byteSize?: number): void {
    this.#recordedBlobs.add(rowPairId(sessionId, blobId));
    void this.#enqueueWrite(
      `session:${sessionId}`,
      "session blob record",
      () =>
        this.db
          .batch((tx) => {
            insertSessionBlobInBatch(
              tx,
              {
                sessionId,
                kernelId: this.kernelId,
                blobId,
                createdAtMs: Date.now(),
              },
              this.kernelId,
            );
          })
          .then(() => undefined),
      { swallowError: true },
    );
  }

  async hasSessionBlob(sessionId: string, sha256: string): Promise<boolean> {
    if (!SHA256_HEX.test(sha256)) return false;
    const key = rowPairId(sessionId, sha256);
    if (this.#recordedBlobs.has(key)) return true;
    const direct = await this.db.get("session_blobs", key, { kernelId: this.kernelId });
    if (direct !== undefined && direct.kernelId === this.kernelId && direct.sessionId === sessionId) {
      this.#recordedBlobs.add(key);
      return true;
    }
    const rows = await this.db.scan("session_blobs", {
      where: { kernelId: this.kernelId, sessionId, blobId: sha256 },
      limit: 1,
    });
    if (rows.length > 0) {
      this.#recordedBlobs.add(key);
      return true;
    }
    return false;
  }

  readAttachmentBytesSync(sessionId: string, attachmentId: string): Uint8Array | null {
    const doc = this.sessionDoc(sessionId);
    const identity = doc?.root.findSeatedOrStagedAttachment(attachmentId) ?? null;
    const sha256 = identity?.sha256 ?? extractAttachmentSha256(attachmentId);
    if (sha256 !== null) {
      const bytes = this.blobs.readBytes(sha256);
      if (bytes !== null) return bytes;
    }
    return this.attachmentHost?.readAttachmentBytesSync?.(sessionId, attachmentId) ?? null;
  }

  async readSessionVisualAsset(
    sessionId: string,
    visualId: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly mime: string } | null> {
    const live = this.liveSession(sessionId);
    if (live !== undefined) {
      return await live.readVisualAsset(visualId);
    }
    const session = await this.resolveSession(sessionId);
    if (session === undefined) return null;
    return await session.readVisualAsset(visualId);
  }

  async readSessionAttachmentAsset(
    sessionId: string,
    attachmentId: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly mime: string; readonly name: string } | null> {
    const live = this.liveSession(sessionId);
    if (live !== undefined) {
      return await live.readAttachmentAsset(attachmentId);
    }
    const session = await this.resolveSession(sessionId);
    if (session !== undefined) {
      return await session.readAttachmentAsset(attachmentId);
    }
    const fromHost = await this.attachmentHost?.readAttachmentBytes(sessionId, attachmentId);
    if (fromHost == null) return null;
    return { bytes: fromHost.bytes, mime: fromHost.mime, name: fromHost.name ?? "attachment.bin" };
  }

  hasStoredSession(sessionId: string): boolean {
    if (this.runtime.replica(sessionId) != null) return true;
    return this.#storedSessionIds.has(sessionId);
  }

  sessionStoredBytes(sessionId: string): number {
    const map = this.#sessionNodeRowLengths.get(sessionId);
    if (map === undefined) return 0;
    let total = 0;
    for (const len of map.values()) {
      total += len;
    }
    return total;
  }

  async loadSessionNodes(sessionId: string): Promise<LoadedNodeRows | undefined> {
    const loaded = await loadSessionNodesFromKv(this.db, sessionId);
    if (loaded !== undefined) {
      this.#storedSessionIds.add(sessionId);
      this.#recordSessionNodeRows(sessionId, loaded.rows, { replaceAll: true });
    }
    return loaded;
  }

  async mintSessionDocument(sessionId: string, path: string): Promise<SessionDocument> {
    const live = this.runtime.replica(sessionId);
    if (live != null) {
      this.#bindSessionFlush(sessionId, live);
      return live;
    }
    const existingRow = await this.db.get("sessions", sessionId);
    if (existingRow !== undefined && existingRow.kernelId !== this.kernelId) {
      throw new Error(`mintSessionDocument: session ${sessionId} belongs to another kernel`);
    }
    if (existingRow === undefined) {
      const existingNodes = await this.db.scan("session_nodes", { where: { sessionId }, limit: 1 });
      if (existingNodes[0] !== undefined && existingNodes[0].kernelId !== this.kernelId) {
        throw new Error(`mintSessionDocument: session ${sessionId} belongs to another kernel`);
      }
    }
    if (this.hasStoredSession(sessionId) || existingRow !== undefined) {
      if (existingRow !== undefined) {
        this.#sessionsCache.set(sessionId, existingRow);
        this.#storedSessionIds.add(sessionId);
      }
      const loaded = await this.loadSessionNodes(sessionId);
      if (loaded !== undefined) {
        const meta = await loadSessionRuntimeMetaFromKv(this.db, sessionId);
        const restored = SessionDocument.fromNodeRows(loaded.rows, {
          rootId: loaded.rootId,
          sessionId,
          revision: loaded.revision,
          meta,
        });
        this.#bindSessionFlush(sessionId, restored);
        return restored;
      }
    }
    const boot = SessionDocument.create(sessionId, path);
    await this.#flushSession(boot, { force: true });
    this.#bindSessionFlush(sessionId, boot);
    return boot;
  }

  async loadProjectDoc(
    path: string,
    options?: {
      readonly globalHost?: boolean;
      readonly projectId?: string;
      readonly kind?: ProjectKind;
      readonly title?: string;
    },
  ): Promise<{ readonly doc: DocumentContainer<any, any>; readonly existing: boolean }> {
    const scopeId = projectScopeId(path);
    const isGlobalHost = options?.globalHost === true || (this.#globalHost != null && path === this.#globalHost.path);
    const held = this.#projectDocs.get(path);
    if (held !== undefined) {
      this.#bindScopeFlush(scopeId, held, () => this.#syncProjectCatalogIfChanged());
      return { doc: held, existing: true };
    }
    let storedRow: ProjectRow | undefined;
    if (!isGlobalHost) {
      storedRow = this.getCachedProject(path);
      if (storedRow === undefined && options?.projectId !== undefined && options.projectId !== "") {
        storedRow = this.#projectsCache.get(options.projectId) ?? (await this.db.get("projects", options.projectId));
        if (storedRow !== undefined && storedRow.kernelId !== this.kernelId) storedRow = undefined;
      }
      if (storedRow === undefined) {
        const scanned = await this.db.scan("projects", {
          where: { kernelId: this.kernelId, workspacePath: path },
          limit: 1,
        });
        storedRow = scanned[0];
      }
      if (storedRow !== undefined) {
        this.#projectsCache.set(storedRow.projectId, storedRow);
      }
    }
    if (storedRow !== undefined) {
      const restored = ProjectDocument.create(path);
      hydrateProjectRootFromRow(restored.root, storedRow);
      runInAction(() => {
        for (const row of this.#sessionsCache.values()) {
          if (row.parentSessionId !== null) continue;
          const matchesProject =
            (storedRow.projectId !== "" && row.projectId === storedRow.projectId) ||
            (row.workspacePath !== "" && row.workspacePath === path);
          if (matchesProject) {
            restored.root.sessions[row.sessionId] = "";
          }
        }
      });
      restored.commitSnapshot({
        revision: restored.revision,
        upserts: restored.toNodeRows(),
        replaceAll: true,
      });
      this.#projectDocs.set(path, restored);
      this.#bindScopeFlush(scopeId, restored, () => this.#syncProjectCatalogIfChanged());
      return { doc: restored, existing: true };
    }
    // One-time legacy fallback when upgrading a pre-relational DB with no `projects` row for this scope.
    if (!isGlobalHost) {
      const loaded = await loadScopeNodesFromKv(this.db, scopeId, this.kernelId);
      if (loaded !== undefined) {
        const restored = ProjectDocument.fromNodeRows(loaded.rows, {
          rootId: loaded.rootId,
          revision: loaded.revision,
        });
        this.#projectDocs.set(path, restored);
        await this.#flushScope(scopeId, restored, { force: true });
        this.#bindScopeFlush(scopeId, restored, () => this.#syncProjectCatalogIfChanged());
        return { doc: restored, existing: true };
      }
    }
    const boot = ProjectDocument.create(path);
    if (!isGlobalHost) {
      boot.root.configureOverlay({
        projectId: options?.projectId ?? projectScopeId(path),
        kind: options?.kind ?? "local",
        title: options?.title ?? "",
      });
    }
    this.#projectDocs.set(path, boot);
    if (!isGlobalHost) {
      await this.#flushScope(scopeId, boot, { force: true });
    } else {
      boot.commitSnapshot({
        revision: boot.revision,
        upserts: boot.toNodeRows(),
        replaceAll: true,
      });
    }
    this.#bindScopeFlush(scopeId, boot, () => this.#syncProjectCatalogIfChanged());
    return { doc: boot, existing: false };
  }

  /**
   * Hydrate a session replica and pin it. Does not start an interpreter.
   * Undefined only when no such session exists; overload or corruption throws.
   */
  async acquireSession(sessionId: string): Promise<SessionDocument | undefined> {
    const live = this.runtime.replica(sessionId);
    if (live != null) return live;
    const pending = this.#acquiring.get(sessionId);
    if (pending != null) return pending;
    const run = this.#acquireSessionNow(sessionId);
    this.#acquiring.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (this.#acquiring.get(sessionId) === run) this.#acquiring.delete(sessionId);
    }
  }

  async #acquireSessionNow(sessionId: string): Promise<SessionDocument | undefined> {
    const live = this.runtime.replica(sessionId);
    if (live != null) return live;
    if (!this.hasStoredSession(sessionId)) {
      const row = await this.db.get("sessions", sessionId);
      if (row === undefined || row.kernelId !== this.kernelId) return undefined;
      this.#sessionsCache.set(sessionId, row);
      this.#storedSessionIds.add(sessionId);
    }
    const loaded = await this.loadSessionNodes(sessionId);
    if (loaded === undefined) return undefined;
    const meta = await loadSessionRuntimeMetaFromKv(this.db, sessionId);
    const interned = this.runtime.replica(sessionId);
    if (interned != null) return interned;
    const restored = SessionDocument.fromNodeRows(loaded.rows, {
      rootId: loaded.rootId,
      sessionId,
      revision: loaded.revision,
      meta,
    });
    const warmKeys = new Set<string>();
    const blobRows = await this.db.scan("session_blobs", {
      where: { kernelId: this.kernelId, sessionId },
    });
    for (const row of blobRows) {
      warmKeys.add(blobKeyOf(row.blobId));
    }
    for (const item of restored.root.work) {
      if (!(item instanceof SessionTurn)) continue;
      for (const visual of item.visuals) {
        const sha256 = extractVisualSha256(visual.id);
        if (sha256 !== null) warmKeys.add(blobKeyOf(sha256));
      }
      for (const attachment of item.attachments) {
        const sha256 = attachment.sha256 ?? extractAttachmentSha256(attachment.id);
        if (sha256 !== null) warmKeys.add(blobKeyOf(sha256));
        const previewBlobId = attachment.meta?.preview?.blobId;
        if (previewBlobId !== undefined) warmKeys.add(blobKeyOf(previewBlobId));
      }
    }
    for (const raw of Object.values(restored.root.stagedAttachments)) {
      const parsed = parseUserAttachment(raw);
      if (parsed == null) continue;
      const sha256 = parsed.sha256 ?? extractAttachmentSha256(parsed.id);
      if (sha256 !== null) warmKeys.add(blobKeyOf(sha256));
      const previewBlobId = parsed.meta?.preview?.blobId;
      if (previewBlobId !== undefined) warmKeys.add(blobKeyOf(previewBlobId));
    }
    if (warmKeys.size > 0) {
      await this.blobs.warm([...warmKeys]);
    }
    if (this.closed) {
      restored.destroy();
      return undefined;
    }
    this.internSession(sessionId, restored);
    return restored;
  }

  registerProject(project: ProjectDaemon): void {
    if (project.globalHost) return;
    this.#projects.set(project.path, project);
    this.doc.root.registerProject(project.path);
  }

  /** Title tracks `SessionRoot.title`; recency is turn/steer. Liveness is not recency. */
  #watchSessionGlance(sessionId: string, session: SessionDocument): void {
    if (this.#glanceWatch.has(sessionId)) return;
    const stopLens = observeSessionSummary(session, (snap) => {
      this.#upsertSessionGlance(sessionId, snap);
      this.#rememberConversationFromSnap(sessionId, snap);
    });
    const stopHead = reaction(
      () => session.root.head?.uuid ?? "",
      (uuid) => {
        if (uuid === "") return;
        this.#touchSessionGlance(sessionId);
      },
    );
    const stopSteer = reaction(
      () => session.root.steerQueue.length,
      (n, prev) => {
        if (n > (typeof prev === "number" ? prev : 0)) this.#touchSessionGlance(sessionId);
      },
    );
    this.#glanceWatch.set(sessionId, () => {
      stopLens();
      stopHead();
      stopSteer();
    });
  }

  /**
   * Seat awareness × `spec.resident`. Park only on a falling edge so HTTP
   * mint (interned before the first seat) does not drop the connecting client.
   */
  #watchSessionOccupancy(sessionId: string, session?: SessionDocument): void {
    if (this.#occupancyWatch.has(sessionId)) return;
    const stop = reaction(
      () => {
        const occupied = this.#isSessionOccupied(sessionId, session);
        const resident = (session ?? this.runtime.replica(sessionId))?.root.agent.spec.resident === true;
        return { occupied, honor: occupied || resident };
      },
      (state, prev) => {
        if (this.closed) return;
        if (state.occupied) this.dropReservation(sessionId);
        if (state.honor) {
          if (this.liveSession(sessionId) == null && !this.#attaching.has(sessionId)) {
            this.#attaching.add(sessionId);
            void this.attachSession(sessionId)
              .catch((error) => fail("occupancy attach", error))
              .finally(() => this.#attaching.delete(sessionId));
          }
          return;
        }
        if (prev?.honor === true && !this.graphEligibleSessionIds().has(sessionId)) {
          void this.liveSession(sessionId)
            ?.park()
            .catch((error: unknown) => fail("occupancy park", error));
        }
      },
      { fireImmediately: true, equals: comparer.structural },
    );
    this.#occupancyWatch.set(sessionId, stop);
  }

  /** Delegated grants: attach newly eligible workers; park those that lost every root. */
  #watchEligibility(): void {
    if (this.#eligibilityWatched) return;
    this.#eligibilityWatched = true;
    this.#liveWatchBag.add(
      reaction(
        () => {
          const snap = this.#eligibilitySnapshot();
          return [...graphEligibleSessionIds(snap)].sort();
        },
        (now, prev) => {
          if (this.closed) return;
          const graph = new Set(now);
          const wasGraph = new Set(prev);
          for (const id of graph) {
            if (this.closed || this.liveSession(id) != null || this.#attaching.has(id)) continue;
            this.#attaching.add(id);
            void this.attachSession(id)
              .catch((error) => {
                if (!this.closed) fail("eligibility attach", error);
              })
              .finally(() => this.#attaching.delete(id));
          }
          for (const id of wasGraph) {
            if (this.closed || graph.has(id)) continue;
            if (this.#reservations.has(id)) {
              const root = this.sessionDoc(id)?.root;
              if (root != null && !isConversationSession(root)) {
                this.dropReservation(id);
                continue;
              }
            }
            this.#parkIfIneligible(id);
          }
        },
        { fireImmediately: true, equals: comparer.structural },
      ),
    );
  }

  #parkIfIneligible(sessionId: string): void {
    const daemon = this.liveSession(sessionId);
    if (daemon == null) return;
    const scope = daemon.root.agent.spec.recipeScope;
    if (scope === "global" || scope === "project") return;
    void daemon.park().catch((error: unknown) => fail("grant park", error));
  }

  #upsertSessionGlance(sessionId: string, snap: SessionSummary): void {
    this.doc.root.projectSessionGlance(sessionId, snap, Date.now());
  }

  #touchSessionGlance(sessionId: string): void {
    const glance = this.doc.root.sessions[sessionId];
    if (glance == null) return;
    glance.lastMessageAt = Date.now();
  }

  /** Conversation catalog is empty-scope only. Stamp/re-intern retracts a named worker. */
  #rememberConversation(sessionId: string, session: SessionDocument): void {
    this.#rememberConversationFromSnap(sessionId, sessionSummary(session.root));
  }

  #rememberConversationFromSnap(sessionId: string, snap: SessionSummary): void {
    if (snap.path === "") return;
    if (this.#globalHost != null && snap.path === this.#globalHost.path) return;
    if (!this.#projects.has(snap.path)) return;
    const project = this.#projects.get(snap.path);
    if (project.globalHost || project.doc == null) return;
    if (snap.recipeScope === "" && !snap.oneShot) {
      project.root.sessions[sessionId] = "";
    } else {
      delete project.root.sessions[sessionId];
    }
  }

  dropProject(project: ProjectDaemon): void {
    if (this.#projects.has(project.path) && this.#projects.get(project.path) === project) {
      this.#projects.delete(project.path);
    }
  }

  flushProjectDoc(path: string, options?: { readonly force?: boolean }): Promise<void> {
    const projectDoc = this.#projectDocs.get(path);
    if (projectDoc == null || projectDoc.isDestroyed) return Promise.resolve();
    return this.#flushScope(projectScopeId(path), projectDoc, options);
  }

  resolveProjectKey(ref: string | undefined): string | undefined {
    if (ref == null) return undefined;
    const trimmed = ref.trim();
    if (trimmed === "") return undefined;
    if (this.#globalHost != null && trimmed === this.#globalHost.path) return this.#globalHost.path;
    if (this.#projects.has(trimmed)) return trimmed;
    const byId = this.#projectsCache.get(trimmed);
    if (byId !== undefined) {
      return byId.workspacePath != null && byId.workspacePath !== "" ? byId.workspacePath : byId.projectId;
    }
    for (const row of this.#projectsCache.values()) {
      if (row.workspacePath === trimmed) return trimmed;
    }
    if (Object.hasOwn(this.doc.root.projects, trimmed)) return trimmed;
    if (this.contour === "local") {
      try {
        if (existsSync(trimmed)) {
          const resolved = realpathSync(trimmed);
          if (this.#globalHost != null && resolved === this.#globalHost.path) return this.#globalHost.path;
          if (this.#projects.has(resolved)) return resolved;
          for (const row of this.#projectsCache.values()) {
            if (row.workspacePath === resolved) return resolved;
          }
          if (Object.hasOwn(this.doc.root.projects, resolved)) return resolved;
        }
      } catch {
        // Invalid/inaccessible filesystem path falls through to undefined.
      }
    }
    return undefined;
  }

  hasProject(ref: string): boolean {
    return this.resolveProjectKey(ref) !== undefined;
  }

  @disposableGuard
  project(ref: string): ProjectDaemon {
    const resolved = this.resolveProjectKey(ref);
    if (resolved !== undefined) {
      if (this.#globalHost != null && resolved === this.#globalHost.path) return this.#globalHost;
      return this.#projects.get(resolved);
    }
    return this.#projects.get(ref);
  }

  async attachSession(id: string): Promise<SessionDaemon | undefined> {
    if (this.closed) throw new Error("attachSession: disposed");
    const held = this.#daemons.get(id);
    if (held != null && held.interpreting) return held;
    if (held != null) await held.park();
    const root = (this.sessionDoc(id) ?? (await this.acquireSession(id)))?.root;
    if (root == null) return undefined;
    if (root.agent.spec.recipeScope === "global") return this.globalSession(id);
    return this.project(root.path).attachEligible(id);
  }

  /** Write an inbound prompt onto a worker session and register the open Call. */
  async broadcastAgentRequest(
    sessionId: string,
    requestId: string,
    callerSessionId: string,
    prompt: string,
  ): Promise<void> {
    const session = this.sessionDoc(sessionId) ?? (await this.acquireSession(sessionId));
    if (session == null) throw new Error(`worker session ${sessionId} missing`);
    session.root.enqueueAgentRequest(requestId, callerSessionId, asUserPrompt(prompt));
    if (this.liveSession(sessionId) == null) {
      if (session.root.agent.spec.recipeScope === "global") await this.globalSession(sessionId);
      else await this.project(session.root.path).session(sessionId);
    }
  }

  async globalSession(sessionId: string): Promise<SessionDaemon> {
    if (this.#globalHost == null) await this.ready;
    const host = this.#globalHost;
    if (host == null) throw new Error("global host missing");
    return host.session(sessionId);
  }

  /**
   * Park live sessions and let every pending write land, then tear down.
   * A hung honor (an eval blocked on I/O) never parks; the deadline bounds the wait.
   */
  protected override async disposeAsync(): Promise<void> {
    let expired = false;
    const deadlineBag = new DisposableBag();
    const deadline = new Promise<void>((resolve) => {
      deadlineBag.setTimeout(
        () => {
          expired = true;
          resolve();
        },
        this.#shutdownDeadlineMs,
        { unref: true },
      );
    });
    try {
      const stopConnector = this.#connector?.stop().catch(() => undefined) ?? Promise.resolve();
      const disposeSessions = Promise.allSettled(
        [...this.#daemons.values()].map((daemon) => daemon[Symbol.asyncDispose]()),
      );
      const projects = [this.#globalHost, ...this.#projects.values()].filter(
        (project): project is ProjectDaemon => project != null,
      );
      const disposeProjects = Promise.allSettled(projects.map((project) => project[Symbol.asyncDispose]()));
      await Promise.race([Promise.all([stopConnector, disposeSessions, disposeProjects]), deadline]);
      if (!expired) {
        await Promise.race([
          (async () => {
            await this.#flushAllDirtyBeforeCloseAsync();
            while (this.#drains.size > 0 && !expired) {
              await Promise.allSettled(this.#drains);
            }
            for (const flush of [
              () => this.#dbStateStore?.flush(),
              () => this.secrets.flush?.(),
              () => this.blobs.flush(),
            ]) {
              if (expired) break;
              try {
                await flush();
              } catch (error: unknown) {
                fail("kernel dispose flush", error);
              }
            }
          })(),
          deadline,
        ]);
      }
      this.#disposeInternal(true);

      // Final owned resource teardown must also respect the shutdown deadline so a hung
      // S3 upload or database write cannot hang SIGTERM / eviction indefinitely.
      const ownedAsyncClose = (async () => {
        if (this.#ownsBlobs) {
          await this.blobs[Symbol.asyncDispose]().catch((error: unknown) => fail("kernel blobs dispose", error));
        }
        if (this.#ownsSecrets) {
          const asyncDisposeSecrets = this.secrets[Symbol.asyncDispose];
          if (asyncDisposeSecrets !== undefined) {
            await asyncDisposeSecrets.call(this.secrets).catch(() => undefined);
          } else {
            this.secrets[Symbol.dispose]();
          }
        }
        if (this.#ownsDb) {
          await this.db.close().catch(() => undefined);
        }
      })();
      if (expired) {
        if (this.#ownsBlobs) this.blobs[Symbol.dispose]();
        if (this.#ownsSecrets) this.secrets[Symbol.dispose]();
        void ownedAsyncClose.catch(() => undefined);
      } else {
        await Promise.race([ownedAsyncClose, deadline]);
        if (expired) {
          if (this.#ownsBlobs) this.blobs[Symbol.dispose]();
          if (this.#ownsSecrets) this.secrets[Symbol.dispose]();
        }
      }
    } finally {
      deadlineBag.dispose();
    }
    await super.disposeAsync();
  }

  protected override disposeSync(): void {
    this.#disposeInternal(false);
    super.disposeSync();
  }

  #disposeInternal(skipAsyncOwnedClose: boolean): void {
    if (this.#syncCleaned) return;
    this.#syncCleaned = true;
    this.#rpc?.dispose();
    this.#rpc = null;
    this.#liveWatchBag.dispose();
    this.#eligibilityWatched = false;
    void this.#connector?.stop();
    this.#room?.close(1001, "kernel disposed");
    for (const room of this.#sessionRooms.values()) room.close(1001, "kernel disposed");
    this.#sessionRooms.clear();
    this.#glanceWatch.dispose();
    this.#occupancyWatch.dispose();
    for (const daemon of this.#daemons.values()) daemon[Symbol.dispose]();
    this.#globalHost?.[Symbol.dispose]();
    this.#globalHost = undefined;
    for (const project of this.#projects.values()) project[Symbol.dispose]();
    this.#projects.clear();
    this.#flushStops.dispose();
    if (!skipAsyncOwnedClose) {
      this.#flushAllDirtyBeforeClose();
    }
    this.doc?.awareness.destroy();
    this.doc?.destroy();
    for (const session of this.runtime.replicaValues()) {
      session.awareness.destroy();
      session.destroy();
    }
    for (const projectDoc of this.#projectDocs.values()) {
      projectDoc.awareness.destroy();
      projectDoc.destroy();
    }
    this.#projectDocs.clear();
    this.runtime[Symbol.dispose]();
    for (const supersede of this.#oauthHolders.values()) {
      try {
        supersede();
      } catch {
        /* listener may already be closing */
      }
    }
    this.#oauthHolders.clear();
    this.#daemons.clear();
    this.#acquiring.clear();
    this.#reservations.clear();
    this.#sessionSocketSeats.clear();
    this.#activated = false;
    this.#pluginWatchBag.dispose();
    this.#packPluginHost = null;
    this.#homeWatcher = null;
    this.#reflector = null;
    for (const driverPromise of this.#localPluginStorageDrivers.values()) {
      void driverPromise.then((d) => d.close?.()).catch(() => undefined);
    }
    this.#localPluginStorageDrivers.clear();
    if (this.doc != null) disposeKernelConnections(this.doc.root);
    this.catalog[Symbol.dispose]();
    if (this.#ownsBlobs && !skipAsyncOwnedClose) this.blobs[Symbol.dispose]();
    if (this.#ownsVisuals) this.visuals[Symbol.dispose]();
    if (this.#ownsSecrets && !skipAsyncOwnedClose) this.secrets[Symbol.dispose]();
    this.#scopePlaneHub[Symbol.dispose]();
    if (this.#ownsLaneHub) this.laneHub[Symbol.dispose]();
    if (this.#ownsDb && !skipAsyncOwnedClose) void this.db.close().catch(() => undefined);
  }

  #hydrateKernel(
    state: KernelStateRow | undefined,
    projects: readonly ProjectRow[],
    sessions: readonly SessionRow[],
    agentSpecBySession: ReadonlyMap<string, SessionAgentMeta>,
    legacyLoaded?: LoadedNodeRows,
  ): KernelDocument {
    if (state !== undefined) {
      const restored = KernelDocument.bootstrap();
      hydrateKernelRootFromState(restored.root, state, projects, sessions, this.kernelId, agentSpecBySession);
      this.#lastKernelStateDigest = kernelStateDigest(state);
      restored.commitSnapshot({
        revision: restored.revision,
        upserts: restored.toNodeRows(),
        replaceAll: true,
      });
      this.#bindScopeFlush(KERNEL_SCOPE_ID, restored);
      return restored;
    }
    if (legacyLoaded !== undefined) {
      const restored = KernelDocument.fromNodeRows(legacyLoaded.rows, {
        rootId: legacyLoaded.rootId,
        revision: legacyLoaded.revision,
      });
      if (restored.root.kernelId !== this.kernelId) {
        runInAction(() => {
          restored.root.kernelId = this.kernelId;
        });
      }
      void this.#syncKernelStateToDbAsync(restored).catch((error: unknown) => {
        fail("kernel legacy migrate", error);
      });
      this.#bindScopeFlush(KERNEL_SCOPE_ID, restored);
      return restored;
    }
    const boot = KernelDocument.bootstrap();
    runInAction(() => {
      boot.root.kernelId = this.kernelId;
    });
    boot.commitSnapshot({
      revision: boot.revision,
      upserts: boot.toNodeRows(),
      replaceAll: true,
    });
    void this.#syncKernelStateToDbAsync(boot).catch((error: unknown) => {
      fail("kernel boot flush", error);
    });
    this.#bindScopeFlush(KERNEL_SCOPE_ID, boot);
    return boot;
  }
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
