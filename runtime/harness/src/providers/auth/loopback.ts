/**
 * Localhost OAuth callback for PKCE. The daemon owns it ({@link authorizeInBrowser}
 * starts one per sign-in); no client hosts a listener.
 *
 * Only the configured path with `code` or `error` settles. Browsers request
 * icons and other paths in parallel; those must not abort the waiter —
 * otherwise the HTML says Connected while the parked flow never receives its answer.
 *
 * OpenRouter takes `callback_url` on a random 127.0.0.1 port. OIDC (Grok,
 * ChatGPT) takes `redirect_uri`. ChatGPT's public client is registered at
 * localhost:1455/auth/callback.
 * BIND_ADVERTISE: listen on 127.0.0.1 while advertising localhost —
 * Node IPv6 `localhost` bind would miss the public client.
 */
import { Server } from "node:http";

import { createAdaptorServer, type HttpBindings } from "@hono/node-server";
import { fail, step } from "@inhuman.tools/harness-commons/diagnostics";
import { Hono } from "hono";

export type OAuthLoopbackListen = {
  readonly host?: string;
  readonly port?: number;
  readonly path?: string;
  readonly expectedState?: string;
};

export type OAuthCallback = {
  readonly code: string;
  readonly state: string;
};

export type OAuthLoopback = {
  readonly callbackUrl: string;
  readonly wait: Promise<OAuthCallback>;
  close(): void;
};

export type OAuthCallbackStyle = {
  readonly param: "callback_url" | "redirect_uri";
  readonly listen: Required<Omit<OAuthLoopbackListen, "expectedState">>;
};

const DEFAULT_LISTEN: Required<Omit<OAuthLoopbackListen, "expectedState">> = {
  host: "127.0.0.1",
  port: 0,
  path: "/callback",
};

export function oauthCallbackFor(authUrl: string): OAuthCallbackStyle {
  let host: string;
  try {
    host = new URL(authUrl).host;
  } catch {
    host = "";
  }
  if (host === "openrouter.ai" || host === "www.openrouter.ai") {
    return { param: "callback_url", listen: { ...DEFAULT_LISTEN } };
  }
  if (host === "auth.openai.com") {
    return {
      param: "redirect_uri",
      listen: { host: "localhost", port: 1455, path: "/auth/callback" },
    };
  }
  return { param: "redirect_uri", listen: { ...DEFAULT_LISTEN } };
}

export function withCallbackParam(
  authUrl: string,
  callbackUrl: string,
  param: "callback_url" | "redirect_uri",
): string {
  const url = new URL(authUrl);
  url.searchParams.set(param, callbackUrl);
  return url.toString();
}

export async function listenOAuthLoopback(opts: OAuthLoopbackListen = {}): Promise<OAuthLoopback> {
  const host = opts.host ?? DEFAULT_LISTEN.host;
  const port = opts.port ?? DEFAULT_LISTEN.port;
  const path = opts.path ?? DEFAULT_LISTEN.path;
  const expectedState = opts.expectedState;

  let settle!: (error: Error | null, callback?: OAuthCallback) => void;
  const settleAfterFlush = (outgoing: HttpBindings["outgoing"] | undefined, fn: () => void): void => {
    if (outgoing !== undefined) {
      outgoing.once("finish", fn);
    } else {
      queueMicrotask(fn);
    }
  };
  const app = new Hono<{ Bindings: HttpBindings }>();
  app.get(path, (c) => {
    const code = c.req.query("code")?.trim() ?? "";
    const state = c.req.query("state")?.trim() ?? "";
    const error = c.req.query("error")?.trim() ?? "";
    if (error !== "") {
      fail("oauth loopback", error);
      settleAfterFlush(c.env.outgoing, () => settle(new Error(error)));
      return c.html("<!doctype html><p>Authorization did not complete. You can close this window.</p>", 200);
    }
    if (code !== "") {
      if (expectedState !== undefined && state !== expectedState) {
        const reason = state === "" ? "OAuth callback state mismatch (missing state)" : "OAuth callback state mismatch";
        fail("oauth loopback", reason);
        settleAfterFlush(c.env.outgoing, () => settle(new Error(reason)));
        return c.html("<!doctype html><p>Authorization state mismatch. You can close this window.</p>", 400);
      }
      step(`oauth loopback code=${code.length} state=${state.length}`);
      settleAfterFlush(c.env.outgoing, () => settle(null, { code, state }));
      return c.html("<!doctype html><p>Connected. You can close this window.</p>", 200);
    }
    step(`oauth loopback ignore ${c.req.path}`);
    return c.body(null, 204);
  });
  app.all("*", (c) => c.body(null, 204));

  const server = createAdaptorServer({ fetch: app.fetch });
  if (!(server instanceof Server)) {
    throw new TypeError("oauth loopback: expected HTTP/1.1 Server from createAdaptorServer");
  }

  const wait = new Promise<OAuthCallback>((resolve, reject) => {
    let settled = false;
    settle = (error: Error | null, callback?: OAuthCallback): void => {
      if (settled) return;
      settled = true;
      if (error === null) {
        resolve(callback ?? { code: "", state: "" });
      } else {
        reject(error);
      }
      server.close();
    };
    server.on("error", (error) => {
      fail("oauth loopback server", error);
      settle(error);
    });
  });

  // A failed listen rejects `wait` too; nobody awaits it yet and the daemon must not die on it.
  wait.catch(() => undefined);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host === "localhost" ? "127.0.0.1" : host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (typeof address !== "object" || address === null) {
    server.closeAllConnections();
    server.close();
    throw new Error("oauth loopback: no address");
  }
  const advertisedHost = host === "localhost" ? "localhost" : "127.0.0.1";
  return {
    callbackUrl: `http://${advertisedHost}:${address.port}${path}`,
    wait,
    close: () => {
      // Tear down keep-alive sockets so fixed ports like 1455 are released immediately.
      server.closeAllConnections();
      server.close();
    },
  };
}
