import { createHash } from "node:crypto";

import { z } from "zod";

import { runWithEgressPolicy } from "#harness/providers/ssrf.js";

import type { KernelDaemon, KernelProviderPolicy } from "./daemon/kernel/KernelDaemon.js";
import type { MultiKernelRegistry } from "./multi-kernel-registry.js";
import type { PortablePrincipal } from "./portable-server.js";

export const DEFAULT_USER_CONFIG_STALE_MS = 60 * 60 * 1_000; // 1 hour failsafe
export const DEFAULT_CONFIG_NOTIFY_CHANNEL = "harness_config_invalidate";

const pluginToggleSchema = z
  .object({
    enabled: z.boolean().optional(),
    foreground: z.boolean().optional(),
  })
  .strict();

export const declarativeBotSchema = z
  .object({
    name: z.string().trim().min(1),
    description: z.string().optional(),
    instructions: z.string().default(""),
    recipeScope: z.enum(["session", "project", "global"]).optional(),
    tools: z.array(z.string().trim().min(1)).optional(),
    skills: z.array(z.string().trim().min(1)).optional(),
    keepAlive: z.boolean().optional(),
  })
  .strict();

export const providerPolicySchema = z
  .object({
    allowedClientAbilities: z.array(z.string().trim().min(1)).optional(),
    allowedClientDrivers: z.array(z.string().trim().min(1)).optional(),
    managedConnectionIds: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();

export const managedConnectionSchema = z
  .object({
    id: z.string().trim().min(1),
    driver: z.string().trim().min(1),
    name: z.string().trim().min(1).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    secrets: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const userConfigDefaultsSchema = z
  .object({
    model: z.string().nullable().optional(),
    connectionId: z.string().nullable().optional(),
    decisionConnectionId: z.string().nullable().optional(),
    decisionModel: z.string().nullable().optional(),
    embeddingConnectionId: z.string().nullable().optional(),
    embeddingModel: z.string().nullable().optional(),
  })
  .strict();

export const userConfigPayloadSchema = z
  .object({
    systemPrompt: z.string().nullable().optional(),
    systemPromptMode: z.enum(["replace", "append"]).optional(),
    systemPromptByProvider: z.record(z.string(), z.string()).optional(),
    plugins: z.record(z.string(), pluginToggleSchema).optional(),
    bots: z.array(declarativeBotSchema).optional(),
    providerPolicy: providerPolicySchema.optional(),
    connections: z.array(managedConnectionSchema).optional(),
    defaults: userConfigDefaultsSchema.optional(),
  })
  .strict();

export type DeclarativeBotConfig = z.infer<typeof declarativeBotSchema>;
export type UserConfigPayload = z.infer<typeof userConfigPayloadSchema>;

export type ConfigInvalidationTarget = {
  readonly kernelId?: string;
  readonly tenantId?: string;
  readonly all?: boolean;
};

/**
 * Parses a PostgreSQL `NOTIFY` payload into an invalidation target.
 * Accepts JSON (`{"kernelId":"..."}`, `{"tenantId":"..."}`, `{"all":true}`)
 * or plain text (`"*"`, `"tenant:<id>"`, `"<kernelId>"`).
 */
export function parseConfigInvalidationPayload(raw: string | undefined): ConfigInvalidationTarget {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "" || trimmed === "*") return { all: true };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed.all === true) return { all: true };
      const kernelId =
        typeof parsed.kernelId === "string" && parsed.kernelId.trim() !== "" ? parsed.kernelId.trim() : undefined;
      const tenantId =
        typeof parsed.tenantId === "string" && parsed.tenantId.trim() !== "" ? parsed.tenantId.trim() : undefined;
      if (kernelId !== undefined || tenantId !== undefined) {
        return {
          ...(kernelId === undefined ? {} : { kernelId }),
          ...(tenantId === undefined ? {} : { tenantId }),
        };
      }
    } catch {
      // fall through to plain text
    }
  }
  if (trimmed.startsWith("tenant:")) {
    const tenantId = trimmed.slice("tenant:".length).trim();
    return tenantId === "" ? { all: true } : { tenantId };
  }
  return { kernelId: trimmed };
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function mergeProviderPolicy(
  base: KernelProviderPolicy | undefined,
  override: KernelProviderPolicy | undefined,
): KernelProviderPolicy | undefined {
  if (base === undefined && override === undefined) return undefined;
  return {
    ...(base?.allowedClientAbilities !== undefined ? { allowedClientAbilities: base.allowedClientAbilities } : {}),
    ...(base?.allowedClientDrivers !== undefined ? { allowedClientDrivers: base.allowedClientDrivers } : {}),
    ...(base?.managedConnectionIds !== undefined ? { managedConnectionIds: base.managedConnectionIds } : {}),
    ...(override?.allowedClientAbilities !== undefined
      ? { allowedClientAbilities: override.allowedClientAbilities }
      : {}),
    ...(override?.allowedClientDrivers !== undefined ? { allowedClientDrivers: override.allowedClientDrivers } : {}),
    ...(override?.managedConnectionIds !== undefined ? { managedConnectionIds: override.managedConnectionIds } : {}),
  };
}

/**
 * Applies a declarative configuration layer (global defaults or per-user pull payload) to a live `KernelDaemon`.
 */
export async function applyUserConfigToKernel(
  kernel: KernelDaemon,
  payload: UserConfigPayload,
  options?: { readonly baseProviderPolicy?: KernelProviderPolicy },
): Promise<void> {
  await kernel.ready;

  if (
    payload.systemPrompt !== undefined ||
    payload.systemPromptMode !== undefined ||
    payload.systemPromptByProvider !== undefined
  ) {
    kernel.setSystemPromptConfig({
      ...(payload.systemPrompt !== undefined ? { systemPrompt: payload.systemPrompt } : {}),
      ...(payload.systemPromptMode !== undefined ? { mode: payload.systemPromptMode } : {}),
      ...(payload.systemPromptByProvider !== undefined ? { byProvider: payload.systemPromptByProvider } : {}),
    });
  }

  if (payload.providerPolicy !== undefined || options?.baseProviderPolicy !== undefined) {
    kernel.setProviderPolicy(mergeProviderPolicy(options?.baseProviderPolicy, payload.providerPolicy));
  }

  if (payload.plugins !== undefined) {
    for (const [plugin, toggle] of Object.entries(payload.plugins)) {
      const known = kernel.doc.root.plugins[plugin] != null || Object.hasOwn(kernel.runtimePlugins, plugin);
      if (!known) continue;
      await kernel.patchPlugin({
        plugin,
        ...(toggle.enabled === undefined ? {} : { enabled: toggle.enabled }),
        ...(toggle.foreground === undefined ? {} : { foreground: toggle.foreground }),
      });
    }
  }

  if (payload.bots !== undefined) {
    for (const bot of payload.bots) {
      await kernel.upsertBot("home", undefined, bot.name, {
        description: bot.description ?? "",
        instructions: bot.instructions,
        ...(bot.recipeScope === undefined ? {} : { recipeScope: bot.recipeScope }),
        ...(bot.tools === undefined ? {} : { tools: bot.tools }),
        ...(bot.skills === undefined ? {} : { skills: bot.skills }),
        ...(bot.keepAlive === undefined ? {} : { keepAlive: bot.keepAlive }),
      });
    }
  }

  if (payload.connections !== undefined) {
    for (const conn of payload.connections) {
      await kernel.upsertManagedConnection({
        id: conn.id,
        driver: conn.driver,
        ...(conn.name === undefined ? {} : { name: conn.name }),
        ...(conn.settings === undefined ? {} : { settings: conn.settings }),
        ...(conn.secrets === undefined ? {} : { secrets: conn.secrets }),
        ...(conn.enabled === undefined ? {} : { enabled: conn.enabled }),
      });
    }
  }

  if (payload.defaults !== undefined) {
    const patch: Record<string, unknown> = {};
    if (payload.defaults.model !== undefined) patch.defaultModel = payload.defaults.model;
    if (payload.defaults.connectionId !== undefined) patch.defaultConnectionId = payload.defaults.connectionId;
    if (payload.defaults.decisionConnectionId !== undefined) {
      patch.decisionConnectionId = payload.defaults.decisionConnectionId;
    }
    if (payload.defaults.decisionModel !== undefined) patch.decisionModel = payload.defaults.decisionModel;
    if (payload.defaults.embeddingConnectionId !== undefined) {
      patch.embeddingConnectionId = payload.defaults.embeddingConnectionId;
    }
    if (payload.defaults.embeddingModel !== undefined) patch.embeddingModel = payload.defaults.embeddingModel;
    if (Object.keys(patch).length > 0) {
      await kernel.patchConfig(patch);
    }
  }
}

export interface UserConfigPullerOptions {
  /** External HTTP/HTTPS endpoint accepting `POST` JSON `{ tenantId, kernelId, subjectId }`. */
  readonly configUrl?: string;
  /** Optional bearer secret sent to `configUrl`. */
  readonly endpointSecret?: string;
  /** HTTP timeout in ms (default: 5000). */
  readonly timeoutMs?: number;
  /** Stale-while-revalidate TTL in ms (default: 1 hour = 3_600_000). */
  readonly staleTtlMs?: number;
  /** Global declarative defaults applied to every kernel on cold boot before per-user overrides. */
  readonly globalDefaults?: UserConfigPayload;
  /** Base provider policy from global config. */
  readonly baseProviderPolicy?: KernelProviderPolicy;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
  readonly onError?: (kernelId: string, error: unknown) => void;
}

type CacheEntry = {
  payload: UserConfigPayload;
  digest: string;
  fetchedAtMs: number;
  invalidated: boolean;
  principal: PortablePrincipal;
};

/**
 * On-demand per-user configuration puller with Stale-While-Revalidate (1h default failsafe)
 * and instant invalidation (e.g. from PostgreSQL `LISTEN/NOTIFY`).
 *
 * Cold kernels are never woken up by invalidations; they pull fresh on their first request.
 */
export class UserConfigPuller {
  readonly #configUrl: string | undefined;
  readonly #endpointSecret: string | undefined;
  readonly #timeoutMs: number;
  readonly #staleTtlMs: number;
  readonly #globalDefaults: UserConfigPayload | undefined;
  readonly #baseProviderPolicy: KernelProviderPolicy | undefined;
  readonly #fetchImpl: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #onError: ((kernelId: string, error: unknown) => void) | undefined;

  readonly #cache = new Map<string, CacheEntry>();
  readonly #inFlight = new Map<string, Promise<void>>();
  readonly #appliedDigests = new WeakMap<KernelDaemon, string>();
  readonly #globalApplied = new WeakSet<KernelDaemon>();

  constructor(options: UserConfigPullerOptions) {
    const trimmedUrl = options.configUrl?.trim() || undefined;
    if (trimmedUrl !== undefined) {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Invalid configUrl protocol "${parsed.protocol}": expected http: or https:`);
      }
    }
    this.#configUrl = trimmedUrl;
    this.#endpointSecret = options.endpointSecret?.trim() || undefined;
    this.#timeoutMs = Math.max(250, options.timeoutMs ?? 5_000);
    this.#staleTtlMs = Math.max(0, options.staleTtlMs ?? DEFAULT_USER_CONFIG_STALE_MS);
    this.#globalDefaults = options.globalDefaults;
    this.#baseProviderPolicy = options.baseProviderPolicy;
    this.#fetchImpl = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError;
  }

  /**
   * Ensures global defaults and (if configured) per-user config are applied to `kernel`.
   * - Cold kernel: blocks on initial pull so the first turn sees the right config.
   * - Warm kernel with fresh cache: instant no-op.
   * - Warm kernel with stale or invalidated cache: returns immediately (SWR) and refreshes in background.
   */
  async ensureApplied(principal: PortablePrincipal, kernel: KernelDaemon): Promise<void> {
    if (!this.#globalApplied.has(kernel)) {
      this.#globalApplied.add(kernel);
      if (this.#globalDefaults !== undefined) {
        await applyUserConfigToKernel(kernel, this.#globalDefaults, {
          baseProviderPolicy: this.#baseProviderPolicy,
        });
      }
    }

    if (this.#configUrl === undefined) return;

    const kernelId = principal.kernelId;
    const cached = this.#cache.get(kernelId);
    const appliedToThisKernel = this.#appliedDigests.get(kernel);

    if (cached === undefined) {
      // Cold cache: blocking initial pull on first request.
      await this.#refresh(principal, kernel);
      return;
    }

    // Kernel was re-hydrated after eviction while cache entry still existed.
    if (appliedToThisKernel !== cached.digest) {
      if (cached.invalidated || this.#isStale(cached)) {
        await this.#refresh(principal, kernel);
        return;
      }
      await applyUserConfigToKernel(kernel, cached.payload, {
        baseProviderPolicy: this.#baseProviderPolicy,
      });
      this.#appliedDigests.set(kernel, cached.digest);
      return;
    }

    // Warm kernel: stale-while-revalidate in background if TTL expired or invalidated.
    if (cached.invalidated || this.#isStale(cached)) {
      void this.#refresh(principal, kernel).catch((error) => {
        this.#onError?.(kernelId, error);
      });
    }
  }

  /**
   * Marks matching cached entries invalidated.
   * Resident kernels in `registry` are refreshed in background immediately;
   * cold kernels stay cold and will pull fresh on their next request.
   */
  invalidate(target: ConfigInvalidationTarget, registry?: MultiKernelRegistry): number {
    let matched = 0;
    for (const [kernelId, entry] of this.#cache.entries()) {
      const hit =
        target.all === true ||
        (target.kernelId !== undefined && kernelId === target.kernelId) ||
        (target.tenantId !== undefined && entry.principal.tenantId === target.tenantId);
      if (!hit) continue;
      entry.invalidated = true;
      matched += 1;

      const liveKernel = registry?.peek(kernelId);
      if (liveKernel !== undefined && !liveKernel.closed && this.#configUrl !== undefined) {
        void this.#refresh(entry.principal, liveKernel).catch((error) => {
          this.#onError?.(kernelId, error);
        });
      }
    }
    return matched;
  }

  /** Removes cached entries for a purged tenant. */
  evictTenant(tenantId: string): void {
    for (const [kernelId, entry] of this.#cache.entries()) {
      if (entry.principal.tenantId === tenantId) {
        this.#cache.delete(kernelId);
      }
    }
  }

  #isStale(entry: CacheEntry): boolean {
    if (this.#staleTtlMs === 0) return true;
    return this.#now() - entry.fetchedAtMs >= this.#staleTtlMs;
  }

  async #refresh(principal: PortablePrincipal, kernel: KernelDaemon): Promise<void> {
    const kernelId = principal.kernelId;
    const existing = this.#inFlight.get(kernelId);
    if (existing !== undefined) {
      await existing;
      return;
    }
    const run = this.#doFetchAndApply(principal, kernel).finally(() => {
      if (this.#inFlight.get(kernelId) === run) {
        this.#inFlight.delete(kernelId);
      }
    });
    this.#inFlight.set(kernelId, run);
    await run;
  }

  async #doFetchAndApply(principal: PortablePrincipal, kernel: KernelDaemon): Promise<void> {
    if (this.#configUrl === undefined) return;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (this.#endpointSecret !== undefined) {
      headers.authorization = `Bearer ${this.#endpointSecret}`;
    }
    const response = await runWithEgressPolicy(undefined, () =>
      this.#fetchImpl(this.#configUrl!, {
        method: "POST",
        headers,
        body: JSON.stringify({
          tenantId: principal.tenantId,
          kernelId: principal.kernelId,
          ...(principal.subjectId === undefined ? {} : { subjectId: principal.subjectId }),
        }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      }),
    );

    let payload: UserConfigPayload = {};
    if (response.status === 204 || response.status === 404) {
      payload = {};
    } else if (response.status === 200) {
      const rawJson: unknown = await response.json();
      payload = userConfigPayloadSchema.parse(rawJson);
    } else {
      throw new Error(`UserConfigPuller: HTTP ${response.status} from ${this.#configUrl}`);
    }

    const digest = sha256Json(payload);
    this.#cache.set(principal.kernelId, {
      payload,
      digest,
      fetchedAtMs: this.#now(),
      invalidated: false,
      principal,
    });

    if (!kernel.closed && this.#appliedDigests.get(kernel) !== digest) {
      await applyUserConfigToKernel(kernel, payload, {
        baseProviderPolicy: this.#baseProviderPolicy,
      });
      this.#appliedDigests.set(kernel, digest);
    }
  }
}

