/**
 * The class is the driver; an instance is one live MCP Streamable HTTP (or legacy SSE)
 * connection. Load writes tools onto state. Work is handle → resolve → actor.
 * Bearer token lives on this.secrets (secrets.json), not on catalog tools.
 *
 * One Transport `fetch`: handshake while `!bootstrapDone` (401 on the wire),
 * send after `bootstrapDone` (wait then stamp). TFRP refresh lives on this
 * handle when `refresh_token` / `expires_at` exist — not on ExpectationDriver.
 */
import { ConnectionMiss } from "@inhuman.tools/harness-model/expectations/driver";
import { step } from "@inhuman.tools/harness-commons/diagnostics";
import type { McpToolExpectation } from "@inhuman.tools/harness-model";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { action, computed, type IReactionDisposer, observable, runInAction, when } from "mobx";

import {
  accessTokenExpiring,
  mergeSecretBag,
  OIDC_REFRESH_BACKOFF_MS,
  OIDC_REFRESH_MS,
  readSecretBag,
  RefreshGate,
  startFreshnessWatch,
} from "#harness/providers/auth/index.js";
import { harnessFetch } from "#harness/providers/http-agent.js";
import { currentEgressPolicy, runWithEgressPolicy, type EgressPolicy } from "#harness/providers/ssrf.js";
import { resolveUpstreamHeadersForUrl } from "#harness/providers/upstream-headers.js";

import { McpHttpToolActor } from "./actor.js";
import { isMcpEnabled, stampBearer } from "./config.js";
import { type FetchInput, type HeaderInit, wrapFetchFailure } from "./fetch.js";
import { McpDriverConnection } from "./mcp-connection.js";
import { isMcpAuthChallenge, refreshMcpHttpToken } from "./oauth.js";
import { mcpHttpConfigurationSchema, mcpSecretsSchema, type McpHttpConnectionConfig } from "./schemas/mcp.js";

export type LastChallenge = "none" | 401 | 403;

type HttpMcpTransport = StreamableHTTPClientTransport | SSEClientTransport;

export class McpHttpDriverConnection extends McpDriverConnection<McpHttpConnectionConfig> {
  static override configurationSchema = mcpHttpConfigurationSchema;
  static override secretsSchema = mcpSecretsSchema;
  static override configurationLabel = "mcp-http";

  protected override createToolActor(expectation: McpToolExpectation): McpHttpToolActor {
    return new McpHttpToolActor(expectation, this);
  }

  readonly #egressPolicy: EgressPolicy | undefined = currentEgressPolicy();
  #transport: HttpMcpTransport | null = null;
  #tickTimer: ReturnType<typeof setInterval> | null = null;
  #refreshStop: IReactionDisposer | null = null;
  readonly #refreshGate = new RefreshGate();
  @observable accessor #secretRev = 0;
  @observable accessor nowMs = Date.now();
  @observable accessor lastChallenge: LastChallenge = "none";
  @observable accessor refreshFailedAtMs: number | null = null;

  protected readSecrets(): void {
    void this.#secretRev;
  }

  protected secretField(field: string): string | undefined {
    this.readSecrets();
    const value = this.secrets.get(field);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }

  @computed
  get expiring(): boolean {
    this.readSecrets();
    return mcpAccessExpiring(this.secretField("expires_at"), this.nowMs);
  }

  @computed
  get needsAuth(): boolean {
    this.readSecrets();
    if (this.state.auth === "needs-auth") return true;
    if (this.refreshFailedAtMs != null) return true;
    if (this.lastChallenge !== "none" && this.secretField("refresh_token") === undefined) return true;
    return false;
  }

  @computed
  get fresh(): boolean {
    this.readSecrets();
    if (this.needsAuth || this.expiring) return false;
    const token = this.secretField("token") ?? this.secretField("apiKey");
    return token !== undefined || this.lastChallenge === "none";
  }

  @action
  tick(now = Date.now()): void {
    this.nowMs = now;
  }

