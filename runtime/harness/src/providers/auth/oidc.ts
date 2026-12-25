/**
 * OAuth/OIDC authorization-code + PKCE and refresh via `oauth4webapi`.
 * No OpenAI connection, no vendor roster.
 */
import * as oauth from "oauth4webapi";

import { wrapFetchFailure } from "./fetch.js";
import { asExpiresIn, asNonEmpty, asPositiveInt, asRecord, parseJsonUnknown } from "./json.js";

export const OIDC_REFRESH_SKEW_MS = 5 * 60 * 1000;
export const OIDC_REFRESH_MS = 60_000;
/** Fail-backoff is `nowMs - refreshFailedAtMs`, not `setTimeout`. */
export const OIDC_REFRESH_BACKOFF_MS = 30_000;

export type OidcProfile = {
  readonly driver: string;
  readonly clientId: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly userinfoUrl: string;
  readonly scope: string;
  readonly extraAuthorize: Readonly<Record<string, string>>;
  readonly loginHint: string;
  readonly baseUrl: string;
  /** Injected transport; defaults to global `fetch`. */
  readonly fetch?: typeof fetch;
};

export type OidcPkce = {
  readonly verifier: string;
  readonly challenge: string;
  readonly state: string;
  readonly url: string;
};

export type OidcTokens = {
  readonly apiKey: string;
  readonly refreshToken: string;
  readonly expiresAt: string;
  readonly idToken?: string;
  readonly accountId?: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly plan?: string;
};

export type OidcIdentity = {
  readonly accountId?: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly plan?: string;
};

/** JWT claim namespace some issuers nest account fields under. */
const NESTED_AUTH_CLAIMS = "https://api.openai.com/auth";
const NUMERIC_EPOCH_RE = /^\d+(?:\.\d+)?$/;

export function generateCodeVerifier(): string {
  return oauth.generateRandomCodeVerifier();
}

export function generateState(): string {
  return oauth.generateRandomState();
}

export function pkceChallenge(verifier: string): Promise<string> {
  return oauth.calculatePKCECodeChallenge(verifier);
}

export async function mintOidcPkce(profile: OidcProfile): Promise<OidcPkce> {
  const verifier = oauth.generateRandomCodeVerifier();
  const state = oauth.generateRandomState();
  return oidcFromVerifier(profile, verifier, state);
}

