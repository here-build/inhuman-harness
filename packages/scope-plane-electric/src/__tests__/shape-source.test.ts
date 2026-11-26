import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { ShapeDeltaFrame } from "@inhuman.tools/harness-contract/schema";
import { LiveShape, MemoryKvStore } from "@inhuman.tools/scope-plane";
import { describe, expect, it, onTestFinished } from "vitest";

import { compileElectricLaneQuery, ElectricShapeSource, type ElectricShapeMessage } from "../index.js";

function sessionRow(sessionId: string, overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    session_id: sessionId,
    kernel_id: "t1",
    project_id: "proj-1",
    title: `Chat ${sessionId}`,
    workspace_path: "",
    mode: "assistant",
    permission_mode: "manual",
    running: false,
    head_turn_id: null,
    parent_session_id: null,
    parent_call_id: null,
    depth: 0,
    revision: 1,
    created_at_ms: 100,
    last_active_at_ms: 100,
    archived_at_ms: null,
    ...overrides,
  };
}

describe("ElectricShapeSource", () => {
  it("compiles all 11 canonical lane predicates and optional filters for Electric /v1/shape", () => {
    expect({
      kernelMeta: compileElectricLaneQuery(
        { kind: "shape/subscribe", subscriptionId: "s-meta", lane: "kernel_meta", params: { kernelId: "t1" } },
        { schema: "harness" },
      ),
      projects: compileElectricLaneQuery(
        { kind: "shape/subscribe", subscriptionId: "s-proj", lane: "projects", params: {} },
        { defaultKernelId: "dk", schema: "harness" },
      ),
      connections: compileElectricLaneQuery(
        { kind: "shape/subscribe", subscriptionId: "s-conn", lane: "connections", params: { kernelId: "t1" } },
        { schema: "harness" },
      ),
      scopeNodes: compileElectricLaneQuery(
        {
          kind: "shape/subscribe",
          subscriptionId: "s-scope",
          lane: "scope_nodes",
          params: { kernelId: "t1", scopeId: "kernel" },
        },
        { schema: "harness" },
      ),
      sessionNodes: compileElectricLaneQuery(
        {
          kind: "shape/subscribe",
          subscriptionId: "s-snodes",
          lane: "session_nodes",
          params: { kernelId: "t1", sessionId: "sess-1" },
        },
        { schema: "harness" },
      ),
      activeSessions: compileElectricLaneQuery(
        {
          kind: "shape/subscribe",
          subscriptionId: "s-active",
          lane: "active_sessions",
          params: { kernelId: "t1", projectId: "p1", workspacePath: "/ws/a" },
        },
        { schema: "harness" },
      ),
      recentSessions: compileElectricLaneQuery({
        kind: "shape/subscribe",
        subscriptionId: "s-recent",
        lane: "recent_sessions",
        params: { kernelId: "t1", projectId: "p1", workspacePath: "/ws/a", limit: 20, beforeMs: 9999 },
      }),
      childSessions: compileElectricLaneQuery({
        kind: "shape/subscribe",
        subscriptionId: "s-child",
        lane: "child_sessions",
        params: { kernelId: "t1", parentSessionId: "parent-1" },
      }),
      pendingApprovalsAll: compileElectricLaneQuery({
        kind: "shape/subscribe",
        subscriptionId: "s-pa-all",
        lane: "pending_approvals",
        params: { kernelId: "t1" },
      }),
      pendingApprovalsSession: compileElectricLaneQuery({
        kind: "shape/subscribe",
        subscriptionId: "s-pa-sess",
        lane: "pending_approvals",
        params: { kernelId: "t1", sessionId: "sess-1" },
      }),
      grants: compileElectricLaneQuery({
        kind: "shape/subscribe",
        subscriptionId: "s-grants",
        lane: "grants",
        params: { kernelId: "t1", kind: "grant", scope: "project", scopeKey: "p1", sessionId: "sess-1" },
      }),
      scmResources: compileElectricLaneQuery({
        kind: "shape/subscribe",
        subscriptionId: "s-scm",
        lane: "scm_resources",
        params: { kernelId: "t1", scope: "project", scopeId: "p1", kind: "skill" },
      }),
    }).toEqual({
      kernelMeta: {
        table: "kernel_state",
        where: "kernel_id = $1",
        params: ["t1"],
        schema: "harness",
      },
      projects: {
        table: "projects",
        where: "kernel_id = $1",
        params: ["dk"],
        schema: "harness",
        orderBy: [{ column: "updatedAtMs", direction: "desc" }],
      },
      connections: {
        table: "connections",
        where: "kernel_id = $1",
        params: ["t1"],
        schema: "harness",
        orderBy: [{ column: "connectionId", direction: "asc" }],
      },
      scopeNodes: {
        table: "scope_nodes",
        where: "kernel_id = $1 AND scope_id = $2",
        params: ["t1", "kernel"],
        schema: "harness",
      },
      sessionNodes: {
        table: "session_nodes",
        where: "kernel_id = $1 AND session_id = $2",
        params: ["t1", "sess-1"],
        schema: "harness",
      },
      activeSessions: {
        table: "sessions",
        where: "kernel_id = $1 AND project_id = $2 AND workspace_path = $3",
        params: ["t1", "p1", "/ws/a"],
        schema: "harness",
        orderBy: [{ column: "lastActiveAtMs", direction: "desc" }],
        companion: {
          table: "pending_approvals",
          where: "kernel_id = $1",
          params: ["t1"],
          schema: "harness",
        },
      },
      recentSessions: {
        table: "sessions",
        where:
          "kernel_id = $1 AND archived_at_ms IS NULL AND project_id = $2 AND workspace_path = $3 AND last_active_at_ms < $4",
        params: ["t1", "p1", "/ws/a", "9999"],
        schema: undefined,
        orderBy: [{ column: "lastActiveAtMs", direction: "desc" }],
        limit: 20,
      },
      childSessions: {
        table: "sessions",
        where: "kernel_id = $1 AND parent_session_id = $2",
        params: ["t1", "parent-1"],
        schema: undefined,
        orderBy: [{ column: "createdAtMs", direction: "asc" }],
      },
      pendingApprovalsAll: {
        table: "pending_approvals",
        where: "kernel_id = $1",
        params: ["t1"],
        schema: undefined,
        orderBy: [{ column: "createdAtMs", direction: "asc" }],
      },
      pendingApprovalsSession: {
        table: "pending_approvals",
        where: "kernel_id = $1 AND session_id = $2",
        params: ["t1", "sess-1"],
        schema: undefined,
        orderBy: [{ column: "createdAtMs", direction: "asc" }],
      },
      grants: {
        table: "grants",
        where: "kernel_id = $1 AND kind = $2 AND scope = $3 AND scope_key = $4 AND session_id = $5",
        params: ["t1", "grant", "project", "p1", "sess-1"],
        schema: undefined,
        orderBy: [{ column: "createdAtMs", direction: "desc" }],
      },
      scmResources: {
        table: "scm_resources",
        where: "kernel_id = $1 AND scope = $2 AND scope_id = $3 AND kind = $4",
        params: ["t1", "project", "p1", "skill"],
        schema: undefined,
        orderBy: [{ column: "name", direction: "asc" }],
      },
    });
  });

  it("streams real @electric-sql/client ShapeStream over HTTP (/v1/shape normalization, snapshot, update, 409 must-refetch, abort, and error callback)", async () => {
    const receivedRequests: Array<{
      readonly pathname: string;
      readonly table: string | null;
      readonly where: string | null;
      readonly param1: string | null;
      readonly offset: string | null;
      readonly handle: string | null;
      readonly tokenHeader: string | undefined;
    }> = [];
    let phase = 0;
    let livePollClosed = false;
    let openLiveResponse: ServerResponse | null = null;
    let failNextWith403 = false;

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      receivedRequests.push({
        pathname: url.pathname,
        table: url.searchParams.get("table"),
        where: url.searchParams.get("where"),
        param1: url.searchParams.get("params[1]"),
        offset: url.searchParams.get("offset"),
        handle: url.searchParams.get("handle"),
        tokenHeader: typeof req.headers["x-electric-token"] === "string" ? req.headers["x-electric-token"] : undefined,
      });

      if (failNextWith403) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "forbidden shape request" }));
        return;
      }

      if (url.pathname !== "/v1/shape") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unexpected path ${url.pathname}` }));
        return;
      }

      phase += 1;
      if (phase === 1) {
        res.writeHead(200, {
          "content-type": "application/json",
          "electric-handle": "h1",
          "electric-offset": "0_1",
          "electric-schema": "{}",
        });
        res.end(
          JSON.stringify([
            {
              key: '"harness"."sessions"/"s-http-1"',
              headers: { operation: "insert" },
              value: sessionRow("s-http-1", { title: "Initial HTTP", last_active_at_ms: 100 }),
            },
            { headers: { control: "up-to-date" } },
          ]),
        );
        return;
      }

      if (phase === 2) {
        res.writeHead(200, {
          "content-type": "application/json",
          "electric-handle": "h1",
          "electric-offset": "0_2",
          "electric-cursor": "c2",
          "electric-schema": "{}",
        });
        res.end(
          JSON.stringify([
            {
              key: '"harness"."sessions"/"s-http-1"',
              headers: { operation: "update" },
              value: { session_id: "s-http-1", title: "Updated HTTP" },
            },
            { headers: { control: "up-to-date" } },
          ]),
        );
        return;
      }

      if (phase === 3) {
        res.writeHead(409, {
          "content-type": "application/json",
          "electric-handle": "h2",
        });
        res.end(JSON.stringify([{ headers: { control: "must-refetch" } }]));
        return;
      }

      if (phase === 4) {
        res.writeHead(200, {
          "content-type": "application/json",
          "electric-handle": "h2",
          "electric-offset": "0_1",
          "electric-schema": "{}",
        });
        res.end(
          JSON.stringify([
            {
              key: '"harness"."sessions"/"s-http-2"',
              headers: { operation: "insert" },
              value: sessionRow("s-http-2", { title: "After 409 Refetch", last_active_at_ms: 200 }),
            },
            { headers: { control: "up-to-date" } },
          ]),
        );
        return;
      }

      // Live long-poll held open until client aborts on unsubscribe.
      openLiveResponse = res;
      res.writeHead(200, {
        "content-type": "application/json",
        "electric-handle": "h2",
        "electric-offset": "0_1",
        "electric-cursor": "c5",
        "electric-schema": "{}",
      });
      res.flushHeaders();
      req.on("close", () => {
        livePollClosed = true;
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    onTestFinished(async () => {
      openLiveResponse?.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    });
    const { port } = server.address() as AddressInfo;

    const errors: Array<{ readonly error: unknown; readonly subscriptionId: string }> = [];
    const frames: ShapeDeltaFrame[] = [];

    // Use real defaultStreamFactory (no streamFactory override) with bare base URL.
    const source = new ElectricShapeSource({
      shapeUrl: `http://127.0.0.1:${port}`,
      schema: "harness",
      headers: { "x-electric-token": "secret-hdr" },
      onError: (error, subscriptionId) => {
        errors.push({ error, subscriptionId });
      },
    });
    onTestFinished(() => source[Symbol.dispose]());

    const unsub = source.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "http-sub-1",
        lane: "recent_sessions",
        params: { kernelId: "t1", limit: 10 },
      },
      (frame) => frames.push(frame),
    );

    const waitFor = async (pred: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    await waitFor(() => frames.length >= 3 && receivedRequests.length >= 5, "3 HTTP deltas + live poll");
    unsub();
    await waitFor(() => livePollClosed, "live long-poll abort on unsubscribe");

    expect({
      firstReq: receivedRequests[0],
      refetchResetOffset: receivedRequests[3]?.offset,
      livePollClosed,
      errorCount: errors.length,
      deltas: frames.map((f) => ({
        reset: f.reset ?? false,
        ids: f.upserts.map((r) => [r.sessionId, r.title]),
        deletes: f.deletes,
      })),
    }).toEqual({
      firstReq: {
        pathname: "/v1/shape",
        table: "harness.sessions",
        where: "kernel_id = $1 AND archived_at_ms IS NULL",
        param1: "t1",
        offset: "-1",
        handle: null,
        tokenHeader: "secret-hdr",
      },
      refetchResetOffset: "-1",
      livePollClosed: true,
      errorCount: 0,
      deltas: [
        { reset: true, ids: [["s-http-1", "Initial HTTP"]], deletes: [] },
        { reset: false, ids: [["s-http-1", "Updated HTTP"]], deletes: [] },
        { reset: true, ids: [["s-http-2", "After 409 Refetch"]], deletes: [] },
      ],
    });

    // Verify shapeUrl ending with "/v1/shape" does NOT double-append "/v1/shape/v1/shape" and routes HTTP errors to onError.
    failNextWith403 = true;
    const reqCountBefore = receivedRequests.length;
    const prePrefixedSource = new ElectricShapeSource({
      shapeUrl: `http://127.0.0.1:${port}/v1/shape`,
      schema: "harness",
      onError: (error, subscriptionId) => {
        errors.push({ error, subscriptionId });
      },
    });
    onTestFinished(() => prePrefixedSource[Symbol.dispose]());

    const unsubErr = prePrefixedSource.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "http-sub-err",
        lane: "projects",
        params: { kernelId: "t1" },
      },
      () => undefined,
    );
    await waitFor(() => errors.length >= 1, "onError on HTTP 403");
    unsubErr();

    expect({
      pathname: receivedRequests[reqCountBefore]?.pathname,
      table: receivedRequests[reqCountBefore]?.table,
      errorSubId: errors[0]?.subscriptionId,
    }).toEqual({
      pathname: "/v1/shape",
      table: "harness.projects",
      errorSubId: "http-sub-err",
    });
  });

  it("buffers initial snapshot until up-to-date, normalizes snake_case rows, handles incremental deltas and must-refetch", () => {
    let pushMessages: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    let aborted = false;

    const source = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      schema: "harness",
      streamFactory: ({ signal }) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        return {
          subscribe(cb) {
            pushMessages = cb;
            return () => {
              pushMessages = null;
            };
          },
        };
      },
    });

    const frames: ShapeDeltaFrame[] = [];
    const unsub = source.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-sessions",
        lane: "recent_sessions",
        params: { kernelId: "t1", limit: 10 },
      },
      (frame) => frames.push(frame),
      "client-1",
    );

    expect(pushMessages).not.toBeNull();

    // Buffered before initial up-to-date control message.
    pushMessages!([
      {
        key: '"harness"."sessions"/"sess-1"',
        headers: { operation: "insert" },
        value: {
          session_id: "sess-1",
          kernel_id: "t1",
          project_id: "proj-1",
          title: "First chat",
          workspace_path: "",
          mode: "assistant",
          permission_mode: "manual",
          running: true,
          head_turn_id: null,
          parent_session_id: null,
          parent_call_id: null,
          depth: 0,
          revision: 1,
          created_at_ms: "1700000000000",
          last_active_at_ms: "1700000000500",
          archived_at_ms: null,
        },
      },
    ]);
    expect(frames).toHaveLength(0);

    pushMessages!([{ headers: { control: "up-to-date" } }]);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.reset).toBe(true);
    expect(frames[0]?.upserts).toEqual([
      expect.objectContaining({
        sessionId: "sess-1",
        kernelId: "t1",
        projectId: "proj-1",
        running: true,
        createdAtMs: 1_700_000_000_000,
        lastActiveAtMs: 1_700_000_000_500,
        archivedAtMs: null,
      }),
    ]);

    // Incremental update + delete after catch-up emit immediately.
    pushMessages!([
      {
        key: '"harness"."sessions"/"sess-2"',
        headers: { operation: "update" },
        value: {
          session_id: "sess-2",
          kernel_id: "t1",
          project_id: "proj-1",
          title: "Second",
          workspace_path: "",
          mode: "agentic",
          permission_mode: "manual",
          running: false,
          head_turn_id: null,
          parent_session_id: null,
          parent_call_id: null,
          depth: 0,
          revision: 2,
          created_at_ms: 100,
          last_active_at_ms: 200,
          archived_at_ms: null,
        },
      },
      {
        key: '"harness"."sessions"/"sess-1"',
        headers: { operation: "delete" },
        value: { session_id: "sess-1" },
      },
    ]);

    expect(frames).toHaveLength(2);
    expect(frames[1]?.reset).toBeUndefined();
    expect(frames[1]?.deletes).toEqual(["sess-1"]);
    expect(frames[1]?.upserts).toHaveLength(1);

    // must-refetch resets and buffers until next up-to-date.
    pushMessages!([
      { headers: { control: "must-refetch" } },
      {
        key: '"harness"."sessions"/"sess-3"',
        headers: { operation: "insert" },
        value: {
          session_id: "sess-3",
          kernel_id: "t1",
          project_id: "proj-1",
          title: "Refetched",
          workspace_path: "",
          mode: "assistant",
          permission_mode: "manual",
          running: false,
          depth: 0,
          revision: 1,
          created_at_ms: 300,
          last_active_at_ms: 300,
        },
      },
    ]);
    expect(frames).toHaveLength(2);

    pushMessages!([{ headers: { control: "up-to-date" } }]);
    expect(frames).toHaveLength(3);
    expect(frames[2]?.reset).toBe(true);
    expect(frames[2]?.upserts.map((u) => u.sessionId)).toEqual(["sess-3"]);

    unsub();
    expect(aborted).toBe(true);
    source[Symbol.dispose]();
  });

  it("supports evaluateLane when a backing HarnessKvStore is provided", async () => {
    const store = new MemoryKvStore();
    await store.set("session_nodes", {
      id: "s1:n1",
      kernelId: "t1",
      sessionId: "s1",
      nodeId: "n1",
      tag: "Root",
      isRoot: true,
      revision: 1,
      rowJson: "{}",
    });

    const source = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      store,
    });
    const rows = await source.evaluateLane({
      kind: "shape/subscribe",
      subscriptionId: "eval-1",
      lane: "session_nodes",
      params: { kernelId: "t1", sessionId: "s1" },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.nodeId).toBe("n1");
    await store.close();
  });

  it("preserves omitted columns on partial REPLICA IDENTITY DEFAULT updates and clears explicit nulls", () => {
    let pushMessages: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    const source = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      streamFactory: () => ({
        subscribe(cb) {
          pushMessages = cb;
          return () => {
            pushMessages = null;
          };
        },
      }),
    });

    const frames: ShapeDeltaFrame[] = [];
    source.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-partial",
        lane: "recent_sessions",
        params: { kernelId: "t1", limit: 10 },
      },
      (frame) => frames.push(frame),
    );

    pushMessages!([
      {
        key: '"sessions"/"s1"',
        headers: { operation: "insert" },
        value: sessionRow("s1", {
          title: "Original",
          running: true,
          head_turn_id: "turn-9",
          last_active_at_ms: 500,
        }),
      },
      { headers: { control: "up-to-date" } },
    ]);

    pushMessages!([
      {
        key: '"sessions"/"s1"',
        headers: { operation: "update" },
        value: {
          session_id: "s1",
          title: "Renamed",
          head_turn_id: null,
        },
      },
    ]);

    expect(frames).toHaveLength(2);
    expect(frames[1]?.upserts).toEqual([
      expect.objectContaining({
        sessionId: "s1",
        kernelId: "t1",
        projectId: "proj-1",
        title: "Renamed",
        running: true,
        headTurnId: null,
        mode: "assistant",
        permissionMode: "manual",
        lastActiveAtMs: 500,
      }),
    ]);

    source[Symbol.dispose]();
  });

  it("enforces ORDER BY lastActiveAtMs DESC + limit windowing with eviction deletes and backfill on delete", () => {
    let pushMessages: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    const source = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      streamFactory: () => ({
        subscribe(cb) {
          pushMessages = cb;
          return () => {
            pushMessages = null;
          };
        },
      }),
    });

    const frames: ShapeDeltaFrame[] = [];
    source.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-window",
        lane: "recent_sessions",
        params: { kernelId: "t1", limit: 2 },
      },
      (frame) => frames.push(frame),
    );

    pushMessages!([
      {
        key: '"sessions"/"s1"',
        headers: { operation: "insert" },
        value: sessionRow("s1", { last_active_at_ms: 100 }),
      },
      {
        key: '"sessions"/"s2"',
        headers: { operation: "insert" },
        value: sessionRow("s2", { last_active_at_ms: 300 }),
      },
      {
        key: '"sessions"/"s3"',
        headers: { operation: "insert" },
        value: sessionRow("s3", { last_active_at_ms: 200 }),
      },
      { headers: { control: "up-to-date" } },
    ]);

    expect(frames).toHaveLength(1);
    expect(frames[0]?.upserts.map((r) => r.sessionId)).toEqual(["s2", "s3"]);

    // Newer s4 pushes s3 out of the top-2 window.
    pushMessages!([
      {
        key: '"sessions"/"s4"',
        headers: { operation: "insert" },
        value: sessionRow("s4", { last_active_at_ms: 400 }),
      },
    ]);

    expect(frames).toHaveLength(2);
    expect(frames[1]?.upserts.map((r) => r.sessionId)).toEqual(["s4"]);
    expect(frames[1]?.deletes).toEqual(["s3"]);

    // Deleting s4 promotes s3 back into the window.
    pushMessages!([
      {
        key: '"sessions"/"s4"',
        headers: { operation: "delete" },
        value: { session_id: "s4" },
      },
    ]);

    expect(frames).toHaveLength(3);
    expect(frames[2]?.deletes).toEqual(["s4"]);
    expect(frames[2]?.upserts.map((r) => r.sessionId)).toEqual(["s3"]);

    source[Symbol.dispose]();
  });

  it("unions running sessions and sessions with pending_approvals on active_sessions", () => {
    let pushSessions: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    let pushAsks: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;

    const source = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      streamFactory: (spec) => ({
        subscribe(cb) {
          if (spec.table === "sessions") pushSessions = cb;
          else if (spec.table === "pending_approvals") pushAsks = cb;
          return () => undefined;
        },
      }),
    });

    const frames: ShapeDeltaFrame[] = [];
    source.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-active",
        lane: "active_sessions",
        params: { kernelId: "t1" },
      },
      (frame) => frames.push(frame),
    );

    expect(pushSessions).not.toBeNull();
    expect(pushAsks).not.toBeNull();

    // Sessions stream finishes catch-up first; waits for pending_approvals stream too.
    pushSessions!([
      {
        key: '"sessions"/"s-run"',
        headers: { operation: "insert" },
        value: sessionRow("s-run", { running: true, last_active_at_ms: 200 }),
      },
      {
        key: '"sessions"/"s-idle-ask"',
        headers: { operation: "insert" },
        value: sessionRow("s-idle-ask", { running: false, last_active_at_ms: 300 }),
      },
      {
        key: '"sessions"/"s-idle-only"',
        headers: { operation: "insert" },
        value: sessionRow("s-idle-only", { running: false, last_active_at_ms: 400 }),
      },
      { headers: { control: "up-to-date" } },
    ]);
    expect(frames).toHaveLength(0);

    // Companion pending_approvals stream catches up with two approvals on s-idle-ask.
    pushAsks!([
      {
        key: '"pending_approvals"/"ask-1"',
        headers: { operation: "insert" },
        value: {
          approval_id: "ask-1",
          session_id: "s-idle-ask",
          kernel_id: "t1",
          turn_id: "turn-1",
          kind: "ask",
          object: "bash",
          summary: "run test",
          created_at_ms: 100,
        },
      },
      {
        key: '"pending_approvals"/"ask-2"',
        headers: { operation: "insert" },
        value: {
          approval_id: "ask-2",
          session_id: "s-idle-ask",
          kernel_id: "t1",
          turn_id: "turn-1",
          kind: "ask",
          object: "bash",
          summary: "run lint",
          created_at_ms: 101,
        },
      },
      { headers: { control: "up-to-date" } },
    ]);

    expect(frames).toHaveLength(1);
    expect(frames[0]?.reset).toBe(true);
    expect(frames[0]?.upserts.map((r) => r.sessionId)).toEqual(["s-idle-ask", "s-run"]);

    // Resolving one of two approvals keeps s-idle-ask active (no delta emitted).
    pushAsks!([
      {
        key: '"pending_approvals"/"ask-1"',
        headers: { operation: "delete" },
        value: { approval_id: "ask-1" },
      },
    ]);
    expect(frames).toHaveLength(1);

    // Resolving the final approval removes s-idle-ask from active_sessions.
    pushAsks!([
      {
        key: '"pending_approvals"/"ask-2"',
        headers: { operation: "delete" },
        value: { approval_id: "ask-2" },
      },
    ]);
    expect(frames).toHaveLength(2);
    expect(frames[1]?.deletes).toEqual(["s-idle-ask"]);

    // A new approval on previously idle s-idle-only brings it into active_sessions.
    pushAsks!([
      {
        key: '"pending_approvals"/"ask-3"',
        headers: { operation: "insert" },
        value: {
          approval_id: "ask-3",
          session_id: "s-idle-only",
          kernel_id: "t1",
          turn_id: "turn-2",
          kind: "ask",
          object: "edit",
          summary: "edit file",
          created_at_ms: 200,
        },
      },
    ]);
    expect(frames).toHaveLength(3);
    expect(frames[2]?.upserts.map((r) => r.sessionId)).toEqual(["s-idle-only"]);

    source[Symbol.dispose]();
  });

  it("drives LiveShape across initial snapshot and must-refetch", () => {
    let pushMessages: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    const source = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      streamFactory: () => ({
        subscribe(cb) {
          pushMessages = cb;
          return () => {
            pushMessages = null;
          };
        },
      }),
    });

    const live = new LiveShape<string, Record<string, unknown>>((row) => row.id);

    source.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-nodes",
        lane: "session_nodes",
        params: { kernelId: "t1", sessionId: "sess-e" },
      },
      (delta) => live.applyDelta(delta),
    );

    pushMessages!([
      {
        headers: { operation: "insert" },
        key: "n1",
        value: {
          id: "sess-e:n1",
          kernel_id: "t1",
          session_id: "sess-e",
          node_id: "n1",
          tag: "Root",
          is_root: true,
          revision: 1,
          row_json: "{}",
        },
      },
      {
        headers: { operation: "insert" },
        key: "n2",
        value: {
          id: "sess-e:n2",
          kernel_id: "t1",
          session_id: "sess-e",
          node_id: "n2",
          tag: "Child",
          is_root: false,
          revision: 1,
          row_json: "{}",
        },
      },
      { headers: { control: "up-to-date" } },
    ]);

    expect(live.upToDate).toBe(true);
    expect(live.rows.size).toBe(2);
    expect(live.get("sess-e:n1")?.tag).toBe("Root");
    expect(live.get("sess-e:n2")?.tag).toBe("Child");

    pushMessages!([{ headers: { control: "must-refetch" } }]);
    expect(live.rows.size).toBe(2);

    pushMessages!([
      {
        headers: { operation: "insert" },
        value: {
          id: "sess-e:n1",
          kernel_id: "t1",
          session_id: "sess-e",
          node_id: "n1",
          tag: "RootV2",
          is_root: true,
          revision: 2,
          row_json: "{}",
        },
      },
      { headers: { control: "up-to-date" } },
    ]);

    expect(live.rows.size).toBe(1);
    expect(live.get("sess-e:n1")?.tag).toBe("RootV2");

    live.dispose();
    source[Symbol.dispose]();
  });
});
