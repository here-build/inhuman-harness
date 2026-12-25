import { ChunkedDOTransport } from "@inhuman.tools/chunked-websocket/server";
import { DurableObject } from "cloudflare:workers";

import { isSameOriginMutation } from "./auth/index.js";
import {
  CLOSE_BAD_ROOM,
  CLOSE_OFFLINE,
  CLOSE_REPLACED,
  CLOSE_ROOM_CLOSED,
  CLOSE_SUBSCRIPTION_LIMIT,
  isConnectorCode,
} from "./close-codes.js";
import {
  encodePresenceRemoval,
  encodeTaggedSubscribe,
  encodeTaggedUnsubscribe,
  isAllowedUpdateLane,
  PRESENCE_QUERY_TEXT,
  routeBrowserPlaneRecord,
  routeDaemonPlaneRecord,
  type AnnouncedPresence,
  type PresenceClient,
  type StoredSubscription,
} from "./plane.js";
import { newClientTag, parseRoom, roomKey, tagKey } from "./room.js";
import { userStub } from "./stubs.js";
import { encodeServerFrame, PING, PONG } from "./tunnel/protocol.js";
import { TunnelServer } from "./tunnel/server.js";

/** The last browser left: keep the daemon room socket this long in case a tab reloads. */
const DEFAULT_ROOM_GRACE_MS = 30_000;
/** The control socket is gone: keep daemon room sockets this long in case the connector reconnects. */
const DEFAULT_CONTROL_GRACE_MS = 60_000;
/** Do not ask the connector to dial the same room again within this long. */
const OPEN_DEBOUNCE_MS = 10_000;
/** Conservative V8 structured-clone byte ceiling under Workers' 2 KiB attachment cap. */
const ATTACHMENT_STRUCTURED_CLONE_CAP = 1900;
const MAX_AWARENESS_CLIENTS = 64;
const MAX_SUBSCRIPTIONS = 64;
const MAX_SUBSCRIPTION_ID_CHARS = 256;
const MAX_SUBSCRIPTION_PARAMS_BYTES = 16_384;
const UTF8_ENCODER = new TextEncoder();

interface ControlAttachment {
  role: "control";
  sub: string;
  machineId: string;
}
interface DaemonAttachment {
  role: "daemon";
  /** The daemon's own upgrade path and query, as dialed. */
  room: string;
  /** Set when the last browser left. Cleared by the next one. */
  idleSince?: number;
  /** Set when the control socket was lost. Cleared when one returns. */
  lostAt?: number;
}
interface BrowserAttachment {
  role: "browser";
  room: string;
  /** Random per socket; prefixes its shape subscriptionIds. */
  clientTag: string;
  /** Presence clients this socket announced: [id, latest clock]. */
  aw: [number, number][];
}
type Attachment = ControlAttachment | DaemonAttachment | BrowserAttachment;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const NON_LATIN1 = /[^\u0000-\u00ff]/;

function estimateStructuredCloneBytes(value: unknown): number {
  if (typeof value === "string") {
    return (NON_LATIN1.test(value) ? value.length * 2 : value.length) + 8;
  }
  if (typeof value === "number" || typeof value === "boolean" || value == null) return 8;
  if (Array.isArray(value)) {
    let total = 16;
    for (const item of value) total += estimateStructuredCloneBytes(item);
    return total;
  }
  if (typeof value === "object") {
    let total = 24;
    for (const [k, v] of Object.entries(value)) {
      total += estimateStructuredCloneBytes(k) + estimateStructuredCloneBytes(v);
    }
    return total;
  }
  return 16;
}

function wantsJsonOffline(req: Request, target: string): boolean {
  if (target.startsWith("/rpc/") || target.startsWith("/uhp/")) return true;
  const accept = req.headers.get("accept")?.toLowerCase() ?? "";
  return accept.includes("application/json");
}

const offline = (req: Request, target: string): Response => {
  if (wantsJsonOffline(req, target)) {
    return new Response(JSON.stringify({ error: "machine_offline", message: "Machine offline" }), {
      status: 503,
      headers: { "content-type": "application/json", "retry-after": "5", "cache-control": "no-store" },
    });
  }
  return new Response(
    "<!doctype html><title>Machine offline</title><h1>Machine offline</h1><p>The machine is not connected to the relay.</p>",
    {
      status: 503,
      headers: { "content-type": "text/html; charset=utf-8", "retry-after": "5", "cache-control": "no-store" },
    },
  );
};

