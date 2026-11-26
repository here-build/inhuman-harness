/**
 * @inhuman.tools/harness-provider-auth — OAuth/OIDC/PKCE/device-flow/refresh
 * primitives and shared OIDC connection lifecycle.
 */

export * from "./device.js";
export {
  authorizeInBrowser as authorizeInBrowser,
  BROWSER_SIGN_IN_TIMEOUT_MS as BROWSER_SIGN_IN_TIMEOUT_MS,
  type BrowserAuthorization as BrowserAuthorization,
  type BrowserAuthorizeOptions as BrowserAuthorizeOptions,
  type BrowserAuthorizeUi as BrowserAuthorizeUi,
} from "./authorize.js";
export { wrapFetchFailure as wrapFetchFailure, type FetchFailureOpts as FetchFailureOpts } from "./fetch.js";
export {
  mergeSecretBag as mergeSecretBag,
  readSecretBag as readSecretBag,
  RefreshGate as RefreshGate,
  startFreshnessWatch as startFreshnessWatch,
  type SecretBagHandle as SecretBagHandle,
} from "./lifecycle.js";
export {
  listenOAuthLoopback as listenOAuthLoopback,
  oauthCallbackFor as oauthCallbackFor,
  withCallbackParam as withCallbackParam,
  type OAuthCallback as OAuthCallback,
  type OAuthCallbackStyle as OAuthCallbackStyle,
  type OAuthLoopback as OAuthLoopback,
  type OAuthLoopbackListen as OAuthLoopbackListen,
} from "./loopback.js";
export {
  accessTokenExpiring as accessTokenExpiring,
  authorizationServerFor as authorizationServerFor,
  exchangeOidcCode as exchangeOidcCode,
  fetchOidcUserinfo as fetchOidcUserinfo,
  generateCodeVerifier as generateCodeVerifier,
  generateState as generateState,
  identityFromClaims as identityFromClaims,
  isLoopbackHttpUrl as isLoopbackHttpUrl,
  jwtPayload as jwtPayload,
  mergeOidcIdentity as mergeOidcIdentity,
  mintOidcPkce as mintOidcPkce,
  oidcFromVerifier as oidcFromVerifier,
  OidcGrantError as OidcGrantError,
  OIDC_REFRESH_BACKOFF_MS as OIDC_REFRESH_BACKOFF_MS,
  OIDC_REFRESH_MS as OIDC_REFRESH_MS,
  OIDC_REFRESH_SKEW_MS as OIDC_REFRESH_SKEW_MS,
  pkceChallenge as pkceChallenge,
  refreshOidcToken as refreshOidcToken,
  secretsFromIdentity as secretsFromIdentity,
  secretsFromTokens as secretsFromTokens,
  type OidcIdentity as OidcIdentity,
  type OidcPkce as OidcPkce,
  type OidcProfile as OidcProfile,
  type OidcTokens as OidcTokens,
} from "./oidc.js";
export {
  OidcConnectionBase as OidcConnectionBase,
  type OidcAdoptArgs as OidcAdoptArgs,
  type OidcAdoptBags as OidcAdoptBags,
  type OidcAdoptCallback as OidcAdoptCallback,
} from "./oidc-connection.js";
