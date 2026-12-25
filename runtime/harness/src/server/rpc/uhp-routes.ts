import { randomUUID } from "node:crypto";

import type { PendingApprovalRow, UiSlotRow } from "@inhuman.tools/harness-contract/schema";
import type { UiNode } from "@inhuman.tools/harness-core";
import {
  CompletionJob,
  ProgrammaticJob,
  ToolCallJob,
  type SessionDocument,
  type SessionTurn,
} from "@inhuman.tools/harness-model/session";
import {
  UiSlotValidationError,
  createUhpAdapter,
  type HarnessProtocolEvent,
  type HarnessRuntimePort,
  type HarnessToolCallStatus,
  type UhpRequest,
  type UhpStreamEvent,
} from "@inhuman.tools/harness-protocols";
import type { RpcRequestContext } from "@inhuman.tools/rpc-core/server";
import { ORPCError } from "@orpc/server";
import { autorun } from "mobx";
import { ZodError } from "zod";

import type { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { createRuntimeRpcPort } from "./runtime-port.js";

const UHP_PREFIX = "/uhp/v1";
const RUNS_PATH_RE = /^\/uhp\/v1\/runs$/;
const RUN_ACTION_PATH_RE = /^\/uhp\/v1\/runs\/([^/]+)\/(continue|steer|cancel|events)$/;
const RUN_APPROVAL_PATH_RE = /^\/uhp\/v1\/runs\/([^/]+)\/approvals\/([^/]+)$/;
const RUN_PLUGIN_PATH_RE = /^\/uhp\/v1\/runs\/([^/]+)\/plugins\/([^/]+)\/([^/]+)$/;

const TEXT_ENCODER = new TextEncoder();

const ORPC_STATUS_BY_CODE = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
} as const;

type ToolEventState = {
  readonly status: HarnessToolCallStatus;
  readonly hasOutput: boolean;
  readonly outputJson: string;
};

