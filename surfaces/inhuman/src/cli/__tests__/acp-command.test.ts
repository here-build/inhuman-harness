import { PassThrough, Readable, Writable } from "node:stream";

import type { PendingApprovalRow, ShapeDeltaFrame, UiSlotRow } from "@inhuman.tools/harness-contract/schema";
import type { HarnessProtocolEvent, HarnessRuntimePort } from "@inhuman.tools/harness/protocols";
import type { KernelHandle } from "@inhuman.tools/harness-tui/sdk";
import { describe, expect, it, vi } from "vitest";

import { run } from "../../bin.js";
import { createClientProtocolPort, runAcpStdio } from "../acp-command.js";
import { ShellContext, type Streams } from "../context.js";
import { isEvalArgv, makeCli } from "../register.js";

function createTestStreams() {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: Array<Record<string, unknown>> = [];
  let buffer = "";
  const waiters: Array<() => void> = [];

  output.on("data", (chunk) => {
    buffer += String(chunk);
    while (true) {
      const idx = buffer.indexOf("\n");
      if (idx === -1) break;
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line === "") continue;
      lines.push(JSON.parse(line) as Record<string, unknown>);
      while (waiters.length > 0) waiters.shift()?.();
    }
  });

  async function waitForCount(count: number, timeoutMs = 3_000): Promise<Array<Record<string, unknown>>> {
    const deadline = Date.now() + timeoutMs;
    while (lines.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for ${count} JSON-RPC lines; got ${lines.length}: ${JSON.stringify(lines)}`);
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for output line")), remaining);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return lines;
  }

  function send(msg: unknown): void {
    input.write(`${JSON.stringify(msg)}\n`);
  }

  return { input, output, lines, waitForCount, send };
}

function captureCliStreams() {
  let stdout = "";
  let stderr = "";
  const streams: Streams = {
    stdin: Object.assign(new Readable({ read() {} }), { isTTY: false }) as NodeJS.ReadStream,
    stdout: new Writable({
      write(chunk, _enc, cb) {
        stdout += String(chunk);
        cb();
      },
    }) as NodeJS.WriteStream,
    stderr: new Writable({
      write(chunk, _enc, cb) {
        stderr += String(chunk);
        cb();
      },
    }) as NodeJS.WriteStream,
  };
  return {
    streams,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

describe("inhuman acp command", () => {
  it("registers AcpCommand on the CLI parser, skips eval routing, and lists acp in completions", async () => {
    const cli = makeCli();
    const ctx = new ShellContext(captureCliStreams().streams);
    const cmd = cli.process(["acp"], ctx);
    expect(cmd.constructor.name).toBe("AcpCommand");
    expect(isEvalArgv(["acp"])).toBe(false);
    expect(isEvalArgv(["acp", "--kernel", "foo.scm"])).toBe(false);

    for (const shell of ["zsh", "bash", "fish"] as const) {
      const cap = captureCliStreams();
      const result = await run(["completion", shell], cap.streams);
      expect(result.code).toBe(0);
      expect(cap.stdout).toMatch(/\bacp\b/);
    }
  });

  it("handles full ACP JSON-RPC stdio lifecycle, outgoing session/update notifications, and malformed JSON", async () => {
    const emitters = new Map<string, (event: HarnessProtocolEvent) => void>();
    const unsubscribed: string[] = [];

    const port: HarnessRuntimePort = {
      sessions: {
        create: vi.fn(async () => ({ sessionId: "sess-acp-1" })),
      },
      turns: {
        start: vi.fn(async () => {
          const emit = emitters.get("sess-acp-1");
          emit?.({
            type: "slot_updated",
            sessionId: "sess-acp-1",
            slot: "turn_progress",
            ownerId: "goal",
            revision: 1,
            node: {
              type: "status_item",
              label: "Ship ACP",
              status: "active",
              detail: "Step 1",
            },
          });
          emit?.({
            type: "assistant_chunk",
            sessionId: "sess-acp-1",
            turnId: "turn-acp-1",
            text: "Working on it.",
          });
          return { turnId: "turn-acp-1" };
        }),
        steer: vi.fn(async () => ({ ok: true as const })),
        continue: vi.fn(async () => ({ ok: true as const })),
        cancel: vi.fn(async () => ({ ok: true as const })),
        rewind: vi.fn(async (input) => ({ turnId: input.turnId })),
      },
      approvals: {
        decide: vi.fn(async () => ({ settled: true })),
      },
      policy: {
        setMode: vi.fn(async (input) => ({ mode: input.mode })),
      },
      plugins: {
        invoke: vi.fn(async () => ({ ok: true as const, value: {} })),
      },
      subscribe(sessionId, onEvent) {
        emitters.set(sessionId, onEvent);
        return () => {
          emitters.delete(sessionId);
          unsubscribed.push(sessionId);
        };
      },
    };

    const { input, output, lines, waitForCount, send } = createTestStreams();
    const onError = vi.fn();
    const loopPromise = runAcpStdio({ port, input, output, onError });

    // Malformed JSON yields -32700 Parse Error and keeps the loop alive.
    input.write("{not valid json\n");
    await waitForCount(1);
    expect(lines[0]).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32_700, message: "Parse error" },
    });

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitForCount(2);
    expect(lines[1]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: 1 },
    });

    send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { title: "Editor session" } });
    await waitForCount(3);
    expect(lines[2]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { sessionId: "sess-acp-1" },
    });

    send({ jsonrpc: "2.0", id: 3, method: "session/set_mode", params: { sessionId: "sess-acp-1", modeId: "auto" } });
    await waitForCount(5);
    expect(lines[3]).toEqual({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-acp-1",
        update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
      },
    });
    expect(lines[4]).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { modeId: "auto" },
    });

    send({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId: "sess-acp-1", prompt: "Hello from IDE" },
    });
    await waitForCount(8);
    expect(lines[5]).toEqual({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-acp-1",
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "Ship ACP: Step 1", status: "in_progress", priority: "medium" }],
        },
      },
    });
    expect(lines[6]).toEqual({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-acp-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Working on it." },
        },
      },
    });
    expect(lines[7]).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { turnId: "turn-acp-1" },
    });

    send({
      jsonrpc: "2.0",
      id: 5,
      method: "session/cancel",
      params: { sessionId: "sess-acp-1", turnId: "turn-acp-1" },
    });
    await waitForCount(9);
    expect(lines[8]).toEqual({
      jsonrpc: "2.0",
      id: 5,
      result: {},
    });

    input.end();
    expect(await loopPromise).toBe(0);
    expect(unsubscribed).toEqual(["sess-acp-1"]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("createClientProtocolPort projects ui_slots and pending_approvals lane deltas and unsubscribes cleanly", async () => {
    const laneSinks = new Map<string, (delta: ShapeDeltaFrame) => void>();
    const stops: string[] = [];

    const mockHandle: Pick<KernelHandle, "runtime" | "subscribeLane"> = {
      runtime: {
        sessions: { create: vi.fn(async () => ({ sessionId: "s-lane-1" })) },
        turns: {
          start: vi.fn(async () => ({ turnId: "t-1" })),
          steer: vi.fn(async () => ({ ok: true as const })),
          continue: vi.fn(async () => ({ ok: true as const })),
          cancel: vi.fn(async () => ({ ok: true as const })),
          rewind: vi.fn(async (input) => ({ turnId: input.turnId })),
        },
        approvals: { decide: vi.fn(async () => ({ settled: true })) },
        policy: { setMode: vi.fn(async (input) => ({ mode: input.mode })) },
        plugins: { invoke: vi.fn(async () => ({ ok: true as const, value: null })) },
      } as unknown as KernelHandle["runtime"],
      subscribeLane(request, onDelta) {
        if (onDelta) laneSinks.set(request.lane, onDelta);
        return () => {
          laneSinks.delete(request.lane);
          stops.push(request.lane);
        };
      },
    };

    const port = createClientProtocolPort(mockHandle);
    const { input, output, lines, waitForCount, send } = createTestStreams();
    const loopPromise = runAcpStdio({ port, input, output });

    send({ jsonrpc: "2.0", id: 1, method: "session/new", params: {} });
    await waitForCount(1);
    expect(lines[0]).toEqual({ jsonrpc: "2.0", id: 1, result: { sessionId: "s-lane-1" } });

    const slotRow: UiSlotRow = {
      id: "s-lane-1:turn_progress:tasks",
      kernelId: "k1",
      sessionId: "s-lane-1",
      slotId: "turn_progress",
      ownerId: "tasks",
      revision: 1,
      nodeJson: JSON.stringify({ type: "progress", label: "Tests", current: 1, total: 3 }),
      updatedAtMs: 1,
    };
    laneSinks.get("ui_slots")?.({
      kind: "shape/delta",
      subscriptionId: "sub-1",
      offset: 1,
      upserts: [slotRow],
      deletes: [],
    });

    const approvalRow: PendingApprovalRow = {
      approvalId: "apr-lane-1",
      kernelId: "k1",
      sessionId: "s-lane-1",
      turnId: "t-1",
      kind: "ask",
      tool: "shell",
      object: "npm publish",
      summary: "Publish package",
      detail: "",
      verdictJson: "{}",
      flagsJson: "[]",
      grantOptionsJson: "[]",
      ackOptionsJson: "[]",
      widenPath: null,
      escalatedFromSessionId: null,
      createdAtMs: 1,
    };
    laneSinks.get("pending_approvals")?.({
      kind: "shape/delta",
      subscriptionId: "sub-2",
      offset: 1,
      upserts: [approvalRow],
      deletes: [],
    });

    await waitForCount(3);
    expect(lines[1]).toEqual({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-lane-1",
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "Tests (1/3)", status: "in_progress", priority: "medium" }],
        },
      },
    });
    expect(lines[2]).toMatchObject({
      jsonrpc: "2.0",
      id: "perm:apr-lane-1",
      method: "session/request_permission",
      params: {
        sessionId: "s-lane-1",
        approvalId: "apr-lane-1",
        title: "Publish package",
      },
    });

    input.end();
    expect(await loopPromise).toBe(0);
    expect(stops).toEqual(["ui_slots", "pending_approvals"]);
  });
});
