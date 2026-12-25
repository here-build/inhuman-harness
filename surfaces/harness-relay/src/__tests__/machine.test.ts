import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { buildDevCredential } from "../auth/dev.js";
import { handle } from "../index.js";
import { readPresenceEntries, UPDATE_LANE_NAMES } from "../plane.js";
import { machineStub, userStub } from "../stubs.js";
import { DEV_SECRET, loginDevCookie, ORIGIN, testEnv, uniqueSub } from "./helpers.js";
import { BrowserPlanePeer, DaemonPlanePeer, Peer, presenceFrame } from "./peers.js";
import { decodeServerFrame, encodeChunk, encodeNodeFrame, type ReqFrame } from "../tunnel/protocol.js";
import { TunnelServer } from "../tunnel/server.js";

const OK = "ok@example.com";
const devBearer = (sub: string) => `Bearer ${buildDevCredential(DEV_SECRET, sub, OK)}`;
const upgrade = (path: string, headers: Record<string, string>) =>
  new Request(ORIGIN + path, { headers: { upgrade: "websocket", ...headers } });

const env = testEnv();
const cookieBySub = new Map<string, Promise<string>>();
const devCookie = (sub: string): Promise<string> => {
  let pending = cookieBySub.get(sub);
  if (!pending) {
    pending = loginDevCookie(env, sub, OK);
    cookieBySub.set(sub, pending);
  }
  return pending;
};
let n = 0;
const fresh = () => ({ sub: uniqueSub(), id: `m${Date.now()}-${n++}` });

async function dial(path: string, headers: Record<string, string>): Promise<WebSocket> {
  const res = await handle(upgrade(path, headers), env);
  expect(res.status).toBe(101);
  return res.webSocket!;
}

const control = async (sub: string, id: string) =>
  new Peer(await dial(`/d/${id}/control?name=box`, { authorization: devBearer(sub) }));
const daemonRoom = async (sub: string, id: string, rest: string) =>
  new DaemonPlanePeer(await dial(`/d/${id}/room${rest}`, { authorization: devBearer(sub) }));
const browserRoom = async (sub: string, id: string, rest: string) =>
  new BrowserPlanePeer(await dial(`/m/${id}/room${rest}`, { cookie: await devCookie(sub) }));

const isOpen = (f: unknown): f is string => typeof f === "string" && f.includes('"t":"open"');

