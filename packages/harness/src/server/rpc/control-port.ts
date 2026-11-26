import type { ControlRpcPort } from "@inhuman.tools/rpc-control/server";
import type { FlowStore } from "@inhuman.tools/rpc-core/server";

import { rpcInvariant } from "./errors.js";
import type { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import type { SessionDaemon } from "../daemon/session/SessionDaemon.js";

async function requireSession(kernel: KernelDaemon, sessionId: string): Promise<SessionDaemon> {
  const session = await kernel.resolveSession(sessionId);
  rpcInvariant(session !== undefined, `unknown session ${sessionId}`, "NOT_FOUND");
  return session;
}

export function createControlRpcPort(kernel: KernelDaemon, flowStore: FlowStore): ControlRpcPort {
  return {
    kernel: {
      patchConfig: (input) => kernel.patchConfig(input),
    },
    projects: {
      create: (input) => kernel.createProject(input),
      patch: (input) => kernel.patchProject(input),
      delete: (input) => kernel.deleteProject(input.projectId),
      setClassMode: (input) => kernel.setProjectClassMode(input.projectId, input.classId, input.mode),
      skills: {
        upsert: (input) =>
          kernel.upsertSkill("project", input.projectId, input.name, {
            description: input.description ?? "",
            body: input.body ?? "",
          }),
        delete: (input) => kernel.deleteSkill("project", input.projectId, input.name),
      },
      bots: {
        upsert: (input) => {
          const { projectId, name, ...body } = input;
          return kernel.upsertBot("project", projectId, name, body);
        },
        delete: (input) => kernel.deleteBot("project", input.projectId, input.name),
      },
      plugins: {
        invoke: (input) =>
          kernel.invokePluginAction("project", input.projectId, input.plugin, input.action, input.input ?? {}),
      },
    },
    sessions: {
      eval: async (input) => {
        const { sessionId, ...rest } = input;
        return (await requireSession(kernel, sessionId)).admitEval(rest);
      },
      cancelEval: async (input) => (await requireSession(kernel, input.sessionId)).cancelEval(input.requestId),
      setResident: async (input) => (await requireSession(kernel, input.sessionId)).setResident(input.resident),
      vacuumBlobs: async (input) => (await requireSession(kernel, input.sessionId)).vacuumBlobs(input.dryRun),
    },
    connections: {
      create: (input, ctx) =>
        flowStore.start(ctx, { plane: "control", allowRemote: true }, (prompt, signal) =>
          kernel.createConnection(input, prompt, signal),
        ),
      patch: (input) => kernel.patchConnection(input),
      delete: (input) => kernel.deleteConnection(input.connectionId),
      startAuth: (input, ctx) =>
        flowStore.start(ctx, { plane: "control", allowRemote: true }, (prompt, signal) =>
          kernel.startConnectionAuth(input.connectionId, prompt, signal),
        ),
      logout: (input) => kernel.logoutConnection(input.connectionId),
      refreshModels: (input) => kernel.refreshConnectionModels(input.connectionId),
      refreshAllModels: () => kernel.refreshAllConnectionModels(),
    },
    grants: {
      create: (input) => kernel.createGrant(input),
      revoke: (input) => kernel.revokeGrantById(input.grantId),
    },
    plugins: {
      patch: (input) => kernel.patchPlugin(input),
      invoke: (input) => kernel.invokePluginAction("global", undefined, input.plugin, input.action, input.input ?? {}),
    },
    skills: {
      upsert: (input) =>
        kernel.upsertSkill("home", undefined, input.name, {
          description: input.description ?? "",
          body: input.body ?? "",
        }),
      delete: (input) => kernel.deleteSkill("home", undefined, input.name),
    },
    bots: {
      upsert: (input) => {
        const { name, ...body } = input;
        return kernel.upsertBot("home", undefined, name, body);
      },
      delete: (input) => kernel.deleteBot("home", undefined, input.name),
    },
    registries: {
      searchMcp: (input) => kernel.searchMcpRegistry(input.query, input.limit),
    },
  };
}