export interface PgNotifyClientLike {
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
  on(event: "notification", listener: (msg: { readonly channel: string; readonly payload?: string }) => void): unknown;
  on(event: "error", listener: (err: unknown) => void): unknown;
  on(event: "end", listener: () => void): unknown;
}

const SAFE_PG_CHANNEL_RE = /^[a-z_]\w{0,62}$/i;

/**
 * Lightweight PostgreSQL `LISTEN/NOTIFY` subscriber for instant config invalidation.
 * Automatically reconnects on connection drop with bounded backoff.
 */
export async function startPostgresConfigInvalidator(options: {
  readonly createClient: () => PgNotifyClientLike;
  readonly channel?: string;
  readonly onInvalidate: (target: ConfigInvalidationTarget) => void;
  readonly onError?: (error: unknown) => void;
}): Promise<{ readonly close: () => Promise<void> }> {
  const channel = (options.channel ?? DEFAULT_CONFIG_NOTIFY_CHANNEL).trim();
  if (!SAFE_PG_CHANNEL_RE.test(channel)) {
    throw new Error(`Invalid PostgreSQL LISTEN channel "${channel}"`);
  }

  let closed = false;
  let activeClient: PgNotifyClientLike | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let attempt = 0;

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer !== null) return;
    const delayMs = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6));
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect().catch((error) => {
        options.onError?.(error);
        scheduleReconnect();
      });
    }, delayMs);
    reconnectTimer.unref?.();
  };

  const connect = async (): Promise<void> => {
    if (closed) return;
    const client = options.createClient();
    activeClient = client;
    client.on("notification", (msg) => {
      if (msg.channel !== channel) return;
      options.onInvalidate(parseConfigInvalidationPayload(msg.payload));
    });
    client.on("error", (err) => {
      options.onError?.(err);
    });
    client.on("end", () => {
      if (activeClient === client) activeClient = null;
      scheduleReconnect();
    });
    await client.connect();
    await client.query(`LISTEN "${channel}"`);
    attempt = 0;
  };

  await connect();

  return {
    async close(): Promise<void> {
      closed = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const client = activeClient;
      activeClient = null;
      if (client !== null) {
        await client.end().catch(() => {});
      }
    },
  };
}
