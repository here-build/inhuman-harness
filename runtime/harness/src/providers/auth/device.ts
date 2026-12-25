/**
 * RFC 8628 device-code grant via `oauth4webapi`. Vendor URLs and client ids
 * stay with the provider; this package only runs the wire dance.
 */
import { invariant } from "@inhuman.tools/error-with-invariant";
import * as oauth from "oauth4webapi";

import { asNonEmpty, asNonNegativeInt, asRecord, parseJsonUnknown } from "./json.js";
import {
  authorizationServerFor,
  normalizeTokenResponse,
  oauthRequestOptions,
  tokensFromGrantBody,
  withRawIdToken,
  type OidcTokens,
} from "./oidc.js";

export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export type DeviceClient = {
  readonly driver: string;
  readonly clientId: string;
  readonly deviceCodeUrl: string;
  readonly tokenUrl: string;
  readonly scope: string;
  readonly extraDevice?: Readonly<Record<string, string>>;
  readonly fallbackVerificationUri?: string;
  /** Error-message prefix; defaults to `driver`. */
  readonly label?: string;
  /** Floor for poll interval. RFC 8628 default is 5. */
  readonly minIntervalSec?: number;
  /** Injected transport; defaults to global `fetch`. */
  readonly fetch?: typeof fetch;
};

export type DeviceAuthorization = {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete: string;
  readonly expiresInSec: number;
  readonly intervalSec: number;
};

export type DevicePollClock = {
  now(): number;
  wait(ms: number): Promise<void>;
};

const defaultClock: DevicePollClock = {
  now: () => Date.now(),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

function labelOf(client: DeviceClient): string {
  return client.label ?? client.driver;
}

function appendUserCode(verificationUri: string, userCode: string): string {
  try {
    const url = new URL(verificationUri);
    url.searchParams.set("user_code", userCode);
    return url.toString();
  } catch {
    const sep = verificationUri.includes("?") ? "&" : "?";
    return `${verificationUri}${sep}user_code=${encodeURIComponent(userCode)}`;
  }
}

async function normalizeDeviceAuthResponse(
  response: Response,
  client: DeviceClient,
): Promise<{ readonly response: Response; readonly rawInterval?: number }> {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const text = await response.text();
  if (!response.ok) {
    if (response.status >= 400 && response.status < 500) {
      try {
        const errObj = asRecord(parseJsonUnknown(text));
        if (errObj !== null && typeof errObj.error === "string" && errObj.error.length > 0) {
          headers.set("content-type", "application/json");
        }
      } catch {
        /* keep non-JSON */
      }
    }
    return { response: new Response(text, { status: response.status, statusText: response.statusText, headers }) };
  }
  const rec = asRecord(parseJsonUnknown(text));
  invariant(rec !== null, `${labelOf(client)} device code returned no body`);
  const copy: Record<string, unknown> = { ...rec };
  if (asNonEmpty(copy.verification_uri) === undefined && client.fallbackVerificationUri !== undefined) {
    copy.verification_uri = client.fallbackVerificationUri;
  }
  if (copy.expires_in === undefined) copy.expires_in = 600;
  const rawInterval = asNonNegativeInt(copy.interval);
  if (rawInterval === 0) delete copy.interval;
  headers.set("content-type", "application/json");
  return {
    response: new Response(JSON.stringify(copy), { status: response.status, statusText: response.statusText, headers }),
    rawInterval,
  };
}

export async function requestDeviceCode(client: DeviceClient): Promise<DeviceAuthorization> {
  const label = labelOf(client);
  const as = authorizationServerFor({ deviceCodeUrl: client.deviceCodeUrl, tokenUrl: client.tokenUrl });
  const oauthClient: oauth.Client = { client_id: client.clientId };
  const parameters = new URLSearchParams();
  if (client.scope !== "") parameters.set("scope", client.scope);
  if (client.extraDevice !== undefined) {
    for (const [key, value] of Object.entries(client.extraDevice)) {
      parameters.set(key, value);
    }
  }
  const opts = oauthRequestOptions<"POST", URLSearchParams>(
    [client.deviceCodeUrl, client.tokenUrl],
    `${label} device code`,
    client.fetch,
  );
  const raw = await oauth.deviceAuthorizationRequest(as, oauthClient, oauth.None(), parameters, opts);
  if (!raw.ok) throw new Error(`${label} device code failed (${raw.status})`);
  const normalized = await normalizeDeviceAuthResponse(raw, client);
  const data = await oauth.processDeviceAuthorizationResponse(as, oauthClient, normalized.response);
  const verificationUri = asNonEmpty(data.verification_uri) ?? client.fallbackVerificationUri ?? "";
  const verificationUriComplete =
    asNonEmpty(data.verification_uri_complete) ??
    (verificationUri === "" ? "" : appendUserCode(verificationUri, data.user_code));
  invariant(verificationUriComplete !== "", `${label} device code returned no verification_uri`);
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: verificationUri === "" ? verificationUriComplete : verificationUri,
    verificationUriComplete,
    expiresInSec: Math.trunc(data.expires_in) > 0 ? Math.trunc(data.expires_in) : 600,
    intervalSec: normalized.rawInterval ?? asNonNegativeInt(data.interval) ?? 5,
  };
}

