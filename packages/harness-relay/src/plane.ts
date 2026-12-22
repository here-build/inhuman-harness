/**
 * UTF-8 JSON reactivity plane routing on the shared daemon room socket.
 *
 * All clients in a room share a single daemon room WebSocket. Two browsers may both
 * subscribe with `subscriptionId: "room:nodes"`, so the relay prefixes each browser's
 * `subscriptionId` with `<clientTag>:` on the way to the daemon and restores the
 * original `subscriptionId` on inbound `shape/delta` frames addressed to that browser.
 *
 * Room sockets strictly relay Electric LiveShape (`shape/*` across the 11 canonical
 * update lanes), `presence/*`, and `ping`/`pong`. Legacy WS-RPC frames, unsupported
 * lanes (such as `pending_asks`), and browser-forged server frames (`shape/delta`,
 * `presence/state`) are dropped.
 */
import {
  pingFrameSchema,
  presenceFrameSchema,
  shapeSubscribeFrameSchema,
  shapeUnsubscribeFrameSchema,
  UPDATE_LANE_NAMES,
  type UpdateLaneName,
} from "@inhuman.tools/harness-peer/frames";

export { UPDATE_LANE_NAMES, type UpdateLaneName } from "@inhuman.tools/harness-peer/frames";

export type PresenceClient = readonly [id: number, clock: number];

export interface AnnouncedPresence {
  readonly id: number;
  readonly clock: number;
  readonly removed: boolean;
}

export interface StoredSubscription {
  readonly id: string;
  readonly lane: UpdateLaneName;
  readonly params?: Record<string, unknown>;
  readonly offset?: number;
}

export type BrowserPlaneOutcome =
  | { readonly kind: "drop" }
  | { readonly kind: "reply"; readonly text: string }
  | {
      readonly kind: "subscribe";
      readonly sub: StoredSubscription;
      readonly daemonText: string;
    }
  | {
      readonly kind: "unsubscribe";
      readonly subscriptionId: string;
      readonly daemonText: string;
    }
  | {
      readonly kind: "presence-update";
      readonly entries: readonly AnnouncedPresence[];
      readonly text: string;
    }
  | {
      readonly kind: "presence-query";
      readonly text: string;
    };

export type DaemonPlaneOutcome =
  | { readonly kind: "drop" }
  | { readonly kind: "to"; readonly clientTag: string; readonly text: string }
  | { readonly kind: "broadcast"; readonly text: string };

const ALLOWED_UPDATE_LANES: ReadonlySet<string> = new Set(UPDATE_LANE_NAMES);
const TAGGED = /^([\da-f]+):(.+)$/s;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isAllowedUpdateLane(lane: string): lane is UpdateLaneName {
  return ALLOWED_UPDATE_LANES.has(lane);
}

export function encodeTaggedSubscribe(clientTag: string, sub: StoredSubscription): string {
  return JSON.stringify({
    kind: "shape/subscribe",
    subscriptionId: `${clientTag}:${sub.id}`,
    lane: sub.lane,
    ...(sub.params === undefined ? {} : { params: sub.params }),
    ...(sub.offset === undefined ? {} : { offset: sub.offset }),
  });
}

export function encodeTaggedUnsubscribe(clientTag: string, subscriptionId: string): string {
  return JSON.stringify({
    kind: "shape/unsubscribe",
    subscriptionId: `${clientTag}:${subscriptionId}`,
  });
}

export const PRESENCE_QUERY_TEXT = '{"kind":"presence/query"}';

export function readPresenceEntries(rawEntries: unknown): AnnouncedPresence[] | null {
  if (!Array.isArray(rawEntries)) return null;
  const parsed: AnnouncedPresence[] = [];
  for (const item of rawEntries) {
    if (!Array.isArray(item) || (item.length !== 2 && item.length !== 3)) return null;
    const [id, state, clock] = item as [unknown, unknown, unknown];
    if (typeof id !== "number" || !Number.isInteger(id) || id < 0) return null;
    if (state !== null && !isRecord(state)) return null;
    const resolvedClock = item.length === 2 ? 0 : clock;
    if (typeof resolvedClock !== "number" || !Number.isInteger(resolvedClock) || resolvedClock < 0) return null;
    parsed.push({ id, clock: resolvedClock, removed: state === null });
  }
  return parsed;
}

export function encodePresenceRemoval(clients: readonly PresenceClient[]): string {
  return JSON.stringify({
    kind: "presence/update",
    entries: clients.map(([id, clock]) => [id, null, clock + 1]),
  });
}

