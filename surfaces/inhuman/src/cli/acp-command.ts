/**
 * `inhuman acp`: stateless ACP (Agent Client Protocol) JSON-RPC 2.0 server over stdio.
 *
 * Diagnostics strictly use stderr so stdout stays pure newline-delimited JSON-RPC.
 */
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

import type { PendingApprovalRow, ShapeDeltaFrame, UiSlotRow } from "@inhuman.tools/harness-contract/schema";
import {
  createAcpAdapter,
  observeSessionDocumentEvents,
  projectApprovalRow,
  projectSlotRow,
  type AcpAdapterOptions,
  type AcpJsonRpcResponse,
  type AcpOutboundMessage,
  type HarnessRuntimePort,
} from "@inhuman.tools/harness/protocols";
import { Client, type KernelHandle } from "@inhuman.tools/harness-tui/sdk";
import { Command } from "clipanion";

import { KernelCommand } from "./context.js";
import { openKernelHandle } from "./kernel-client.js";

const JSON_RPC_PARSE_ERROR = -32_700;

export interface ClientProtocolPortOptions {
  /** Optional kernel directory for lazily attaching a read-only `SessionDocument` observer per subscribed session. */
  readonly kernelPath?: string;
  readonly onError?: (error: unknown) => void;
}

export interface RunAcpStdioOptions {
  readonly port: HarnessRuntimePort;
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly signal?: AbortSignal;
  readonly agentInfo?: AcpAdapterOptions["agentInfo"];
  readonly slotLimits?: AcpAdapterOptions["slotLimits"];
  readonly onError?: (error: unknown) => void;
}

/**
 * Create a stateless `HarnessRuntimePort` over a `Client.kernel(..., { projectionOnlyScope: true })`
 * handle's oRPC v2 clients and read-only LiveShape lane subscriptions.
 */
export function createClientProtocolPort(
  handle: Pick<KernelHandle, "runtime" | "subscribeLane">,
  options: ClientProtocolPortOptions = {},
): HarnessRuntimePort {
  return {
    sessions: {
      create: ({ cwd: _cwd, ...rest }) => handle.runtime.sessions.create(rest),
    },
    turns: {
      start: (input) => handle.runtime.turns.start(input),
      steer: (input) => handle.runtime.turns.steer(input),
      continue: (input) => handle.runtime.turns.continue(input),
      cancel: (input) => handle.runtime.turns.cancel(input),
      rewind: (input) => handle.runtime.turns.rewind(input),
    },
    approvals: {
      decide: ({ grant, ...rest }) =>
        handle.runtime.approvals.decide({
          ...rest,
          ...(grant?.subject !== undefined
            ? { grant: grant as Parameters<typeof handle.runtime.approvals.decide>[0]["grant"] }
            : {}),
        }),
    },
    policy: {
      setMode: (input) => handle.runtime.policy.setMode(input),
    },
    plugins: {
      invoke: (input) => handle.runtime.plugins.invoke(input),
    },
    subscribe(sessionId, onEvent) {
      let disposed = false;
      const disposers: Array<() => void> = [];
      let attachedClient: Client | null = null;

      const stopSlots = handle.subscribeLane(
        {
          subscriptionId: `acp-slots:${randomUUID()}`,
          lane: "ui_slots",
          params: { sessionId },
        },
        (delta: ShapeDeltaFrame) => {
          if (disposed) return;
          for (const raw of delta.upserts) {
            const event = projectSlotRow(raw as UiSlotRow);
            if (event !== null) onEvent(event);
          }
        },
      );
      disposers.push(stopSlots);

      const stopApprovals = handle.subscribeLane(
        {
          subscriptionId: `acp-approvals:${randomUUID()}`,
          lane: "pending_approvals",
          params: { sessionId },
        },
        (delta: ShapeDeltaFrame) => {
          if (disposed) return;
          for (const raw of delta.upserts) {
            onEvent(projectApprovalRow(raw as PendingApprovalRow));
          }
        },
      );
      disposers.push(stopApprovals);

      if (options.kernelPath !== undefined) {
        const kernelPath = options.kernelPath;
        void (async () => {
          try {
            const sessionClient = await Client.restore(kernelPath, sessionId, undefined, { projectionOnlyScope: true });
            if (disposed) {
              await sessionClient[Symbol.asyncDispose]();
              return;
            }
            attachedClient = sessionClient;
            disposers.push(observeSessionDocumentEvents(sessionClient.sessionDoc, sessionId, onEvent));
          } catch (error) {
            if (!disposed) options.onError?.(error);
          }
        })();
      }

      return () => {
        if (disposed) return;
        disposed = true;
        for (const stop of disposers.splice(0)) {
          stop();
        }
        const client = attachedClient;
        attachedClient = null;
        if (client !== null) {
          void client[Symbol.asyncDispose]().catch((error: unknown) => options.onError?.(error));
        }
      };
    },
  };
}

function writeJsonLine(output: NodeJS.WritableStream, message: AcpJsonRpcResponse | AcpOutboundMessage): void {
  if ("destroyed" in output && output.destroyed === true) return;
  if ("writableEnded" in output && output.writableEnded === true) return;
  output.write(`${JSON.stringify(message)}\n`);
}

