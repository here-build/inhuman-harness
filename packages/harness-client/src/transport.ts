/**
 * Pure WebSocket frame transport for LiveShape (`shape/*`), ephemeral presence
 * (`presence/*`), and keepalive frames. All RPC commands travel over HTTP oRPC v2.
 */
export interface Transport {
  /** Send one plane text frame. Throws if the connection is not open. */
  send(text: string): void;
  /** Subscribe to assembled text frames. Returns the unsubscribe function. */
  onMessage(listener: (text: string) => void): () => void;
  /** Subscribe to the connection ending, with the cause when known. Returns the unsubscribe function. */
  onClose(listener: (cause?: Error) => void): () => void;
  /** Close the connection. */
  close(): void;
}

/**
 * Which plane WebSocket room an upgrade targets.
 * Sessions must be created explicitly via `runtime.sessions.create` before upgrading to `/session`.
 */
export type HarnessTarget =
  | { readonly host: "kernel" }
  | { readonly host: "project"; readonly path: string }
  | { readonly host: "session"; readonly sessionId: string };

/** The WebSocket upgrade path (with query) for a target, e.g. `/session?sessionId=s1`. */
export function harnessUpgradePath(target: HarnessTarget): string {
  switch (target.host) {
    case "kernel":
      return "/kernel";
    case "project": {
      const query = new URLSearchParams();
      query.set("path", target.path);
      return `/project?${query.toString()}`;
    }
    case "session": {
      const query = new URLSearchParams();
      query.set("sessionId", target.sessionId);
      return `/session?${query.toString()}`;
    }
  }
}

/** Full upgrade URL on a base such as `ws://localhost:8080`, for bridges that expose the daemon over TCP. */
export function harnessUpgradeUrl(base: string, target: HarnessTarget): string {
  return `${base.replace(/\/+$/, "")}${harnessUpgradePath(target)}`;
}
