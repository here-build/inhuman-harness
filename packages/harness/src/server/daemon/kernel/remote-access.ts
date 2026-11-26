/**
 * Daemon side of remote access: WorkOS device login, token storage and
 * refresh, the machine identity. A kernel service, not an expectation connection:
 * it provides no ability, has no model catalog and no per-connection config.
 * Tokens and the machine id live in the kernel's durable credentials under
 * reserved ids; the connector (phase 3b) calls {@link RemoteAccess.accessToken}.
 */
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";

import type { FlowPromptFn } from "@inhuman.tools/rpc-core/server";

import type { CredentialsStore } from "#harness/connections/credentials.js";
import {
  accessTokenExpiring,
  OidcGrantError,
  pollDeviceToken,
  RefreshGate,
  refreshOidcToken,
  requestDeviceCode,
  secretsFromTokens,
  type DeviceClient,
  type DevicePollClock,
  type OidcProfile,
} from "#harness/providers/auth/index.js";

import { readConnectionSecrets, type SecretsVaultPort } from "../../secrets.js";

export const DEFAULT_RELAY_URL = "https://harness.inhuman.tools";
export const WORKOS_CLIENT_ID_ENV = "HARNESS_REMOTE_WORKOS_CLIENT_ID";
export const RELAY_URL_ENV = "HARNESS_REMOTE_URL";
/** DEV ONLY (local e2e against `wrangler dev`): a ready-made relay bearer, `dev.<secret>.<sub>.<email>`. Unset in every real run. */
export const DEV_TOKEN_ENV = "HARNESS_REMOTE_DEV_TOKEN";

const WORKOS_API = "https://api.workos.com/user_management";
export const WORKOS_DEVICE_CODE_URL = `${WORKOS_API}/authorize/device`;
export const WORKOS_TOKEN_URL = `${WORKOS_API}/authenticate`;

/** Reserved ids in the credentials store; connection ids are slugs of a name and never contain `:`. */
export const REMOTE_TOKENS_ID = "remote:tokens";
export const REMOTE_MACHINE_ID = "remote:machine";

export const REMOTE_LOGIN_HINT = "Approve this machine for remote access in the browser, then continue";

export type RemoteStatus = {
  readonly loggedIn: boolean;
  readonly email?: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly relayUrl: string;
  readonly connected: boolean;
  /** Why remote access is down: set when the relay or WorkOS refused the stored login. */
  readonly lastError?: string;
};

export type RemoteAccessOptions = {
  readonly credentials: CredentialsStore & { write: NonNullable<CredentialsStore["write"]> };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly hostname?: () => string;
  readonly clock?: DevicePollClock;
};

/** Prompts the open-url step; resolves when the human continues, rejects when cancelled. */
export type RemoteLoginUi = FlowPromptFn;

/** Cheap boot-time check, before any kernel exists. */
export function remoteLoggedIn(
  source: string | SecretsVaultPort,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (devToken(env) !== undefined) return true;
  const secrets =
    typeof source === "string"
      ? readConnectionSecrets(source, REMOTE_TOKENS_ID)
      : source.readConnectionSecrets(REMOTE_TOKENS_ID);
  return secrets.refreshToken !== undefined;
}

function devToken(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const token = env[DEV_TOKEN_ENV]?.trim();
  return token === undefined || token === "" ? undefined : token;
}

/** The email in a dev bearer (everything after `dev.<secret>.<sub>.`), or a placeholder. */
function devEmail(token: string): string {
  const email = token.split(".").slice(3).join(".");
  return email === "" ? "dev@local" : email;
}

export class RemoteAccess {
  readonly #credentials: RemoteAccessOptions["credentials"];
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #fetch: typeof fetch | undefined;
  readonly #hostname: () => string;
  readonly #clock: DevicePollClock | undefined;
  readonly #refreshGate = new RefreshGate<string | undefined>();
  #lastError: string | undefined;

  constructor(options: RemoteAccessOptions) {
    this.#credentials = options.credentials;
    this.#env = options.env ?? process.env;
    this.#fetch = options.fetch;
    this.#hostname = options.hostname ?? hostname;
    this.#clock = options.clock;
  }

  get relayUrl(): string {
    const url = this.#env[RELAY_URL_ENV]?.trim();
    return (url === undefined || url === "" ? DEFAULT_RELAY_URL : url).replace(/\/+$/, "");
  }

  /** Minted once and kept; survives logout. */
  machine(): { readonly machineId: string; readonly machineName: string } {
    const bag = this.#credentials.read(REMOTE_MACHINE_ID);
    const machineId = bag.machineId ?? randomBytes(16).toString("base64url");
    const machineName = bag.machineName ?? this.#hostname();
    if (bag.machineId === undefined) this.#credentials.write(REMOTE_MACHINE_ID, { ...bag, machineId });
    return { machineId, machineName };
  }

