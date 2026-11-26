/**
 * Browser sign-in owned by the daemon. The loopback listener starts when a
 * driver asks, parks `harness/open-url` carrying its callback, and closes
 * when the sign-in settles. Clients only open the URL and answer
 * `{ kind: "opened" }` (or `{ kind: "text", input }` to paste); none hosts a
 * listener, so a browser client signs in the same way the TUI does.
 */

import { fail, step } from "@inhuman.tools/harness-diagnostics";
import type { FlowStep } from "@inhuman.tools/rpc-core/flow";
import type { FlowPromptFn } from "@inhuman.tools/rpc-core/server";

import {
  listenOAuthLoopback,
  oauthCallbackFor,
  withCallbackParam,
  type OAuthLoopback,
  type OAuthLoopbackListen,
} from "./loopback.js";

/** A sign-in nobody finishes must not hold a port forever. */
export const BROWSER_SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export type BrowserAuthorization =
  { readonly pasted: string } | { readonly code: string; readonly state: string; readonly redirectUri: string };

type BrowserAuthTarget =
  | { readonly authUrl: string; readonly prepareAuth?: never }
  | {
      readonly authUrl?: never;
      readonly prepareAuth: (
        redirectUri: string,
      ) => Promise<{ readonly authUrl: string; readonly expectedState?: string }>;
    };

export type BrowserAuthorizeOptions = BrowserAuthTarget & {
  readonly description: string;
  /**
   * Offer a paste field, named for what it takes: a key, or the address the
   * browser ended on when it runs on another machine than the daemon.
   */
  readonly paste?: string;
  readonly expectedState?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Listen address instead of the dialect's (tests keep ChatGPT's fixed port off 1455). */
  readonly listen?: OAuthLoopbackListen;
  /** Default true; false on server contour to block daemon loopback HTTP listeners (#05). */
  readonly allowLoopback?: boolean;
  /** Per-kernel fixed-port holder map so tenants cannot supersede each other (#05). */
  readonly holders?: Map<string, () => void>;
};

/** Typed interactive prompt door: FlowStep in, FlowAnswer out. */
export type BrowserAuthorizeUi = FlowPromptFn;

/** Fixed-port callbacks (ChatGPT's 1455): the live sign-in per `host:port`, so the latest one wins. */
const holders = new Map<string, () => void>();

/**
 * Listen, park the authorize URL, settle on the first of: pasted text, the
 * browser's callback, an error, timeout, abort. A pasted redirect URL carrying
 * `code` is the callback delivered by hand. The listener is always closed.
 */
export async function authorizeInBrowser(
  ui: BrowserAuthorizeUi,
  opts: BrowserAuthorizeOptions,
): Promise<BrowserAuthorization> {
  if (opts.allowLoopback === false) {
    throw new Error("OAuth loopback callback is only available in local contour");
  }
  const activeHolders = opts.holders ?? holders;
  const dialect = oauthCallbackFor(opts.authUrl ?? "");
  const style = { ...dialect, listen: { ...dialect.listen, ...opts.listen } };
  const stop = new AbortController();
  let loopback: OAuthLoopback | undefined;
  const key = style.listen.port === 0 ? undefined : `${style.listen.host}:${style.listen.port}`;
  // Closing here, not in the superseded call's finally: the new listen must find the port free.
  const supersede = (): void => {
    loopback?.close();
    stop.abort(new DOMException("browser sign-in superseded", "AbortError"));
  };
  if (key !== undefined) {
    activeHolders.get(key)?.();
    activeHolders.set(key, supersede);
  }
  const timer = setTimeout(
    () => stop.abort(new Error("browser sign-in timed out")),
    opts.timeoutMs ?? BROWSER_SIGN_IN_TIMEOUT_MS,
  );
  const forward = (): void => stop.abort(opts.signal?.reason ?? new DOMException("aborted", "AbortError"));
  if (opts.signal?.aborted === true) forward();
  else opts.signal?.addEventListener("abort", forward, { once: true });
  /** Work that yields to the first stop: abort, supersede, timeout. */
  const until = async <T>(work: Promise<T>): Promise<T> => {
    let onStop = (): void => undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      onStop = () => reject(stop.signal.reason);
      if (stop.signal.aborted) onStop();
      else stop.signal.addEventListener("abort", onStop, { once: true });
    });
    try {
      return await Promise.race([work, stopped]);
    } finally {
      stop.signal.removeEventListener("abort", onStop);
    }
  };

  try {
    const expectedState = opts.expectedState ?? style.listen.expectedState;
    loopback = await listenOAuthLoopback({
      ...style.listen,
      ...(expectedState === undefined ? {} : { expectedState }),
    });
    stop.signal.throwIfAborted();
    const { callbackUrl, wait } = loopback;
    step(`browser sign-in listen ${callbackUrl}`);
    let resolvedExpectedState = expectedState;
    let url: string;
    if (opts.prepareAuth !== undefined) {
      const prepared = await until(opts.prepareAuth(callbackUrl));
      url = prepared.authUrl;
      resolvedExpectedState ??= prepared.expectedState;
    } else {
      url = withCallbackParam(opts.authUrl, callbackUrl, style.param);
    }
    const answer = await until(ui(openUrlStep(url, opts.description, opts.paste ?? "")));
    if (answer.kind === "dismiss") {
      throw new DOMException("aborted", "AbortError");
    }
    const pasted = answer.kind === "text" ? answer.input.trim() : "";
    if (pasted !== "") {
      step(`browser sign-in pasted chars=${pasted.length}`);
      return pastedAuthorization(pasted, callbackUrl, resolvedExpectedState);
    }
    const callback = await until(wait);
    if (resolvedExpectedState !== undefined && callback.state !== resolvedExpectedState) {
      throw new Error(
        callback.state === "" ? "OAuth sign-in state mismatch (missing state)" : "OAuth sign-in state mismatch",
      );
    }
    step(`browser sign-in callback code=${callback.code.length} state=${callback.state.length}`);
    return { code: callback.code, state: callback.state, redirectUri: callbackUrl };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") step(`browser sign-in ${error.message}`);
    else fail("browser sign-in", error);
    throw error;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", forward);
    loopback?.close();
    if (key !== undefined && activeHolders.get(key) === supersede) activeHolders.delete(key);
  }
}

function pastedAuthorization(
  pasted: string,
  redirectUri: string,
  expectedState: string | undefined,
): BrowserAuthorization {
  let url: URL;
  try {
    url = new URL(pasted);
  } catch {
    /* not a URL: the text itself is the paste */
    return { pasted };
  }
  const error = url.searchParams.get("error")?.trim() ?? "";
  if (error !== "") throw new Error(error);
  const code = url.searchParams.get("code")?.trim() ?? "";
  if (code !== "") {
    const state = url.searchParams.get("state")?.trim() ?? "";
    if (expectedState !== undefined && state !== expectedState) {
      throw new Error(state === "" ? "OAuth sign-in state mismatch (missing state)" : "OAuth sign-in state mismatch");
    }
    return { code, state, redirectUri };
  }
  return { pasted };
}

function openUrlStep(url: string, description: string, paste: string): FlowStep {
  return {
    kind: "open-url",
    url,
    description,
    ...(paste === "" ? {} : { title: paste, input: "password" as const }),
  };
}