/**
 * One per (sub, machineId). Holds the daemon's control socket (room open signals and the HTTP
 * tunnel for `/app*`, `/file`, `/rpc/*`, `/assets/*`), and per room the daemon's room socket plus
 * any browsers, routing UTF-8 JSON reactivity plane frames (`shape/*` across the 12 Electric lanes,
 * `presence/*`, `ping`/`pong`). Active shape subscriptions are stored in Durable Object SQLite
 * (`ws_subscriptions`), keeping socket attachments minimal without silent eviction.
 */
export class MachineDO extends DurableObject<Env> {
  private static readonly ALLOWED_RPC_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
  private static readonly MUTATING_RPC_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
  private readonly opening = new Map<string, number>();
  private readonly attachmentCache = new WeakMap<WebSocket, Attachment>();
  private readonly roomKeyCache = new WeakMap<WebSocket, string | null>();
  private readonly browsersByRoom = new Map<string, Map<string, WebSocket>>();
  private sweptOrphans = false;
  private readonly transport = new ChunkedDOTransport((ws, data) => this.onMessage(ws, data), {
    onProtocolError: (ws, err) => {
      // eslint-disable-next-line no-console -- relay diagnostics, visible in `wrangler tail`
      console.warn("[relay] bad chunked frame:", err.message);
      try {
        ws.close(1009, "chunk protocol error");
      } catch {
        // Closing already.
      }
    },
  });
  private readonly tunnel = new TunnelServer((frame) => {
    const control = this.control();
    if (control === undefined) throw new Error("machine offline");
    this.transport.send(control, frame);
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ws_subscriptions (
        client_tag TEXT NOT NULL,
        sub_id TEXT NOT NULL,
        room_key TEXT NOT NULL,
        lane TEXT NOT NULL,
        params_json TEXT,
        PRIMARY KEY (client_tag, sub_id)
      );
      CREATE INDEX IF NOT EXISTS idx_ws_subscriptions_room ON ws_subscriptions(room_key);
    `);
    // The edge answers keepalives; idle sockets never wake us.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  private ensureCleanSql(): void {
    if (this.sweptOrphans) return;
    this.sweptOrphans = true;
    this.sweepOrphanSubscriptions();
  }

  private getAttachment(ws: WebSocket): Attachment | undefined {
    const cached = this.attachmentCache.get(ws);
    if (cached !== undefined) return cached;
    const deserialized = (ws.deserializeAttachment() as Attachment | null) ?? undefined;
    if (deserialized !== undefined) this.attachmentCache.set(ws, deserialized);
    return deserialized;
  }

  private setAttachment(ws: WebSocket, att: Attachment): void {
    ws.serializeAttachment(att);
    this.attachmentCache.set(ws, att);
  }

  private getRoomKey(ws: WebSocket, room: string): string | null {
    const cached = this.roomKeyCache.get(ws);
    if (cached !== undefined) return cached;
    const key = roomKey(room);
    this.roomKeyCache.set(ws, key);
    return key;
  }

  private browsersMap(key: string): Map<string, WebSocket> {
    let map = this.browsersByRoom.get(key);
    if (map === undefined) {
      map = new Map<string, WebSocket>();
      for (const ws of this.ctx.getWebSockets(`browser:${tagKey(key)}`)) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        const att = this.getAttachment(ws);
        if (att?.role === "browser") {
          map.set(att.clientTag, ws);
          this.roomKeyCache.set(ws, key);
        }
      }
      this.browsersByRoom.set(key, map);
    }
    return map;
  }

  private browserSocket(key: string, clientTag: string): WebSocket | undefined {
    const map = this.browsersMap(key);
    const ws = map.get(clientTag);
    if (ws === undefined) return undefined;
    if (ws.readyState !== WebSocket.OPEN) {
      map.delete(clientTag);
      if (map.size === 0) this.browsersByRoom.delete(key);
      return undefined;
    }
    return ws;
  }

  private sweepOrphanSubscriptions(): void {
    const liveTags = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.getAttachment(ws);
      if (a?.role === "browser") liveTags.add(a.clientTag);
    }
    const storedTags = this.ctx.storage.sql
      .exec<{ client_tag: string }>("SELECT DISTINCT client_tag FROM ws_subscriptions")
      .toArray();
    for (const row of storedTags) {
      if (!liveTags.has(row.client_tag)) {
        this.ctx.storage.sql.exec("DELETE FROM ws_subscriptions WHERE client_tag = ?", row.client_tag);
      }
    }
  }

  // ---- HTTP entry ----

  override async fetch(req: Request): Promise<Response> {
    const role = req.headers.get("x-relay-role");
    const sub = req.headers.get("x-relay-sub");
    const machineId = req.headers.get("x-relay-machine");
    if (!sub || !machineId) return new Response("not implemented", { status: 501 });
    const url = new URL(req.url);

    if (role === "daemon") {
      if (url.pathname.endsWith("/control")) return this.acceptControl(req, { role: "control", sub, machineId });
      const room = roomOf(url);
      if (room !== null) return this.acceptRoom(req, "daemon", room);
    }
    if (role === "browser") {
      const room = roomOf(url);
      if (room !== null) return this.acceptRoom(req, "browser", room);
      const tunnelPath = /^\/m\/[^/]+(\/.*)$/.exec(url.pathname)?.[1];
      if (
        tunnelPath === "/file" ||
        tunnelPath === "/app" ||
        tunnelPath?.startsWith("/app/") ||
        tunnelPath?.startsWith("/rpc/") ||
        tunnelPath?.startsWith("/assets/")
      ) {
        return this.serveTunnel(req, tunnelPath + url.search, url);
      }
    }
    return new Response("not implemented", { status: 501 });
  }

  // ---- control socket and tunnel ----

  private control(): WebSocket | undefined {
    return this.ctx.getWebSockets("control").find((w) => w.readyState === WebSocket.OPEN);
  }

  private async acceptControl(req: Request, att: ControlAttachment): Promise<Response> {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    // A reconnecting daemon supersedes its stale socket; calls on the old one are lost.
    const stale = this.ctx.getWebSockets("control");
    if (stale.length > 0) this.tunnel.failAll("machine reconnected");
    for (const old of stale) old.close(CLOSE_REPLACED, "replaced");
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ["control"]);
    this.setAttachment(pair[1], att);
    // Back in contact: room sockets are no longer on a clock, and rooms with browsers but no daemon get dialed.
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.getAttachment(ws);
      if (a?.role === "daemon" && a.lostAt !== undefined) {
        delete a.lostAt;
        this.setAttachment(ws, a);
      }
    }
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.getAttachment(ws);
      if (a?.role !== "browser") continue;
      const key = this.getRoomKey(ws, a.room);
      if (key !== null && this.daemonSocket(key) === undefined) this.requestOpen(a.room, key);
    }
    await userStub(this.env, att.sub).setOnline(att.machineId, true);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private async serveTunnel(req: Request, target: string, url: URL): Promise<Response> {
    const method = req.method.toUpperCase();
    if (target.startsWith("/rpc/")) {
      if (!MachineDO.ALLOWED_RPC_METHODS.has(method)) {
        return new Response("method not allowed", { status: 405 });
      }
      if (MachineDO.MUTATING_RPC_METHODS.has(method) && !isSameOriginMutation(req, url)) {
        return new Response("forbidden", { status: 403 });
      }
    } else if (method !== "GET" && method !== "HEAD") {
      return new Response("method not allowed", { status: 405 });
    }
    if (this.control() === undefined) return offline(req, target);
    const response = await this.tunnel.call(req, target);
    if (target === "/file" || target.startsWith("/file?")) {
      return hardenTunneledFileResponse(target, response);
    }
    return response;
  }

  private onControlMessage(data: ArrayBuffer | string): void {
    try {
      if (typeof data === "string") this.tunnel.onText(data);
      else this.tunnel.onBinary(data);
    } catch (error) {
      // eslint-disable-next-line no-console -- relay diagnostics, visible in `wrangler tail`
      console.warn("[relay] bad tunnel frame:", error instanceof Error ? error.message : error);
    }
  }

  private requestOpen(original: string, key: string): void {
    const now = Date.now();
    const last = this.opening.get(key);
    if (last !== undefined && now - last < OPEN_DEBOUNCE_MS) return;
    const control = this.control();
    if (control === undefined) return;
    this.opening.set(key, now);
    this.transport.send(control, encodeServerFrame({ t: "open", room: original }));
  }

  // ---- room sockets ----

  private async acceptRoom(req: Request, role: "daemon" | "browser", rest: string): Promise<Response> {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const parsed = parseRoom(rest);
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    if (parsed === null) {
      server.accept();
      server.close(CLOSE_BAD_ROOM, "unknown room");
      return new Response(null, { status: 101, webSocket: client });
    }
    const { original, key } = parsed;

    if (role === "browser" && this.control() === undefined) {
      server.accept();
      server.close(CLOSE_OFFLINE, "offline");
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === "daemon") {
      // A redialing connector supersedes its stale room socket.
      for (const old of this.ctx.getWebSockets(`daemon:${tagKey(key)}`)) old.close(CLOSE_REPLACED, "replaced");
    }
    this.ensureCleanSql();
    this.ctx.acceptWebSocket(server, [`${role}:${tagKey(key)}`]);
    this.roomKeyCache.set(server, key);
    if (role === "daemon") {
      const browsers = this.browserSockets(key);
      const att: DaemonAttachment = { role, room: original };
      if (browsers.length === 0) att.idleSince = Date.now();
      this.setAttachment(server, att);
      this.opening.delete(key);
      if (browsers.length > 0) {
        this.replayBrowserStateToDaemon(key, server, browsers);
      }
      if (att.idleSince !== undefined) await this.scheduleAlarm(att.idleSince + this.roomGrace());
    } else {
      const browserAtt: BrowserAttachment = {
        role,
        room: original,
        clientTag: newClientTag(),
        aw: [],
      };
      if (!this.saveBrowserAttachment(server, browserAtt)) {
        return new Response(null, { status: 101, webSocket: client });
      }
      const existingMap = this.browsersByRoom.get(key);
      if (existingMap !== undefined) {
        existingMap.set(browserAtt.clientTag, server);
      }
      const daemon = this.daemonSocket(key);
      if (daemon === undefined) {
        this.requestOpen(original, key);
      } else {
        this.clearIdle(daemon);
        // Ask the daemon for its current presence snapshot so the newly joined browser receives it.
        this.send(daemon, PRESENCE_QUERY_TEXT);
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  private replayBrowserStateToDaemon(key: string, daemon: WebSocket, browsers: readonly WebSocket[]): void {
    const liveTags = new Map<string, WebSocket>();
    for (const browser of browsers) {
      const att = this.getAttachment(browser);
      if (att?.role === "browser") liveTags.set(att.clientTag, browser);
    }
    const rows = this.ctx.storage.sql
      .exec<{ client_tag: string; sub_id: string; lane: string; params_json: string | null }>(
        "SELECT client_tag, sub_id, lane, params_json FROM ws_subscriptions WHERE room_key = ?",
        key,
      )
      .toArray();
    for (const row of rows) {
      if (!liveTags.has(row.client_tag)) {
        this.ctx.storage.sql.exec("DELETE FROM ws_subscriptions WHERE client_tag = ?", row.client_tag);
        continue;
      }
      if (!isAllowedUpdateLane(row.lane)) {
        this.ctx.storage.sql.exec(
          "DELETE FROM ws_subscriptions WHERE client_tag = ? AND sub_id = ?",
          row.client_tag,
          row.sub_id,
        );
        continue;
      }
      let params: Record<string, unknown> | undefined;
      if (row.params_json !== null) {
        try {
          const parsed = JSON.parse(row.params_json);
          if (isPlainRecord(parsed)) params = parsed;
        } catch {
          // Ignore corrupted stored params JSON and omit params.
        }
      }
      // Strip subscribe-time offsets on redial replay so fresh daemon sockets always send a clean reset snapshot.
      this.send(
        daemon,
        encodeTaggedSubscribe(row.client_tag, {
          id: row.sub_id,
          lane: row.lane,
          ...(params === undefined ? {} : { params }),
        }),
      );
    }
    this.send(daemon, PRESENCE_QUERY_TEXT);
    for (const browser of liveTags.values()) {
      this.send(browser, PRESENCE_QUERY_TEXT);
    }
  }

  private send(ws: WebSocket, text: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      this.transport.send(ws, text);
    } catch {
      // Closing under us; its close event cleans up.
    }
  }

  private daemonSocket(key: string): WebSocket | undefined {
    return this.ctx.getWebSockets(`daemon:${tagKey(key)}`).find((w) => w.readyState === WebSocket.OPEN);
  }

  private browserSockets(key: string): WebSocket[] {
    const map = this.browsersMap(key);
    const open: WebSocket[] = [];
    for (const [tag, ws] of map) {
      if (ws.readyState === WebSocket.OPEN) {
        open.push(ws);
      } else {
        map.delete(tag);
      }
    }
    if (map.size === 0) this.browsersByRoom.delete(key);
    return open;
  }

  private roomSockets(key: string): WebSocket[] {
    const daemon = this.daemonSocket(key);
    return daemon === undefined ? this.browserSockets(key) : [daemon, ...this.browserSockets(key)];
  }

  private clearIdle(daemon: WebSocket): void {
    const att = this.getAttachment(daemon);
    if (att?.role !== "daemon" || att.idleSince === undefined) return;
    delete att.idleSince;
    this.setAttachment(daemon, att);
  }

  // ---- messages ----

  override async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    try {
      this.transport.onRawMessage(ws, message);
    } catch (error) {
      // eslint-disable-next-line no-console -- relay diagnostics, visible in `wrangler tail`
      console.warn("[relay] bad frame:", error instanceof Error ? error.stack : error);
    }
  }

  private onMessage(ws: WebSocket, data: ArrayBuffer | string): void {
    this.ensureCleanSql();
    const att = this.getAttachment(ws);
    if (att === undefined) return;
    if (att.role === "control") {
      this.onControlMessage(data);
      return;
    }
    const key = this.getRoomKey(ws, att.room);
    if (key === null) return;
    // Room traffic is strictly UTF-8 JSON text; legacy binary frames are dropped.
    if (typeof data !== "string") return;
    if (att.role === "browser") this.browserText(ws, att, key, data);
    else this.daemonText(key, data);
  }

  private saveBrowserAttachment(ws: WebSocket, att: BrowserAttachment): boolean {
    if (estimateStructuredCloneBytes(att) > ATTACHMENT_STRUCTURED_CLONE_CAP) {
      try {
        ws.close(CLOSE_SUBSCRIPTION_LIMIT, "attachment budget exceeded");
      } catch {
        // Closing already.
      }
      return false;
    }
    try {
      this.setAttachment(ws, att);
      return true;
    } catch {
      try {
        ws.close(CLOSE_SUBSCRIPTION_LIMIT, "attachment budget exceeded");
      } catch {
        // Closing already.
      }
      return false;
    }
  }

  private trackPresence(ws: WebSocket, att: BrowserAttachment, entries: readonly AnnouncedPresence[]): boolean {
    if (entries.length === 0) return true;
    const clients = new Map<number, number>(att.aw);
    for (const entry of entries) {
      if (entry.removed) clients.delete(entry.id);
      else clients.set(entry.id, entry.clock);
    }
    if (clients.size > MAX_AWARENESS_CLIENTS) {
      try {
        ws.close(CLOSE_SUBSCRIPTION_LIMIT, "too many presence clients");
      } catch {
        // Closing already.
      }
      return false;
    }
    att.aw = [...clients];
    return this.saveBrowserAttachment(ws, att);
  }

  private recordSubscription(ws: WebSocket, att: BrowserAttachment, key: string, sub: StoredSubscription): boolean {
    if (sub.id.length > MAX_SUBSCRIPTION_ID_CHARS || sub.lane.length > MAX_SUBSCRIPTION_ID_CHARS) {
      try {
        ws.close(CLOSE_SUBSCRIPTION_LIMIT, "subscription identifier too large");
      } catch {
        // Closing already.
      }
      return false;
    }
    const paramsJson = sub.params === undefined ? null : JSON.stringify(sub.params);
    if (paramsJson !== null && UTF8_ENCODER.encode(paramsJson).byteLength > MAX_SUBSCRIPTION_PARAMS_BYTES) {
      try {
        ws.close(CLOSE_SUBSCRIPTION_LIMIT, "subscription params too large");
      } catch {
        // Closing already.
      }
      return false;
    }
    const exists =
      this.ctx.storage.sql
        .exec<{ present: number }>(
          "SELECT 1 AS present FROM ws_subscriptions WHERE client_tag = ? AND sub_id = ? LIMIT 1",
          att.clientTag,
          sub.id,
        )
        .toArray().length > 0;
    if (!exists) {
      const countRow = this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM ws_subscriptions WHERE client_tag = ?", att.clientTag)
        .one();
      if (countRow.cnt >= MAX_SUBSCRIPTIONS) {
        try {
          ws.close(CLOSE_SUBSCRIPTION_LIMIT, "too many shape subscriptions");
        } catch {
          // Closing already.
        }
        return false;
      }
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO ws_subscriptions (client_tag, sub_id, room_key, lane, params_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(client_tag, sub_id) DO UPDATE SET
         room_key = excluded.room_key,
         lane = excluded.lane,
         params_json = excluded.params_json`,
      att.clientTag,
      sub.id,
      key,
      sub.lane,
      paramsJson,
    );
    return true;
  }