describe("rooms", () => {
  it("opens the room on demand, replays subscriptions, and drops forged browser deltas", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const browser = await browserRoom(sub, id, "/session?sessionId=s1&path=%2Fwork");
    const open = JSON.parse(await ctl.take(isOpen, "open frame")) as unknown;
    expect(open).toEqual({ t: "open", room: "/session?sessionId=s1&path=%2Fwork" });

    // Until the daemon connects and answers shape/subscribe, the browser is not synced.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(browser.synced).toBe(false);

    // Same room, query in another order.
    const daemon = await daemonRoom(sub, id, "/session?path=%2Fwork&sessionId=s1");
    await daemon.until(() => daemon.subscribes >= 1, "replayed shape/subscribe at daemon");
    daemon.setState("fromDaemon", 1);
    await browser.until(() => browser.synced && browser.state.get("fromDaemon") === 1, "daemon state in browser");
    // Clients write through HTTP RPC; a forged browser shape/delta reaches neither peers nor daemon.
    browser.forgeDelta("fromBrowser", 2);
    daemon.setState("again", 3);
    await browser.until(() => browser.state.get("again") === 3, "live daemon edit");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(daemon.state.get("fromBrowser")).toBeUndefined();
    for (const p of [browser, daemon, ctl]) p.close();
  });

  it("does not ask again while the room is open, asks for a second room", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const a = await browserRoom(sub, id, "/kernel");
    await ctl.take(isOpen, "open kernel");
    const b = await browserRoom(sub, id, "/kernel");
    const c = await browserRoom(sub, id, "/project?path=%2Fp");
    expect(JSON.parse(await ctl.take(isOpen, "open project"))).toEqual({ t: "open", room: "/project?path=%2Fp" });
    expect(ctl.frames.filter(isOpen)).toHaveLength(0);
    for (const p of [a, b, c, ctl]) p.close();
  });

  it("routes all 12 Electric lanes by clientTag, handles >1 MiB deltas, and drops legacy WS-RPC / pending_asks", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const b1 = await browserRoom(sub, id, "/kernel");
    const b2 = await browserRoom(sub, id, "/kernel");
    await ctl.take(isOpen, "open");
    const daemon = await daemonRoom(sub, id, "/kernel");
    await b1.until(() => b1.synced && b2.synced, "b1 & b2 synced");
    // Both browsers used subscriptionId "sub-1"; daemon saw two distinct tagged subscriptions.
    expect(daemon.subscriptions.size).toBe(2);

    const laneSubs = [
      { subscriptionId: "l-meta", lane: "kernel_meta", params: {} },
      { subscriptionId: "l-proj", lane: "projects", params: {} },
      { subscriptionId: "l-conn", lane: "connections", params: {} },
      { subscriptionId: "l-scope", lane: "scope_nodes", params: { scopeId: "kernel" } },
      { subscriptionId: "l-sess", lane: "session_nodes", params: { sessionId: "s1" } },
      { subscriptionId: "l-act", lane: "active_sessions", params: {} },
      { subscriptionId: "l-rec", lane: "recent_sessions", params: { limit: 10 } },
      { subscriptionId: "l-child", lane: "child_sessions", params: { parentSessionId: "s1" } },
      { subscriptionId: "l-appr", lane: "pending_approvals", params: {} },
      { subscriptionId: "l-grant", lane: "grants", params: {} },
      { subscriptionId: "l-scm", lane: "scm_resources", params: {} },
      { subscriptionId: "l-ui", lane: "ui_slots", params: { sessionId: "s1" } },
    ] as const;
    expect(laneSubs.map((s) => s.lane)).toEqual([...UPDATE_LANE_NAMES]);

    for (const subSpec of laneSubs) {
      b1.send(JSON.stringify({ kind: "shape/subscribe", ...subSpec }));
    }
    await daemon.until(() => daemon.subscriptions.size === 2 + laneSubs.length, "all 12 lanes at daemon");

    // Verify a >1 MiB shape/delta for b1 arrives intact at b1 and does not leak to b2.
    const bigValue = `${"é".repeat(700_000)}tail`;
    const b1TaggedMeta = [...daemon.subscriptions.keys()].find((k) => k.endsWith(":l-meta"))!;
    expect(/^[\da-f]{12}:l-meta$/.test(b1TaggedMeta)).toBe(true);
    daemon.send(
      JSON.stringify({
        kind: "shape/delta",
        subscriptionId: b1TaggedMeta,
        offset: 99,
        reset: false,
        upserts: [{ key: "big", value: bigValue }],
        deletes: [],
        upToDate: true,
      }),
    );
    await b1.until(() => b1.state.get("big") === bigValue, "b1 received >1 MiB shape delta");
    expect(b2.state.get("big")).toBeUndefined();

    // Reject pending_asks, legacy WS-RPC frames, id-less notices, and garbage on both sides.
    const beforeFrames = daemon.frames.length;
    const beforeSubs = daemon.subscribes;
    b1.send(JSON.stringify({ kind: "shape/subscribe", subscriptionId: "ask-1", lane: "pending_asks", params: {} }));
    b1.send(JSON.stringify({ i: "1", p: { u: "/kernel/status", b: { json: {} } } }));
    b1.send(JSON.stringify({ i: "2", t: 4 }));
    b1.send("not json");
    daemon.send(JSON.stringify({ i: "1", p: { b: { json: { ok: true } } } }));
    daemon.send(JSON.stringify({ notice: "note", params: { n: 1 } }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(daemon.subscribes).toBe(beforeSubs);
    expect(daemon.frames.slice(beforeFrames)).toHaveLength(0);
    expect(b1.frames.filter((f) => typeof f === "string")).toHaveLength(0);
    expect(b2.frames.filter((f) => typeof f === "string")).toHaveLength(0);

    for (const p of [b1, b2, daemon, ctl]) p.close();
  });

  it("drops legacy WS-RPC and pending_asks even while daemon room is disconnected", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const b = await browserRoom(sub, id, "/kernel");
    b.send(JSON.stringify({ i: "7", p: { u: "/kernel/x", b: { json: {} } } }));
    b.send(JSON.stringify({ kind: "shape/subscribe", subscriptionId: "ask", lane: "pending_asks", params: {} }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(b.frames.filter((f) => typeof f === "string")).toHaveLength(0);
    b.close();
    ctl.close();
  });

  it("relays presence untouched and unsubscribes + removes presence when a browser leaves", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const b1 = await browserRoom(sub, id, "/kernel");
    const b2 = await browserRoom(sub, id, "/kernel");
    await ctl.take(isOpen, "open");
    const daemon = await daemonRoom(sub, id, "/kernel");
    await b1.until(() => b1.synced && b2.synced, "synced");

    const frame = presenceFrame(42, 3, { cursor: 1 });
    b1.send(frame);
    const atDaemon = await daemon.until(() => daemon.presence[0], "presence at daemon");
    expect(atDaemon).toEqual(JSON.parse(frame));
    await b2.until(() => b2.presence[0], "presence at other browser");
    expect(b1.presence).toHaveLength(0);

    // Daemon presence reaches every browser.
    const back = presenceFrame(7, 1, { seat: "kernel" });
    daemon.send(back);
    await b1.until(() => b1.presence[0], "daemon presence at b1");
    await b2.until(() => b2.presence.length > 1, "daemon presence at b2");

    daemon.presence.length = 0;
    b1.close();
    const removal = await daemon.until(() => daemon.presence[0], "removal at daemon");
    expect(readPresenceEntries(removal.entries)).toEqual([{ id: 42, clock: 4, removed: true }]);
    await daemon.until(() => daemon.unsubscribes === 1, "unsubscribe at daemon on browser close");
    expect(daemon.subscriptions.size).toBe(1);
    for (const p of [b2, daemon, ctl]) p.close();
  });

  it("asks the daemon for presence when a browser joins and drops daemon JSON ping keepalives", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const first = await browserRoom(sub, id, "/kernel");
    await ctl.take(isOpen, "open");
    const daemon = await daemonRoom(sub, id, "/kernel");
    await first.until(() => first.synced, "synced");
    const before = daemon.queries;
    const late = await browserRoom(sub, id, "/kernel");
    await daemon.until(() => daemon.queries > before, "presence query");
    daemon.send('{"kind":"ping"}');
    late.send('{"kind":"ping","ts":17}');
    await late.until(() => late.pongs > 0, "compat pong for browser ping");
    expect(late.pings).toBe(0);
    for (const p of [first, late, daemon, ctl]) p.close();
  });

  it("closes browsers as offline when there is no control socket", async () => {
    const { sub, id } = fresh();
    await userStub(env, sub).registerMachine(id, "x");
    const b = await browserRoom(sub, id, "/kernel");
    expect(await b.closedWith()).toEqual({ code: 4503, reason: "offline" });
    const http = await handle(
      new Request(`${ORIGIN}/m/${id}/app/index.html`, { headers: { cookie: await devCookie(sub) } }),
      env,
    );
    expect(http.status).toBe(503);
    expect(await http.text()).toContain("offline");
  });

  it("refuses a room path the daemon does not serve", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const b = await browserRoom(sub, id, "/nope");
    expect((await b.closedWith()).code).toBe(4400);
    ctl.close();
  });

  it("closes browsers when the daemon room goes, passing a connector code through", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const a = await browserRoom(sub, id, "/kernel");
    await ctl.take(isOpen, "open");
    const d1 = await daemonRoom(sub, id, "/kernel");
    await a.until(() => a.synced, "synced");
    d1.close(1011, "boom");
    expect((await a.closedWith()).code).toBe(4504);

    const b = await browserRoom(sub, id, "/session?sessionId=gone");
    await ctl.take(isOpen, "open session");
    const d2 = await daemonRoom(sub, id, "/session?sessionId=gone");
    d2.close(4404, "not found");
    expect(await b.closedWith()).toEqual({ code: 4404, reason: "not found" });
    ctl.close();
  });

  it("keeps the daemon room through a quick reload, closes it after the grace", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const b = await browserRoom(sub, id, "/kernel");
    await ctl.take(isOpen, "open");
    const daemon = await daemonRoom(sub, id, "/kernel");
    await b.until(() => b.synced, "synced");
    b.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const again = await browserRoom(sub, id, "/kernel");
    await again.until(() => again.synced, "resynced");
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(daemon.closed).toBeNull();
    again.close();
    expect(await daemon.closedWith()).toEqual({ code: 1000, reason: "idle" });
    ctl.close();
  });

  it("ends daemon room sockets that outlive the control socket, and tells browsers", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const b = await browserRoom(sub, id, "/kernel");
    await ctl.take(isOpen, "open");
    const daemon = await daemonRoom(sub, id, "/kernel");
    await b.until(() => b.synced, "synced");
    ctl.close();
    expect(await b.closedWith()).toEqual({ code: 4503, reason: "offline" });
    expect((await daemon.closedWith()).reason).toBe("machine offline");
  });

  it("does not redundantly replay subscriptions on hibernation wake, and replays from SQLite + queries presence on daemon redial", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const b = await browserRoom(sub, id, "/kernel");
    await ctl.take(isOpen, "open");
    const daemon = await daemonRoom(sub, id, "/kernel");
    daemon.setState("k", "v");
    await b.until(() => b.state.get("k") === "v", "state");

    // Simulate hibernation wake clearing in-memory transport state without closing sockets.
    await runInDurableObject(machineStub(env, sub, id), (instance: unknown) => {
      (instance as { transport: { detach(w: unknown): void } }).transport.detach(b.ws);
    });
    const askedSubs = daemon.subscribes;
    const askedQueries = daemon.queries;
    b.send(presenceFrame(1, 1, {}));
    daemon.setState("k2", "v2");
    await b.until(() => b.state.get("k2") === "v2", "incremental delta without reset");
    // No spurious wake resubscribe/query when daemon socket never closed.
    expect(daemon.subscribes).toBe(askedSubs);
    expect(daemon.queries).toBe(askedQueries);

    // Daemon room redial: replays persisted SQLite subscriptions and prompts browsers to re-announce presence.
    const queriesAtBrowser = b.presenceQueries;
    const daemon2 = await daemonRoom(sub, id, "/kernel");
    await daemon2.until(() => daemon2.subscribes === 1 && daemon2.queries >= 1, "replayed after daemon redial");
    await b.until(() => b.presenceQueries > queriesAtBrowser, "browser presence/query on redial");

    const late = await browserRoom(sub, id, "/kernel");
    daemon2.setState("k3", "v3");
    await late.until(() => late.state.get("k3") === "v3", "state for late browser");
    for (const p of [b, late, daemon2, ctl]) p.close();
  });

  it("persists >16 subscriptions with non-Latin1 params in SQLite without silent eviction, and unsubscribes all on close", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const b = await browserRoom(sub, id, "/kernel");
    await ctl.take(isOpen, "open");
    const daemon = await daemonRoom(sub, id, "/kernel");
    await daemon.until(() => daemon.subscribes === 1, "initial sub-1");

    for (let i = 2; i <= 25; i++) {
      b.send(
        JSON.stringify({
          kind: "shape/subscribe",
          subscriptionId: `sub-${i}`,
          lane: "recent_sessions",
          params: { limit: 25, workspacePath: `/проект/тест/узел-${i}` },
        }),
      );
    }
    await daemon.until(() => daemon.subscriptions.size === 25, "all 25 subs reached daemon");

    // Daemon redial must replay all 25 subscriptions including sub-1 (never shifted).
    const daemon2 = await daemonRoom(sub, id, "/kernel");
    await daemon2.until(() => daemon2.subscriptions.size === 25, "all 25 subs replayed from SQLite");
    const hasSub1 = [...daemon2.subscriptions.keys()].some((k) => k.endsWith(":sub-1"));
    expect(hasSub1).toBe(true);

    // Browser close sends unsubscribes for all 25 subscriptions and cleans SQLite.
    b.close();
    await daemon2.until(() => daemon2.unsubscribes === 25 && daemon2.subscriptions.size === 0, "all 25 unsubscribed");
    const remainingRows = await runInDurableObject(machineStub(env, sub, id), (instance: unknown) => {
      const ctx = Reflect.get(instance as object, "ctx") as DurableObjectState;
      return ctx.storage.sql.exec("SELECT COUNT(*) AS cnt FROM ws_subscriptions").one().cnt as number;
    });
    expect(remainingRows).toBe(0);
    for (const p of [daemon2, ctl]) p.close();
  });

  it("closes a browser socket with 4413 instead of silently shifting when exceeding 64 subscriptions", async () => {
    const { sub, id } = fresh();
    const ctl = await control(sub, id);
    const b = await browserRoom(sub, id, "/kernel");
    await ctl.take(isOpen, "open");
    const daemon = await daemonRoom(sub, id, "/kernel");
    await daemon.until(() => daemon.subscribes === 1, "initial sub-1");

    for (let i = 2; i <= 64; i++) {
      b.send(
        JSON.stringify({
          kind: "shape/subscribe",
          subscriptionId: `sub-${i}`,
          lane: "scope_nodes",
          params: { scopeId: `s-${i}` },
        }),
      );
    }
    await daemon.until(() => daemon.subscriptions.size === 64, "64 subs accepted");

    // 65th distinct subscription exceeds cap -> explicit 4413 close, never forwarded to daemon.
    b.send(
      JSON.stringify({
        kind: "shape/subscribe",
        subscriptionId: "sub-65",
        lane: "scope_nodes",
        params: { scopeId: "s-65" },
      }),
    );
    expect(await b.closedWith()).toMatchObject({ code: 4413 });
    expect([...daemon.subscriptions.keys()].some((k) => k.endsWith(":sub-65"))).toBe(false);
    for (const p of [daemon, ctl]) p.close();
  });

  it("keeps users apart", async () => {
    const a = fresh();
    const other = uniqueSub();
    const ctl = await control(a.sub, a.id);
    // Another user cannot even open the browser route to a machine they never registered.
    const res = await handle(upgrade(`/m/${a.id}/room/kernel`, { cookie: await devCookie(other) }), env);
    expect(res.status).toBe(404);
    // Their daemon with the same machine id lands in their own, separate object.
    const theirs = await daemonRoom(other, a.id, "/kernel");
    await userStub(env, other).registerMachine(a.id, "mine");
    const mine = await browserRoom(a.sub, a.id, "/kernel");
    await ctl.take(isOpen, "open");
    theirs.send(presenceFrame(99, 1, { seat: "leak" }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(mine.presence).toHaveLength(0);
    expect(mine.frames.filter((f) => typeof f === "string")).toHaveLength(0);
    for (const p of [theirs, mine, ctl]) p.close();
  });
});