function extractSessionIdParam(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || !("params" in raw)) return null;
  const params = (raw as { params?: unknown }).params;
  if (typeof params !== "object" || params === null || !("sessionId" in params)) return null;
  const value = (params as { sessionId?: unknown }).sessionId;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function extractMethod(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || !("method" in raw)) return null;
  const method = (raw as { method?: unknown }).method;
  return typeof method === "string" ? method : null;
}

function extractResultSessionId(response: AcpJsonRpcResponse | null): string | null {
  if (response === null || !("result" in response)) return null;
  const result = response.result;
  if (typeof result !== "object" || result === null || !("sessionId" in result)) return null;
  const value = (result as { sessionId?: unknown }).sessionId;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Run a newline-delimited JSON-RPC 2.0 ACP loop over `input` and `output`.
 *
 * Subscription tracking only deduplicates open stream handles for cleanup on
 * EOF or abort; zero session state is cached in the adapter.
 */
export async function runAcpStdio(options: RunAcpStdioOptions): Promise<number> {
  const { port, input, output, signal, onError } = options;
  const subscriptions = new Map<string, () => void>();
  const pending = new Set<Promise<void>>();
  let closed = false;

  const adapter = createAcpAdapter(
    port,
    (message) => {
      if (closed) return;
      writeJsonLine(output, message);
    },
    {
      ...(options.agentInfo === undefined ? {} : { agentInfo: options.agentInfo }),
      ...(options.slotLimits === undefined ? {} : { slotLimits: options.slotLimits }),
    },
  );

  const ensureSubscribed = (sessionId: string): boolean => {
    if (closed || port.subscribe === undefined || subscriptions.has(sessionId)) return false;
    const stop = port.subscribe(sessionId, (event) => {
      if (closed) return;
      try {
        adapter.forwardEvent(event);
      } catch (error) {
        onError?.(error);
      }
    });
    subscriptions.set(sessionId, stop);
    return true;
  };

  const dropSubscription = (sessionId: string): void => {
    const stop = subscriptions.get(sessionId);
    if (stop === undefined) return;
    subscriptions.delete(sessionId);
    stop();
  };

  const cleanupSubscriptions = (): void => {
    if (closed) return;
    closed = true;
    for (const stop of subscriptions.values()) {
      stop();
    }
    subscriptions.clear();
  };

  const handleLine = async (line: string): Promise<void> => {
    if (closed || line.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeJsonLine(output, {
        jsonrpc: "2.0",
        id: null,
        error: { code: JSON_RPC_PARSE_ERROR, message: "Parse error" },
      });
      return;
    }

    const method = extractMethod(parsed);
    const paramSessionId = extractSessionIdParam(parsed);
    let subscribedForPrompt = false;
    if (method === "session/prompt" && paramSessionId !== null) {
      subscribedForPrompt = ensureSubscribed(paramSessionId);
    }

    const response = await adapter.handleMessage(parsed);
    if (response !== null && "error" in response && subscribedForPrompt && paramSessionId !== null) {
      dropSubscription(paramSessionId);
    }

    const createdSessionId = extractResultSessionId(response);
    if (createdSessionId !== null) {
      ensureSubscribed(createdSessionId);
    } else if (response !== null && "result" in response && paramSessionId !== null) {
      ensureSubscribed(paramSessionId);
    }

    if (!closed && response !== null) {
      writeJsonLine(output, response);
    }
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  const onAbort = (): void => {
    cleanupSubscriptions();
    rl.close();
  };

  if (signal?.aborted) {
    cleanupSubscriptions();
    rl.close();
    return 0;
  }
  signal?.addEventListener("abort", onAbort, { once: true });

  await new Promise<void>((resolve) => {
    rl.on("line", (line) => {
      if (closed) return;
      const task = handleLine(line).catch((error: unknown) => {
        onError?.(error);
      });
      pending.add(task);
      void task.finally(() => {
        pending.delete(task);
      });
    });
    rl.once("close", () => {
      resolve();
    });
  });

  signal?.removeEventListener("abort", onAbort);
  await Promise.allSettled(pending);
  cleanupSubscriptions();
  return 0;
}

export class AcpCommand extends KernelCommand {
  static paths = [["acp"]];
  static usage = Command.Usage({
    description: "run an ACP (Agent Client Protocol) JSON-RPC 2.0 server over stdio",
  });

  async execute(): Promise<number> {
    const kernelPath = this.kernelPath();
    let handle: KernelHandle;
    try {
      handle = await openKernelHandle(kernelPath);
    } catch (error) {
      this.context.writeErr(error);
      return 1;
    }

    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    try {
      const port = createClientProtocolPort(handle, {
        kernelPath,
        onError: this.context.writeErr,
      });
      return await runAcpStdio({
        port,
        input: this.context.stdin,
        output: this.context.stdout,
        signal: controller.signal,
        onError: this.context.writeErr,
      });
    } catch (error) {
      this.context.writeErr(error);
      return 1;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      try {
        await handle[Symbol.asyncDispose]();
      } catch (error) {
        this.context.writeErr(error);
      }
    }
  }
}