  private removeSubscription(att: BrowserAttachment, subscriptionId: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM ws_subscriptions WHERE client_tag = ? AND sub_id = ?",
      att.clientTag,
      subscriptionId,
    );
  }

  private browserText(ws: WebSocket, att: BrowserAttachment, key: string, text: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return;
    }
    if (!isPlainRecord(raw)) return;

    const plane = routeBrowserPlaneRecord(raw, text, att.clientTag);
    switch (plane.kind) {
      case "drop":
        return;
      case "reply":
        this.send(ws, plane.text);
        return;
      case "subscribe": {
        if (!this.recordSubscription(ws, att, key, plane.sub)) return;
        const daemon = this.daemonSocket(key);
        if (daemon !== undefined) this.send(daemon, plane.daemonText);
        return;
      }
      case "unsubscribe": {
        this.removeSubscription(att, plane.subscriptionId);
        const daemon = this.daemonSocket(key);
        if (daemon !== undefined) this.send(daemon, plane.daemonText);
        return;
      }
      case "presence-update": {
        if (!this.trackPresence(ws, att, plane.entries)) return;
        for (const other of this.roomSockets(key)) {
          if (other !== ws) this.send(other, plane.text);
        }
        return;
      }
      case "presence-query": {
        const daemon = this.daemonSocket(key);
        if (daemon !== undefined) this.send(daemon, plane.text);
        return;
      }
    }
  }

  private daemonText(key: string, text: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return;
    }
    if (!isPlainRecord(raw)) return;

    const plane = routeDaemonPlaneRecord(raw, text);
    switch (plane.kind) {
      case "drop":
        return;
      case "broadcast": {
        for (const b of this.browserSockets(key)) this.send(b, plane.text);
        return;
      }
      case "to": {
        const owner = this.browserSocket(key, plane.clientTag);
        if (owner !== undefined) this.send(owner, plane.text);
        return;
      }
    }
  }

  // ---- closing ----

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.gone(ws, code, reason);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.gone(ws, 1006, "");
  }

  private async gone(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.ensureCleanSql();
    this.transport.detach(ws);
    const att = this.getAttachment(ws);
    const cachedKey = att !== undefined && att.role !== "control" ? this.getRoomKey(ws, att.room) : null;
    this.attachmentCache.delete(ws);
    this.roomKeyCache.delete(ws);
    if (att === undefined) return;
    if (att.role === "control") {
      await this.controlGone(ws, att);
      return;
    }
    const key = cachedKey;
    if (key === null) return;
    if (att.role === "browser") {
      const roomMap = this.browsersByRoom.get(key);
      if (roomMap?.get(att.clientTag) === ws) {
        roomMap.delete(att.clientTag);
        if (roomMap.size === 0) this.browsersByRoom.delete(key);
      }
      const storedSubs = this.ctx.storage.sql
        .exec<{ sub_id: string }>("SELECT sub_id FROM ws_subscriptions WHERE client_tag = ?", att.clientTag)
        .toArray();
      const daemon = this.daemonSocket(key);
      if (daemon !== undefined) {
        for (const sub of storedSubs) {
          this.send(daemon, encodeTaggedUnsubscribe(att.clientTag, sub.sub_id));
        }
      }
      this.ctx.storage.sql.exec("DELETE FROM ws_subscriptions WHERE client_tag = ?", att.clientTag);
      if (att.aw.length > 0) {
        const removal = encodePresenceRemoval(att.aw as PresenceClient[]);
        for (const peer of this.roomSockets(key)) {
          if (peer !== ws) this.send(peer, removal);
        }
      }
      if (daemon !== undefined && this.browserSockets(key).every((b) => b === ws)) {
        const d = this.getAttachment(daemon);
        if (d?.role === "daemon") {
          d.idleSince = Date.now();
          this.setAttachment(daemon, d);
          await this.scheduleAlarm(d.idleSince + this.roomGrace());
        }
      }
      return;
    }
    // Daemon room socket. A newer one for the same room means a redial, not a loss.
    if (this.ctx.getWebSockets(`daemon:${tagKey(key)}`).some((w) => w !== ws && w.readyState === WebSocket.OPEN))
      return;
    this.opening.delete(key);
    // A connector reports a refused upgrade in its own code; anything else is a plain room loss.
    const browserCode = isConnectorCode(code) ? code : CLOSE_ROOM_CLOSED;
    for (const b of this.browserSockets(key)) b.close(browserCode, (reason || "daemon room closed").slice(0, 120));
  }

  private async controlGone(closing: WebSocket, att: ControlAttachment): Promise<void> {
    // Another live control socket means the daemon already reconnected.
    if (this.ctx.getWebSockets("control").some((w) => w !== closing && w.readyState === WebSocket.OPEN)) return;
    this.tunnel.failAll("machine disconnected");
    // Room sockets belong to the connector and usually die with it; if they do not, the alarm ends them.
    const lostAt = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.getAttachment(ws);
      if (a?.role !== "daemon") continue;
      a.lostAt = lostAt;
      this.setAttachment(ws, a);
    }
    await this.scheduleAlarm(lostAt + this.controlGrace());
    await userStub(this.env, att.sub).setOnline(att.machineId, false);
  }

  // ---- alarm: idle rooms and orphaned room sockets ----

  private roomGrace(): number {
    return Number(this.env.ROOM_GRACE_MS ?? DEFAULT_ROOM_GRACE_MS);
  }

  private controlGrace(): number {
    return Number(this.env.CONTROL_GRACE_MS ?? DEFAULT_CONTROL_GRACE_MS);
  }

  private async scheduleAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) await this.ctx.storage.setAlarm(at);
  }

  override async alarm(): Promise<void> {
    this.ensureCleanSql();
    this.sweepOrphanSubscriptions();
    const now = Date.now();
    let next: number | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.getAttachment(ws);
      if (att?.role !== "daemon" || ws.readyState !== WebSocket.OPEN) continue;
      const key = this.getRoomKey(ws, att.room);
      const deadlines: number[] = [];
      if (att.idleSince !== undefined) deadlines.push(att.idleSince + this.roomGrace());
      if (att.lostAt !== undefined) deadlines.push(att.lostAt + this.controlGrace());
      if (deadlines.length === 0) continue;
      const due = Math.min(...deadlines);
      if (due > now) {
        next = next === null ? due : Math.min(next, due);
        continue;
      }
      if (key !== null && att.lostAt !== undefined) {
        for (const b of this.browserSockets(key)) b.close(CLOSE_OFFLINE, "offline");
      }
      ws.close(1000, att.lostAt === undefined ? "idle" : "machine offline");
    }
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }
}

function roomOf(url: URL): string | null {
  const m = /^\/(?:m|d)\/[^/]+\/room(\/.*)$/.exec(url.pathname);
  return m === null ? null : m[1]! + url.search;
}

const ACTIVE_TUNNEL_FILE_EXT = /\.(?:html?|xhtml|svgz?|xml|[mc]?js|css|swf)$/i;
const ACTIVE_TUNNEL_CONTENT_TYPE =
  /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/css|application\/x-shockwave-flash)(?:;|$)/i;

function hardenTunneledFileResponse(target: string, response: Response): Response {
  const url = new URL(target, "https://relay.invalid");
  const filePath = url.searchParams.get("path") ?? "";
  const contentType = response.headers.get("content-type") ?? "";
  const active = ACTIVE_TUNNEL_FILE_EXT.test(filePath) || ACTIVE_TUNNEL_CONTENT_TYPE.test(contentType.trim());
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  if (active) {
    const rawBase = filePath.split(/[/\\]/).pop() ?? "download";
    const safeName = rawBase.replaceAll(/[^\w.-]/g, "_") || "download";
    headers.set("Content-Type", "text/plain; charset=utf-8");
    headers.set("Content-Disposition", `attachment; filename="${safeName}"`);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