export async function pollDeviceToken(
  client: DeviceClient,
  device: Pick<DeviceAuthorization, "deviceCode" | "expiresInSec" | "intervalSec">,
  clock: DevicePollClock = defaultClock,
  signal?: AbortSignal,
): Promise<OidcTokens> {
  const label = labelOf(client);
  const deadline = clock.now() + device.expiresInSec * 1000;
  const minIntervalSec = client.minIntervalSec ?? 5;
  let intervalMs = Math.max(device.intervalSec, minIntervalSec) * 1000;
  for (;;) {
    signal?.throwIfAborted();
    const result = await tryDeviceToken(client, device.deviceCode, signal);
    if (result.kind === "tokens") return result.tokens;
    if (result.kind === "denied") throw new Error(`${label} authorization denied`);
    if (result.kind === "expired") throw new Error(`${label} device code expired`);
    if (clock.now() >= deadline) throw new Error(`${label} authorization timed out`);
    if (result.kind === "slow_down") intervalMs += 5_000;
    await waitOrAbort(clock.wait(intervalMs), signal);
  }
}

async function waitOrAbort(wait: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return wait;
  signal.throwIfAborted();
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([wait, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

type DevicePoll =
  | { readonly kind: "tokens"; readonly tokens: OidcTokens }
  | { readonly kind: "pending" | "slow_down" | "denied" | "expired" };

async function tryDeviceToken(
  client: DeviceClient,
  deviceCode: string,
  signal: AbortSignal | undefined,
): Promise<DevicePoll> {
  const label = labelOf(client);
  const as = authorizationServerFor({ deviceCodeUrl: client.deviceCodeUrl, tokenUrl: client.tokenUrl });
  const oauthClient: oauth.Client = { client_id: client.clientId };
  const opts = oauthRequestOptions<"POST", URLSearchParams>(
    [client.deviceCodeUrl, client.tokenUrl],
    `${label} device token`,
    client.fetch,
    signal,
  );
  const raw = await oauth.deviceCodeGrantRequest(as, oauthClient, oauth.None(), deviceCode, opts);
  if (raw.status === 429) {
    await raw.body?.cancel();
    return { kind: "slow_down" };
  }
  const normalized = await normalizeTokenResponse(raw, as, oauthClient);
  try {
    const processed = await oauth.processDeviceCodeResponse(as, oauthClient, normalized.response);
    return { kind: "tokens", tokens: tokensFromGrantBody(withRawIdToken(processed, normalized.rawIdToken), label) };
  } catch (error) {
    if (error instanceof oauth.ResponseBodyError) {
      if (error.error === "authorization_pending") return { kind: "pending" };
      if (error.error === "slow_down") return { kind: "slow_down" };
      if (error.error === "access_denied") return { kind: "denied" };
      if (error.error === "expired_token") return { kind: "expired" };
      throw new Error(`${label} token exchange failed (${error.status} ${error.error})`, { cause: error });
    }
    if (error instanceof oauth.OperationProcessingError && error.cause instanceof Response) {
      throw new Error(`${label} token exchange failed (${error.cause.status})`, { cause: error });
    }
    throw error;
  }
}