function isUiNodeLike(value: unknown): value is UiNode {
  return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

function parseSlotNode(nodeJson: string): UiNode | null {
  try {
    const parsed: unknown = JSON.parse(nodeJson);
    return isUiNodeLike(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function toolStatusOf(job: ToolCallJob | ProgrammaticJob): HarnessToolCallStatus {
  if (job.cancelled) return "failed";
  if (job.completed || job.endedAtMs != null) {
    return job.outcomeSnap?.ok === false ? "failed" : "completed";
  }
  return "in_progress";
}

function turnOutcomeOf(turn: SessionTurn): Extract<HarnessProtocolEvent, { type: "turn_finished" }>["outcome"] {
  if (turn.cancelled || turn.cancelRequested) {
    return { kind: "cancelled", reason: "user" };
  }
  if (turn.broke !== "") {
    return { kind: "failed", message: turn.broke };
  }
  return { kind: "completed" };
}

function isTurnSettled(turn: SessionTurn): boolean {
  return turn.reducerExited || turn.completed || turn.cancelled;
}

function emitToolState(
  sessionId: string,
  turnId: string,
  job: ToolCallJob | ProgrammaticJob,
  seenToolCalls: Map<string, ToolEventState>,
  onEvent: (event: HarnessProtocolEvent) => void,
): void {
  const toolCallId = job.toolCallId !== "" ? job.toolCallId : job.uuid;
  const title = job instanceof ToolCallJob ? job.name : job.toolName;
  const status = toolStatusOf(job);
  const output = job.outcomeSnap;
  const hasOutput = output !== undefined;
  let outputJson = "";
  if (hasOutput) {
    try {
      outputJson = JSON.stringify(output);
    } catch {
      outputJson = String(output);
    }
  }
  const previous = seenToolCalls.get(job.uuid);
  if (previous === undefined) {
    seenToolCalls.set(job.uuid, { status, hasOutput, outputJson });
    onEvent({
      type: "tool_call",
      sessionId,
      turnId,
      toolCallId,
      title,
      status,
      ...(job.args === null ? {} : { rawInput: job.args }),
    });
    if (hasOutput || status === "completed" || status === "failed") {
      onEvent({
        type: "tool_call_update",
        sessionId,
        turnId,
        toolCallId,
        title,
        status,
        ...(hasOutput ? { rawOutput: output } : {}),
      });
    }
    return;
  }
  if (previous.status !== status || previous.hasOutput !== hasOutput || previous.outputJson !== outputJson) {
    seenToolCalls.set(job.uuid, { status, hasOutput, outputJson });
    onEvent({
      type: "tool_call_update",
      sessionId,
      turnId,
      toolCallId,
      title,
      status,
      ...(hasOutput ? { rawOutput: output } : {}),
    });
  }
}

/**
 * Observe a live `SessionDocument` via MobX and emit delta `HarnessProtocolEvent`s.
 * All tracking maps are ephemeral per-subscription framing cursors, never session truth.
 */
function observeSessionDocumentEvents(
  doc: SessionDocument,
  sessionId: string,
  onEvent: (event: HarnessProtocolEvent) => void,
): () => void {
  let initialized = false;
  const skippedInitialTurns = new Set<string>();
  const seenTurnStarts = new Set<string>();
  const seenTurnFinishes = new Set<string>();
  const lastCompletionText = new Map<string, string>();
  const seenToolCalls = new Map<string, ToolEventState>();

  return autorun(() => {
    const chain = doc.root.liveChain;
    const isInitialPass = !initialized;
    initialized = true;

    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const turn = chain[index]!;
      const turnId = turn.uuid;
      if (isInitialPass && isTurnSettled(turn)) {
        skippedInitialTurns.add(turnId);
        continue;
      }
      if (skippedInitialTurns.has(turnId)) continue;

      if (!seenTurnStarts.has(turnId)) {
        seenTurnStarts.add(turnId);
        onEvent({ type: "turn_started", sessionId, turnId });
      }

      const seenJobs = new Set<string>();
      const chunks = [...turn.doneWork, ...turn.queue];
      for (const chunk of chunks) {
        if (chunk instanceof CompletionJob) {
          if (seenJobs.has(chunk.uuid)) continue;
          seenJobs.add(chunk.uuid);
          const nextText = chunk.expectation.responseText;
          const prevText = lastCompletionText.get(chunk.uuid) ?? "";
          if (nextText !== prevText && nextText !== "") {
            const delta = prevText !== "" && nextText.startsWith(prevText) ? nextText.slice(prevText.length) : nextText;
            lastCompletionText.set(chunk.uuid, nextText);
            if (delta !== "") {
              onEvent({ type: "assistant_chunk", sessionId, turnId, text: delta });
            }
          }
          continue;
        }
        if (chunk instanceof ToolCallJob) {
          if (seenJobs.has(chunk.uuid)) continue;
          seenJobs.add(chunk.uuid);
          emitToolState(sessionId, turnId, chunk, seenToolCalls, onEvent);
          continue;
        }
        if (chunk instanceof ProgrammaticJob) {
          if (!seenJobs.has(chunk.uuid)) {
            seenJobs.add(chunk.uuid);
            emitToolState(sessionId, turnId, chunk, seenToolCalls, onEvent);
          }
          for (const child of chunk.children) {
            if (child instanceof ToolCallJob && !seenJobs.has(child.uuid)) {
              seenJobs.add(child.uuid);
              emitToolState(sessionId, turnId, child, seenToolCalls, onEvent);
            }
          }
        }
      }

      if (isTurnSettled(turn) && !seenTurnFinishes.has(turnId)) {
        seenTurnFinishes.add(turnId);
        onEvent({
          type: "turn_finished",
          sessionId,
          turnId,
          outcome: turnOutcomeOf(turn),
        });
      }
    }
  });
}

function projectSlotRow(row: UiSlotRow): HarnessProtocolEvent | null {
  const node = parseSlotNode(row.nodeJson);
  if (node === null) return null;
  return {
    type: "slot_updated",
    sessionId: row.sessionId,
    slot: row.slotId,
    ownerId: row.ownerId,
    revision: row.revision,
    node,
  };
}

function projectApprovalRow(row: PendingApprovalRow): HarnessProtocolEvent {
  return {
    type: "approval_requested",
    sessionId: row.sessionId,
    turnId: row.turnId,
    approvalId: row.approvalId,
    title: row.summary || row.object || row.tool || "Approval required",
  };
}

/**
 * Build a stateless `HarnessRuntimePort` backed directly by `KernelDaemon`'s
 * runtime RPC procedures and live `laneHub` / `SessionDocument` subscriptions.
 */
export function createKernelProtocolPort(kernel: KernelDaemon, context: RpcRequestContext): HarnessRuntimePort {
  const runtimePort = createRuntimeRpcPort(kernel);
  return {
    sessions: {
      create: ({ cwd: _cwd, ...rest }) => runtimePort.sessions.create(rest, context),
    },
    turns: {
      start: (input) => runtimePort.turns.start(input, context),
      steer: (input) => runtimePort.turns.steer(input, context),
      continue: (input) => runtimePort.turns.continue(input, context),
      cancel: (input) => runtimePort.turns.cancel(input, context),
      rewind: (input) => runtimePort.turns.rewind(input, context),
    },
    approvals: {
      decide: ({ grant, ...rest }) =>
        runtimePort.approvals.decide(
          {
            ...rest,
            ...(grant?.subject !== undefined
              ? { grant: grant as Parameters<typeof runtimePort.approvals.decide>[0]["grant"] }
              : {}),
          },
          context,
        ),
    },
    policy: {
      setMode: (input) => runtimePort.policy.setMode(input, context),
    },
    plugins: {
      invoke: (input) => runtimePort.plugins.invoke(input, context),
    },
    subscribe(sessionId, onEvent) {
      let disposed = false;
      const clientId = `uhp:${randomUUID()}`;
      const disposers: Array<() => void> = [];

      const stopSlots = kernel.laneHub.subscribe(
        {
          kind: "shape/subscribe",
          subscriptionId: `uhp-slots:${randomUUID()}`,
          lane: "ui_slots",
          params: { kernelId: kernel.kernelId, sessionId },
        },
        (delta) => {
          if (disposed) return;
          for (const raw of delta.upserts) {
            const event = projectSlotRow(raw as UiSlotRow);
            if (event !== null) onEvent(event);
          }
        },
        clientId,
      );
      disposers.push(stopSlots);

      const stopApprovals = kernel.laneHub.subscribe(
        {
          kind: "shape/subscribe",
          subscriptionId: `uhp-approvals:${randomUUID()}`,
          lane: "pending_approvals",
          params: { kernelId: kernel.kernelId, sessionId },
        },
        (delta) => {
          if (disposed) return;
          for (const raw of delta.upserts) {
            onEvent(projectApprovalRow(raw as PendingApprovalRow));
          }
        },
        clientId,
      );
      disposers.push(stopApprovals);

      const doc = kernel.sessionDoc(sessionId);
      if (doc !== undefined) {
        disposers.push(observeSessionDocumentEvents(doc, sessionId, onEvent));
      }

      return () => {
        if (disposed) return;
        disposed = true;
        for (const stop of disposers.splice(0)) {
          stop();
        }
      };
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function errorResponse(error: unknown): Response {
  if (error instanceof ZodError) {
    return jsonResponse(400, { error: "BAD_REQUEST", message: "Invalid UHP request", issues: error.issues });
  }
  if (error instanceof SyntaxError) {
    return jsonResponse(400, { error: "BAD_REQUEST", message: `Invalid JSON body: ${error.message}` });
  }
  if (error instanceof UiSlotValidationError) {
    return jsonResponse(400, { error: "BAD_REQUEST", message: error.message });
  }
  if (error instanceof ORPCError) {
    const status =
      ORPC_STATUS_BY_CODE[error.code as keyof typeof ORPC_STATUS_BY_CODE] ??
      (typeof error.status === "number" && error.status >= 400 && error.status < 600 ? error.status : 500);
    return jsonResponse(status, { error: error.code, message: error.message });
  }
  const message = error instanceof Error ? error.message : String(error);
  return jsonResponse(500, { error: "INTERNAL_ERROR", message });
}

function decodePathParam(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded === "" ? null : decoded;
  } catch {
    return null;
  }
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | Response> {
  const text = await request.text();
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return errorResponse(error);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return jsonResponse(400, { error: "BAD_REQUEST", message: "Request body must be a JSON object" });
  }
  return parsed as Record<string, unknown>;
}

function withExpectedType(
  body: Record<string, unknown>,
  expectedType: UhpRequest["type"],
  overrides: Record<string, unknown>,
): Record<string, unknown> | Response {
  if (body.type !== undefined && body.type !== expectedType) {
    return jsonResponse(400, {
      error: "BAD_REQUEST",
      message: `Expected request type "${expectedType}" for this endpoint`,
    });
  }
  return { ...body, ...overrides, type: expectedType };
}

function formatSseEvent(event: UhpStreamEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function streamRunEvents(kernel: KernelDaemon, context: RpcRequestContext, request: Request, runId: string): Response {
  const port = createKernelProtocolPort(kernel, context);
  const adapter = createUhpAdapter(port);

  let closed = false;
  let unsubscribe: (() => void) | null = null;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    request.signal.removeEventListener("abort", onAbort);
    const stop = unsubscribe;
    unsubscribe = null;
    stop?.();
  };

  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const onAbort = (): void => {
    cleanup();
    try {
      controllerRef?.close();
    } catch {
      /* stream already closed */
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) {
        onAbort();
        return;
      }

      const writeEvent = (event: HarnessProtocolEvent): void => {
        if (closed) return;
        let projected: UhpStreamEvent | null;
        try {
          projected = adapter.projectEvent(event);
        } catch (error) {
          if (error instanceof UiSlotValidationError) return;
          throw error;
        }
        if (projected === null) return;
        try {
          controller.enqueue(TEXT_ENCODER.encode(formatSseEvent(projected)));
        } catch {
          cleanup();
        }
      };

      if (port.subscribe !== undefined) {
        unsubscribe = port.subscribe(runId, writeEvent);
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}

/**
 * Stateless HTTP & SSE handler for `/uhp/v1/...` run control and event streaming.
 *
 * Callers must enforce bearer/principal authentication before invoking this handler
 * (matching `/rpc/*` in `HTTPServer` and `createPortableHarnessServer`).
 */
export async function handleUhpRequest(
  kernel: KernelDaemon,
  request: Request,
  context: RpcRequestContext,
): Promise<Response> {
  const pathname = new URL(request.url, "http://harness.local").pathname;
  if (!pathname.startsWith(UHP_PREFIX)) {
    return jsonResponse(404, { error: "NOT_FOUND", message: "not found" });
  }
  const method = request.method.toUpperCase();

  try {
    if (RUNS_PATH_RE.test(pathname)) {
      if (method !== "POST") return jsonResponse(405, { error: "METHOD_NOT_ALLOWED", message: "method not allowed" });
      const body = await readJsonObject(request);
      if (body instanceof Response) return body;
      const payload = withExpectedType(body, "createRun", {});
      if (payload instanceof Response) return payload;
      const adapter = createUhpAdapter(createKernelProtocolPort(kernel, context));
      const response = await adapter.dispatch(payload as UhpRequest);
      return jsonResponse(201, response);
    }

    const actionMatch = RUN_ACTION_PATH_RE.exec(pathname);
    if (actionMatch !== null) {
      const runId = decodePathParam(actionMatch[1]!);
      if (runId === null) return jsonResponse(400, { error: "BAD_REQUEST", message: "invalid runId" });
      const action = actionMatch[2] as "continue" | "steer" | "cancel" | "events";

      if (action === "events") {
        if (method !== "GET") {
          return jsonResponse(405, { error: "METHOD_NOT_ALLOWED", message: "method not allowed" });
        }
        const session = await kernel.resolveSession(runId);
        if (session === undefined) {
          return jsonResponse(404, { error: "NOT_FOUND", message: `unknown session ${runId}` });
        }
        return streamRunEvents(kernel, context, request, runId);
      }

      if (method !== "POST") return jsonResponse(405, { error: "METHOD_NOT_ALLOWED", message: "method not allowed" });
      const body = await readJsonObject(request);
      if (body instanceof Response) return body;
      const requestType = action === "continue" ? "continueRun" : action === "steer" ? "steerRun" : "cancelRun";
      const payload = withExpectedType(body, requestType, { sessionId: runId });
      if (payload instanceof Response) return payload;
      const adapter = createUhpAdapter(createKernelProtocolPort(kernel, context));
      const response = await adapter.dispatch(payload as UhpRequest);
      return jsonResponse(200, response);
    }

    const approvalMatch = RUN_APPROVAL_PATH_RE.exec(pathname);
    if (approvalMatch !== null) {
      if (method !== "POST") return jsonResponse(405, { error: "METHOD_NOT_ALLOWED", message: "method not allowed" });
      const runId = decodePathParam(approvalMatch[1]!);
      const approvalId = decodePathParam(approvalMatch[2]!);
      if (runId === null || approvalId === null) {
        return jsonResponse(400, { error: "BAD_REQUEST", message: "invalid runId or approvalId" });
      }
      const body = await readJsonObject(request);
      if (body instanceof Response) return body;
      const payload = withExpectedType(body, "decideApproval", { sessionId: runId, approvalId });
      if (payload instanceof Response) return payload;
      const adapter = createUhpAdapter(createKernelProtocolPort(kernel, context));
      const response = await adapter.dispatch(payload as UhpRequest);
      return jsonResponse(200, response);
    }

    const pluginMatch = RUN_PLUGIN_PATH_RE.exec(pathname);
    if (pluginMatch !== null) {
      if (method !== "POST") return jsonResponse(405, { error: "METHOD_NOT_ALLOWED", message: "method not allowed" });
      const runId = decodePathParam(pluginMatch[1]!);
      const plugin = decodePathParam(pluginMatch[2]!);
      const action = decodePathParam(pluginMatch[3]!);
      if (runId === null || plugin === null || action === null) {
        return jsonResponse(400, { error: "BAD_REQUEST", message: "invalid plugin action path" });
      }
      const body = await readJsonObject(request);
      if (body instanceof Response) return body;
      const payload = withExpectedType(body, "invokePluginAction", { sessionId: runId, plugin, action });
      if (payload instanceof Response) return payload;
      const adapter = createUhpAdapter(createKernelProtocolPort(kernel, context));
      const response = await adapter.dispatch(payload as UhpRequest);
      return jsonResponse(200, response);
    }

    return jsonResponse(404, { error: "NOT_FOUND", message: "not found" });
  } catch (error) {
    return errorResponse(error);
  }
}