  /** `connected` is the connector's control socket; this class only knows the login. */
  status(connected = false): RemoteStatus {
    const dev = devToken(this.#env);
    const tokens = this.#credentials.read(REMOTE_TOKENS_ID);
    const loggedIn = dev !== undefined || tokens.refreshToken !== undefined;
    const email = dev === undefined ? tokens.email : devEmail(dev);
    return {
      loggedIn,
      ...(loggedIn && email !== undefined ? { email } : {}),
      ...this.machine(),
      relayUrl: this.relayUrl,
      connected,
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
    };
  }

  /**
   * Device login. `ui` parks the open-url form first; the poll starts after
   * the human continues. A UI cancel rejects `ui`, and nothing is stored.
   */
  async login(ui: RemoteLoginUi, options: { name?: string; signal?: AbortSignal } = {}) {
    const clientId = await this.#configuredClientId();
    const client = this.#deviceClient(clientId);
    const device = await requestDeviceCode(client);
    await ui({
      kind: "open-url",
      url: device.verificationUriComplete,
      description: device.userCode !== "" ? `${REMOTE_LOGIN_HINT} (code: ${device.userCode})` : REMOTE_LOGIN_HINT,
      ...(device.userCode !== "" ? { code: device.userCode } : {}),
    });
    const tokens = await pollDeviceToken(client, device, this.#clock, options.signal);
    // The refresh token is bound to the client that minted it.
    this.#credentials.write(REMOTE_TOKENS_ID, { ...secretsFromTokens(tokens), clientId });
    this.#lastError = undefined;
    if (options.name !== undefined) {
      const bag = this.#credentials.read(REMOTE_MACHINE_ID);
      this.#credentials.write(REMOTE_MACHINE_ID, { ...bag, machineName: options.name });
    }
    return { email: tokens.email ?? "", machineId: this.machine().machineId };
  }

  logout(): { readonly wasLoggedIn: boolean } {
    const wasLoggedIn = this.#credentials.read(REMOTE_TOKENS_ID).refreshToken !== undefined;
    this.#credentials.write(REMOTE_TOKENS_ID, {});
    this.#lastError = undefined;
    return { wasLoggedIn };
  }

  /** A transient reason shown in `remote/status`; `undefined` clears it. */
  noteError(message: string | undefined): void {
    this.#lastError = message;
  }

  /** The stored login is dead (revoked grant, relay 401 on a fresh token): drop it and say why. */
  revoke(reason: string): void {
    this.#credentials.write(REMOTE_TOKENS_ID, {});
    this.#lastError = reason;
  }

  /**
   * A bearer token for the relay, refreshed first when it expires within the
   * skew. `undefined` when logged out, including when WorkOS answers
   * `invalid_grant` (the tokens are then dropped). Other refresh failures
   * reject and keep the tokens. Concurrent callers share one refresh,
   * which matters because WorkOS rotates refresh tokens.
   */
  accessToken(now = Date.now(), force = false): Promise<string | undefined> {
    const dev = devToken(this.#env);
    if (dev !== undefined) return Promise.resolve(dev);
    const tokens = this.#credentials.read(REMOTE_TOKENS_ID);
    if (tokens.apiKey === undefined || tokens.refreshToken === undefined) return Promise.resolve(undefined);
    if (!force && !accessTokenExpiring(tokens.expiresAt, now)) return Promise.resolve(tokens.apiKey);
    const { refreshToken, clientId } = tokens;
    return this.#refreshGate.run(() => this.#refresh(refreshToken, clientId));
  }

  async #refresh(refreshToken: string, storedClientId: string | undefined): Promise<string | undefined> {
    let refreshed;
    try {
      const clientId = storedClientId ?? (await this.#configuredClientId());
      refreshed = await refreshOidcToken(this.#profile(clientId), refreshToken);
    } catch (error) {
      if (!(error instanceof OidcGrantError) || error.code !== "invalid_grant") throw error;
      this.revoke("The remote-access login expired or was revoked. Run `inhuman login` again.");
      return undefined;
    }
    const previous = this.#credentials.read(REMOTE_TOKENS_ID);
    // A refresh body may omit the user; keep who we were.
    this.#credentials.write(REMOTE_TOKENS_ID, { ...previous, ...secretsFromTokens(refreshed) });
    return refreshed.apiKey;
  }

  /** The env override, else the client the relay publishes at `/api/config`. */
  async #configuredClientId(): Promise<string> {
    const override = this.#env[WORKOS_CLIENT_ID_ENV]?.trim();
    if (override !== undefined && override !== "") return override;
    const url = `${this.relayUrl}/api/config`;
    let published: unknown;
    try {
      const res = await (this.#fetch ?? fetch)(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      published = ((await res.json()) as { workosClientId?: unknown }).workosClientId;
    } catch (error) {
      throw new Error(`Could not reach the relay at ${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (typeof published !== "string" || published.trim() === "") {
      throw new Error(
        `Remote access is not configured: the relay at ${this.relayUrl} publishes no WorkOS client id; set ${WORKOS_CLIENT_ID_ENV} to override`,
      );
    }
    return published.trim();
  }

  #deviceClient(clientId: string): DeviceClient {
    return {
      driver: "remote",
      label: "WorkOS",
      clientId,
      deviceCodeUrl: WORKOS_DEVICE_CODE_URL,
      tokenUrl: WORKOS_TOKEN_URL,
      scope: "",
      minIntervalSec: 1,
      ...(this.#fetch === undefined ? {} : { fetch: this.#fetch }),
    };
  }

  #profile(clientId: string): OidcProfile {
    return {
      driver: "remote",
      clientId,
      authorizeUrl: "",
      tokenUrl: WORKOS_TOKEN_URL,
      userinfoUrl: "",
      scope: "",
      extraAuthorize: {},
      loginHint: REMOTE_LOGIN_HINT,
      baseUrl: this.relayUrl,
      ...(this.#fetch === undefined ? {} : { fetch: this.#fetch }),
    };
  }
}
