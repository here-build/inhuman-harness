import { randomUUID } from "node:crypto";

import type { PendingApprovalRow, UiSlotRow } from "@inhuman.tools/harness-contract/schema";
import {
  UiSlotValidationError,
  createUhpAdapter,
  observeSessionDocumentEvents,
  projectApprovalRow,
  projectSlotRow,
  type HarnessProtocolEvent,
  type HarnessRuntimePort,
  type UhpRequest,
  type UhpStreamEvent,
} from "#harness/protocols/index.js";
import type { RpcRequestContext } from "@inhuman.tools/rpc/server";
import { ORPCError } from "@orpc/server";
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