  @action
  noteChallenge(status: number): void {
    this.lastChallenge = status === 403 ? 403 : 401;
    step(
      `challenge ${status}: connection=${this.connectionId} refreshToken=${this.secretField("refresh_token") === undefined ? "no" : "yes"}`,
    );
  }

  @action
  protected mergeSecrets(next: Record<string, string>): void {
    const updated = mergeSecretBag(this.secrets, next);
    this.#secretRev += 1;
    if (updated !== this.secrets) this.secrets = updated;
  }

  @action
  protected depositSecrets(next: Record<string, string>): void {
    this.lastChallenge = "none";
    this.refreshFailedAtMs = null;
    this.mergeSecrets(next);
  }

  stamp(init?: HeaderInit): Record<string, string> {
    const upstream = resolveUpstreamHeadersForUrl(this.settings.url);
    const mergedSettingsHeaders =
      Object.keys(upstream).length > 0 ? { ...this.settings.headers, ...upstream } : this.settings.headers;
    return stampBearer(this.secrets, mergedSettingsHeaders, init);
  }

  async handshakeFetch(input: FetchInput, init?: RequestInit, signal?: AbortSignal): Promise<Response> {
    const policy = currentEgressPolicy() ?? this.#egressPolicy;
    return runWithEgressPolicy(policy, () =>
      harnessFetch(input, {
        ...init,
        headers: this.stamp(init?.headers),
        signal: signal ?? init?.signal,
      }),
    );
  }

  async authorizedFetch(input: FetchInput, init?: RequestInit, signal?: AbortSignal): Promise<Response> {
    const waitSignal = signal ?? init?.signal ?? undefined;
    const started = Date.now();
    const sendReady = (): boolean =>
      (this.readyState === "ready" && this.fresh) || this.needsAuth || this.readyState === "failed";
    try {
      await (waitSignal === undefined ? when(sendReady) : when(sendReady, { signal: waitSignal }));
    } catch (error) {
      if (waitSignal?.reason instanceof ConnectionMiss) throw waitSignal.reason;
      throw error;
    }
    step(`wait-fresh: connection=${this.connectionId} ms=${Date.now() - started}`);
    if (this.needsAuth) {
      throw new ConnectionMiss("needs-auth", `connection ${this.connectionId} needs auth`);
    }
    if (this.readyState === "failed" || !this.fresh) {
      throw new ConnectionMiss("not-ready", `connection ${this.connectionId} is not send-ready`);
    }
    const policy = currentEgressPolicy() ?? this.#egressPolicy;
    const res = await runWithEgressPolicy(policy, () =>
      harnessFetch(input, {
        ...init,
        headers: this.stamp(init?.headers),
        signal: waitSignal,
      }),
    );
    if (res.status === 401 || res.status === 403) {
      runInAction(() => {
        this.noteChallenge(res.status);
      });
    }
    return res;
  }

  readonly #transportFetch = (input: FetchInput, init?: RequestInit): Promise<Response> =>
    this.bootstrapDone ? this.authorizedFetch(input, init) : this.handshakeFetch(input, init);

  override async bootstrap(): Promise<void> {
    this.#startClock();
    this.startFreshnessWatch();
    if (!isMcpEnabled(this.settings)) {
      this.state.tools = [];
      this.state.auth = undefined;
      return;
    }
    const endpoint = new URL(this.settings.url);
    const streamable = new StreamableHTTPClientTransport(endpoint, {
      fetch: this.#transportFetch as typeof fetch,
    });
    this.#bindClose(streamable);

    let client;
    try {
      client = await this.connectMcpClient(streamable);
      this.#transport = streamable;
    } catch (error) {
      await streamable.close().catch(() => undefined);
      if (error instanceof StreamableHTTPError && (error.code === 404 || error.code === 405)) {
        const sse = new SSEClientTransport(endpoint, {
          fetch: this.#transportFetch as typeof fetch,
        });
        this.#bindClose(sse);
        try {
          client = await this.connectMcpClient(sse);
          this.#transport = sse;
        } catch (sseError) {
          await sse.close().catch(() => undefined);
          return this.#handleBootstrapError(sseError);
        }
      } else {
        return this.#handleBootstrapError(error);
      }
    }
    this.state.auth = undefined;
    this.state.tools = [...(await this.requestMcpListTools(client))];
  }

