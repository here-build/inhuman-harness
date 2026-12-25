import type { UiNode } from "@inhuman.tools/harness-core";
import { describe, expect, it, vi } from "vitest";

import { JSON_RPC_ERROR_CODES, acpOutboundMessageSchema, createAcpAdapter } from "../acp.js";
import { UiSlotValidationError, type HarnessProtocolEvent, type HarnessRuntimePort } from "../port.js";
import { createUhpAdapter, uhpStreamEventSchema } from "../uhp.js";

function createMockPort() {
  const calls: Array<{ method: string; input: unknown }> = [];
  let sessionSeq = 0;
  let turnSeq = 0;

  const port: HarnessRuntimePort = {
    sessions: {
      create: vi.fn(async (input) => {
        calls.push({ method: "sessions.create", input });
        sessionSeq += 1;
        return { sessionId: input.sessionId ?? `sess-${sessionSeq}` };
      }),
    },
    turns: {
      start: vi.fn(async (input) => {
        calls.push({ method: "turns.start", input });
        turnSeq += 1;
        return { turnId: `turn-${turnSeq}` };
      }),
      steer: vi.fn(async (input) => {
        calls.push({ method: "turns.steer", input });
        return { ok: true as const };
      }),
      continue: vi.fn(async (input) => {
        calls.push({ method: "turns.continue", input });
        return { ok: true as const };
      }),
      cancel: vi.fn(async (input) => {
        calls.push({ method: "turns.cancel", input });
        return { ok: true as const };
      }),
      rewind: vi.fn(async (input) => {
        calls.push({ method: "turns.rewind", input });
        return { turnId: input.turnId };
      }),
    },
    approvals: {
      decide: vi.fn(async (input) => {
        calls.push({ method: "approvals.decide", input });
        return { settled: true };
      }),
    },
    policy: {
      setMode: vi.fn(async (input) => {
        calls.push({ method: "policy.setMode", input });
        return { mode: input.mode };
      }),
    },
    plugins: {
      invoke: vi.fn(async (input) => {
        calls.push({ method: "plugins.invoke", input });
        return { ok: true as const, value: { echo: input.input } };
      }),
    },
  };

  return { port, calls };
}

function makeNestedStack(depth: number): UiNode {
  let node: UiNode = { type: "text", content: "leaf" };
  for (let i = 1; i < depth; i += 1) {
    node = { type: "stack", direction: "vertical", children: [node] };
  }
  return node;
}

