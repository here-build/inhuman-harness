import { describe, expect, it } from "vitest";

import {
  type BrowserPlaneOutcome,
  type DaemonPlaneOutcome,
  encodePresenceRemoval,
  readPresenceEntries,
  routeBrowserPlaneRecord,
  routeDaemonPlaneRecord,
  UPDATE_LANE_NAMES,
} from "../plane.js";
import { parseRoom, roomKey, tagKey } from "../room.js";

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(text);
    return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function routeBrowserPlane(text: string, clientTag: string): BrowserPlaneOutcome {
  const raw = parseJsonRecord(text);
  return raw === null ? { kind: "drop" } : routeBrowserPlaneRecord(raw, text, clientTag);
}

function routeDaemonPlane(text: string): DaemonPlaneOutcome {
  const raw = parseJsonRecord(text);
  return raw === null ? { kind: "drop" } : routeDaemonPlaneRecord(raw, text);
}

describe("room keys", () => {
  it("sorts the query and keeps the original", () => {
    expect(roomKey("/session?sessionId=s1&path=%2Fp")).toBe(roomKey("/session?path=%2Fp&sessionId=s1"));
    expect(parseRoom("/kernel")).toEqual({ original: "/kernel", key: "/kernel" });
    expect(parseRoom("/project?path=%2Fa")?.original).toBe("/project?path=%2Fa");
  });
  it("only admits the daemon's upgrade paths and sane lengths", () => {
    expect(parseRoom("/other")).toBeNull();
    expect(parseRoom("/kernel/extra")).toBeNull();
    expect(parseRoom(`/project?path=${"a".repeat(1000)}`)).toBeNull();
  });
  it("keeps tags within 256 characters", () => {
    expect(tagKey("/kernel")).toBe("/kernel");
    const long = `/project?path=${"x".repeat(800)}`;
    expect(`browser:${tagKey(long)}`.length).toBeLessThan(256);
    expect(tagKey(long)).not.toBe(tagKey(`${long}y`));
  });
});

