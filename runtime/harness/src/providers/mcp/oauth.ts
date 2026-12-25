/**
 * Spec-compliant MCP HTTP OAuth via `@modelcontextprotocol/sdk/client/auth.js`
 * (`auth()`, `OAuthClientProvider`, RFC 9728 PRM, RFC 8414 / OIDC AS discovery,
 * RFC 8707 `resource`, DCR / manual client fallback, `refreshAuthorization`).
 * Tokens go in secrets.json. Static Authorization and OAuth are exclusive.
 */
import { invariant } from "@inhuman.tools/error-with-invariant";
import type { ConnectionSecretsView } from "@inhuman.tools/expectations/driver";
import type { FlowStep } from "@inhuman.tools/rpc-core/flow";
import type { FlowPromptFn } from "@inhuman.tools/rpc-core/server";
import {
  auth,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthProtectedResourceMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

import { authorizeInBrowser, generateState } from "#harness/providers/auth/index.js";
import { harnessFetch } from "#harness/providers/http-agent.js";

import { wrapFetchFailure } from "./fetch.js";
import { asExpiresIn, asNonEmpty, asRecord } from "./json.js";

export type McpOAuthUi = FlowPromptFn;

export type McpOAuthHost = {
  readonly ui: McpOAuthUi;
  /** The login request's abort: a client cancel while the browser sign-in waits. */
  readonly signal?: AbortSignal;
  /** Default true; false on server contour to block daemon loopback OAuth callbacks (#05). */
  readonly allowLoopback?: boolean;
  /** Per-kernel fixed-port OAuth holder registry (#05). */
  readonly oauthHolders?: Map<string, () => void>;
  writeSecrets(id: string, secrets: Readonly<Record<string, string>>): void;
  readSecrets(id: string): Readonly<Record<string, string>>;
};

const AUTH_STATUS_RE = /401|403|unauthorized|forbidden/i;

/** `OAuthClientProvider` backed by Harness's per-connection secret bag and loopback state. */
export class HarnessMcpOAuthProvider implements OAuthClientProvider {
  #redirectUrl = "http://127.0.0.1/callback";
  readonly #state: string;
  readonly #interactive: boolean;
  #clientInfo: OAuthClientInformationMixed | undefined;
  #tokens: OAuthTokens | undefined;
  #codeVerifier = "";
  #discoveryState: OAuthDiscoveryState | undefined;
  #pendingAuthUrl: URL | undefined;
  #tokenEndpoint = "";

  constructor(
    stored: Readonly<Record<string, string>> = {},
    opts: { readonly state?: string; readonly interactive?: boolean } = {},
  ) {
    this.#state = opts.state ?? generateState();
    this.#interactive = opts.interactive ?? false;

    const clientId = asNonEmpty(stored.client_id);
    if (clientId !== undefined) {
      const clientSecret = asNonEmpty(stored.client_secret);
      const issuer = asNonEmpty(stored.oauth_issuer) ?? asNonEmpty(stored.authorization_server_url);
      this.#clientInfo = {
        client_id: clientId,
        ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
        ...(issuer === undefined ? {} : { issuer }),
      };
    }

    const accessToken = asNonEmpty(stored.token);
    const refreshToken = asNonEmpty(stored.refresh_token);
    if (accessToken !== undefined || refreshToken !== undefined) {
      this.#tokens = {
        access_token: accessToken ?? "",
        token_type: asNonEmpty(stored.token_type) ?? "Bearer",
        ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }),
        ...(asNonEmpty(stored.authorization_server_url) === undefined
          ? {}
          : { issuer: asNonEmpty(stored.authorization_server_url) }),
      };
    }

    this.#tokenEndpoint = asNonEmpty(stored.token_endpoint) ?? "";
  }

  get redirectUrl(): string {
    return this.#redirectUrl;
  }

  setRedirectUrl(url: string): void {
    this.#redirectUrl = url;
  }

  get pendingAuthUrl(): URL | undefined {
    return this.#pendingAuthUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Harness",
      redirect_uris: [this.#redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state(): string {
    return this.#state;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.#clientInfo;
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.#clientInfo = info;
  }

  tokens(): OAuthTokens | undefined {
    // Interactive sign-in must prompt the user rather than silently reusing an old token.
    return this.#interactive ? undefined : this.#tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.#tokens = tokens;
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.#pendingAuthUrl = authorizationUrl;
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.#codeVerifier = codeVerifier;
  }

  codeVerifier(): string {
    return this.#codeVerifier;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.#discoveryState;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.#discoveryState = state;
    const endpoint = asNonEmpty(state.authorizationServerMetadata?.token_endpoint);
    if (endpoint !== undefined) this.#tokenEndpoint = endpoint;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all" || scope === "tokens") this.#tokens = undefined;
    if (scope === "all" || scope === "client") this.#clientInfo = undefined;
    if (scope === "all" || scope === "verifier") this.#codeVerifier = "";
    if (scope === "all" || scope === "discovery") this.#discoveryState = undefined;
  }

  toSecretBag(previous: Readonly<Record<string, string>> = {}): Record<string, string> {
    const accessToken = asNonEmpty(this.#tokens?.access_token);
    if (accessToken === undefined) throw new Error("mcp oauth: token exchange returned no access_token");
    const refreshToken = asNonEmpty(this.#tokens?.refresh_token) ?? asNonEmpty(previous.refresh_token);
    const clientId = asNonEmpty(this.#clientInfo?.client_id) ?? asNonEmpty(previous.client_id);
    const clientSecret = asNonEmpty(this.#clientInfo?.client_secret) ?? asNonEmpty(previous.client_secret);
    const tokenEndpoint =
      asNonEmpty(this.#discoveryState?.authorizationServerMetadata?.token_endpoint) ??
      asNonEmpty(this.#tokenEndpoint) ??
      asNonEmpty(previous.token_endpoint);
    const authServerUrl =
      asNonEmpty(this.#discoveryState?.authorizationServerUrl) ?? asNonEmpty(previous.authorization_server_url);
    const expiresIn = asExpiresIn(this.#tokens?.expires_in);
    const expiresAt =
      expiresIn === undefined ? (previous.expires_at ?? "") : String(Math.floor(Date.now() / 1000) + expiresIn);
    const base = Object.fromEntries(Object.entries(previous).filter(([, value]) => value !== ""));
    return {
      ...base,
      token: accessToken,
      refresh_token: refreshToken ?? "",
      token_type: asNonEmpty(this.#tokens?.token_type) ?? asNonEmpty(previous.token_type) ?? "Bearer",
      expires_at: expiresAt,
      ...(tokenEndpoint === undefined ? {} : { token_endpoint: tokenEndpoint }),
      ...(authServerUrl === undefined ? {} : { authorization_server_url: authServerUrl }),
      ...(clientId === undefined ? {} : { client_id: clientId }),
      ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
    };
  }
}

/** True when the error is HTTP 401/403 and no static bearer is configured. */
export function isMcpAuthChallenge(
  error: unknown,
  secrets: ConnectionSecretsView,
  settings: { readonly headers?: Readonly<Record<string, string>> },
): boolean {
  if (hasStaticBearer(secrets, settings)) return false;
  return looksLikeAuthStatus(error);
}

/** True when a 401/403 carries Protected Resource Metadata — OAuth, not a static token. */
export async function offersMcpOAuth(url: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await challengeResponseFromMcp(url, signal);
    return resolveResourceMetadataUrl(res, url) !== undefined;
  } catch (error) {
    if (isAbortError(error)) throw error;
    return false;
  }
}

/**
 * Authorization-code + PKCE through `@modelcontextprotocol/sdk/client/auth.js`
 * and {@link authorizeInBrowser}. Pasted text that is not a redirect URL is
 * a static token (OpenRouter dual path).
 */
export async function collectMcpHttpOAuth(
  url: string,
  ui: McpOAuthUi,
  stored: Readonly<Record<string, string>> = {},
  signal?: AbortSignal,
  opts?: { readonly allowLoopback?: boolean; readonly oauthHolders?: Map<string, () => void> },
): Promise<Record<string, string>> {
  if (opts?.allowLoopback === false) {
    throw new Error("mcp oauth: OAuth browser callback is only available in local contour");
  }
  const challenge = await challengeResponseFromMcp(url, signal);
  const resourceMetadataUrl = resolveResourceMetadataUrl(challenge, url);
  if (resourceMetadataUrl === undefined) {
    throw new Error("mcp oauth: WWW-Authenticate missing resource_metadata");
  }
  const { scope } = extractWWWAuthenticateParams(challenge);

  const expectedState = generateState();
  const provider = new HarnessMcpOAuthProvider(stored, { state: expectedState, interactive: true });
  const fetchFn = createMcpOAuthFetch(url, () => provider.redirectUrl, signal);

  let resourceMetadata: OAuthProtectedResourceMetadata | undefined;
  try {
    resourceMetadata = await discoverOAuthProtectedResourceMetadata(url, { resourceMetadataUrl }, fetchFn);
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw error;
  }
  const authorizationServerUrl = resourceMetadata.authorization_servers?.[0];
  invariant(
    authorizationServerUrl !== undefined,
    "mcp oauth: protected resource metadata has no authorization_servers",
  );
  const authorizationServerMetadata = await discoverAuthorizationServerMetadata(authorizationServerUrl, { fetchFn });
  invariant(
    authorizationServerMetadata?.authorization_endpoint !== undefined,
    "mcp oauth: authorization server metadata missing authorization_endpoint",
  );
  invariant(
    authorizationServerMetadata.token_endpoint !== undefined,
    "mcp oauth: authorization server metadata missing token_endpoint",
  );

  provider.saveDiscoveryState({
    authorizationServerUrl,
    resourceMetadataUrl: resourceMetadataUrl.toString(),
    resourceMetadata,
    authorizationServerMetadata,
  });

  if (provider.clientInformation() === undefined && authorizationServerMetadata.registration_endpoint === undefined) {
    const registered = await resolveRegisteredClient(ui, authorizationServerMetadata);
    provider.saveClientInformation({
      client_id: registered.clientId,
      ...(registered.clientSecret === "" ? {} : { client_secret: registered.clientSecret }),
      issuer: authorizationServerUrl,
    });
  }

  const authorized = await authorizeInBrowser(ui, {
    description: "Authorize MCP in the browser",
    paste: "Or paste a token, or the address the browser ended on",
    expectedState,
    signal,
    allowLoopback: opts?.allowLoopback,
    holders: opts?.oauthHolders,
    prepareAuth: async (redirectUri) => {
      provider.setRedirectUrl(redirectUri);
      const outcome = await auth(provider, {
        serverUrl: url,
        resourceMetadataUrl,
        scope,
        fetchFn,
      });
      if (outcome !== "REDIRECT" || provider.pendingAuthUrl === undefined) {
        throw new Error("mcp oauth: authorization did not produce redirect URL");
      }
      return { authUrl: provider.pendingAuthUrl.toString(), expectedState };
    },
  });

  if ("pasted" in authorized) return { token: authorized.pasted };

  const exchanged = await auth(provider, {
    serverUrl: url,
    authorizationCode: authorized.code,
    resourceMetadataUrl,
    scope,
    fetchFn,
  });
  invariant(exchanged === "AUTHORIZED", "mcp oauth: authorization code exchange did not complete");
  return provider.toSecretBag();
}

/** Refresh grant on this MCP row via SDK `refreshAuthorization`. Never a Grok/ChatGPT token. */
export async function refreshMcpHttpToken(stored: Readonly<Record<string, string>>): Promise<Record<string, string>> {
  const refreshToken = asNonEmpty(stored.refresh_token);
  const tokenEndpoint = asNonEmpty(stored.token_endpoint);
  const clientId = asNonEmpty(stored.client_id);
  invariant(refreshToken !== undefined, "mcp oauth: no refresh_token");
  invariant(tokenEndpoint !== undefined, "mcp oauth: no token_endpoint");
  invariant(clientId !== undefined, "mcp oauth: no client_id");

  const authorizationServerUrl = asNonEmpty(stored.authorization_server_url) ?? new URL(tokenEndpoint).origin;
  const clientSecret = asNonEmpty(stored.client_secret);
  const metadata: AuthorizationServerMetadata = {
    issuer: authorizationServerUrl,
    authorization_endpoint: `${authorizationServerUrl}/authorize`,
    token_endpoint: tokenEndpoint,
    response_types_supported: ["code"],
  };
  const clientInformation: OAuthClientInformationMixed = {
    client_id: clientId,
    ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
  };
  const fetchFn = createMcpOAuthFetch(authorizationServerUrl, () => "http://127.0.0.1/callback");
  const tokens = await refreshAuthorization(authorizationServerUrl, {
    metadata,
    clientInformation,
    refreshToken,
    fetchFn,
  });
  const provider = new HarnessMcpOAuthProvider(stored);
  provider.saveClientInformation(clientInformation);
  provider.saveTokens(tokens);
  return provider.toSecretBag(stored);
}

export async function loginMcpHttp(id: string, url: string, host: McpOAuthHost): Promise<void> {
  host.writeSecrets(
    id,
    await collectMcpHttpOAuth(url, host.ui, host.readSecrets(id), host.signal, {
      allowLoopback: host.allowLoopback,
      oauthHolders: host.oauthHolders,
    }),
  );
}

export function logoutMcpHttp(id: string, host: Pick<McpOAuthHost, "writeSecrets">): void {
  host.writeSecrets(id, {});
}

function hasStaticBearer(
  secrets: ConnectionSecretsView,
  settings: { readonly headers?: Readonly<Record<string, string>> },
): boolean {
  const token = secrets.get("token");
  const apiKey = secrets.get("apiKey");
  const header = settings.headers?.Authorization;
  return (
    (typeof token === "string" && token !== "") ||
    (typeof apiKey === "string" && apiKey !== "") ||
    (typeof header === "string" && header !== "")
  );
}

function looksLikeAuthStatus(error: unknown): boolean {
  let current: unknown = error;
  for (let i = 0; i < 4 && current != null; i++) {
    if (typeof current === "string") return AUTH_STATUS_RE.test(current);
    if (typeof current === "object") {
      const rec = current as {
        status?: unknown;
        code?: unknown;
        message?: unknown;
        cause?: unknown;
      };
      if (isUnauthorizedCode(rec.status) || isUnauthorizedCode(rec.code)) return true;
      if (typeof rec.message === "string" && AUTH_STATUS_RE.test(rec.message)) return true;
      current = rec.cause;
      continue;
    }
    return false;
  }
  return false;
}

function isUnauthorizedCode(value: unknown): boolean {
  return value === 401 || value === 403 || value === "401" || value === "403";
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function throwFetch(error: unknown, opts: { url: string; method: string }): never {
  if (isAbortError(error)) throw error;
  throw wrapFetchFailure(error, { why: "mcp oauth", method: opts.method, url: opts.url });
}

function resolveResourceMetadataUrl(res: Response, mcpUrl: string): URL | undefined {
  const extracted = extractWWWAuthenticateParams(res).resourceMetadataUrl;
  if (extracted !== undefined) return extracted;
  const header = res.headers.get("www-authenticate") ?? "";
  const match = header.match(/resource_metadata=(?:"([^"]+)"|([^\s,]+))/i);
  const raw = (match?.[1] ?? match?.[2] ?? "").trim();
  if (raw === "") return undefined;
  try {
    return new URL(raw, mcpUrl);
  } catch {
    return undefined;
  }
}

async function challengeResponseFromMcp(url: string, signal?: AbortSignal): Promise<Response> {
  let post: Response;
  try {
    post = await harnessFetch(url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: "{}",
      signal,
    });
  } catch (error) {
    throwFetch(error, { method: "POST", url });
  }
  await post.arrayBuffer().catch(() => undefined);
  if (post.status === 401 || post.status === 403) return post;
  let get: Response;
  try {
    get = await harnessFetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal,
    });
  } catch (error) {
    throwFetch(error, { method: "GET", url });
  }
  await get.arrayBuffer().catch(() => undefined);
  if (get.status === 401 || get.status === 403) return get;
  throw new Error(`mcp oauth: expected 401 from ${url}, got ${post.status}`);
}

/**
 * Wrap `fetch` for `@modelcontextprotocol/sdk/client/auth.js`:
 * - Propagates `signal` and formats transport errors.
 * - Fills omitted RFC-required fields on permissive / test OAuth metadata and
 *   DCR responses (`resource`, `issuer`, `response_types_supported`, `redirect_uris`, `token_type`).
 */
function createMcpOAuthFetch(serverUrl: string, getRedirectUrl: () => string, signal?: AbortSignal): FetchLike {
  return async (input, init) => {
    const href = input instanceof URL ? input.toString() : typeof input === "string" ? input : String(input);
    const method = typeof init?.method === "string" && init.method.trim() !== "" ? init.method : "GET";
    const combinedSignal =
      signal !== undefined && init?.signal != null ? AbortSignal.any([signal, init.signal]) : (signal ?? init?.signal);
    let response: Response;
    try {
      response = await harnessFetch(href, combinedSignal === undefined ? init : { ...init, signal: combinedSignal });
    } catch (error) {
      throwFetch(error, { method, url: href });
    }
    if (!response.ok) return response;
    const text = await response.text().catch(() => "");
    if (text === "") return new Response(text, { status: response.status, headers: response.headers });
    let parsed: Record<string, unknown> | null;
    try {
      parsed = asRecord(JSON.parse(text) as unknown);
    } catch {
      return new Response(text, { status: response.status, headers: response.headers });
    }
    if (parsed === null) {
      return new Response(text, { status: response.status, headers: response.headers });
    }
    const copy: Record<string, unknown> = { ...parsed };
    let modified = false;
    if (Array.isArray(copy.authorization_servers) && copy.resource === undefined) {
      copy.resource = serverUrl;
      modified = true;
    }
    if (typeof copy.authorization_endpoint === "string" && typeof copy.token_endpoint === "string") {
      if (copy.issuer === undefined) {
        copy.issuer = new URL(href).origin;
        modified = true;
      }
      if (copy.response_types_supported === undefined) {
        copy.response_types_supported = ["code"];
        modified = true;
      }
    }
    if (typeof copy.client_id === "string" && copy.redirect_uris === undefined) {
      copy.redirect_uris = [getRedirectUrl()];
      modified = true;
    }
    if (typeof copy.access_token === "string" && copy.token_type === undefined) {
      copy.token_type = "Bearer";
      modified = true;
    }
    if (!modified) {
      return new Response(text, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.set("content-type", "application/json");
    return Response.json(copy, { status: response.status, statusText: response.statusText, headers });
  };
}

async function resolveRegisteredClient(
  ui: McpOAuthUi,
  asMeta: AuthorizationServerMetadata | undefined,
): Promise<{ clientId: string; clientSecret: string }> {
  const docs = asNonEmpty(asMeta?.service_documentation);
  const description =
    "This authorization server has no dynamic registration. Create an OAuth or GitHub App with callback http://127.0.0.1/callback, then paste the client ID.";
  const idInput: FlowStep = { kind: "input", title: "OAuth client ID", description };
  let idAnswer = await ui(
    docs === undefined
      ? idInput
      : { kind: "open-url", url: docs, title: "OAuth client ID", description, input: "text" },
  );
  // An empty field on the docs park opens the link (`opened`); the client ID is still owed.
  if (idAnswer.kind === "opened") idAnswer = await ui(idInput);
  const clientId = idAnswer.kind === "text" ? idAnswer.input.trim() : "";
  invariant(
    clientId !== "",
    "mcp oauth: client_id is required — this authorization server has no dynamic registration",
  );
  const secretAnswer = await ui({
    kind: "input",
    title: "OAuth client secret",
    description: "Optional. GitHub OAuth Apps need this to exchange the code.",
    secret: true,
  });
  return { clientId, clientSecret: secretAnswer.kind === "text" ? secretAnswer.input.trim() : "" };
}