describe("@inhuman.tools/harness-protocols ACP adapter", () => {
  it("handles full ACP lifecycle and projects events and UiNode slots deterministically", async () => {
    const { port, calls } = createMockPort();
    const emitted: unknown[] = [];
    const adapter = createAcpAdapter(port, (msg) => {
      emitted.push(acpOutboundMessageSchema.parse(msg));
    });

    const initRes = await adapter.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1, clientInfo: { name: "editor", version: "1.0.0" } },
    });
    expect(initRes).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: {
            image: false,
            audio: false,
            embeddedContext: false,
          },
        },
        agentInfo: { name: "inhuman-harness", version: "0.1.0" },
      },
    });

    const newRes = await adapter.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { projectId: "proj-1", title: "ACP Session" },
    });
    expect(newRes).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { sessionId: "sess-1" },
    });

    const modeRes = await adapter.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_mode",
      params: { sessionId: "sess-1", modeId: "auto" },
    });
    expect(modeRes).toEqual({ jsonrpc: "2.0", id: 3, result: { modeId: "auto" } });
    expect(emitted).toEqual([
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
        },
      },
    ]);

    const promptRes = await adapter.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [
          { type: "text", text: "Fix the tests" },
          { type: "resource_link", uri: "file:///repo/a.ts", name: "a.ts" },
        ],
        idempotencyKey: "idem-1",
      },
    });
    expect(promptRes).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { turnId: "turn-1" },
    });

    const streamEvents: HarnessProtocolEvent[] = [
      {
        type: "tool_call",
        sessionId: "sess-1",
        turnId: "turn-1",
        toolCallId: "tc-1",
        title: "read_file a.ts",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "a.ts" },
      },
      {
        type: "tool_call",
        sessionId: "sess-1",
        turnId: "turn-1",
        toolCallId: "tc-2",
        title: "read_file b.ts",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "b.ts" },
      },
      {
        type: "tool_call_update",
        sessionId: "sess-1",
        turnId: "turn-1",
        toolCallId: "tc-2",
        status: "completed",
        rawOutput: { lines: 12 },
      },
      {
        type: "tool_call_update",
        sessionId: "sess-1",
        turnId: "turn-1",
        toolCallId: "tc-1",
        status: "completed",
        rawOutput: { lines: 24 },
      },
      {
        type: "slot_updated",
        sessionId: "sess-1",
        slot: "turn_progress",
        ownerId: "tasks",
        revision: 3,
        node: {
          type: "stack",
          direction: "vertical",
          children: [
            { type: "progress", label: "Build", current: 1, total: 2, status: "active" },
            {
              type: "list",
              ordered: true,
              items: [
                { type: "status_item", label: "Read files", status: "completed" },
                { type: "status_item", label: "Patch bug", status: "failed", detail: "syntax" },
              ],
            },
          ],
        },
      },
      {
        type: "slot_updated",
        sessionId: "sess-1",
        slot: "approval_card",
        ownerId: "policy",
        revision: 1,
        node: {
          type: "stack",
          direction: "vertical",
          children: [
            { type: "text", content: "Run rm -rf dist?" },
            {
              type: "stack",
              direction: "horizontal",
              children: [
                {
                  type: "action",
                  label: "Allow once",
                  target: {
                    type: "approval_decide",
                    approval_id: "apr-1",
                    decision: "allow_once",
                  },
                },
                {
                  type: "action",
                  label: "Allow session",
                  target: {
                    type: "approval_decide",
                    approval_id: "apr-1",
                    decision: "allow_session",
                  },
                },
                {
                  type: "action",
                  label: "Deny",
                  target: {
                    type: "approval_decide",
                    approval_id: "apr-1",
                    decision: "deny",
                  },
                },
              ],
            },
          ],
        },
      },
      {
        type: "slot_updated",
        sessionId: "sess-1",
        slot: "transcript_inline",
        ownerId: "summary",
        revision: 2,
        node: { type: "key_value", key: "Summary", value: "All green", tone: "success" },
      },
      {
        type: "assistant_chunk",
        sessionId: "sess-1",
        turnId: "turn-1",
        text: "Done.",
      },
      {
        type: "slot_updated",
        sessionId: "sess-1",
        slot: "statusline_left",
        ownerId: "clock",
        revision: 1,
        node: { type: "badge", label: "ready", tone: "success" },
      },
    ];

    for (const event of streamEvents) {
      adapter.forwardEvent(event);
    }

    expect(emitted.slice(1)).toEqual([
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "read_file a.ts",
            kind: "read",
            status: "in_progress",
            rawInput: { path: "a.ts" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-2",
            title: "read_file b.ts",
            kind: "read",
            status: "in_progress",
            rawInput: { path: "b.ts" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-2",
            status: "completed",
            rawOutput: { lines: 12 },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: "completed",
            rawOutput: { lines: 24 },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "plan",
            entries: [
              { content: "Build (1/2)", status: "in_progress", priority: "medium" },
              { content: "Read files", status: "completed", priority: "low" },
              { content: "Patch bug: syntax", status: "pending", priority: "high" },
            ],
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: "perm:apr-1",
        method: "session/request_permission",
        params: {
          sessionId: "sess-1",
          approvalId: "apr-1",
          title: "Run rm -rf dist?",
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_session", name: "Allow session", kind: "allow_always" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Summary: All green" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Done." },
          },
        },
      },
    ]);

    const permRes = await adapter.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "session/permission_response",
      params: {
        sessionId: "sess-1",
        approvalId: "apr-1",
        outcome: { outcome: "selected", optionId: "allow_session" },
        comment: "ok for this session",
      },
    });
    expect(permRes).toEqual({ jsonrpc: "2.0", id: 5, result: { settled: true } });

    const cancelPermRes = await adapter.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "session/permission_response",
      params: {
        sessionId: "sess-1",
        approvalId: "apr-2",
        outcome: { outcome: "cancelled" },
      },
    });
    expect(cancelPermRes).toEqual({ jsonrpc: "2.0", id: 6, result: { settled: true } });

    const cancelRes = await adapter.handleMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "session/cancel",
      params: { sessionId: "sess-1", turnId: "turn-1" },
    });
    expect(cancelRes).toEqual({ jsonrpc: "2.0", id: 7, result: {} });

    expect(calls).toEqual([
      {
        method: "sessions.create",
        input: { scope: { kind: "project", projectId: "proj-1" }, title: "ACP Session" },
      },
      {
        method: "policy.setMode",
        input: { sessionId: "sess-1", mode: "auto" },
      },
      {
        method: "turns.start",
        input: {
          sessionId: "sess-1",
          prompt: "Fix the tests\na.ts",
          idempotencyKey: "idem-1",
        },
      },
      {
        method: "approvals.decide",
        input: {
          sessionId: "sess-1",
          approvalId: "apr-1",
          decision: "allow",
          grant: { scope: "session" },
          comment: "ok for this session",
        },
      },
      {
        method: "approvals.decide",
        input: {
          sessionId: "sess-1",
          approvalId: "apr-2",
          decision: "deny",
        },
      },
      {
        method: "turns.cancel",
        input: { sessionId: "sess-1", turnId: "turn-1" },
      },
    ]);
  });

  it("resolves session/new cwd via port.projects.resolve or passes cwd through, and propagates allow_always grant scope", async () => {
    const resolvedCalls: Array<{ method: string; input: unknown }> = [];
    const { port: basePort, calls } = createMockPort();
    const portWithProjects: HarnessRuntimePort = {
      ...basePort,
      projects: {
        async resolve(input) {
          resolvedCalls.push({ method: "projects.resolve", input });
          return { projectId: `proj-for:${input.cwd}` };
        },
      },
    };
    const adapterWithProjects = createAcpAdapter(portWithProjects, () => {});
    const res1 = await adapterWithProjects.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { cwd: "/work/my-repo" },
    });
    expect(res1).toEqual({ jsonrpc: "2.0", id: 1, result: { sessionId: "sess-1" } });
    expect(resolvedCalls).toEqual([{ method: "projects.resolve", input: { cwd: "/work/my-repo" } }]);
    expect(calls[0]).toEqual({
      method: "sessions.create",
      input: { scope: { kind: "project", projectId: "proj-for:/work/my-repo" } },
    });

    // Without port.projects, cwd is passed cleanly through port.sessions.create rather than dropped.
    const { port: plainPort, calls: plainCalls } = createMockPort();
    const plainAdapter = createAcpAdapter(plainPort, () => {});
    await plainAdapter.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/work/fallback" },
    });
    expect(plainCalls[0]).toEqual({
      method: "sessions.create",
      input: { scope: { kind: "global" }, cwd: "/work/fallback" },
    });

    // allow_always propagates grant.scope = "project"; allow_once omits grant.
    await plainAdapter.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/permission_response",
      params: {
        sessionId: "sess-1",
        approvalId: "apr-always",
        outcome: { outcome: "selected", optionId: "allow_always" },
      },
    });
    await plainAdapter.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/permission_response",
      params: {
        sessionId: "sess-1",
        approvalId: "apr-once",
        outcome: { outcome: "selected", optionId: "allow_once" },
      },
    });
    expect(plainCalls.slice(1)).toEqual([
      {
        method: "approvals.decide",
        input: {
          sessionId: "sess-1",
          approvalId: "apr-always",
          decision: "allow",
          grant: { scope: "project" },
        },
      },
      {
        method: "approvals.decide",
        input: {
          sessionId: "sess-1",
          approvalId: "apr-once",
          decision: "allow",
        },
      },
    ]);
  });

  it("returns spec-compliant JSON-RPC error codes and ignores notification replies", async () => {
    const { port } = createMockPort();
    const adapter = createAcpAdapter(port, () => {});

    expect(await adapter.handleMessage("not-an-object")).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST },
    });

    expect(await adapter.handleMessage({ jsonrpc: "1.0", id: 9, method: "initialize" })).toMatchObject({
      jsonrpc: "2.0",
      id: 9,
      error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST },
    });

    expect(await adapter.handleMessage({ jsonrpc: "2.0", id: 10, method: "nope/method" })).toMatchObject({
      jsonrpc: "2.0",
      id: 10,
      error: { code: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND },
    });

    expect(await adapter.handleMessage({ jsonrpc: "2.0", method: "nope/notification" })).toBeNull();

    // Missing turnId on session/cancel must fail with INVALID_PARAMS because no state is cached.
    expect(
      await adapter.handleMessage({
        jsonrpc: "2.0",
        id: 11,
        method: "session/cancel",
        params: { sessionId: "sess-1" },
      }),
    ).toMatchObject({
      jsonrpc: "2.0",
      id: 11,
      error: { code: JSON_RPC_ERROR_CODES.INVALID_PARAMS },
    });

    expect(
      await adapter.handleMessage({
        jsonrpc: "2.0",
        id: 12,
        method: "session/permission_response",
        params: {
          sessionId: "sess-1",
          approvalId: "apr-9",
          outcome: { outcome: "selected", optionId: "mystery_option" },
        },
      }),
    ).toMatchObject({
      jsonrpc: "2.0",
      id: 12,
      error: { code: JSON_RPC_ERROR_CODES.INVALID_PARAMS },
    });

    vi.mocked(port.turns.start).mockRejectedValueOnce(new Error("boom"));
    expect(
      await adapter.handleMessage({
        jsonrpc: "2.0",
        id: 13,
        method: "session/prompt",
        params: { sessionId: "sess-1", prompt: "hi" },
      }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 13,
      error: { code: JSON_RPC_ERROR_CODES.INTERNAL_ERROR, message: "boom" },
    });
  });

  it("rejects invalid or overly deep UiNode slots via harness-core validateUiSlot", () => {
    const { port } = createMockPort();
    const adapter = createAcpAdapter(port, () => {}, {
      slotLimits: { maxDepth: 3, maxNodes: 6 },
    });

    expect(() =>
      adapter.projectEvent({
        type: "slot_updated",
        sessionId: "sess-1",
        slot: "turn_progress",
        ownerId: "bad-plugin",
        revision: 1,
        node: makeNestedStack(4),
      }),
    ).toThrowError(UiSlotValidationError);

    expect(() =>
      adapter.projectEvent({
        type: "slot_updated",
        sessionId: "sess-1",
        slot: "approval_card",
        ownerId: "bad-plugin",
        revision: 1,
        node: {
          type: "action",
          label: "Approve",
          target: { type: "approval_decide", approval_id: "   ", decision: "allow_once" },
        },
      }),
    ).toThrowError(UiSlotValidationError);
  });
});

