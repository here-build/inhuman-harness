/**
 * Multi-tenant server registry mapping `kernelId` -> pooled `KernelDaemon`.
 *
 * Supports either one shared Agent DB (`HarnessKvStore`) or a per-kernel
 * `resolveStore` factory for database-per-tenant / cluster-sharded isolation in
 * the `"server"` contour while giving each kernel its own secrets vault, blob
 * bucket, visual store, and idle-eviction lifecycle.
 */
import { AsyncDisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";
import { fail } from "@inhuman.tools/harness-commons/diagnostics";
import type { InhumanPlugin } from "@inhuman.tools/plugin-sdk";
import { CommitDiffShapeSource, type HarnessKvStore, type ShapeSource } from "@inhuman.tools/scope-plane";

import type { DriverRegistry } from "#harness/connections/index.js";
import { PluginArtifactCache } from "#harness/extensions/index.js";
import type { DescribeToolCallHook } from "#harness/policy-processor/scope.js";

import type { BlobBucketSync } from "./blobs/bucket.js";
import {
  type KernelClientPolicy,
  KernelDaemon,
  type KernelProviderPolicy,
  type ManagedAuthorizationOptions,
} from "./daemon/kernel/KernelDaemon.js";
import type { AttachmentEnricher, SessionAttachmentHostPort } from "./daemon/session/attachment-host.js";
import type { ImageProcessorPort } from "./daemon/session/image-processor.js";
import type { VisualStorePort } from "./daemon/session/visual-store.js";
import type { SecretsVaultPort } from "./secrets.js";
import type { HarnessUsageEvent } from "./usage-webhook.js";

export type KernelStoreBinding = {
  readonly db: HarnessKvStore;
  readonly laneHub?: ShapeSource;
  readonly ownsDb?: boolean;
  readonly ownsLaneHub?: boolean;
};

export type MultiKernelRegistryOptions = {
  readonly db?: HarnessKvStore;
  readonly ownsDb?: boolean;
  readonly laneHub?: ShapeSource;
  readonly ownsLaneHub?: boolean;
  /** Optional per-kernel store resolver (for database-per-tenant or schema-per-tenant isolation). */
  readonly resolveStore?: (kernelId: string, tenantId: string) => Promise<KernelStoreBinding> | KernelStoreBinding;
  /** Idle TTL after the last lease is released. Values `<= 0` disable timer eviction. */
  readonly idleEvictMs?: number;
  /** Maximum number of resident kernels before evicting LRU idle kernels on acquire. Values `<= 0` are unbounded. */
  readonly maxKernels?: number;
  readonly createSecretsVault?: (kernelId: string, tenantId: string) => SecretsVaultPort;
  readonly createBlobBucket?: (kernelId: string, tenantId: string) => BlobBucketSync;
  readonly createVisualStore?: (kernelId: string, tenantId: string) => VisualStorePort;
  readonly imageProcessor?: ImageProcessorPort;
  readonly attachmentHost?: SessionAttachmentHostPort;
  readonly createAttachmentHost?: (kernelId: string, tenantId: string) => SessionAttachmentHostPort;
  readonly enrichAttachment?: AttachmentEnricher;
  readonly maxAttachmentBytes?: number;
  readonly inlineTextAttachmentMaxBytes?: number;
  readonly createRegistry?: (kernelId: string, tenantId: string) => DriverRegistry;
  readonly bundledPlugins?: ReadonlyArray<{ readonly npmName: string; readonly rootPath: string }>;
  readonly runtimePlugins?: Readonly<Record<string, InhumanPlugin>>;
  readonly pluginCache?: PluginArtifactCache;
  readonly nativeMcpToolConnection?: string;
  readonly nativeMcpToolConnections?: readonly string[];
  readonly managedAuthorization?: ManagedAuthorizationOptions;
  readonly clientPolicy?: KernelClientPolicy;
  readonly providerPolicy?: KernelProviderPolicy;
  readonly defaultSystemPrompt?: string;
  readonly systemPromptByProvider?: Readonly<Record<string, string>>;
  readonly describeToolCall?: DescribeToolCallHook;
  readonly onUsage?: (event: HarnessUsageEvent) => void;
  /** Operator-only allowed internal hostnames, wildcards, or CIDRs on `"server"` contour (#06). */
  readonly egressAllowlist?: readonly string[];
};

export interface KernelLease extends Disposable, AsyncDisposable {
  readonly kernelId: string;
  readonly kernel: KernelDaemon;
}

type ResolvedStore = {
  readonly db: HarnessKvStore;
  readonly laneHub: ShapeSource;
  readonly ownsDb: boolean;
  readonly ownsLaneHub: boolean;
};

type RegistryEntry = {
  readonly kernelId: string;
  readonly kernel: KernelDaemon;
  readonly store: ResolvedStore;
  leases: number;
  lastUsedAtMs: number;
  lastUsedSeq: number;
  lastReleasedAtMs: number;
  idleTimer: NodeJS.Timeout | null;
};

export class MultiKernelRegistry extends AsyncDisposableClass {
  readonly #sharedDb: HarnessKvStore | null;
  readonly #sharedLaneHub: ShapeSource | null;
  readonly #ownsDb: boolean;
  readonly #ownsLaneHub: boolean;
  readonly #idleEvictMs: number;
  readonly #maxKernels: number;
  readonly #options: MultiKernelRegistryOptions;
  readonly #entries = new Map<string, RegistryEntry>();
  readonly #creating = new Map<string, Promise<RegistryEntry>>();
  readonly #evicting = new Map<string, Promise<void>>();
  readonly #boundTenants = new Map<string, string>();
  readonly #pluginCache: PluginArtifactCache;
  #useSeq = 0;

  constructor(options: MultiKernelRegistryOptions) {
    super();
    if (options.db === undefined && options.resolveStore === undefined) {
      throw new Error("MultiKernelRegistry requires either db or resolveStore");
    }
    this.#sharedDb = options.db ?? null;
    this.#ownsDb = options.db !== undefined ? (options.ownsDb ?? false) : false;
    this.#sharedLaneHub = options.laneHub ?? (options.db !== undefined ? new CommitDiffShapeSource(options.db) : null);
    this.#ownsLaneHub = options.db !== undefined ? (options.ownsLaneHub ?? options.laneHub === undefined) : false;
    this.#idleEvictMs = options.idleEvictMs ?? 0;
    this.#maxKernels = options.maxKernels ?? 0;
    this.#options = options;
    this.#pluginCache = options.pluginCache ?? new PluginArtifactCache();
  }

  get db(): HarnessKvStore {
    if (this.#sharedDb === null) {
      throw new Error("MultiKernelRegistry: no shared db configured; read kernel.db via acquire()");
    }
    return this.#sharedDb;
  }

  get laneHub(): ShapeSource {
    if (this.#sharedLaneHub === null) {
      throw new Error("MultiKernelRegistry: no shared laneHub configured; read kernel.laneHub via acquire()");
    }
    return this.#sharedLaneHub;
  }

  get size(): number {
    return this.#entries.size;
  }

  has(kernelId: string): boolean {
    return this.#entries.has(kernelId);
  }

  peek(kernelId: string): KernelDaemon | undefined {
    return this.#entries.get(kernelId)?.kernel;
  }

  activeKernelIds(): string[] {
    return [...this.#entries.keys()];
  }

  /**
   * Bind `kernelId` to `tenantId` for the active lifecycle (#23).
   * Cleared on {@link evict} and registry disposal so idle kernels do not leak memory.
   */
  bindTenant(kernelId: string, tenantId: string): boolean {
    const existing = this.#boundTenants.get(kernelId);
    if (existing !== undefined && existing !== tenantId) return false;
    this.#boundTenants.set(kernelId, tenantId);
    return true;
  }

  hasBoundTenant(kernelId: string): boolean {
    return this.#boundTenants.has(kernelId);
  }

  tenantOf(kernelId: string): string | undefined {
    return this.#boundTenants.get(kernelId);
  }

  @disposableGuard
  async acquire(kernelId: string, options?: { readonly tenantId?: string }): Promise<KernelLease> {
    if (options?.tenantId !== undefined && options.tenantId !== "" && !this.bindTenant(kernelId, options.tenantId)) {
      throw new Error(`MultiKernelRegistry: kernel "${kernelId}" is already bound to another tenant`);
    }
    let entry: RegistryEntry;
    while (true) {
      const evicting = this.#evicting.get(kernelId);
      if (evicting !== undefined) {
        await evicting;
        continue;
      }

      const existing = this.#entries.get(kernelId);
      if (existing !== undefined) {
        entry = existing;
        break;
      }

      let creating = this.#creating.get(kernelId);
      if (creating === undefined) {
        creating = this.#createEntry(kernelId).finally(() => {
          if (this.#creating.get(kernelId) === creating) {
            this.#creating.delete(kernelId);
          }
        });
        this.#creating.set(kernelId, creating);
      }
      entry = await creating;
      if (this.#entries.get(kernelId) === entry) {
        break;
      }
    }

    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.leases += 1;
    entry.lastUsedAtMs = Date.now();
    entry.lastUsedSeq = ++this.#useSeq;

    try {
      await entry.kernel.ready;
    } catch (error) {
      this.#releaseAfterFailedReady(entry);
      throw error;
    }

    if (this.disposed || this.disposing || entry.kernel.closed) {
      this.#releaseLease(entry);
      throw new Error("MultiKernelRegistry: disposed");
    }

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.#releaseLease(entry);
    };

    return {
      kernelId,
      kernel: entry.kernel,
      [Symbol.dispose]: release,
      [Symbol.asyncDispose]: async () => {
        release();
      },
    };
  }

  @disposableGuard
  async withKernel<T>(
    kernelId: string,
    fn: (kernel: KernelDaemon) => Promise<T> | T,
    options?: { readonly tenantId?: string },
  ): Promise<T> {
    const lease = await this.acquire(kernelId, options);
    try {
      return await fn(lease.kernel);
    } finally {
      lease[Symbol.dispose]();
    }
  }

  async evict(kernelId: string, options?: { readonly force?: boolean }): Promise<boolean> {
    const entry = this.#entries.get(kernelId);
    if (entry === undefined) {
      const pending = this.#evicting.get(kernelId);
      if (pending !== undefined) {
        await pending;
        return true;
      }
      return false;
    }
    if (options?.force !== true && !this.#isIdle(entry)) {
      return false;
    }
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    this.#entries.delete(kernelId);
    let evictPromise: Promise<void> | undefined;
    evictPromise = (async () => {
      try {
        try {
          await entry.kernel[Symbol.asyncDispose]();
        } finally {
          await this.#disposeEntryStore(entry.store);
        }
      } finally {
        this.#boundTenants.delete(kernelId);
        if (this.#evicting.get(kernelId) === evictPromise) {
          this.#evicting.delete(kernelId);
        }
      }
    })();
    this.#evicting.set(kernelId, evictPromise);
    await evictPromise;
    return true;
  }

  async evictIdleNow(now?: number): Promise<number> {
    let evicted = 0;
    for (const [kernelId, entry] of [...this.#entries.entries()]) {
      if (!this.#isIdle(entry)) continue;
      if (now !== undefined && this.#idleEvictMs > 0 && now - entry.lastReleasedAtMs < this.#idleEvictMs) {
        continue;
      }
      if (await this.evict(kernelId)) {
        evicted += 1;
      }
    }
    return evicted;
  }

  async #evictLruIfNeeded(incomingKernelId: string): Promise<void> {
    if (this.#maxKernels <= 0) return;
    while (!this.disposed && !this.disposing) {
      let otherCreating = 0;
      for (const id of this.#creating.keys()) {
        if (id !== incomingKernelId) otherCreating += 1;
      }
      if (this.#entries.size + otherCreating < this.#maxKernels) {
        return;
      }
      const candidates = [...this.#entries.values()]
        .filter((entry) => entry.kernelId !== incomingKernelId && this.#isIdle(entry))
        .sort((a, b) => a.lastUsedAtMs - b.lastUsedAtMs || a.lastUsedSeq - b.lastUsedSeq);
      const victim = candidates[0];
      if (victim === undefined) {
        return;
      }
      const evicted = await this.evict(victim.kernelId);
      if (!evicted && this.#isIdle(victim) && this.#entries.get(victim.kernelId) === victim) {
        return;
      }
    }
  }

  async #createEntry(kernelId: string): Promise<RegistryEntry> {
    await this.#evictLruIfNeeded(kernelId);
    if (this.disposed || this.disposing) {
      throw new Error("MultiKernelRegistry: disposed");
    }

    const tenantId = this.#boundTenants.get(kernelId) ?? "local";
    let store: ResolvedStore;
    if (this.#options.resolveStore !== undefined) {
      const binding = await this.#options.resolveStore(kernelId, tenantId);
      store = {
        db: binding.db,
        laneHub: binding.laneHub ?? new CommitDiffShapeSource(binding.db),
        ownsDb: binding.ownsDb ?? false,
        ownsLaneHub: binding.ownsLaneHub ?? binding.laneHub === undefined,
      };
    } else {
      store = {
        db: this.#sharedDb!,
        laneHub: this.#sharedLaneHub!,
        ownsDb: false,
        ownsLaneHub: false,
      };
    }

    if (this.disposed || this.disposing) {
      await this.#disposeEntryStore(store);
      throw new Error("MultiKernelRegistry: disposed");
    }

    const secrets = this.#options.createSecretsVault?.(kernelId, tenantId);
    const blobBucket = this.#options.createBlobBucket?.(kernelId, tenantId);
    const visuals = this.#options.createVisualStore?.(kernelId, tenantId);
    const attachmentHost = this.#options.createAttachmentHost?.(kernelId, tenantId) ?? this.#options.attachmentHost;
    const registry = this.#options.createRegistry?.(kernelId, tenantId);
    const kernel = new KernelDaemon({
      contour: "server",
      tenantId,
      kernelId,
      db: store.db,
      ownsDb: false,
      laneHub: store.laneHub,
      ownsLaneHub: false,
      ...(secrets !== undefined ? { secrets, ownsSecrets: true } : {}),
      ...(blobBucket !== undefined ? { blobBucket, ownsBlobs: true } : {}),
      ...(visuals !== undefined ? { visuals, ownsVisuals: true } : {}),
      ...(attachmentHost !== undefined ? { attachmentHost } : {}),
      ...(this.#options.enrichAttachment !== undefined ? { enrichAttachment: this.#options.enrichAttachment } : {}),
      ...(this.#options.maxAttachmentBytes !== undefined
        ? { maxAttachmentBytes: this.#options.maxAttachmentBytes }
        : {}),
      ...(this.#options.inlineTextAttachmentMaxBytes !== undefined
        ? { inlineTextAttachmentMaxBytes: this.#options.inlineTextAttachmentMaxBytes }
        : {}),
      ...(registry !== undefined ? { registry } : {}),
      ...(this.#options.bundledPlugins !== undefined ? { bundledPlugins: this.#options.bundledPlugins } : {}),
      ...(this.#options.runtimePlugins !== undefined ? { runtimePlugins: this.#options.runtimePlugins } : {}),
      pluginCache: this.#pluginCache,
      ...(this.#options.imageProcessor !== undefined ? { imageProcessor: this.#options.imageProcessor } : {}),
      ...(this.#options.nativeMcpToolConnection !== undefined
        ? { nativeMcpToolConnection: this.#options.nativeMcpToolConnection }
        : {}),
      ...(this.#options.nativeMcpToolConnections !== undefined
        ? { nativeMcpToolConnections: this.#options.nativeMcpToolConnections }
        : {}),
      ...(this.#options.managedAuthorization !== undefined
        ? { managedAuthorization: this.#options.managedAuthorization }
        : {}),
      ...(this.#options.clientPolicy !== undefined ? { clientPolicy: this.#options.clientPolicy } : {}),
      ...(this.#options.providerPolicy !== undefined ? { providerPolicy: this.#options.providerPolicy } : {}),
      ...(this.#options.defaultSystemPrompt !== undefined
        ? { defaultSystemPrompt: this.#options.defaultSystemPrompt }
        : {}),
      ...(this.#options.systemPromptByProvider !== undefined
        ? { systemPromptByProvider: this.#options.systemPromptByProvider }
        : {}),
      ...(this.#options.describeToolCall !== undefined ? { describeToolCall: this.#options.describeToolCall } : {}),
      ...(this.#options.onUsage !== undefined ? { onUsage: this.#options.onUsage } : {}),
      ...(this.#options.egressAllowlist !== undefined ? { egressAllowlist: this.#options.egressAllowlist } : {}),
    });
    const now = Date.now();
    const entry: RegistryEntry = {
      kernelId,
      kernel,
      store,
      leases: 0,
      lastUsedAtMs: now,
      lastUsedSeq: ++this.#useSeq,
      lastReleasedAtMs: now,
      idleTimer: null,
    };
    this.#entries.set(kernelId, entry);
    return entry;
  }

  async #disposeEntryStore(store: ResolvedStore): Promise<void> {
    if (store.ownsLaneHub) {
      store.laneHub[Symbol.dispose]();
    }
    if (store.ownsDb) {
      await store.db.close();
    }
  }

  #isIdle(entry: RegistryEntry): boolean {
    return entry.leases === 0 && entry.kernel.liveSessionRoots().length === 0;
  }

  #releaseAfterFailedReady(entry: RegistryEntry): void {
    entry.leases = Math.max(0, entry.leases - 1);
    if (entry.leases === 0 && this.#entries.get(entry.kernelId) === entry) {
      if (entry.idleTimer !== null) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      this.#entries.delete(entry.kernelId);
      this.#boundTenants.delete(entry.kernelId);
      void entry.kernel[Symbol.asyncDispose]()
        .catch(() => undefined)
        .finally(() => this.#disposeEntryStore(entry.store).catch(() => undefined));
    }
  }

  #scheduleIdleEviction(entry: RegistryEntry): void {
    if (
      entry.leases !== 0 ||
      this.disposed ||
      this.disposing ||
      this.#entries.get(entry.kernelId) !== entry ||
      this.#idleEvictMs <= 0 ||
      entry.idleTimer !== null
    ) {
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      void this.evict(entry.kernelId)
        .then((evicted) => {
          if (
            !evicted &&
            entry.leases === 0 &&
            !this.disposed &&
            !this.disposing &&
            this.#entries.get(entry.kernelId) === entry
          ) {
            this.#scheduleIdleEviction(entry);
          }
          return evicted;
        })
        .catch((error: unknown) => fail(`multi-kernel evict ${entry.kernelId}`, error));
    }, this.#idleEvictMs);
    entry.idleTimer.unref();
  }

  #releaseLease(entry: RegistryEntry): void {
    const now = Date.now();
    entry.leases = Math.max(0, entry.leases - 1);
    entry.lastReleasedAtMs = now;
    entry.lastUsedAtMs = now;
    entry.lastUsedSeq = ++this.#useSeq;
    this.#scheduleIdleEviction(entry);
  }

  protected override async disposeAsync(): Promise<void> {
    if (this.#creating.size > 0) {
      await Promise.allSettled(this.#creating.values());
    }
    for (const entry of this.#entries.values()) {
      if (entry.idleTimer !== null) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
    }
    const activeIds = [...this.#entries.keys()];
    await Promise.allSettled(activeIds.map((id) => this.evict(id, { force: true })));
    if (this.#evicting.size > 0) {
      await Promise.allSettled(this.#evicting.values());
    }
    if (this.#ownsLaneHub && this.#sharedLaneHub !== null) {
      this.#sharedLaneHub[Symbol.dispose]();
    }
    if (this.#ownsDb && this.#sharedDb !== null) {
      await this.#sharedDb.close();
    }
    this.#boundTenants.clear();
  }
}