describe("plane routing and presence codec", () => {
  const tag = "abcdef012345";

  it("prefixes shape/subscribe & shape/unsubscribe across all 12 Electric lanes and restores shape/delta", () => {
    expect(UPDATE_LANE_NAMES).toEqual([
      "kernel_meta",
      "projects",
      "connections",
      "scope_nodes",
      "session_nodes",
      "active_sessions",
      "recent_sessions",
      "child_sessions",
      "pending_approvals",
      "grants",
      "scm_resources",
      "ui_slots",
    ]);

    const subscriptions = [
      { subscriptionId: "sub:1", lane: "kernel_meta", params: {} },
      { subscriptionId: "sub:2", lane: "projects", params: {} },
      { subscriptionId: "sub:3", lane: "connections", params: {} },
      { subscriptionId: "sub:4", lane: "scope_nodes", params: { scopeId: "kernel" } },
      { subscriptionId: "sub:5", lane: "session_nodes", params: { sessionId: "s1" } },
      { subscriptionId: "sub:6", lane: "active_sessions", params: { projectId: "p1" } },
      { subscriptionId: "sub:7", lane: "recent_sessions", params: { limit: 25 } },
      { subscriptionId: "sub:8", lane: "child_sessions", params: { parentSessionId: "s1" } },
      { subscriptionId: "sub:9", lane: "pending_approvals", params: { sessionId: "s1" } },
      { subscriptionId: "sub:10", lane: "grants", params: { scope: "session", sessionId: "s1" } },
      { subscriptionId: "sub:11", lane: "scm_resources", params: { scope: "kernel", kind: "bot" } },
      { subscriptionId: "sub:12", lane: "ui_slots", params: { sessionId: "s1", slotId: "statusline_left" } },
    ] as const;

    for (const item of subscriptions) {
      const sub = routeBrowserPlane(JSON.stringify({ kind: "shape/subscribe", ...item, offset: 4 }), tag);
      expect(sub.kind).toBe("subscribe");
      if (sub.kind !== "subscribe") throw new Error("expected subscribe");
      expect(JSON.parse(sub.daemonText)).toEqual({
        kind: "shape/subscribe",
        subscriptionId: `${tag}:${item.subscriptionId}`,
        lane: item.lane,
        params: item.params,
        offset: 4,
      });

      const delta = routeDaemonPlane(
        JSON.stringify({
          kind: "shape/delta",
          subscriptionId: `${tag}:${item.subscriptionId}`,
          lane: item.lane,
          offset: 5,
          reset: false,
          upserts: [{ id: "1" }],
          deletes: [],
          upToDate: true,
        }),
      );
      expect(delta.kind).toBe("to");
      if (delta.kind !== "to") throw new Error("expected targeted delta");
      expect(delta.clientTag).toBe(tag);
      expect(JSON.parse(delta.text)).toMatchObject({
        kind: "shape/delta",
        subscriptionId: item.subscriptionId,
        offset: 5,
        upToDate: true,
      });

      const unsub = routeBrowserPlane(
        JSON.stringify({ kind: "shape/unsubscribe", subscriptionId: item.subscriptionId }),
        tag,
      );
      expect(unsub).toEqual({
        kind: "unsubscribe",
        subscriptionId: item.subscriptionId,
        daemonText: JSON.stringify({
          kind: "shape/unsubscribe",
          subscriptionId: `${tag}:${item.subscriptionId}`,
        }),
      });
    }
  });

  it("rejects pending_asks, invalid lane params, legacy WS-RPC frames, and forged server frames", () => {
    expect(
      routeBrowserPlane(
        JSON.stringify({ kind: "shape/subscribe", subscriptionId: "s1", lane: "pending_asks", params: {} }),
        tag,
      ),
    ).toEqual({ kind: "drop" });
    expect(
      routeBrowserPlane(
        JSON.stringify({ kind: "shape/subscribe", subscriptionId: "s1", lane: "scope_nodes", params: {} }),
        tag,
      ),
    ).toEqual({ kind: "drop" });
    expect(
      routeBrowserPlane(
        JSON.stringify({
          kind: "shape/subscribe",
          subscriptionId: "s1",
          lane: "recent_sessions",
          params: { limit: 0 },
        }),
        tag,
      ),
    ).toEqual({ kind: "drop" });
    expect(
      routeBrowserPlane(
        JSON.stringify({ kind: "shape/subscribe", subscriptionId: "s1", lane: "kernel_meta", params: { bad: 1 } }),
        tag,
      ),
    ).toEqual({ kind: "drop" });

    // Legacy WS-RPC frames and stream frames are dropped on both browser and daemon sides.
    for (const legacy of [
      "{",
      "[1]",
      JSON.stringify({ i: 1, p: { u: "/kernel/ping", b: { json: {} } } }),
      JSON.stringify({ i: "req-1", t: 4 }),
      JSON.stringify({ i: "1", t: 2, p: { b: { json: 1 } } }),
      JSON.stringify({ notice: "broadcast" }),
      JSON.stringify({ kind: "stream/delta", sessionId: "s1", text: "hi" }),
    ]) {
      expect(routeBrowserPlane(legacy, tag)).toEqual({ kind: "drop" });
      expect(routeDaemonPlane(legacy)).toEqual({ kind: "drop" });
    }

    // Browser cannot forge server-authoritative frames.
    expect(
      routeBrowserPlane('{"kind":"shape/delta","subscriptionId":"s1","offset":0,"upserts":[],"deletes":[]}', tag),
    ).toEqual({
      kind: "drop",
    });
    expect(routeBrowserPlane('{"kind":"presence/state","entries":[]}', tag)).toEqual({ kind: "drop" });

    // Daemon shape/subscribe, untagged shape/delta, and pending_asks deltas are dropped.
    expect(
      routeDaemonPlane(
        JSON.stringify({ kind: "shape/subscribe", subscriptionId: "s1", lane: "kernel_meta", params: {} }),
      ),
    ).toEqual({ kind: "drop" });
    expect(
      routeDaemonPlane(
        JSON.stringify({ kind: "shape/delta", subscriptionId: "untagged", offset: 1, upserts: [], deletes: [] }),
      ),
    ).toEqual({ kind: "drop" });
    expect(
      routeDaemonPlane(
        JSON.stringify({
          kind: "shape/delta",
          subscriptionId: `${tag}:s1`,
          lane: "pending_asks",
          offset: 1,
          upserts: [],
          deletes: [],
        }),
      ),
    ).toEqual({ kind: "drop" });
  });

  it("routes ping/pong and presence frames properly", () => {
    expect(routeDaemonPlane('{"kind":"ping"}')).toEqual({ kind: "drop" });
    expect(routeDaemonPlane('{"kind":"pong","ts":12}')).toEqual({ kind: "drop" });
    expect(routeBrowserPlane('{"kind":"pong","ts":12}', tag)).toEqual({ kind: "drop" });
    expect(routeBrowserPlane('{"kind":"ping","ts":99}', tag)).toEqual({
      kind: "reply",
      text: '{"kind":"pong","ts":99}',
    });

    const twoTuple = JSON.stringify({ kind: "presence/update", entries: [[7, { seat: "kernel" }]] });
    expect(routeBrowserPlane(twoTuple, tag)).toEqual({
      kind: "presence-update",
      entries: [{ id: 7, clock: 0, removed: false }],
      text: twoTuple,
    });
    expect(routeDaemonPlane(twoTuple)).toEqual({ kind: "broadcast", text: twoTuple });
    expect(routeDaemonPlane('{"kind":"presence/state","entries":[[7,null,2]]}')).toEqual({
      kind: "broadcast",
      text: '{"kind":"presence/state","entries":[[7,null,2]]}',
    });
    expect(routeBrowserPlane('{"kind":"presence/query"}', tag)).toEqual({
      kind: "presence-query",
      text: '{"kind":"presence/query"}',
    });
  });

  it("reads announced presence entries and builds a removal one clock ahead", () => {
    expect(readPresenceEntries([[42, { a: 1 }, 3]])).toEqual([{ id: 42, clock: 3, removed: false }]);
    expect(readPresenceEntries([[42, { a: 1 }]])).toEqual([{ id: 42, clock: 0, removed: false }]);
    expect(readPresenceEntries([[42, null, 4]])).toEqual([{ id: 42, clock: 4, removed: true }]);
    const removal = JSON.parse(
      encodePresenceRemoval([
        [1, 5],
        [9, 0],
      ]),
    ) as { kind: string; entries: unknown[] };
    expect(removal.kind).toBe("presence/update");
    expect(readPresenceEntries(removal.entries as never)).toEqual([
      { id: 1, clock: 6, removed: true },
      { id: 9, clock: 1, removed: true },
    ]);
  });
});