export function routeBrowserPlaneRecord(
  raw: Record<string, unknown>,
  text: string,
  clientTag: string,
): BrowserPlaneOutcome {
  if (typeof raw.kind !== "string") {
    return { kind: "drop" };
  }

  switch (raw.kind) {
    case "ping": {
      const parsed = pingFrameSchema.safeParse(raw);
      if (!parsed.success) return { kind: "drop" };
      const ts = parsed.data.ts !== undefined && Number.isFinite(parsed.data.ts) ? parsed.data.ts : undefined;
      return {
        kind: "reply",
        text: JSON.stringify(ts === undefined ? { kind: "pong" } : { kind: "pong", ts }),
      };
    }
    case "pong":
      return { kind: "drop" };
    case "shape/subscribe": {
      const parsed = shapeSubscribeFrameSchema.safeParse(raw);
      if (!parsed.success) return { kind: "drop" };
      const sub: StoredSubscription = {
        id: parsed.data.subscriptionId,
        lane: parsed.data.lane,
        params: parsed.data.params,
        ...(parsed.data.offset === undefined ? {} : { offset: parsed.data.offset }),
      };
      return {
        kind: "subscribe",
        sub,
        daemonText: encodeTaggedSubscribe(clientTag, sub),
      };
    }
    case "shape/unsubscribe": {
      const parsed = shapeUnsubscribeFrameSchema.safeParse(raw);
      if (!parsed.success) return { kind: "drop" };
      return {
        kind: "unsubscribe",
        subscriptionId: parsed.data.subscriptionId,
        daemonText: encodeTaggedUnsubscribe(clientTag, parsed.data.subscriptionId),
      };
    }
    case "presence/update": {
      const entries = readPresenceEntries(raw.entries);
      if (entries === null) return { kind: "drop" };
      if (raw.room !== undefined && (typeof raw.room !== "string" || raw.room.trim() === "")) {
        return { kind: "drop" };
      }
      return { kind: "presence-update", entries, text };
    }
    case "presence/query":
      if (raw.room !== undefined && (typeof raw.room !== "string" || raw.room.trim() === "")) {
        return { kind: "drop" };
      }
      return { kind: "presence-query", text: PRESENCE_QUERY_TEXT };
    case "shape/delta":
    case "presence/state":
      // Server-authoritative frames: browsers cannot forge state deltas to the daemon or peers.
      return { kind: "drop" };
    default:
      return { kind: "drop" };
  }
}

export function routeBrowserPlane(text: string, clientTag: string): BrowserPlaneOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: "drop" };
  }
  if (!isRecord(raw)) {
    return { kind: "drop" };
  }
  return routeBrowserPlaneRecord(raw, text, clientTag);
}

export function routeDaemonPlaneRecord(raw: Record<string, unknown>, text: string): DaemonPlaneOutcome {
  if (typeof raw.kind !== "string") {
    return { kind: "drop" };
  }

  switch (raw.kind) {
    case "ping":
    case "pong":
      // Daemon-side keepalives stay local (DO Hibernation uses " ping"/" pong"; UDS uses RFC 6455 ping).
      return { kind: "drop" };
    case "shape/delta": {
      if (
        typeof raw.subscriptionId !== "string" ||
        typeof raw.offset !== "number" ||
        !Array.isArray(raw.upserts) ||
        !Array.isArray(raw.deletes)
      ) {
        return { kind: "drop" };
      }
      if (raw.lane !== undefined && (typeof raw.lane !== "string" || !isAllowedUpdateLane(raw.lane))) {
        return { kind: "drop" };
      }
      const match = TAGGED.exec(raw.subscriptionId);
      const clientTag = match?.[1];
      const originalId = match?.[2];
      if (clientTag === undefined || originalId === undefined) {
        return { kind: "drop" };
      }
      const taggedNeedle = `"subscriptionId":${JSON.stringify(raw.subscriptionId)}`;
      const untaggedNeedle = `"subscriptionId":${JSON.stringify(originalId)}`;
      const replaced = text.includes(taggedNeedle)
        ? text.replace(taggedNeedle, untaggedNeedle)
        : JSON.stringify({ ...raw, subscriptionId: originalId });
      return {
        kind: "to",
        clientTag,
        text: replaced,
      };
    }
    case "presence/update":
    case "presence/state":
    case "presence/query": {
      const parsed = presenceFrameSchema.safeParse(raw);
      if (!parsed.success) return { kind: "drop" };
      return { kind: "broadcast", text };
    }
    default:
      return { kind: "drop" };
  }
}

export function routeDaemonPlane(text: string): DaemonPlaneOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: "drop" };
  }
  if (!isRecord(raw)) {
    return { kind: "drop" };
  }
  return routeDaemonPlaneRecord(raw, text);
}