describe("@inhuman.tools/harness-protocols UHP adapter", () => {
  it("dispatches full UHP lifecycle and projects every HarnessProtocolEvent variant", async () => {
    const { port, calls } = createMockPort();
    const adapter = createUhpAdapter(port);

    expect(
      await adapter.dispatch({
        type: "createRun",
        scope: { kind: "global" },
        prompt: "Start work",
        bot: "reviewer",
      }),
    ).toEqual({
      type: "createRun",
      sessionId: "sess-1",
      turnId: "turn-1",
    });

    expect(
      await adapter.dispatch({
        type: "createRun",
        scope: { kind: "project", projectId: "p-1" },
      }),
    ).toEqual({
      type: "createRun",
      sessionId: "sess-2",
      turnId: null,
    });

    expect(
      await adapter.dispatch({
        type: "steerRun",
        sessionId: "sess-1",
        turnId: "turn-1",
        prompt: "Focus on unit tests",
      }),
    ).toEqual({ type: "steerRun", ok: true });

    expect(
      await adapter.dispatch({
        type: "continueRun",
        sessionId: "sess-1",
        turnId: "turn-1",
      }),
    ).toEqual({ type: "continueRun", ok: true });

    expect(
      await adapter.dispatch({
        type: "decideApproval",
        sessionId: "sess-1",
        approvalId: "apr-1",
        decision: "allow",
        widenPath: "/repo/src",
      }),
    ).toEqual({ type: "decideApproval", settled: true });

    expect(
      await adapter.dispatch({
        type: "invokePluginAction",
        sessionId: "sess-1",
        plugin: "tasks",
        action: "list",
        input: { status: "open" },
      }),
    ).toEqual({
      type: "invokePluginAction",
      result: { ok: true, value: { echo: { status: "open" } } },
    });

    expect(
      await adapter.dispatch({
        type: "cancelRun",
        sessionId: "sess-1",
        turnId: "turn-1",
      }),
    ).toEqual({ type: "cancelRun", ok: true });

    const events: HarnessProtocolEvent[] = [
      { type: "turn_started", sessionId: "sess-1", turnId: "turn-1" },
      { type: "assistant_chunk", sessionId: "sess-1", turnId: "turn-1", text: "Hello " },
      {
        type: "tool_call",
        sessionId: "sess-1",
        turnId: "turn-1",
        toolCallId: "tc-1",
        title: "shell",
        status: "pending",
      },
      {
        type: "tool_call_update",
        sessionId: "sess-1",
        turnId: "turn-1",
        toolCallId: "tc-1",
        status: "completed",
        rawOutput: "ok",
      },
      {
        type: "approval_requested",
        sessionId: "sess-1",
        turnId: "turn-1",
        approvalId: "apr-1",
        title: "Approve write",
        toolCallId: "tc-1",
      },
      {
        type: "slot_updated",
        sessionId: "sess-1",
        slot: "session_header",
        ownerId: "goal",
        revision: 4,
        node: { type: "badge", label: "Refactor", tone: "info" },
      },
      {
        type: "turn_finished",
        sessionId: "sess-1",
        turnId: "turn-1",
        outcome: { kind: "completed" },
      },
      {
        type: "turn_finished",
        sessionId: "sess-1",
        turnId: "turn-2",
        outcome: { kind: "failed", message: "provider timeout" },
      },
      {
        type: "turn_finished",
        sessionId: "sess-1",
        turnId: "turn-3",
        outcome: { kind: "interrupted", message: "daemon restart" },
      },
      {
        type: "turn_finished",
        sessionId: "sess-1",
        turnId: "turn-4",
        outcome: { kind: "cancelled", reason: "user" },
      },
    ];

    const projected = events.map((event) => uhpStreamEventSchema.parse(adapter.projectEvent(event)));
    expect(projected).toEqual([
      { type: "run.started", sessionId: "sess-1", turnId: "turn-1" },
      { type: "run.delta", sessionId: "sess-1", turnId: "turn-1", text: "Hello " },
      {
        type: "run.tool",
        sessionId: "sess-1",
        turnId: "turn-1",
        toolCallId: "tc-1",
        phase: "start",
        title: "shell",
        status: "pending",
      },
      {
        type: "run.tool",
        sessionId: "sess-1",
        turnId: "turn-1",
        toolCallId: "tc-1",
        phase: "update",
        status: "completed",
        rawOutput: "ok",
      },
      {
        type: "run.approval_required",
        sessionId: "sess-1",
        turnId: "turn-1",
        approvalId: "apr-1",
        title: "Approve write",
        toolCallId: "tc-1",
        options: [
          { optionId: "allow_once", label: "Allow once", decision: "allow_once" },
          { optionId: "allow_session", label: "Allow for session", decision: "allow_session" },
          { optionId: "allow_always", label: "Allow always", decision: "allow_always" },
          { optionId: "deny", label: "Deny", decision: "deny" },
        ],
      },
      {
        type: "run.slot",
        sessionId: "sess-1",
        slot: "session_header",
        ownerId: "goal",
        revision: 4,
        node: { type: "badge", label: "Refactor", tone: "info" },
      },
      { type: "run.completed", sessionId: "sess-1", turnId: "turn-1" },
      {
        type: "run.failed",
        sessionId: "sess-1",
        turnId: "turn-2",
        message: "provider timeout",
      },
      {
        type: "run.failed",
        sessionId: "sess-1",
        turnId: "turn-3",
        message: "daemon restart",
      },
      {
        type: "run.cancelled",
        sessionId: "sess-1",
        turnId: "turn-4",
        reason: "user",
      },
    ]);

    expect(calls.map((c) => c.method)).toEqual([
      "sessions.create",
      "turns.start",
      "sessions.create",
      "turns.steer",
      "turns.continue",
      "approvals.decide",
      "plugins.invoke",
      "turns.cancel",
    ]);
  });

  it("rejects deep or malformed UiNode payloads on run.slot projection", () => {
    const { port } = createMockPort();
    const adapter = createUhpAdapter(port, { slotLimits: { maxDepth: 2, maxNodes: 3 } });

    expect(() =>
      adapter.projectEvent({
        type: "slot_updated",
        sessionId: "sess-1",
        slot: "sidebar_panel",
        ownerId: "demo",
        revision: 1,
        node: {
          type: "stack",
          direction: "vertical",
          children: [
            { type: "text", content: "1" },
            { type: "text", content: "2" },
            { type: "text", content: "3" },
          ],
        },
      }),
    ).toThrowError(UiSlotValidationError);

    expect(() =>
      adapter.projectEvent({
        type: "slot_updated",
        sessionId: "sess-1",
        slot: "sidebar_panel",
        ownerId: "demo",
        revision: 2,
        node: {
          type: "action",
          label: "Run",
          target: { type: "plugin_invoke", plugin: "demo", action: "run", args_json: "{invalid" },
        },
      }),
    ).toThrowError(UiSlotValidationError);
  });
});

