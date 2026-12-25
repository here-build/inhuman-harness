import type { RuntimeRpcPort } from "@inhuman.tools/rpc-runtime/server";

import { describeCommands, executeCommand } from "../commands/index.js";
import { rpcInvariant } from "./errors.js";
import type { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import type { SessionDaemon } from "../daemon/session/SessionDaemon.js";

async function requireSession(kernel: KernelDaemon, sessionId: string): Promise<SessionDaemon> {
  const session = await kernel.resolveSession(sessionId);
  rpcInvariant(session !== undefined, `unknown session ${sessionId}`, "NOT_FOUND");
  return session;
}

export function createRuntimeRpcPort(kernel: KernelDaemon): RuntimeRpcPort {
  return {
    sessions: {
      create: (input, ctx) => kernel.createSession(input, { isClient: ctx.principal.role === "client" }),
      rename: async (input) => (await requireSession(kernel, input.sessionId)).rename(input.title),
      patchSettings: async (input, ctx) => {
        const { sessionId, ...patch } = input;
        return (await requireSession(kernel, sessionId)).patchSettings(patch, {
          isClient: ctx.principal.role === "client",
        });
      },
      compact: async (input) => {
        const { sessionId, ...rest } = input;
        return (await requireSession(kernel, sessionId)).compact(rest);
      },
    },
    turns: {
      start: async (input) => {
        const { sessionId, ...rest } = input;
        return (await requireSession(kernel, sessionId)).startTurn(rest);
      },
      steer: async (input) => {
        const { sessionId, ...rest } = input;
        return (await requireSession(kernel, sessionId)).steerTurn(rest);
      },
      continue: async (input) => (await requireSession(kernel, input.sessionId)).continueTurn(input.turnId),
      cancel: async (input) => (await requireSession(kernel, input.sessionId)).cancelTurn(input.turnId),
      rewind: async (input) => (await requireSession(kernel, input.sessionId)).rewindTurn(input.turnId),
      retry: async (input) => (await requireSession(kernel, input.sessionId)).retryTurn(input.turnId),
    },
    attachments: {
      upload: async (input) => (await requireSession(kernel, input.sessionId)).uploadAttachment(input.file),
    },
    queue: {
      enqueue: async (input) => (await requireSession(kernel, input.sessionId)).enqueuePrompt(input.prompt),
      steer: async (input) => {
        const { sessionId, ...rest } = input;
        return (await requireSession(kernel, sessionId)).steerQueued(rest);
      },
      remove: async (input) => (await requireSession(kernel, input.sessionId)).removeQueued(input.itemId),
    },
    approvals: {
      decide: async (input, ctx) => {
        const { sessionId, ...rest } = input;
        return (await requireSession(kernel, sessionId)).decideApproval(rest, {
          isClient: ctx.principal.role === "client",
        });
      },
    },
    policy: {
      setMode: async (input, ctx) =>
        (await requireSession(kernel, input.sessionId)).setPermissionMode(input.mode, {
          isClient: ctx.principal.role === "client",
        }),
      setClassMode: async (input) =>
        (await requireSession(kernel, input.sessionId)).setClassMode(input.classId, input.mode),
      explain: async (input) => {
        const { sessionId, ...rest } = input;
        return (await requireSession(kernel, sessionId)).explainPolicy(rest);
      },
    },
    plugins: {
      invoke: async (input) => {
        const { sessionId, ...rest } = input;
        return (await requireSession(kernel, sessionId)).invokePluginAction(rest);
      },
    },
    commands: {
      describe: async (input) => {
        const session = await requireSession(kernel, input.sessionId);
        return describeCommands(session, {
          ...(input.verb === undefined ? {} : { verb: input.verb }),
          ...(input.argument === undefined ? {} : { argument: input.argument }),
        });
      },
      execute: async (input, ctx) => {
        const { sessionId, ...rest } = input;
        const session = await requireSession(kernel, sessionId);
        return executeCommand(session, rest, { isClient: ctx.principal.role === "client" });
      },
    },
  };
}
