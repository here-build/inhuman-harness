/**
 * What a client does with a typed `open-url` flow step: the browser lands on the
 * daemon's loopback callback, then the client answers `{ kind: "opened", url }`.
 */
import type { FlowStep } from "@inhuman.tools/rpc-core/flow";

/** The authorize URL a typed `open-url` flow step carries. */
export function parkedUrl(step: FlowStep): URL {
  if (step.kind !== "open-url") throw new Error(`flow step has no url: ${JSON.stringify(step)}`);
  return new URL(step.url);
}

/** Where the daemon asked the authorization server to send the browser back. */
export function callbackOf(url: URL): URL {
  const callback = url.searchParams.get("callback_url") ?? url.searchParams.get("redirect_uri");
  if (callback === null) throw new Error(`no callback in ${url}`);
  return new URL(callback);
}

export type OpenedAnswer = { readonly kind: "opened"; readonly url: string };

/** The browser reaches the callback with `params`; the client answers `opened`. */
export async function hitCallback(
  step: FlowStep,
  params: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<OpenedAnswer> {
  const url = parkedUrl(step);
  const callback = callbackOf(url);
  for (const [key, value] of Object.entries(params)) callback.searchParams.set(key, value);
  await fetchImpl(callback);
  return { kind: "opened", url: url.toString() };
}

/** The browser signs in at the authorization server, which redirects it to the callback. */
export async function followAuthorize(step: FlowStep, fetchImpl: typeof fetch = fetch): Promise<OpenedAnswer> {
  const url = parkedUrl(step);
  const response = await fetchImpl(url, { redirect: "manual" });
  const location = response.headers.get("location");
  if (location === null) throw new Error(`authorize ${response.status}: ${await response.text()}`);
  await fetchImpl(location);
  return { kind: "opened", url: url.toString() };
}