describe("tunnel", () => {
  const sendReq = async (sub: string, id: string, path: string, init: RequestInit = {}) =>
    handle(
      new Request(ORIGIN + path.replace("$id", id), {
        ...init,
        headers: { cookie: await devCookie(sub), accept: "text/html", ...init.headers },
      }),
      env,
    );
  const nextReq = async (node: Peer) =>
    JSON.parse(
      await node.take((f): f is string => typeof f === "string" && f.includes('"t":"req"'), "req"),
    ) as ReqFrame;

  it("streams an app file through the node", async () => {
    const { sub, id } = fresh();
    const node = await control(sub, id);
    const pending = sendReq(sub, id, "/m/$id/app/index.html?v=2");
    const req = await nextReq(node);
    expect(req).toMatchObject({ t: "req", method: "GET", url: "/app/index.html?v=2" });
    expect(req.bodyBase64).toBeUndefined();
    const names = req.headers.map(([k]) => k);
    expect(names).toContain("accept");
    expect(names).not.toContain("cookie");
    expect(names.some((k) => k.startsWith("x-relay"))).toBe(false);

    node.send(
      encodeNodeFrame({
        t: "head",
        id: req.id,
        status: 200,
        statusText: "OK",
        headers: [
          ["content-type", "text/html"],
          ["set-cookie", "x=1"],
        ],
      }),
    );
    node.send(new Uint8Array(encodeChunk(req.id, new TextEncoder().encode("<h1>"))));
    node.send(new Uint8Array(encodeChunk(req.id, new TextEncoder().encode("hi</h1>"))));
    node.send(encodeNodeFrame({ t: "end", id: req.id }));
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html");
    expect(res.headers.has("set-cookie")).toBe(false);
    expect(await res.text()).toBe("<h1>hi</h1>");
    node.close();
  });

  it("tunnels /rpc/* across GET/HEAD/POST/PUT/PATCH/DELETE with bodyBase64 and enforces fail-closed CSRF", async () => {
    const { sub, id } = fresh();
    const node = await control(sub, id);

    // Mutating methods without Origin, with opaque "null" Origin, cross-origin Origin, or cross-site Sec-Fetch-Site -> 403.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const missingOrigin = await sendReq(sub, id, "/m/$id/rpc/runtime/sessions", {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: { kind: "global" } }),
      });
      expect(missingOrigin.status).toBe(403);

      const nullOrigin = await sendReq(sub, id, "/m/$id/rpc/runtime/sessions", {
        method,
        headers: { origin: "null", "content-type": "application/json" },
        body: JSON.stringify({ scope: { kind: "global" } }),
      });
      expect(nullOrigin.status).toBe(403);

      const evilOrigin = await sendReq(sub, id, "/m/$id/rpc/runtime/sessions", {
        method,
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify({ scope: { kind: "global" } }),
      });
      expect(evilOrigin.status).toBe(403);

      const crossSite = await sendReq(sub, id, "/m/$id/rpc/runtime/sessions", {
        method,
        headers: { origin: ORIGIN, "sec-fetch-site": "cross-site", "content-type": "application/json" },
        body: JSON.stringify({ scope: { kind: "global" } }),
      });
      expect(crossSite.status).toBe(403);
    }
    expect(node.frames.filter((f) => typeof f === "string" && f.includes('"t":"req"'))).toHaveLength(0);

    // Same-origin POST carries bodyBase64 and content-type.
    const payload = JSON.stringify({ scope: { kind: "global" }, title: "hi" });
    const postPending = sendReq(sub, id, "/m/$id/rpc/runtime/sessions?x=1", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", accept: "application/json" },
      body: payload,
    });
    const postReq = await nextReq(node);
    expect(postReq).toMatchObject({
      t: "req",
      method: "POST",
      url: "/rpc/runtime/sessions?x=1",
      bodyBase64: Buffer.from(payload, "utf8").toString("base64"),
    });
    expect(postReq.headers).toContainEqual(["content-type", "application/json"]);
    node.send(
      encodeNodeFrame({
        t: "head",
        id: postReq.id,
        status: 200,
        statusText: "OK",
        headers: [["content-type", "application/json"]],
      }),
    );
    node.send(new Uint8Array(encodeChunk(postReq.id, new TextEncoder().encode('{"sessionId":"s-1"}'))));
    node.send(encodeNodeFrame({ t: "end", id: postReq.id }));
    const postRes = await postPending;
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ sessionId: "s-1" });

    // Same-origin DELETE without body omits bodyBase64 and allows 204 null body.
    const delPending = sendReq(sub, id, "/m/$id/rpc/control/grants/g-1", {
      method: "DELETE",
      headers: { origin: ORIGIN },
    });
    const delReq = await nextReq(node);
    expect(delReq.method).toBe("DELETE");
    expect(delReq.url).toBe("/rpc/control/grants/g-1");
    expect(delReq.bodyBase64).toBeUndefined();
    node.send(encodeNodeFrame({ t: "head", id: delReq.id, status: 204, statusText: "No Content", headers: [] }));
    node.send(encodeNodeFrame({ t: "end", id: delReq.id }));
    const delRes = await delPending;
    expect(delRes.status).toBe(204);
    expect(delRes.body).toBeNull();

    // GET and HEAD on /rpc/* work without Origin.
    const getPending = sendReq(sub, id, "/m/$id/rpc/flow/f-1");
    const getReq = await nextReq(node);
    expect(getReq).toMatchObject({ t: "req", method: "GET", url: "/rpc/flow/f-1" });
    node.send(encodeNodeFrame({ t: "head", id: getReq.id, status: 200, statusText: "OK", headers: [] }));
    node.send(encodeNodeFrame({ t: "end", id: getReq.id }));
    expect((await getPending).status).toBe(200);

    const headPending = sendReq(sub, id, "/m/$id/rpc/flow/f-1", { method: "HEAD" });
    const headReq = await nextReq(node);
    expect(headReq.method).toBe("HEAD");
    node.send(
      encodeNodeFrame({
        t: "head",
        id: headReq.id,
        status: 200,
        statusText: "OK",
        headers: [["content-length", "42"]],
      }),
    );
    node.send(encodeNodeFrame({ t: "end", id: headReq.id }));
    const headRes = await headPending;
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBeNull();

    // Unsupported RPC method -> 405.
    expect((await sendReq(sub, id, "/m/$id/rpc/runtime/sessions", { method: "OPTIONS" })).status).toBe(405);
    node.close();
  });

  it("tunnels /assets/* for GET and HEAD (including 304) and rejects mutating methods", async () => {
    const { sub, id } = fresh();
    const node = await control(sub, id);

    const assetPath = `/assets/sessions/s1/blobs/${"a".repeat(64)}`;
    const getPending = sendReq(sub, id, `/m/$id${assetPath}`);
    const getReq = await nextReq(node);
    expect(getReq).toMatchObject({ t: "req", method: "GET", url: assetPath });
    node.send(
      encodeNodeFrame({
        t: "head",
        id: getReq.id,
        status: 200,
        statusText: "OK",
        headers: [
          ["content-type", "text/plain; charset=utf-8"],
          ["etag", '"sha256-aaa"'],
        ],
      }),
    );
    node.send(new Uint8Array(encodeChunk(getReq.id, new TextEncoder().encode("blob-data"))));
    node.send(encodeNodeFrame({ t: "end", id: getReq.id }));
    const getRes = await getPending;
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe("blob-data");

    const notModifiedPending = sendReq(sub, id, `/m/$id${assetPath}`, {
      headers: { "if-none-match": '"sha256-aaa"' },
    });
    const nmReq = await nextReq(node);
    expect(nmReq.headers).toContainEqual(["if-none-match", '"sha256-aaa"']);
    node.send(
      encodeNodeFrame({
        t: "head",
        id: nmReq.id,
        status: 304,
        statusText: "Not Modified",
        headers: [["etag", '"sha256-aaa"']],
      }),
    );
    node.send(encodeNodeFrame({ t: "end", id: nmReq.id }));
    const nmRes = await notModifiedPending;
    expect(nmRes.status).toBe(304);
    expect(nmRes.body).toBeNull();

    const headPending = sendReq(sub, id, `/m/$id${assetPath}`, { method: "HEAD" });
    const headReq = await nextReq(node);
    expect(headReq.method).toBe("HEAD");
    node.send(
      encodeNodeFrame({
        t: "head",
        id: headReq.id,
        status: 200,
        statusText: "OK",
        headers: [["content-length", "9"]],
      }),
    );
    node.send(encodeNodeFrame({ t: "end", id: headReq.id }));
    const headRes = await headPending;
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBeNull();

    expect((await sendReq(sub, id, `/m/$id${assetPath}`, { method: "POST", body: "x" })).status).toBe(405);
    node.close();
  });

  it("serves /file with its query and a body over 1 MiB in node chunks", async () => {
    const { sub, id } = fresh();
    const node = await control(sub, id);
    const pending = sendReq(sub, id, "/m/$id/file?path=%2Fa%20b.png");
    const req = await nextReq(node);
    expect(req.url).toBe("/file?path=%2Fa%20b.png");
    node.send(encodeNodeFrame({ t: "head", id: req.id, status: 200, statusText: "OK", headers: [] }));
    const piece = new Uint8Array(256 * 1024).fill(7);
    for (let i = 0; i < 5; i++) node.send(new Uint8Array(encodeChunk(req.id, piece)));
    node.send(encodeNodeFrame({ t: "end", id: req.id }));
    const fileRes = await pending;
    expect(fileRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fileRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    const body = new Uint8Array(await fileRes.arrayBuffer());
    expect(body.byteLength).toBe(5 * 256 * 1024);
    node.close();
  });

  it("downgrades active /file HTML and SVG responses to text/plain attachment + sandbox CSP (#04)", async () => {
    const { sub, id } = fresh();
    const node = await control(sub, id);

    const htmlPending = sendReq(sub, id, "/m/$id/file?path=%2Ftmp%2Fpwn.html");
    const htmlReq = await nextReq(node);
    node.send(
      encodeNodeFrame({
        t: "head",
        id: htmlReq.id,
        status: 200,
        statusText: "OK",
        headers: [["content-type", "text/html; charset=utf-8"]],
      }),
    );
    node.send(new Uint8Array(encodeChunk(htmlReq.id, new TextEncoder().encode("<script>alert(1)</script>"))));
    node.send(encodeNodeFrame({ t: "end", id: htmlReq.id }));
    const htmlRes = await htmlPending;
    expect(htmlRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(htmlRes.headers.get("content-disposition")).toBe('attachment; filename="pwn.html"');
    expect(await htmlRes.text()).toBe("<script>alert(1)</script>");

    const svgPending = sendReq(sub, id, "/m/$id/file?path=%2Ftmp%2Fpic.svg");
    const svgReq = await nextReq(node);
    node.send(
      encodeNodeFrame({
        t: "head",
        id: svgReq.id,
        status: 200,
        statusText: "OK",
        headers: [["content-type", "image/svg+xml"]],
      }),
    );
    node.send(encodeNodeFrame({ t: "end", id: svgReq.id }));
    const svgRes = await svgPending;
    expect(svgRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(svgRes.headers.get("content-disposition")).toBe('attachment; filename="pic.svg"');
    node.close();
  });

  it("maps a node error to 502", async () => {
    const { sub, id } = fresh();
    const node = await control(sub, id);
    const pending = sendReq(sub, id, "/m/$id/app/x");
    const req = await nextReq(node);
    node.send(encodeNodeFrame({ t: "err", id: req.id, message: "ENOENT" }));
    const res = await pending;
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("ENOENT");
    node.close();
  });

  it("sends cancel when the caller drops the body", async () => {
    const { sub, id } = fresh();
    const node = await control(sub, id);
    const pending = sendReq(sub, id, "/m/$id/app/big");
    const req = await nextReq(node);
    node.send(encodeNodeFrame({ t: "head", id: req.id, status: 200, statusText: "OK", headers: [] }));
    node.send(new Uint8Array(encodeChunk(req.id, new Uint8Array(10))));
    const res = await pending;
    await res.body!.cancel();
    const cancel = decodeServerFrame(
      await node.take((f): f is string => typeof f === "string" && f.includes('"cancel"'), "cancel"),
    );
    expect(cancel).toEqual({ t: "cancel", id: req.id });
    node.close();
  });

  it("fails in-flight calls when the node goes, and refuses non-GET on /app", async () => {
    const { sub, id } = fresh();
    const node = await control(sub, id);
    const pending = sendReq(sub, id, "/m/$id/app/x");
    await nextReq(node);
    node.close();
    expect((await pending).status).toBe(502);
    const post = await sendReq(sub, id, "/m/$id/app/x", { method: "POST", body: "x" });
    expect(post.status).toBe(405);
  });
});

describe("TunnelServer", () => {
  it("sends cancel when the caller aborts before the head", async () => {
    const sent: string[] = [];
    const tunnel = new TunnelServer((frame) => sent.push(frame));
    const ac = new AbortController();
    const res = tunnel.call(new Request("https://x/app/a", { signal: ac.signal }), "/app/a");
    const req = decodeServerFrame(sent[0]!) as ReqFrame;
    ac.abort();
    expect((await res).status).toBe(502);
    expect(decodeServerFrame(sent[1]!)).toEqual({ t: "cancel", id: req.id });
    expect(tunnel.inflight).toBe(0);
  });

  it("encodes >64 KiB POST bodies as bodyBase64 without overflowing the call stack", async () => {
    const sent: string[] = [];
    const tunnel = new TunnelServer((frame) => sent.push(frame));
    const large = new Uint8Array(128 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = i % 251;
    const pending = tunnel.call(
      new Request("https://x/rpc/runtime/sessions", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: large,
      }),
      "/rpc/runtime/sessions",
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const req = decodeServerFrame(sent[0]!) as ReqFrame;
    expect(req.bodyBase64).toBe(Buffer.from(large).toString("base64"));
    tunnel.onText(encodeNodeFrame({ t: "head", id: req.id, status: 204, statusText: "No Content", headers: [] }));
    tunnel.onText(encodeNodeFrame({ t: "end", id: req.id }));
    const res = await pending;
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(tunnel.inflight).toBe(0);
  });

  it("passes null body on 204, 304, and HEAD responses, and maps invalid status to 502", async () => {
    const sent: string[] = [];
    const tunnel = new TunnelServer((frame) => sent.push(frame));

    for (const [method, status] of [
      ["HEAD", 200],
      ["GET", 304],
      ["POST", 204],
    ] as const) {
      const pending = tunnel.call(new Request("https://x/assets/a", { method }), "/assets/a");
      const req = decodeServerFrame(sent.at(-1)!) as ReqFrame;
      tunnel.onText(encodeNodeFrame({ t: "head", id: req.id, status, statusText: "", headers: [] }));
      tunnel.onText(encodeNodeFrame({ t: "end", id: req.id }));
      const res = await pending;
      expect(res.status).toBe(status);
      expect(res.body).toBeNull();
      expect(tunnel.inflight).toBe(0);
    }

    const badPending = tunnel.call(new Request("https://x/app/a"), "/app/a");
    const badReq = decodeServerFrame(sent.at(-1)!) as ReqFrame;
    tunnel.onText(encodeNodeFrame({ t: "head", id: badReq.id, status: 100, statusText: "Continue", headers: [] }));
    const badRes = await badPending;
    expect(badRes.status).toBe(502);
    expect(await badRes.text()).toContain("bad status 100");
    expect(tunnel.inflight).toBe(0);
  });

  it("ignores frames for calls it does not know", async () => {
    const tunnel = new TunnelServer(() => undefined);
    tunnel.onText(encodeNodeFrame({ t: "end", id: 99 }));
    tunnel.onBinary(encodeChunk(99, new Uint8Array(1)));
    tunnel.onBinary(new ArrayBuffer(2));
    expect(tunnel.inflight).toBe(0);
  });
});
