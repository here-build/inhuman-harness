/**
 * A client that behaves like the web app in remote mode (`surfaces/web/src/client/dial.ts`):
 * `RoomConnection` over `ChunkedWebSocket` for Electric LiveShape + presence, a 10 s `" ping"`,
 * and HTTP `/m/:machine/rpc/*` + `/m/:machine/assets/*` for mutations and binary assets.
 * Node's WebSocket and `fetch` take explicit `Cookie` and `Origin` headers, which a real browser sets itself.
 */
import { ChunkedWebSocket } from "@inhuman.tools/chunked-websocket/client";
import {
  bindTextFrames,
  destroyRoomConnection,
  detachLocalPresence,
  KernelDocument,
  ProjectDocument,
  RoomConnection,
  SessionDocument,
  waitForSync,
} from "@inhuman.tools/harness-peer";

import { DEV_SECRET } from "./stack.js";

export type Closed = { code: number; reason: string };

export class Room {
  readonly closes: Closed[] = [];
  readonly statuses: string[] = [];
  readonly #ping: NodeJS.Timeout;

  constructor(
    readonly provider: RoomConnection,
    readonly doc: RoomConnection["doc"],
  ) {
    detachLocalPresence(provider);
    bindTextFrames(provider, () => undefined);
    provider.on("connection-close", (event: CloseEvent | null) => {
      if (event != null) this.closes.push({ code: event.code, reason: event.reason });
    });
    provider.on("status", (event: { status: string }) => this.statuses.push(event.status));
    this.#ping = setInterval(() => {
      if (provider.ws?.readyState === 1) provider.ws.send(" ping");
    }, 10_000);
  }

  synced(timeoutMs = 20_000): Promise<void> {
    return waitForSync(this.provider, "room", timeoutMs);
  }

  destroy(): void {
    clearInterval(this.#ping);
    destroyRoomConnection(this.provider);
    this.doc.destroy();
  }
}

export class Browser {
  readonly #rooms = new Set<Room>();

  private constructor(
    readonly base: string,
    readonly cookie: string,
  ) {}

  /** `POST /auth/dev` sets the Better Auth session cookie; the browser keeps it in its jar. */
  static async login(base: string, who: { sub: string; email: string }, secret = DEV_SECRET): Promise<Browser> {
    const res = await fetch(`${base}/auth/dev`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: secret, sub: who.sub, email: who.email }),
      redirect: "manual",
    });
    const set = res.headers.getSetCookie().find((c) => c.includes("session_token="));
    if (!res.ok || set === undefined) throw new Error(`dev login failed: ${res.status}`);
    return new Browser(base, set.split(";")[0]!);
  }

  fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("cookie", this.cookie);
    return fetch(`${this.base}${path}`, { redirect: "manual", ...init, headers });
  }

  async rpc<T = unknown>(
    machineId: string,
    path: string,
    body?: unknown,
    method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" = "POST",
  ): Promise<T> {
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (method !== "GET" && method !== "HEAD") {
      headers.origin = this.base;
      if (body !== undefined) {
        headers["content-type"] = "application/json";
      }
    }
    const res = await this.fetch(`/m/${machineId}/rpc${path}`, {
      method,
      headers,
      ...(body !== undefined && method !== "GET" && method !== "HEAD" ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      throw new Error(`RPC ${method} ${path} failed (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as T;
  }

  async machines(): Promise<Array<{ machineId: string; name: string; online: boolean }>> {
    const res = await this.fetch("/api/machines");
    if (!res.ok) throw new Error(`/api/machines ${res.status}`);
    return (await res.json()) as Array<{ machineId: string; name: string; online: boolean }>;
  }

  /** The app's `new RoomConnection(roomOrigin, roomName, doc, { params, WebSocketPolyfill })`. */
  room(machineId: string, name: string, params: Record<string, string | undefined> = {}, _guid?: string): Room {
    const origin = this.base.replace(/^http/, "ws");
    const cookie = this.cookie;
    const sameOrigin = this.base;
    class CookieSocket extends ChunkedWebSocket {
      constructor(url: string | URL) {
        super(String(url), { headers: { Cookie: cookie, Origin: sameOrigin } });
      }
    }
    const cleanParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) cleanParams[k] = v;
    }
    const doc =
      name === "kernel"
        ? KernelDocument.bootstrap()
        : name === "project"
          ? ProjectDocument.create(params.path ?? "")
          : SessionDocument.create(params.sessionId ?? "e2e", params.path ?? "");
    const provider = new RoomConnection(`${origin}/m/${machineId}/room`, name, doc, {
      params: cleanParams,
      WebSocketPolyfill: CookieSocket as unknown as typeof WebSocket,
    });
    const room = new Room(provider, doc);
    this.#rooms.add(room);
    return room;
  }

  close(): void {
    for (const room of this.#rooms) room.destroy();
    this.#rooms.clear();
  }
}
