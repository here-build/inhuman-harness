import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import {
  HARNESS_POSTGRES_DDL,
  type ShapeDeltaFrame,
  type ShapeSubscribeFrame,
} from "@inhuman.tools/harness-contract/schema";
import { CommitDiffShapeSource, LiveShape, MemoryKvStore } from "@inhuman.tools/scope-plane";
import { Pool } from "pg";
import { describe, expect, it, onTestFinished } from "vitest";

import { compileElectricLaneQuery, ElectricShapeSource, type ElectricShapeMessage } from "../index.js";

const POSTGRES_URL =
  process.env.HARNESS_TEST_POSTGRES_URL ??
  process.env.INHUMAN_TEST_POSTGRES_URL ??
  process.env.DATABASE_URL ??
  "postgres://kley:kley@127.0.0.1:5432/postgres";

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
    await waitFor(() => errors.length > 0, "onError on HTTP 403");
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

  it("executes all 11 compiled ElectricSQL lane WHERE predicates against real PostgreSQL 18 with exact CommitDiffShapeSource parity", async () => {
    const schema = `electric_parity_${randomUUID().replaceAll("-", "_")}`;
    const pool = new Pool({ connectionString: POSTGRES_URL, max: 2 });
    const mem = new MemoryKvStore();
    const commitSource = new CommitDiffShapeSource(mem);
    onTestFinished(async () => {
      commitSource[Symbol.dispose]();
      await mem.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await pool.end();
    });

    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      for (const stmt of HARNESS_POSTGRES_DDL) {
        await client.query(stmt);
      }

      // Seed identical rows into PostgreSQL 18 and MemoryKvStore across tenants t1 & t2.
      await client.query(
        `INSERT INTO "${schema}"."kernel_state" (id, kernel_id, updated_at_ms) VALUES ($1, $2, $3), ($4, $5, $6)`,
        ["t1", "t1", 100, "t2", "t2", 200],
      );
      await mem.set("kernel_state", { id: "t1", kernelId: "t1", updatedAtMs: 100 });
      await mem.set("kernel_state", { id: "t2", kernelId: "t2", updatedAtMs: 200 });

      await client.query(
        `INSERT INTO "${schema}"."projects" (project_id, kernel_id, title, updated_at_ms)
         VALUES ($1, $2, $3, $4), ($5, $6, $7, $8), ($9, $10, $11, $12)`,
        ["p1", "t1", "Alpha", 100, "p2", "t1", "Beta", 200, "p3", "t2", "Other", 300],
      );
      await mem.set("projects", { projectId: "p1", kernelId: "t1", title: "Alpha", updatedAtMs: 100 });
      await mem.set("projects", { projectId: "p2", kernelId: "t1", title: "Beta", updatedAtMs: 200 });
      await mem.set("projects", { projectId: "p3", kernelId: "t2", title: "Other", updatedAtMs: 300 });

      await client.query(
        `INSERT INTO "${schema}"."connections" (id, kernel_id, connection_id, name, driver, updated_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6), ($7, $8, $9, $10, $11, $12)`,
        ["t1:c1", "t1", "c1", "OpenRouter", "openrouter", 100, "t2:c2", "t2", "c2", "Other", "openrouter", 200],
      );
      await mem.set("connections", {
        id: "t1:c1",
        kernelId: "t1",
        connectionId: "c1",
        name: "OpenRouter",
        driver: "openrouter",
        updatedAtMs: 100,
      });
      await mem.set("connections", {
        id: "t2:c2",
        kernelId: "t2",
        connectionId: "c2",
        name: "Other",
        driver: "openrouter",
        updatedAtMs: 200,
      });

      await client.query(
        `INSERT INTO "${schema}"."scope_nodes" (id, kernel_id, scope_id, node_id, tag, is_root, revision, row_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8), ($9, $10, $11, $12, $13, $14, $15, $16), ($17, $18, $19, $20, $21, $22, $23, $24)`,
        [
          "t1:kernel:n1",
          "t1",
          "kernel",
          "n1",
          "Kernel",
          true,
          1,
          "{}",
          "t1:proj:n2",
          "t1",
          "project:p1",
          "n2",
          "Project",
          true,
          1,
          "{}",
          "t2:kernel:n3",
          "t2",
          "kernel",
          "n3",
          "Kernel",
          true,
          1,
          "{}",
        ],
      );
      await mem.set("scope_nodes", {
        id: "t1:kernel:n1",
        kernelId: "t1",
        scopeId: "kernel",
        nodeId: "n1",
        tag: "Kernel",
        isRoot: true,
        revision: 1,
        rowJson: "{}",
      });
      await mem.set("scope_nodes", {
        id: "t1:proj:n2",
        kernelId: "t1",
        scopeId: "project:p1",
        nodeId: "n2",
        tag: "Project",
        isRoot: true,
        revision: 1,
        rowJson: "{}",
      });
      await mem.set("scope_nodes", {
        id: "t2:kernel:n3",
        kernelId: "t2",
        scopeId: "kernel",
        nodeId: "n3",
        tag: "Kernel",
        isRoot: true,
        revision: 1,
        rowJson: "{}",
      });

      const sessions = [
        {
          sessionId: "s-run",
          kernelId: "t1",
          projectId: "p1",
          workspacePath: "/ws/a",
          running: true,
          parentSessionId: null,
          createdAtMs: 100,
          lastActiveAtMs: 500,
          archivedAtMs: null,
        },
        {
          sessionId: "s-ask",
          kernelId: "t1",
          projectId: "p1",
          workspacePath: "/ws/a",
          running: false,
          parentSessionId: null,
          createdAtMs: 110,
          lastActiveAtMs: 600,
          archivedAtMs: null,
        },
        {
          sessionId: "s-idle",
          kernelId: "t1",
          projectId: "p1",
          workspacePath: "/ws/a",
          running: false,
          parentSessionId: null,
          createdAtMs: 120,
          lastActiveAtMs: 900,
          archivedAtMs: null,
        },
        {
          sessionId: "s-arch",
          kernelId: "t1",
          projectId: "p1",
          workspacePath: "/ws/a",
          running: false,
          parentSessionId: null,
          createdAtMs: 130,
          lastActiveAtMs: 400,
          archivedAtMs: 450,
        },
        {
          sessionId: "s-child",
          kernelId: "t1",
          projectId: "p1",
          workspacePath: "/ws/a",
          running: false,
          parentSessionId: "s-run",
          createdAtMs: 140,
          lastActiveAtMs: 300,
          archivedAtMs: null,
        },
        {
          sessionId: "s-other",
          kernelId: "t2",
          projectId: "p3",
          workspacePath: "/ws/b",
          running: true,
          parentSessionId: null,
          createdAtMs: 150,
          lastActiveAtMs: 800,
          archivedAtMs: null,
        },
      ] as const;
      for (const s of sessions) {
        await client.query(
          `INSERT INTO "${schema}"."sessions"
           (session_id, kernel_id, project_id, workspace_path, running, parent_session_id, created_at_ms, last_active_at_ms, archived_at_ms)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            s.sessionId,
            s.kernelId,
            s.projectId,
            s.workspacePath,
            s.running,
            s.parentSessionId,
            s.createdAtMs,
            s.lastActiveAtMs,
            s.archivedAtMs,
          ],
        );
        await mem.set("sessions", { ...s });
      }

      await client.query(
        `INSERT INTO "${schema}"."session_nodes" (id, kernel_id, session_id, node_id, tag, is_root, revision, row_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8), ($9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          "s-run:r1",
          "t1",
          "s-run",
          "r1",
          "Session",
          true,
          1,
          "{}",
          "s-other:r2",
          "t2",
          "s-other",
          "r2",
          "Session",
          true,
          1,
          "{}",
        ],
      );
      await mem.set("session_nodes", {
        id: "s-run:r1",
        kernelId: "t1",
        sessionId: "s-run",
        nodeId: "r1",
        tag: "Session",
        isRoot: true,
        revision: 1,
        rowJson: "{}",
      });
      await mem.set("session_nodes", {
        id: "s-other:r2",
        kernelId: "t2",
        sessionId: "s-other",
        nodeId: "r2",
        tag: "Session",
        isRoot: true,
        revision: 1,
        rowJson: "{}",
      });

      await client.query(
        `INSERT INTO "${schema}"."pending_approvals" (approval_id, kernel_id, session_id, turn_id, kind, object, summary, created_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8), ($9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          "pa-1",
          "t1",
          "s-ask",
          "turn-1",
          "ask",
          "shell",
          "run",
          100,
          "pa-2",
          "t2",
          "s-other",
          "turn-2",
          "ask",
          "shell",
          "run",
          200,
        ],
      );
      await mem.set("pending_approvals", {
        approvalId: "pa-1",
        kernelId: "t1",
        sessionId: "s-ask",
        turnId: "turn-1",
        kind: "ask",
        object: "shell",
        summary: "run",
        createdAtMs: 100,
      });
      await mem.set("pending_approvals", {
        approvalId: "pa-2",
        kernelId: "t2",
        sessionId: "s-other",
        turnId: "turn-2",
        kind: "ask",
        object: "shell",
        summary: "run",
        createdAtMs: 200,
      });

      await client.query(
        `INSERT INTO "${schema}"."grants" (id, kernel_id, kind, scope, scope_key, session_id, subject_json, created_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8), ($9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          "g-1",
          "t1",
          "grant",
          "session",
          "s-run",
          "s-run",
          "{}",
          100,
          "g-2",
          "t2",
          "grant",
          "global",
          "",
          null,
          "{}",
          200,
        ],
      );
      await mem.set("grants", {
        id: "g-1",
        kernelId: "t1",
        kind: "grant",
        scope: "session",
        scopeKey: "s-run",
        sessionId: "s-run",
        subjectJson: "{}",
        createdAtMs: 100,
      });
      await mem.set("grants", {
        id: "g-2",
        kernelId: "t2",
        kind: "grant",
        scope: "global",
        scopeKey: "",
        sessionId: null,
        subjectJson: "{}",
        createdAtMs: 200,
      });

      await client.query(
        `INSERT INTO "${schema}"."scm_resources" (id, kernel_id, scope, scope_id, kind, name, source, sha256, updated_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9), ($10, $11, $12, $13, $14, $15, $16, $17, $18)`,
        [
          "r-1",
          "t1",
          "project",
          "p1",
          "skill",
          "deploy",
          "(skill)",
          "aaa",
          100,
          "r-2",
          "t2",
          "kernel",
          "t2",
          "bot",
          "ops",
          "(bot)",
          "bbb",
          200,
        ],
      );
      await mem.set("scm_resources", {
        id: "r-1",
        kernelId: "t1",
        scope: "project",
        scopeId: "p1",
        kind: "skill",
        name: "deploy",
        source: "(skill)",
        sha256: "aaa",
        updatedAtMs: 100,
      });
      await mem.set("scm_resources", {
        id: "r-2",
        kernelId: "t2",
        scope: "kernel",
        scopeId: "t2",
        kind: "bot",
        name: "ops",
        source: "(bot)",
        sha256: "bbb",
        updatedAtMs: 200,
      });

      const laneCases: readonly {
        readonly sub: ShapeSubscribeFrame;
        readonly pgPk: string;
        readonly jsPk: string;
      }[] = [
        {
          sub: { kind: "shape/subscribe", subscriptionId: "1", lane: "kernel_meta", params: { kernelId: "t1" } },
          pgPk: "id",
          jsPk: "id",
        },
        {
          sub: { kind: "shape/subscribe", subscriptionId: "2", lane: "projects", params: { kernelId: "t1" } },
          pgPk: "project_id",
          jsPk: "projectId",
        },
        {
          sub: { kind: "shape/subscribe", subscriptionId: "3", lane: "connections", params: { kernelId: "t1" } },
          pgPk: "id",
          jsPk: "id",
        },
        {
          sub: {
            kind: "shape/subscribe",
            subscriptionId: "4",
            lane: "scope_nodes",
            params: { kernelId: "t1", scopeId: "kernel" },
          },
          pgPk: "id",
          jsPk: "id",
        },
        {
          sub: {
            kind: "shape/subscribe",
            subscriptionId: "5",
            lane: "session_nodes",
            params: { kernelId: "t1", sessionId: "s-run" },
          },
          pgPk: "id",
          jsPk: "id",
        },
        {
          sub: {
            kind: "shape/subscribe",
            subscriptionId: "6",
            lane: "active_sessions",
            params: { kernelId: "t1", projectId: "p1", workspacePath: "/ws/a" },
          },
          pgPk: "session_id",
          jsPk: "sessionId",
        },
        {
          sub: {
            kind: "shape/subscribe",
            subscriptionId: "7",
            lane: "recent_sessions",
            params: { kernelId: "t1", projectId: "p1", workspacePath: "/ws/a", limit: 2, beforeMs: 800 },
          },
          pgPk: "session_id",
          jsPk: "sessionId",
        },
        {
          sub: {
            kind: "shape/subscribe",
            subscriptionId: "8",
            lane: "child_sessions",
            params: { kernelId: "t1", parentSessionId: "s-run" },
          },
          pgPk: "session_id",
          jsPk: "sessionId",
        },
        {
          sub: {
            kind: "shape/subscribe",
            subscriptionId: "9",
            lane: "pending_approvals",
            params: { kernelId: "t1", sessionId: "s-ask" },
          },
          pgPk: "approval_id",
          jsPk: "approvalId",
        },
        {
          sub: {
            kind: "shape/subscribe",
            subscriptionId: "10",
            lane: "grants",
            params: { kernelId: "t1", kind: "grant", scope: "session", scopeKey: "s-run", sessionId: "s-run" },
          },
          pgPk: "id",
          jsPk: "id",
        },
        {
          sub: {
            kind: "shape/subscribe",
            subscriptionId: "11",
            lane: "scm_resources",
            params: { kernelId: "t1", scope: "project", scopeId: "p1", kind: "skill" },
          },
          pgPk: "id",
          jsPk: "id",
        },
      ];

      const mismatches: string[] = [];
      for (const { sub, pgPk, jsPk } of laneCases) {
        const spec = compileElectricLaneQuery(sub, { schema });
        const pgRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM "${schema}"."${spec.table}" WHERE ${spec.where}`,
          [...spec.params],
        );
        let pgRows = pgRes.rows;

        if (sub.lane === "active_sessions" && spec.companion !== undefined) {
          const compRes = await client.query<Record<string, unknown>>(
            `SELECT * FROM "${schema}"."${spec.companion.table}" WHERE ${spec.companion.where}`,
            [...spec.companion.params],
          );
          const askSessionIds = new Set(compRes.rows.map((r) => String(r["session_id"])));
          pgRows = pgRows.filter((r) => r["running"] === true || askSessionIds.has(String(r["session_id"])));
        }
        if (spec.orderBy !== undefined && spec.orderBy.length > 0 && spec.limit !== undefined) {
          // ElectricShapeSource applies ORDER BY + LIMIT client-side over the WHERE slice (recent_sessions).
          pgRows = [...pgRows]
            .sort((a, b) => Number(b["last_active_at_ms"]) - Number(a["last_active_at_ms"]))
            .slice(0, spec.limit);
        }

        const pgIds = pgRows.map((r) => String(r[pgPk])).toSorted();
        const kvIds = (await commitSource.evaluateLane(sub)).map((r) => String(r[jsPk])).toSorted();
        if (JSON.stringify(pgIds) !== JSON.stringify(kvIds) || pgIds.length === 0) {
          mismatches.push(`${sub.lane}: pg=${JSON.stringify(pgIds)} kv=${JSON.stringify(kvIds)}`);
        }
      }

      expect({ checkedLanes: laneCases.length, mismatches }).toEqual({ checkedLanes: 11, mismatches: [] });
    } finally {
      client.release();
    }
  });
});
