/**
 * Shared OIDC completion connection lifecycle: MobX freshness/expiry computeds,
 * standing refresh watch, PKCE browser adopt, userinfo hydration, and live identity.
 */
import { invariant } from "@inhuman.tools/error-with-invariant";
import { step } from "@inhuman.tools/harness-diagnostics";
import type { FlowPromptFn } from "@inhuman.tools/rpc-core/server";
import { action, computed, type IReactionDisposer, observable } from "mobx";

import { OpenAiCompatDriverConnection, openaiCompatLiveState } from "#harness/providers/openai-compat/index.js";

import { authorizeInBrowser } from "./authorize.js";
import { asRecord } from "./json.js";
import { startFreshnessWatch } from "./lifecycle.js";
import {
  accessTokenExpiring,
  exchangeOidcCode,
  identityFromClaims,
  jwtPayload,
  mergeOidcIdentity,
  mintOidcPkce,
  OIDC_REFRESH_BACKOFF_MS,
  refreshOidcToken,
  secretsFromIdentity,
  secretsFromTokens,
  type OidcIdentity,
  type OidcProfile,
} from "./oidc.js";

export type OidcAdoptCallback = FlowPromptFn;

export type OidcAdoptArgs = {
  name?: string;
  settings?: Record<string, unknown>;
  signal?: AbortSignal;
  allowLoopback?: boolean;
  oauthHolders?: Map<string, () => void>;
};

export type OidcAdoptBags = {
  readonly name?: string;
  readonly settings: Record<string, unknown>;
  readonly secrets: Record<string, string>;
};

export class OidcConnectionBase extends OpenAiCompatDriverConnection {
  static oidcProfile: OidcProfile;

  static async adoptOidc(
    profile: OidcProfile,
    args: OidcAdoptArgs,
    callback: OidcAdoptCallback,
  ): Promise<OidcAdoptBags> {
    const minted = await mintOidcPkce(profile);
    const authorized = await authorizeInBrowser(callback, {
      authUrl: minted.url,
      description: profile.loginHint,
      paste: "Browser on another machine? Paste the address it ended on",
      expectedState: minted.state,
      signal: args.signal,
      allowLoopback: args.allowLoopback,
      holders: args.oauthHolders,
    });
    invariant("code" in authorized, `${profile.driver} sign-in needs the browser callback (paste the redirect URL)`);
    const tokens = await exchangeOidcCode(profile, authorized.code, minted.verifier, authorized.redirectUri, {
      state: authorized.state,
      expectedState: minted.state,
    });
    return {
      name: typeof args.name === "string" ? args.name : undefined,
      settings: { ...(args.settings ?? {}), baseUrl: profile.baseUrl },
      secrets: secretsFromTokens(tokens),
    };
  }

  #refreshStop: IReactionDisposer | null = null;
  @observable.shallow override accessor state = {
    ...openaiCompatLiveState(),
    identity: undefined as OidcIdentity | undefined,
  };

  protected oidcProfile(): OidcProfile {
    return (this.constructor as typeof OidcConnectionBase).oidcProfile;
  }

  protected override decisionProbeEnabled(): boolean {
    return false;
  }

  @computed
  override get expiring(): boolean {
    this.readSecrets();
    return accessTokenExpiring(this.secretField("expiresAt"), this.nowMs);
  }

  @computed
  override get needsAuth(): boolean {
    this.readSecrets();
    if (this.secretField("apiKey") === undefined) return true;
    if (this.lastChallenge !== "none" && this.secretField("refreshToken") === undefined) return true;
    if (this.refreshFailedAtMs != null) return true;
    return false;
  }

  @computed
  override get fresh(): boolean {
    this.readSecrets();
    return (
      this.secretField("apiKey") !== undefined && this.lastChallenge === "none" && !this.expiring && !this.needsAuth
    );
  }

  override async bootstrap(): Promise<void> {
    this.startFreshnessWatch();
    await this.refreshSession();
    await super.bootstrap();
    await this.hydrateAccount();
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
          this.secretField("refreshToken") !== undefined &&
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

  protected async hydrateAccount(): Promise<void> {
    const profile = this.oidcProfile();
    const access = this.secretField("apiKey");
    if (access === undefined) {
      this.reportLive();
      return;
    }
    try {
      const jwt = identityFromClaims(jwtPayload(this.secretField("idToken")) ?? jwtPayload(access));
      const stored: OidcIdentity = {
        accountId: this.secretField("accountId"),
        displayName: this.secretField("displayName"),
        email: this.secretField("email"),
        plan: this.secretField("plan"),
      };
      const userinfo = profile.userinfoUrl === "" ? {} : await this.#userinfo(profile.userinfoUrl);
      const merged = mergeOidcIdentity(jwt, stored, userinfo, await this.probeAccount());
      this.mergeSecrets(secretsFromIdentity(merged));
      await this.refreshAccount();
    } catch {
      this.reportLive();
    }
  }

  protected async probeAccount(): Promise<OidcIdentity> {
    return {};
  }

  protected catalogTitle(): string {
    return this.connectionCatalogName();
  }

  async #userinfo(url: string): Promise<OidcIdentity> {
    const res = await this.handshakeFetch(url, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return {};
    try {
      return identityFromClaims(asRecord(await res.json()));
    } catch {
      return {};
    }
  }

  override async [Symbol.asyncDispose](): Promise<void> {
    this.#refreshStop?.();
    this.#refreshStop = null;
    await super[Symbol.asyncDispose]();
  }

  protected override async refreshGrant(): Promise<void> {
    const profile = this.oidcProfile();
    const refreshToken = this.secretField("refreshToken");
    if (refreshToken === undefined) return;
    if (!(this.expiring || this.lastChallenge !== "none")) return;
    step(`refresh start: connection=${this.connectionId}`);
    try {
      this.depositSecrets(secretsFromTokens(await refreshOidcToken(profile, refreshToken)));
      step(`refresh ok: connection=${this.connectionId}`);
    } catch {
      this.noteRefreshFailed();
      step(`refresh fail: connection=${this.connectionId}`);
    }
  }

  @action
  protected override reportLive(): void {
    super.reportLive();
    this.state.catalogName = this.catalogTitle();
    this.state.identity = this.#liveIdentity();
    this.state.keyMask = "";
  }

  #liveIdentity(): OidcIdentity {
    const jwt = identityFromClaims(jwtPayload(this.secretField("idToken")) ?? jwtPayload(this.secretField("apiKey")));
    return {
      displayName: this.secretField("displayName") ?? jwt.displayName,
      email: this.secretField("email") ?? jwt.email,
      plan: this.secretField("plan") ?? jwt.plan,
    };
  }
}