  #bindClose(transport: HttpMcpTransport): void {
    const prevOnClose = transport.onclose;
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport uses onclose callback, not EventTarget
    transport.onclose = () => {
      try {
        prevOnClose?.();
      } catch {
        /* ignore */
      }
      if (this.#transport === transport) {
        this.client = null;
        this.#transport = null;
        if (this.bootstrapDone) this.failReady(new Error("mcp-http: transport closed"));
      }
    };
  }

  #handleBootstrapError(error: unknown): void {
    if (isMcpAuthChallenge(error, this.secrets, this.settings)) {
      this.state.auth = "needs-auth";
      this.state.tools = [];
      return;
    }
    throw wrapFetchFailure(error, {
      why: "mcp connect",
      url: this.settings.url,
    });
  }

  #startClock(): void {
    if (this.#tickTimer !== null) return;
    this.#tickTimer = setInterval(() => {
      this.tick();
    }, OIDC_REFRESH_MS);
    this.#tickTimer.unref();
  }

  protected startFreshnessWatch(): void {
    if (this.#refreshStop !== null) return;
    this.#refreshStop = startFreshnessWatch({
      isEligible: () => {
        this.readSecrets();
        const backoffOk =
          this.refreshFailedAtMs == null || this.nowMs - this.refreshFailedAtMs >= OIDC_REFRESH_BACKOFF_MS;
        return (
          (this.expiring || this.lastChallenge !== "none") &&
          this.secretField("refresh_token") !== undefined &&
          this.secretField("token_endpoint") !== undefined &&
          !this.needsAuth &&
          backoffOk
        );
      },
      nowMs: () => this.nowMs,
      onEligible: () => {
        void this.refreshSession();
      },
    });
  }

  async refreshSession(): Promise<void> {
    return this.#refreshGate.run(() => this.#refreshOnce());
  }

  async #refreshOnce(): Promise<void> {
    const refreshToken = this.secretField("refresh_token");
    const tokenEndpoint = this.secretField("token_endpoint");
    if (refreshToken === undefined || tokenEndpoint === undefined) return;
    if (!(this.expiring || this.lastChallenge !== "none")) return;
    step(`refresh start: connection=${this.connectionId}`);
    try {
      const policy = currentEgressPolicy() ?? this.#egressPolicy;
      this.depositSecrets(await runWithEgressPolicy(policy, () => refreshMcpHttpToken(readSecretBag(this.secrets))));
      step(`refresh ok: connection=${this.connectionId}`);
    } catch {
      runInAction(() => {
        this.refreshFailedAtMs = this.nowMs;
      });
      step(`refresh fail: connection=${this.connectionId}`);
    }
  }

  override async [Symbol.asyncDispose](): Promise<void> {
    this.#refreshStop?.();
    this.#refreshStop = null;
    if (this.#tickTimer !== null) {
      clearInterval(this.#tickTimer);
      this.#tickTimer = null;
    }
    const client = this.client;
    const transport = this.#transport;
    this.client = null;
    this.#transport = null;
    if (transport) {
      try {
        // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport uses onclose callback, not EventTarget
        transport.onclose = undefined;
      } catch {
        /* ignore */
      }
    }
    try {
      if (client && typeof client.close === "function") await client.close();
    } catch {
      /* ignore */
    }
    try {
      if (transport && typeof transport.close === "function") await transport.close();
    } catch {
      /* ignore */
    }
  }
}

/** `expires_at` is unix seconds (MCP OAuth) or an ISO string. Absent / unparseable is not expired. */
export function mcpAccessExpiring(expiresAt: string | undefined, nowMs: number): boolean {
  return accessTokenExpiring(expiresAt, nowMs);
}
