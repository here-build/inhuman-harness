/**
 * Public room-route contract for Electric LiveShape + presence WebSockets.
 * Sessions must be created explicitly via HTTP RPC before opening `/session?sessionId=...`.
 */

export const UPGRADE_NOT_FOUND = 404;
export const UPGRADE_ROUTE_FAILED = 500;

export type PublicRoomTarget =
  | { readonly kind: "kernel" }
  | { readonly kind: "projects"; readonly id: string }
  | { readonly kind: "sessions"; readonly id: string };

export type PublicUpgrade =
  | { readonly action: "open"; readonly key: PublicRoomTarget }
  | {
      readonly action: "refuse";
      readonly status: number;
      readonly reason: string;
    };

export function classifyPublicUpgrade(url: string): PublicUpgrade {
  const [pathname = "/", search = ""] = url.split("?");
  const query = new URLSearchParams(search);
  const path = query.get("path");
  const sessionId = query.get("sessionId");
  switch (pathname) {
    case "/kernel":
      return { action: "open", key: { kind: "kernel" } };
    case "/project": {
      if (path == null || path === "") {
        return { action: "refuse", status: 400, reason: "missing path" };
      }
      return { action: "open", key: { kind: "projects", id: path } };
    }
    case "/session": {
      if (sessionId == null || sessionId === "") {
        return { action: "refuse", status: 400, reason: "missing sessionId" };
      }
      return { action: "open", key: { kind: "sessions", id: sessionId } };
    }
    default:
      return {
        action: "refuse",
        status: UPGRADE_NOT_FOUND,
        reason: "not found",
      };
  }
}
