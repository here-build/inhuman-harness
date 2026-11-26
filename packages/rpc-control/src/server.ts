import { planeAuthMiddleware, type RpcRequestContext } from "@inhuman.tools/rpc-core/server";
import type { InferContractRouterInputs, InferContractRouterOutputs } from "@orpc/contract";
import { implement } from "@orpc/server";

import { controlContract, type ControlContract } from "./contract.js";

type Inputs = InferContractRouterInputs<ControlContract>;
type Outputs = InferContractRouterOutputs<ControlContract>;

/** Backend port implemented by the daemon to serve `@inhuman.tools/rpc-control`. */
export interface ControlRpcPort {
  kernel: {
    patchConfig(
      input: Inputs["kernel"]["patchConfig"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["kernel"]["patchConfig"]>;
  };
  projects: {
    create(input: Inputs["projects"]["create"], ctx: RpcRequestContext): Promise<Outputs["projects"]["create"]>;
    patch(input: Inputs["projects"]["patch"], ctx: RpcRequestContext): Promise<Outputs["projects"]["patch"]>;
    delete(input: Inputs["projects"]["delete"], ctx: RpcRequestContext): Promise<Outputs["projects"]["delete"]>;
    setClassMode(
      input: Inputs["projects"]["setClassMode"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["projects"]["setClassMode"]>;
    skills: {
      upsert(
        input: Inputs["projects"]["skills"]["upsert"],
        ctx: RpcRequestContext,
      ): Promise<Outputs["projects"]["skills"]["upsert"]>;
      delete(
        input: Inputs["projects"]["skills"]["delete"],
        ctx: RpcRequestContext,
      ): Promise<Outputs["projects"]["skills"]["delete"]>;
    };
    bots: {
      upsert(
        input: Inputs["projects"]["bots"]["upsert"],
        ctx: RpcRequestContext,
      ): Promise<Outputs["projects"]["bots"]["upsert"]>;
      delete(
        input: Inputs["projects"]["bots"]["delete"],
        ctx: RpcRequestContext,
      ): Promise<Outputs["projects"]["bots"]["delete"]>;
    };
    plugins: {
      invoke(
        input: Inputs["projects"]["plugins"]["invoke"],
        ctx: RpcRequestContext,
      ): Promise<Outputs["projects"]["plugins"]["invoke"]>;
    };
  };
  sessions: {
    eval(input: Inputs["sessions"]["eval"], ctx: RpcRequestContext): Promise<Outputs["sessions"]["eval"]>;
    cancelEval(
      input: Inputs["sessions"]["cancelEval"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["sessions"]["cancelEval"]>;
    setResident(
      input: Inputs["sessions"]["setResident"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["sessions"]["setResident"]>;
    vacuumBlobs(
      input: Inputs["sessions"]["vacuumBlobs"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["sessions"]["vacuumBlobs"]>;
  };
  connections: {
    create(input: Inputs["connections"]["create"], ctx: RpcRequestContext): Promise<Outputs["connections"]["create"]>;
    patch(input: Inputs["connections"]["patch"], ctx: RpcRequestContext): Promise<Outputs["connections"]["patch"]>;
    delete(input: Inputs["connections"]["delete"], ctx: RpcRequestContext): Promise<Outputs["connections"]["delete"]>;
    startAuth(
      input: Inputs["connections"]["startAuth"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["connections"]["startAuth"]>;
    logout(input: Inputs["connections"]["logout"], ctx: RpcRequestContext): Promise<Outputs["connections"]["logout"]>;
    refreshModels(
      input: Inputs["connections"]["refreshModels"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["connections"]["refreshModels"]>;
    refreshAllModels(
      input: Inputs["connections"]["refreshAllModels"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["connections"]["refreshAllModels"]>;
  };
  grants: {
    create(input: Inputs["grants"]["create"], ctx: RpcRequestContext): Promise<Outputs["grants"]["create"]>;
    revoke(input: Inputs["grants"]["revoke"], ctx: RpcRequestContext): Promise<Outputs["grants"]["revoke"]>;
  };
  plugins: {
    patch(input: Inputs["plugins"]["patch"], ctx: RpcRequestContext): Promise<Outputs["plugins"]["patch"]>;
    invoke(input: Inputs["plugins"]["invoke"], ctx: RpcRequestContext): Promise<Outputs["plugins"]["invoke"]>;
  };
  skills: {
    upsert(input: Inputs["skills"]["upsert"], ctx: RpcRequestContext): Promise<Outputs["skills"]["upsert"]>;
    delete(input: Inputs["skills"]["delete"], ctx: RpcRequestContext): Promise<Outputs["skills"]["delete"]>;
  };
  bots: {
    upsert(input: Inputs["bots"]["upsert"], ctx: RpcRequestContext): Promise<Outputs["bots"]["upsert"]>;
    delete(input: Inputs["bots"]["delete"], ctx: RpcRequestContext): Promise<Outputs["bots"]["delete"]>;
  };
  registries: {
    searchMcp(
      input: Inputs["registries"]["searchMcp"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["registries"]["searchMcp"]>;
  };
}

/** Build the authenticated oRPC router for the `control` plane. */
export function createControlRouter(port: ControlRpcPort) {
  const osControl = implement(controlContract).$context<RpcRequestContext>().use(planeAuthMiddleware);
  return osControl.router({
    kernel: {
      patchConfig: osControl.kernel.patchConfig.handler(({ input, context }) =>
        port.kernel.patchConfig(input, context),
      ),
    },
    projects: {
      create: osControl.projects.create.handler(({ input, context }) => port.projects.create(input, context)),
      patch: osControl.projects.patch.handler(({ input, context }) => port.projects.patch(input, context)),
      delete: osControl.projects.delete.handler(({ input, context }) => port.projects.delete(input, context)),
      setClassMode: osControl.projects.setClassMode.handler(({ input, context }) =>
        port.projects.setClassMode(input, context),
      ),
      skills: {
        upsert: osControl.projects.skills.upsert.handler(({ input, context }) =>
          port.projects.skills.upsert(input, context),
        ),
        delete: osControl.projects.skills.delete.handler(({ input, context }) =>
          port.projects.skills.delete(input, context),
        ),
      },
      bots: {
        upsert: osControl.projects.bots.upsert.handler(({ input, context }) =>
          port.projects.bots.upsert(input, context),
        ),
        delete: osControl.projects.bots.delete.handler(({ input, context }) =>
          port.projects.bots.delete(input, context),
        ),
      },
      plugins: {
        invoke: osControl.projects.plugins.invoke.handler(({ input, context }) =>
          port.projects.plugins.invoke(input, context),
        ),
      },
    },
    sessions: {
      eval: osControl.sessions.eval.handler(({ input, context }) => port.sessions.eval(input, context)),
      cancelEval: osControl.sessions.cancelEval.handler(({ input, context }) =>
        port.sessions.cancelEval(input, context),
      ),
      setResident: osControl.sessions.setResident.handler(({ input, context }) =>
        port.sessions.setResident(input, context),
      ),
      vacuumBlobs: osControl.sessions.vacuumBlobs.handler(({ input, context }) =>
        port.sessions.vacuumBlobs(input, context),
      ),
    },
    connections: {
      create: osControl.connections.create.handler(({ input, context }) => port.connections.create(input, context)),
      patch: osControl.connections.patch.handler(({ input, context }) => port.connections.patch(input, context)),
      delete: osControl.connections.delete.handler(({ input, context }) => port.connections.delete(input, context)),
      startAuth: osControl.connections.startAuth.handler(({ input, context }) =>
        port.connections.startAuth(input, context),
      ),
      logout: osControl.connections.logout.handler(({ input, context }) => port.connections.logout(input, context)),
      refreshModels: osControl.connections.refreshModels.handler(({ input, context }) =>
        port.connections.refreshModels(input, context),
      ),
      refreshAllModels: osControl.connections.refreshAllModels.handler(({ input, context }) =>
        port.connections.refreshAllModels(input, context),
      ),
    },
    grants: {
      create: osControl.grants.create.handler(({ input, context }) => port.grants.create(input, context)),
      revoke: osControl.grants.revoke.handler(({ input, context }) => port.grants.revoke(input, context)),
    },
    plugins: {
      patch: osControl.plugins.patch.handler(({ input, context }) => port.plugins.patch(input, context)),
      invoke: osControl.plugins.invoke.handler(({ input, context }) => port.plugins.invoke(input, context)),
    },
    skills: {
      upsert: osControl.skills.upsert.handler(({ input, context }) => port.skills.upsert(input, context)),
      delete: osControl.skills.delete.handler(({ input, context }) => port.skills.delete(input, context)),
    },
    bots: {
      upsert: osControl.bots.upsert.handler(({ input, context }) => port.bots.upsert(input, context)),
      delete: osControl.bots.delete.handler(({ input, context }) => port.bots.delete(input, context)),
    },
    registries: {
      searchMcp: osControl.registries.searchMcp.handler(({ input, context }) =>
        port.registries.searchMcp(input, context),
      ),
    },
  });
}
