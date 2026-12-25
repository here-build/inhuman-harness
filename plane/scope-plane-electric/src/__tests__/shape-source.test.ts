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
  it("compiles all 12 canonical lane predicates and optional filters for Electric /v1/shape", () => {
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
      uiSlots: compileElectricLaneQuery({
        kind: "shape/subscribe",
        subscriptionId: "s-ui",
        lane: "ui_slots",
        params: { kernelId: "t1", sessionId: "sess-1", slotId: "statusline_left" },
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
        where: "kernel_id = $1 AND archived_at_ms IS NULL AND project_id = $2 AND workspace_path = $3",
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
      uiSlots: {
        table: "ui_slots",
        where: "kernel_id = $1 AND session_id = $2 AND slot_id = $3",
        params: ["t1", "sess-1", "statusline_left"],
        schema: undefined,
        orderBy: [{ column: "id", direction: "asc" }],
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

  it("buffers initial snapshot, normalizes partial updates, enforces top-N windowing + active_sessions union, drives LiveShape, and supports evaluateLane", async () => {
    // 1. Snapshot buffering until up-to-date, incremental update/delete, must-refetch, abort on unsubscribe, and partial updates.
    const streams = new Map<string, (msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void>();
    const abortedTables: string[] = [];
    const source = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      schema: "harness",
      streamFactory: ({ table, signal }) => {
        signal.addEventListener("abort", () => abortedTables.push(table));
        return {
          subscribe(cb) {
            streams.set(table, cb);
            return () => {
              streams.delete(table);
            };
          },
        };
      },
    });
    onTestFinished(() => source[Symbol.dispose]());

    const mainFrames: ShapeDeltaFrame[] = [];
    const unsubMain = source.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-sessions",
        lane: "recent_sessions",
        params: { kernelId: "t1", limit: 10 },
      },
      (frame) => mainFrames.push(frame),
      "client-1",
    );
    const pushMain = streams.get("sessions")!;
    pushMain([
      {
        key: '"harness"."sessions"/"sess-1"',
        headers: { operation: "insert" },
        value: sessionRow("sess-1", {
          title: "Original",
          running: true,
          head_turn_id: "turn-9",
          created_at_ms: "1700000000000",
          last_active_at_ms: "1700000000500",
        }),
      },
    ]);
    const bufferedCountBeforeUpToDate = mainFrames.length;
    pushMain([{ headers: { control: "up-to-date" } }]);
    // Partial update (REPLICA IDENTITY DEFAULT) preserves omitted columns while clearing explicit nulls.
    pushMain([
      {
        key: '"harness"."sessions"/"sess-1"',
        headers: { operation: "update" },
        value: { session_id: "sess-1", title: "Renamed", head_turn_id: null },
      },
      {
        key: '"harness"."sessions"/"sess-2"',
        headers: { operation: "insert" },
        value: sessionRow("sess-2", { title: "Second", last_active_at_ms: 200 }),
      },
    ]);
    // must-refetch buffers until next up-to-date.
    pushMain([
      { headers: { control: "must-refetch" } },
      {
        key: '"harness"."sessions"/"sess-3"',
        headers: { operation: "insert" },
        value: sessionRow("sess-3", { title: "Refetched", last_active_at_ms: 300 }),
      },
    ]);
    const countDuringRefetch = mainFrames.length;
    pushMain([{ headers: { control: "up-to-date" } }]);
    unsubMain();

    // 2. Top-N ORDER BY lastActiveAtMs DESC + limit windowing with eviction & backfill on delete.
    let pushWindow: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    const windowSource = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      streamFactory: () => ({
        subscribe(cb) {
          pushWindow = cb;
          return () => {
            pushWindow = null;
          };
        },
      }),
    });
    onTestFinished(() => windowSource[Symbol.dispose]());
    const windowFrames: ShapeDeltaFrame[] = [];
    windowSource.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-window",
        lane: "recent_sessions",
        params: { kernelId: "t1", limit: 2 },
      },
      (frame) => windowFrames.push(frame),
    );
    pushWindow!([
      { key: '"sessions"/"s1"', headers: { operation: "insert" }, value: sessionRow("s1", { last_active_at_ms: 100 }) },
      { key: '"sessions"/"s2"', headers: { operation: "insert" }, value: sessionRow("s2", { last_active_at_ms: 300 }) },
      { key: '"sessions"/"s3"', headers: { operation: "insert" }, value: sessionRow("s3", { last_active_at_ms: 200 }) },
      { headers: { control: "up-to-date" } },
    ]);
    pushWindow!([
      { key: '"sessions"/"s4"', headers: { operation: "insert" }, value: sessionRow("s4", { last_active_at_ms: 400 }) },
    ]);
    pushWindow!([{ key: '"sessions"/"s4"', headers: { operation: "delete" }, value: { session_id: "s4" } }]);

    // 3. Dual-stream active_sessions (running UNION pending_approvals).
    let pushSessions: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    let pushAsks: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    const activeSource = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      streamFactory: (spec) => ({
        subscribe(cb) {
          if (spec.table === "sessions") pushSessions = cb;
          else if (spec.table === "pending_approvals") pushAsks = cb;
          return () => undefined;
        },
      }),
    });
    onTestFinished(() => activeSource[Symbol.dispose]());
    const activeFrames: ShapeDeltaFrame[] = [];
    activeSource.subscribe(
      { kind: "shape/subscribe", subscriptionId: "sub-active", lane: "active_sessions", params: { kernelId: "t1" } },
      (frame) => activeFrames.push(frame),
    );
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
    const activeBeforeCompanion = activeFrames.length;
    pushAsks!([
      {
        key: '"pending_approvals"/"ask-1"',
        headers: { operation: "insert" },
        value: {
          approval_id: "ask-1",
          session_id: "s-idle-ask",
          kernel_id: "t1",
          turn_id: "t1",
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
          turn_id: "t1",
          kind: "ask",
          object: "bash",
          summary: "run lint",
          created_at_ms: 101,
        },
      },
      { headers: { control: "up-to-date" } },
    ]);
    pushAsks!([
      { key: '"pending_approvals"/"ask-1"', headers: { operation: "delete" }, value: { approval_id: "ask-1" } },
    ]);
    const activeCountWithOneAskLeft = activeFrames.length;
    pushAsks!([
      { key: '"pending_approvals"/"ask-2"', headers: { operation: "delete" }, value: { approval_id: "ask-2" } },
    ]);
    pushAsks!([
      {
        key: '"pending_approvals"/"ask-3"',
        headers: { operation: "insert" },
        value: {
          approval_id: "ask-3",
          session_id: "s-idle-only",
          kernel_id: "t1",
          turn_id: "t2",
          kind: "ask",
          object: "edit",
          summary: "edit file",
          created_at_ms: 200,
        },
      },
    ]);

    // 4. LiveShape integration across must-refetch + evaluateLane via backing HarnessKvStore.
    let pushLive: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    const evalStore = new MemoryKvStore();
    onTestFinished(() => evalStore.close());
    await evalStore.set("session_nodes", {
      id: "s1:n1",
      kernelId: "t1",
      sessionId: "s1",
      nodeId: "n1",
      tag: "Root",
      isRoot: true,
      revision: 1,
      rowJson: "{}",
    });
    const liveSource = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      store: evalStore,
      streamFactory: () => ({
        subscribe(cb) {
          pushLive = cb;
          return () => {
            pushLive = null;
          };
        },
      }),
    });
    onTestFinished(() => liveSource[Symbol.dispose]());
    const live = new LiveShape<string, Record<string, unknown>>((row) => row.id);
    onTestFinished(() => live.dispose());
    liveSource.subscribe(
      {
        kind: "shape/subscribe",
        subscriptionId: "sub-nodes",
        lane: "session_nodes",
        params: { kernelId: "t1", sessionId: "sess-e" },
      },
      (delta) => live.applyDelta(delta),
    );
    pushLive!([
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
    const liveBeforeRefetch = {
      upToDate: live.upToDate,
      size: live.rows.size,
      tags: [live.get("sess-e:n1")?.tag, live.get("sess-e:n2")?.tag],
    };
    pushLive!([{ headers: { control: "must-refetch" } }]);
    const liveSizeDuringRefetch = live.rows.size;
    pushLive!([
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
    const evaluatedRows = await liveSource.evaluateLane({
      kind: "shape/subscribe",
      subscriptionId: "eval-1",
      lane: "session_nodes",
      params: { kernelId: "t1", sessionId: "s1" },
    });

    expect({
      mainStream: {
        bufferedCountBeforeUpToDate,
        initialReset: mainFrames[0]?.reset,
        initialTimestamps: [mainFrames[0]?.upserts[0]?.createdAtMs, mainFrames[0]?.upserts[0]?.lastActiveAtMs],
        partialUpdate: mainFrames[1]?.upserts.find((r) => r.sessionId === "sess-1"),
        countDuringRefetch,
        refetchedReset: mainFrames[2]?.reset,
        refetchedIds: mainFrames[2]?.upserts.map((r) => r.sessionId),
        abortedTables,
      },
      windowing: windowFrames.map((f) => ({ upserts: f.upserts.map((r) => r.sessionId), deletes: f.deletes })),
      activeUnion: {
        activeBeforeCompanion,
        activeCountWithOneAskLeft,
        frames: activeFrames.map((f) => ({
          reset: f.reset ?? false,
          upserts: f.upserts.map((r) => r.sessionId),
          deletes: f.deletes,
        })),
      },
      liveAndEval: {
        liveBeforeRefetch,
        liveSizeDuringRefetch,
        liveAfterRefetch: { size: live.rows.size, tag: live.get("sess-e:n1")?.tag },
        evaluatedNodeIds: evaluatedRows.map((r) => r.nodeId),
      },
    }).toMatchObject({
      mainStream: {
        bufferedCountBeforeUpToDate: 0,
        initialReset: true,
        initialTimestamps: [1_700_000_000_000, 1_700_000_000_500],
        partialUpdate: {
          sessionId: "sess-1",
          title: "Renamed",
          running: true,
          headTurnId: null,
          lastActiveAtMs: 1_700_000_000_500,
        },
        countDuringRefetch: 2,
        refetchedReset: true,
        refetchedIds: ["sess-3"],
        abortedTables: ["sessions"],
      },
      windowing: [
        { upserts: ["s2", "s3"], deletes: [] },
        { upserts: ["s4"], deletes: ["s3"] },
        { upserts: ["s3"], deletes: ["s4"] },
      ],
      activeUnion: {
        activeBeforeCompanion: 0,
        activeCountWithOneAskLeft: 1,
        frames: [
          { reset: true, upserts: ["s-idle-ask", "s-run"], deletes: [] },
          { reset: false, upserts: [], deletes: ["s-idle-ask"] },
          { reset: false, upserts: ["s-idle-only"], deletes: [] },
        ],
      },
      liveAndEval: {
        liveBeforeRefetch: { upToDate: true, size: 2, tags: ["Root", "Child"] },
        liveSizeDuringRefetch: 2,
        liveAfterRefetch: { size: 1, tag: "RootV2" },
        evaluatedNodeIds: ["n1"],
      },
    });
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

      await client.query(
        `INSERT INTO "${schema}"."ui_slots" (id, kernel_id, session_id, slot_id, owner_id, revision, node_json, updated_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8), ($9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          "s-run:statusline_left:todo",
          "t1",
          "s-run",
          "statusline_left",
          "todo",
          1,
          '{"type":"empty"}',
          100,
          "s-run:sidebar_panel:todo",
          "t1",
          "s-run",
          "sidebar_panel",
          "todo",
          1,
          '{"type":"empty"}',
          101,
        ],
      );
      await mem.set("ui_slots", {
        id: "s-run:statusline_left:todo",
        kernelId: "t1",
        sessionId: "s-run",
        slotId: "statusline_left",
        ownerId: "todo",
        revision: 1,
        nodeJson: '{"type":"empty"}',
        updatedAtMs: 100,
      });
      await mem.set("ui_slots", {
        id: "s-run:sidebar_panel:todo",
        kernelId: "t1",
        sessionId: "s-run",
        slotId: "sidebar_panel",
        ownerId: "todo",
        revision: 1,
        nodeJson: '{"type":"empty"}',
        updatedAtMs: 101,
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
        {
          sub: {
            kind: "shape/subscribe",
            subscriptionId: "12",
            lane: "ui_slots",
            params: { kernelId: "t1", sessionId: "s-run", slotId: "statusline_left" },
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

      expect({ checkedLanes: laneCases.length, mismatches }).toEqual({ checkedLanes: 12, mismatches: [] });
    } finally {
      client.release();
    }
  });

  it("excludes archived sessions from active_sessions (snapshot, incremental archive, and evaluateLane)", async () => {
    let pushSessions: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    let pushAsks: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;

    const store = new MemoryKvStore();
    onTestFinished(() => store.close());
    await store.set("sessions", {
      sessionId: "s-run-live",
      kernelId: "t1",
      projectId: "proj-1",
      title: "Live running",
      workspacePath: "",
      mode: "assistant",
      permissionMode: "manual",
      running: true,
      headTurnId: null,
      parentSessionId: null,
      parentCallId: null,
      depth: 0,
      revision: 1,
      createdAtMs: 100,
      lastActiveAtMs: 300,
      archivedAtMs: null,
    });
    await store.set("sessions", {
      sessionId: "s-run-archived",
      kernelId: "t1",
      projectId: "proj-1",
      title: "Archived running",
      workspacePath: "",
      mode: "assistant",
      permissionMode: "manual",
      running: true,
      headTurnId: null,
      parentSessionId: null,
      parentCallId: null,
      depth: 0,
      revision: 1,
      createdAtMs: 100,
      lastActiveAtMs: 400,
      archivedAtMs: 500,
    });
    await store.set("sessions", {
      sessionId: "s-ask-archived",
      kernelId: "t1",
      projectId: "proj-1",
      title: "Archived with approval",
      workspacePath: "",
      mode: "assistant",
      permissionMode: "manual",
      running: false,
      headTurnId: null,
      parentSessionId: null,
      parentCallId: null,
      depth: 0,
      revision: 1,
      createdAtMs: 100,
      lastActiveAtMs: 450,
      archivedAtMs: 500,
    });
    await store.set("pending_approvals", {
      approvalId: "ask-archived",
      sessionId: "s-ask-archived",
      kernelId: "t1",
      turnId: "t1",
      kind: "ask",
      object: "bash",
      summary: "run",
      tool: "bash",
      grantOptionsJson: "[]",
      ackOptionsJson: "[]",
      createdAtMs: 100,
    });

    const source = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      store,
      streamFactory: (spec) => ({
        subscribe(cb) {
          if (spec.table === "sessions") pushSessions = cb;
          if (spec.table === "pending_approvals") pushAsks = cb;
          return () => undefined;
        },
      }),
    });

    const frames: ShapeDeltaFrame[] = [];
    const unsub = source.subscribe(
      { kind: "shape/subscribe", subscriptionId: "sub-active-archive", lane: "active_sessions", params: { kernelId: "t1" } },
      (delta) => frames.push(delta),
    );

    // Initial snapshot includes archived sessions that would leak if a proxy ignored WHERE.
    pushSessions!([
      {
        key: '"sessions"/"s-run-live"',
        headers: { operation: "insert" },
        value: sessionRow("s-run-live", { running: true, last_active_at_ms: 300, archived_at_ms: null }),
      },
      {
        key: '"sessions"/"s-run-archived"',
        headers: { operation: "insert" },
        value: sessionRow("s-run-archived", { running: true, last_active_at_ms: 400, archived_at_ms: 500 }),
      },
      {
        key: '"sessions"/"s-ask-archived"',
        headers: { operation: "insert" },
        value: sessionRow("s-ask-archived", { running: false, last_active_at_ms: 450, archived_at_ms: 500 }),
      },
      { headers: { control: "up-to-date" } },
    ]);
    pushAsks!([
      {
        key: '"pending_approvals"/"ask-archived"',
        headers: { operation: "insert" },
        value: {
          approval_id: "ask-archived",
          session_id: "s-ask-archived",
          kernel_id: "t1",
          turn_id: "t1",
          kind: "ask",
          object: "bash",
          summary: "run",
          tool: "bash",
          grant_options_json: "[]",
          ack_options_json: "[]",
          created_at_ms: 100,
        },
      },
      { headers: { control: "up-to-date" } },
    ]);

    expect(frames).toHaveLength(1);
    expect(frames[0]!.upserts.map((r) => r.sessionId)).toEqual(["s-run-live"]);

    // Incremental archive of s-run-live removes it from active_sessions immediately.
    pushSessions!([
      {
        key: '"sessions"/"s-run-live"',
        headers: { operation: "update" },
        value: { session_id: "s-run-live", archived_at_ms: 999 },
      },
    ]);
    expect(frames).toHaveLength(2);
    expect(frames[1]!.deletes).toEqual(["s-run-live"]);
    expect(frames[1]!.upserts).toEqual([]);

    // evaluateLane also excludes archived sessions (running or with pending approvals).
    const evaluated = await source.evaluateLane({
      kind: "shape/subscribe",
      subscriptionId: "eval-active",
      lane: "active_sessions",
      params: { kernelId: "t1" },
    });
    expect(evaluated.map((r) => r.sessionId)).toEqual(["s-run-live"]);

    unsub();
    source[Symbol.dispose]();
  });

  it("enforces strict kernelId row filtering on incoming Electric shape messages (defense-in-depth)", () => {
    let pushSessions: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;
    let pushAsks: ((msgs: readonly ElectricShapeMessage<Record<string, unknown>>[]) => void) | null = null;

    const source = new ElectricShapeSource({
      shapeUrl: "http://electric.local:3000",
      streamFactory: (spec) => ({
        subscribe(cb) {
          if (spec.table === "sessions") pushSessions = cb;
          if (spec.table === "pending_approvals") pushAsks = cb;
          return () => undefined;
        },
      }),
    });

    const frames: ShapeDeltaFrame[] = [];
    const unsub = source.subscribe(
      { kind: "shape/subscribe", subscriptionId: "sub-tenant", lane: "active_sessions", params: { kernelId: "t1" } },
      (delta) => frames.push(delta),
    );

    // Primary and companion streams inject rows from a foreign tenant "t2" alongside "t1".
    pushSessions!([
      {
        key: '"sessions"/"s-t1-run"',
        headers: { operation: "insert" },
        value: sessionRow("s-t1-run", { kernel_id: "t1", running: true, last_active_at_ms: 200 }),
      },
      {
        key: '"sessions"/"s-t1-idle"',
        headers: { operation: "insert" },
        value: sessionRow("s-t1-idle", { kernel_id: "t1", running: false, last_active_at_ms: 150 }),
      },
      {
        key: '"sessions"/"s-t2-leak"',
        headers: { operation: "insert" },
        value: sessionRow("s-t2-leak", { kernel_id: "t2", running: true, last_active_at_ms: 500 }),
      },
      { headers: { control: "up-to-date" } },
    ]);
    pushAsks!([
      {
        key: '"pending_approvals"/"ask-t2-leak"',
        headers: { operation: "insert" },
        value: {
          approval_id: "ask-t2-leak",
          session_id: "s-t1-idle",
          kernel_id: "t2",
          turn_id: "t1",
          kind: "ask",
          object: "bash",
          summary: "foreign ask",
          tool: "bash",
          grant_options_json: "[]",
          ack_options_json: "[]",
          created_at_ms: 100,
        },
      },
      { headers: { control: "up-to-date" } },
    ]);

    // Neither s-t2-leak nor s-t1-idle (which only had a t2 approval) is admitted.
    expect(frames).toHaveLength(1);
    expect(frames[0]!.upserts.map((r) => r.sessionId)).toEqual(["s-t1-run"]);

    // Live cross-tenant insert and foreign delete carrying kernel_id="t2" are both ignored.
    pushSessions!([
      {
        key: '"sessions"/"s-t2-live"',
        headers: { operation: "insert" },
        value: sessionRow("s-t2-live", { kernel_id: "t2", running: true, last_active_at_ms: 600 }),
      },
      {
        key: '"sessions"/"s-t1-run"',
        headers: { operation: "delete" },
        value: { session_id: "s-t1-run", kernel_id: "t2" },
      },
    ]);
    expect(frames).toHaveLength(1);

    // Partial update for an admitted t1 row (omitting kernel_id) still applies cleanly.
    pushSessions!([
      {
        key: '"sessions"/"s-t1-run"',
        headers: { operation: "update" },
        value: { session_id: "s-t1-run", title: "Updated Title" },
      },
    ]);
    expect(frames).toHaveLength(2);
    expect(frames[1]!.upserts).toHaveLength(1);
    expect(frames[1]!.upserts[0]!.title).toBe("Updated Title");

    // If a row's kernel_id changes away from t1 on update, it is evicted immediately.
    pushSessions!([
      {
        key: '"sessions"/"s-t1-run"',
        headers: { operation: "update" },
        value: { session_id: "s-t1-run", kernel_id: "t2" },
      },
    ]);
    expect(frames).toHaveLength(3);
    expect(frames[2]!.deletes).toEqual(["s-t1-run"]);

    unsub();
    source[Symbol.dispose]();
  });
});