export async function oidcFromVerifier(profile: OidcProfile, verifier: string, state: string): Promise<OidcPkce> {
  const challenge = await oauth.calculatePKCECodeChallenge(verifier);
  const url = new URL(profile.authorizeUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", profile.clientId);
  url.searchParams.set("scope", profile.scope);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  for (const [key, value] of Object.entries(profile.extraAuthorize)) {
    url.searchParams.set(key, value);
  }
  return { verifier, challenge, state, url: url.toString() };
}

export function isLoopbackHttpUrl(urlStr: string | undefined): boolean {
  if (!urlStr) return false;
  try {
    const url = new URL(urlStr);
    return (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" ||
        url.hostname === "localhost" ||
        url.hostname === "::1" ||
        url.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

export function authorizationServerFor(endpoints: {
  readonly authorizeUrl?: string;
  readonly tokenUrl?: string;
  readonly userinfoUrl?: string;
  readonly deviceCodeUrl?: string;
  readonly issuer?: string;
}): oauth.AuthorizationServer {
  const anchor =
    (endpoints.authorizeUrl ?? "") ||
    (endpoints.tokenUrl ?? "") ||
    (endpoints.deviceCodeUrl ?? "") ||
    "https://localhost";
  const issuer = (endpoints.issuer ?? "") || new URL(anchor).origin;
  return {
    issuer,
    ...(endpoints.authorizeUrl ? { authorization_endpoint: endpoints.authorizeUrl } : {}),
    ...(endpoints.tokenUrl ? { token_endpoint: endpoints.tokenUrl } : {}),
    ...(endpoints.userinfoUrl ? { userinfo_endpoint: endpoints.userinfoUrl } : {}),
    ...(endpoints.deviceCodeUrl ? { device_authorization_endpoint: endpoints.deviceCodeUrl } : {}),
  };
}

export function oauthCustomFetch<Method extends string, BodyType extends URLSearchParams | undefined>(
  why: string,
  fetchImpl: typeof fetch = fetch,
): NonNullable<oauth.HttpRequestOptions<Method, BodyType>[typeof oauth.customFetch]> {
  return async (url, init) => {
    try {
      return await fetchImpl(url, init);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw wrapFetchFailure(error, {
        why,
        method: init.method,
        url,
      });
    }
  };
}

export function oauthRequestOptions<Method extends string, BodyType extends URLSearchParams | undefined>(
  endpoints: ReadonlyArray<string | undefined>,
  why: string,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): oauth.HttpRequestOptions<Method, BodyType> {
  const allowInsecure = endpoints.some(isLoopbackHttpUrl);
  return {
    [oauth.customFetch]: oauthCustomFetch<Method, BodyType>(why, fetchImpl),
    ...(allowInsecure ? { [oauth.allowInsecureRequests]: true } : {}),
    ...(signal === undefined ? {} : { signal }),
  };
}

export async function exchangeOidcCode(
  profile: OidcProfile,
  code: string,
  verifier: string,
  redirectUri: string,
  stateCheck?: { readonly state: string; readonly expectedState: string },
): Promise<OidcTokens> {
  const as = authorizationServerFor(profile);
  const client: oauth.Client = { client_id: profile.clientId };
  const rawCallback = new URLSearchParams({ code });
  if (stateCheck !== undefined) rawCallback.set("state", stateCheck.state);
  const callbackParams = oauth.validateAuthResponse(
    as,
    client,
    rawCallback,
    stateCheck === undefined ? oauth.skipStateCheck : stateCheck.expectedState,
  );
  const opts = oauthRequestOptions<"POST", URLSearchParams>(
    [profile.tokenUrl, profile.authorizeUrl],
    `${profile.driver} token`,
    profile.fetch,
  );
  const response = await oauth.authorizationCodeGrantRequest(
    as,
    client,
    oauth.None(),
    callbackParams,
    redirectUri,
    verifier,
    opts,
  );
  const normalized = await normalizeTokenResponse(response, as, client);
  try {
    const processed = await oauth.processAuthorizationCodeResponse(as, client, normalized.response);
    return tokensFromGrantBody(withRawIdToken(processed, normalized.rawIdToken), profile.driver);
  } catch (error) {
    throw toOidcGrantError(error, profile.driver);
  }
}

export async function refreshOidcToken(profile: OidcProfile, refreshToken: string): Promise<OidcTokens> {
  const as = authorizationServerFor(profile);
  const client: oauth.Client = { client_id: profile.clientId };
  const opts = oauthRequestOptions<"POST", URLSearchParams>(
    [profile.tokenUrl, profile.authorizeUrl],
    `${profile.driver} token`,
    profile.fetch,
  );
  const response = await oauth.refreshTokenGrantRequest(as, client, oauth.None(), refreshToken, opts);
  const normalized = await normalizeTokenResponse(response, as, client);
  try {
    const processed = await oauth.processRefreshTokenResponse(as, client, normalized.response);
    return tokensFromGrantBody(withRawIdToken(processed, normalized.rawIdToken), profile.driver, refreshToken);
  } catch (error) {
    throw toOidcGrantError(error, profile.driver);
  }
}

/**
 * Normalize vendor and test-fixture token responses before `oauth4webapi`
 * strict response parsing:
 * - Tag JSON 4xx bodies missing `content-type: application/json` so `ResponseBodyError` parses `.error`.
 * - Default missing `token_type` (e.g. WorkOS) to `"Bearer"`.
 * - Side-channel non-verifiable / unsigned / mock `id_token` strings (e.g. `alg: "none"`)
 *   so `process*Response` stays compliant while `OidcTokens` preserves the raw token.
 */
export async function normalizeTokenResponse(
  response: Response,
  as: oauth.AuthorizationServer,
  client: oauth.Client,
): Promise<{ readonly response: Response; readonly rawIdToken?: string }> {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");

  if (!response.ok) {
    const text = await response.text();
    if (response.status >= 400 && response.status < 500) {
      try {
        const parsed = asRecord(parseJsonUnknown(text));
        if (parsed !== null && typeof parsed.error === "string" && parsed.error.length > 0) {
          headers.set("content-type", "application/json");
        }
      } catch {
        /* preserve non-JSON error payload */
      }
    }
    return {
      response: new Response(text, { status: response.status, statusText: response.statusText, headers }),
    };
  }

  const text = await response.text();
  let parsed: Record<string, unknown> | null;
  try {
    parsed = asRecord(parseJsonUnknown(text));
  } catch {
    return { response: new Response(text, { status: response.status, statusText: response.statusText, headers }) };
  }
  if (parsed === null) {
    return { response: new Response(text, { status: response.status, statusText: response.statusText, headers }) };
  }
  const rawIdToken = typeof parsed.id_token === "string" ? parsed.id_token : undefined;
  const copy: Record<string, unknown> = { ...parsed };
  if (copy.token_type === undefined) copy.token_type = "Bearer";
  if (rawIdToken !== undefined && !isStandardOidcIdToken(rawIdToken, as.issuer, client.client_id)) {
    delete copy.id_token;
  }
  headers.set("content-type", "application/json");
  return {
    response: new Response(JSON.stringify(copy), { status: response.status, statusText: response.statusText, headers }),
    rawIdToken,
  };
}

function isStandardOidcIdToken(idToken: string, expectedIssuer: string, clientId: string): boolean {
  const parts = idToken.split(".");
  if (parts.length !== 3) return false;
  try {
    const header = asRecord(parseJsonUnknown(Buffer.from(parts[0] ?? "", "base64url").toString("utf8")));
    const claims = asRecord(parseJsonUnknown(Buffer.from(parts[1] ?? "", "base64url").toString("utf8")));
    if (header === null || claims === null) return false;
    if (header.alg !== "RS256") return false;
    if (claims.iss !== expectedIssuer) return false;
    const audValid =
      claims.aud === clientId ||
      (Array.isArray(claims.aud) &&
        claims.aud.includes(clientId) &&
        (claims.aud.length === 1 || claims.azp === clientId));
    if (!audValid) return false;
    if (typeof claims.sub !== "string" || claims.sub.length === 0) return false;
    if (typeof claims.iat !== "number" || typeof claims.exp !== "number") return false;
    if (claims.nonce !== undefined) return false;
    return true;
  } catch {
    return false;
  }
}

export function withRawIdToken(
  processed: oauth.TokenEndpointResponse,
  rawIdToken: string | undefined,
): Record<string, unknown> {
  const rec: Record<string, unknown> = { ...processed };
  if (rawIdToken !== undefined && rec.id_token === undefined) {
    rec.id_token = rawIdToken;
  }
  return rec;
}

function toOidcGrantError(error: unknown, driver: string): Error {
  if (error instanceof oauth.ResponseBodyError) {
    const suffix = error.error ? `: ${error.error}` : "";
    return new OidcGrantError(`${driver} token exchange failed (${error.status})${suffix}`, error.status, error.error);
  }
  if (error instanceof oauth.OperationProcessingError && error.cause instanceof Response) {
    return new OidcGrantError(`${driver} token exchange failed (${error.cause.status})`, error.cause.status, undefined);
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** `expiresAt` accepts ISO timestamps or numeric unix seconds/ms. Absent/unparseable is not expiring. */
export function accessTokenExpiring(expiresAt: string | undefined, now = Date.now()): boolean {
  if (expiresAt === undefined) return false;
  const trimmed = expiresAt.trim();
  if (trimmed === "") return false;
  let at: number;
  if (NUMERIC_EPOCH_RE.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return false;
    at = num < 1e12 ? num * 1000 : num;
  } else {
    at = Date.parse(trimmed);
  }
  if (!Number.isFinite(at)) return false;
  return at - now <= OIDC_REFRESH_SKEW_MS;
}

export function secretsFromTokens(tokens: OidcTokens): Record<string, string> {
  return {
    apiKey: tokens.apiKey,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    ...(tokens.idToken === undefined ? {} : { idToken: tokens.idToken }),
    ...(tokens.accountId === undefined ? {} : { accountId: tokens.accountId }),
    ...(tokens.displayName === undefined ? {} : { displayName: tokens.displayName }),
    ...(tokens.email === undefined ? {} : { email: tokens.email }),
    ...(tokens.plan === undefined ? {} : { plan: tokens.plan }),
  };
}

export function identityFromClaims(claims: Record<string, unknown> | null): OidcIdentity {
  if (claims === null) return {};
  const auth = asRecord(claims[NESTED_AUTH_CLAIMS]);
  const given = asNonEmpty(claims.given_name) ?? asNonEmpty(claims.first_name) ?? asNonEmpty(claims.firstName);
  const family = asNonEmpty(claims.family_name) ?? asNonEmpty(claims.last_name) ?? asNonEmpty(claims.lastName);
  const composed = given !== undefined && family !== undefined ? `${given} ${family}` : (given ?? family);
  const email = asNonEmpty(claims.email) ?? asNonEmpty(auth?.email);
  const displayName =
    asNonEmpty(claims.name) ??
    asNonEmpty(claims.preferred_username) ??
    asNonEmpty(claims.nickname) ??
    asNonEmpty(claims.username) ??
    asNonEmpty(claims.login) ??
    asNonEmpty(claims.handle) ??
    composed ??
    email;
  const plan =
    asNonEmpty(auth?.chatgpt_plan_type) ??
    asNonEmpty(claims.chatgpt_plan_type) ??
    asNonEmpty(claims.plan) ??
    asNonEmpty(claims.subscription) ??
    asNonEmpty(claims.subscription_tier) ??
    asNonEmpty(claims.subscriptionTier) ??
    asNonEmpty(claims.tier);
  // `sub` is the OIDC subject, not a vendor account id.
  const accountId =
    asNonEmpty(auth?.chatgpt_account_id) ??
    asNonEmpty(claims.chatgpt_account_id) ??
    asNonEmpty(claims.userId) ??
    asNonEmpty(claims.user_id) ??
    asNonEmpty(claims.account_id);
  return {
    ...(accountId === undefined ? {} : { accountId }),
    ...(displayName === undefined ? {} : { displayName }),
    ...(email === undefined ? {} : { email }),
    ...(plan === undefined ? {} : { plan }),
  };
}

/** Later non-empty fields win. */
export function mergeOidcIdentity(...parts: readonly OidcIdentity[]): OidcIdentity {
  const out: {
    accountId?: string;
    displayName?: string;
    email?: string;
    plan?: string;
  } = {};
  for (const part of parts) {
    if (part.accountId !== undefined && part.accountId !== "") out.accountId = part.accountId;
    if (part.displayName !== undefined && part.displayName !== "") out.displayName = part.displayName;
    if (part.email !== undefined && part.email !== "") out.email = part.email;
    if (part.plan !== undefined && part.plan !== "") out.plan = part.plan;
  }
  return out;
}

export function secretsFromIdentity(identity: OidcIdentity): Record<string, string> {
  return {
    ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
    ...(identity.displayName === undefined ? {} : { displayName: identity.displayName }),
    ...(identity.email === undefined ? {} : { email: identity.email }),
    ...(identity.plan === undefined ? {} : { plan: identity.plan }),
  };
}

export function tokensFromGrantBody(
  rec: Record<string, unknown> | null,
  driver: string,
  fallbackRefresh = "",
): OidcTokens {
  const apiKey = asNonEmpty(rec?.access_token);
  const refreshToken = asNonEmpty(rec?.refresh_token) ?? asNonEmpty(fallbackRefresh);
  if (apiKey === undefined) throw new Error(`${driver} token exchange returned no access token`);
  if (refreshToken === undefined) throw new Error(`${driver} token exchange returned no refresh token`);
  const idToken = asNonEmpty(rec?.id_token);
  const user = asRecord(rec?.user);
  const userId = asNonEmpty(user?.id);
  return {
    apiKey,
    refreshToken,
    expiresAt: expiresAtOf(rec?.expires_in, apiKey),
    ...(idToken === undefined ? {} : { idToken }),
    ...mergeOidcIdentity(
      identityFromClaims(jwtPayload(idToken) ?? jwtPayload(apiKey)),
      // Non-standard `user` object (WorkOS): `{id, email, first_name, ...}`.
      identityFromClaims(user),
      userId === undefined ? {} : { accountId: userId },
    ),
  };
}

/** `expires_in` when sent, else the access token's JWT `exp`, else one hour. */
function expiresAtOf(expiresIn: unknown, accessToken: string): string {
  if (asPositiveInt(expiresIn) === undefined) {
    const exp = jwtPayload(accessToken)?.exp;
    if (typeof exp === "number" && Number.isFinite(exp) && exp > 0) return new Date(exp * 1000).toISOString();
  }
  return new Date(Date.now() + asExpiresIn(expiresIn) * 1000).toISOString();
}

/** A token endpoint refusal. `code` is the OAuth `error` field when the body had one. */
export class OidcGrantError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = "OidcGrantError";
  }
}

export async function fetchOidcUserinfo(
  profile: Pick<OidcProfile, "driver" | "userinfoUrl" | "clientId" | "authorizeUrl" | "tokenUrl" | "fetch">,
  accessToken: string,
): Promise<OidcIdentity> {
  if (profile.userinfoUrl.length === 0) return {};
  const as = authorizationServerFor(profile);
  const client: oauth.Client = { client_id: profile.clientId };
  const opts = oauthRequestOptions<"GET", undefined>(
    [profile.userinfoUrl],
    `${profile.driver} userinfo`,
    profile.fetch,
  );
  const response = await oauth.userInfoRequest(as, client, accessToken, opts);
  if (!response.ok) return {};
  try {
    const raw = await response.text();
    const parsed = asRecord(parseJsonUnknown(raw));
    if (parsed === null) return {};
    if (typeof parsed.sub === "string" && parsed.sub.length > 0) {
      const processed = await oauth.processUserInfoResponse(
        as,
        client,
        oauth.skipSubjectCheck,
        new Response(raw, { status: response.status, headers: { "content-type": "application/json" } }),
      );
      return identityFromClaims(processed);
    }
    return identityFromClaims(parsed);
  } catch {
    return {};
  }
}

export function jwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (token === undefined || token.trim() === "") return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(parts[1] ?? "", "base64url").toString("utf8");
    return asRecord(parseJsonUnknown(json));
  } catch {
    return null;
  }
}
