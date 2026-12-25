import { planeAuthMiddleware, type RpcRequestContext } from "@inhuman.tools/rpc-core/server";
import type { InferContractRouterInputs, InferContractRouterOutputs } from "@orpc/contract";
import { implement } from "@orpc/server";

import { runtimeContract, type RuntimeContract } from "./contract.js";

type Inputs = InferContractRouterInputs<RuntimeContract>;
type Outputs = InferContractRouterOutputs<RuntimeContract>;

/** Backend port implemented by the daemon to serve `@inhuman.tools/rpc-runtime`. */
export interface RuntimeRpcPort {
  sessions: {
    create(input: Inputs["sessions"]["create"], ctx: RpcRequestContext): Promise<Outputs["sessions"]["create"]>;
    rename(input: Inputs["sessions"]["rename"], ctx: RpcRequestContext): Promise<Outputs["sessions"]["rename"]>;
    patchSettings(
      input: Inputs["sessions"]["patchSettings"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["sessions"]["patchSettings"]>;
    compact(input: Inputs["sessions"]["compact"], ctx: RpcRequestContext): Promise<Outputs["sessions"]["compact"]>;
  };
  turns: {
    start(input: Inputs["turns"]["start"], ctx: RpcRequestContext): Promise<Outputs["turns"]["start"]>;
    steer(input: Inputs["turns"]["steer"], ctx: RpcRequestContext): Promise<Outputs["turns"]["steer"]>;
    continue(input: Inputs["turns"]["continue"], ctx: RpcRequestContext): Promise<Outputs["turns"]["continue"]>;
    cancel(input: Inputs["turns"]["cancel"], ctx: RpcRequestContext): Promise<Outputs["turns"]["cancel"]>;
    rewind(input: Inputs["turns"]["rewind"], ctx: RpcRequestContext): Promise<Outputs["turns"]["rewind"]>;
    retry(input: Inputs["turns"]["retry"], ctx: RpcRequestContext): Promise<Outputs["turns"]["retry"]>;
  };
  attachments: {
    upload(input: Inputs["attachments"]["upload"], ctx: RpcRequestContext): Promise<Outputs["attachments"]["upload"]>;
  };
  queue: {
    enqueue(input: Inputs["queue"]["enqueue"], ctx: RpcRequestContext): Promise<Outputs["queue"]["enqueue"]>;
    steer(input: Inputs["queue"]["steer"], ctx: RpcRequestContext): Promise<Outputs["queue"]["steer"]>;
    remove(input: Inputs["queue"]["remove"], ctx: RpcRequestContext): Promise<Outputs["queue"]["remove"]>;
  };
  approvals: {
    decide(input: Inputs["approvals"]["decide"], ctx: RpcRequestContext): Promise<Outputs["approvals"]["decide"]>;
  };
  policy: {
    setMode(input: Inputs["policy"]["setMode"], ctx: RpcRequestContext): Promise<Outputs["policy"]["setMode"]>;
    setClassMode(
      input: Inputs["policy"]["setClassMode"],
      ctx: RpcRequestContext,
    ): Promise<Outputs["policy"]["setClassMode"]>;
    explain(input: Inputs["policy"]["explain"], ctx: RpcRequestContext): Promise<Outputs["policy"]["explain"]>;
  };
  plugins: {
    invoke(input: Inputs["plugins"]["invoke"], ctx: RpcRequestContext): Promise<Outputs["plugins"]["invoke"]>;
  };
  commands: {
    describe(input: Inputs["commands"]["describe"], ctx: RpcRequestContext): Promise<Outputs["commands"]["describe"]>;
    execute(input: Inputs["commands"]["execute"], ctx: RpcRequestContext): Promise<Outputs["commands"]["execute"]>;
  };
}

/** Build the authenticated oRPC router for the `runtime` plane. */
export function createRuntimeRouter(port: RuntimeRpcPort) {
  const osRuntime = implement(runtimeContract).$context<RpcRequestContext>().use(planeAuthMiddleware);
  return osRuntime.router({
    sessions: {
      create: osRuntime.sessions.create.handler(({ input, context }) => port.sessions.create(input, context)),
      rename: osRuntime.sessions.rename.handler(({ input, context }) => port.sessions.rename(input, context)),
      patchSettings: osRuntime.sessions.patchSettings.handler(({ input, context }) =>
        port.sessions.patchSettings(input, context),
      ),
      compact: osRuntime.sessions.compact.handler(({ input, context }) => port.sessions.compact(input, context)),
    },
    turns: {
      start: osRuntime.turns.start.handler(({ input, context }) => port.turns.start(input, context)),
      steer: osRuntime.turns.steer.handler(({ input, context }) => port.turns.steer(input, context)),
      continue: osRuntime.turns.continue.handler(({ input, context }) => port.turns.continue(input, context)),
      cancel: osRuntime.turns.cancel.handler(({ input, context }) => port.turns.cancel(input, context)),
      rewind: osRuntime.turns.rewind.handler(({ input, context }) => port.turns.rewind(input, context)),
      retry: osRuntime.turns.retry.handler(({ input, context }) => port.turns.retry(input, context)),
    },
    attachments: {
      upload: osRuntime.attachments.upload.handler(({ input, context }) => port.attachments.upload(input, context)),
    },
    queue: {
      enqueue: osRuntime.queue.enqueue.handler(({ input, context }) => port.queue.enqueue(input, context)),
      steer: osRuntime.queue.steer.handler(({ input, context }) => port.queue.steer(input, context)),
      remove: osRuntime.queue.remove.handler(({ input, context }) => port.queue.remove(input, context)),
    },
    approvals: {
      decide: osRuntime.approvals.decide.handler(({ input, context }) => port.approvals.decide(input, context)),
    },
    policy: {
      setMode: osRuntime.policy.setMode.handler(({ input, context }) => port.policy.setMode(input, context)),
      setClassMode: osRuntime.policy.setClassMode.handler(({ input, context }) =>
        port.policy.setClassMode(input, context),
      ),
      explain: osRuntime.policy.explain.handler(({ input, context }) => port.policy.explain(input, context)),
    },
    plugins: {
      invoke: osRuntime.plugins.invoke.handler(({ input, context }) => port.plugins.invoke(input, context)),
    },
    commands: {
      describe: osRuntime.commands.describe.handler(({ input, context }) => port.commands.describe(input, context)),
      execute: osRuntime.commands.execute.handler(({ input, context }) => port.commands.execute(input, context)),
    },
  });
}