describe("@inhuman.tools/harness-protocols statelessness", () => {
  it("shares zero mutable session state across concurrent sessions and adapter restarts", async () => {
    const { port, calls } = createMockPort();
    const acpOut: unknown[] = [];
    const acp = createAcpAdapter(port, (msg) => {
      acpOut.push(msg);
    });
    const uhp = createUhpAdapter(port);

    await Promise.all([
      acp.handleMessage({
        jsonrpc: "2.0",
        id: "a1",
        method: "session/prompt",
        params: { sessionId: "sess-A", prompt: "alpha" },
      }),
      acp.handleMessage({
        jsonrpc: "2.0",
        id: "b1",
        method: "session/prompt",
        params: { sessionId: "sess-B", prompt: "beta" },
      }),
      uhp.dispatch({
        type: "steerRun",
        sessionId: "sess-A",
        turnId: "turn-A",
        prompt: "alpha-steer",
      }),
      uhp.dispatch({
        type: "steerRun",
        sessionId: "sess-B",
        turnId: "turn-B",
        prompt: "beta-steer",
      }),
    ]);

    expect(calls).toEqual([
      { method: "turns.start", input: { sessionId: "sess-A", prompt: "alpha" } },
      { method: "turns.start", input: { sessionId: "sess-B", prompt: "beta" } },
      {
        method: "turns.steer",
        input: { sessionId: "sess-A", turnId: "turn-A", prompt: "alpha-steer" },
      },
      {
        method: "turns.steer",
        input: { sessionId: "sess-B", turnId: "turn-B", prompt: "beta-steer" },
      },
    ]);

    // Restarting both adapters mid-stream yields identical projections.
    const replay: HarnessProtocolEvent[] = [
      {
        type: "slot_updated",
        sessionId: "sess-B",
        slot: "turn_progress",
        ownerId: "tasks",
        revision: 1,
        node: { type: "status_item", label: "beta task", status: "active" },
      },
      {
        type: "assistant_chunk",
        sessionId: "sess-A",
        turnId: "turn-A",
        text: "alpha delta",
      },
      {
        type: "assistant_chunk",
        sessionId: "sess-B",
        turnId: "turn-B",
        text: "beta delta",
      },
    ];

    const freshAcp = createAcpAdapter(port, () => {});
    const freshUhp = createUhpAdapter(port);

    expect(replay.flatMap((e) => freshAcp.projectEvent(e))).toEqual(replay.flatMap((e) => acp.projectEvent(e)));
    expect(replay.map((e) => freshUhp.projectEvent(e))).toEqual(replay.map((e) => uhp.projectEvent(e)));
    expect(acpOut).toEqual([]);
  });
});
