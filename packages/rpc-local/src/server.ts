import { planeAuthMiddleware, type RpcRequestContext } from "@inhuman.tools/rpc-core/server";
import type { InferContractRouterInputs, InferContractRouterOutputs } from "@orpc/contract";
import { implement } from "@orpc/server";

import { localContract, type LocalContract } from "./contract.js";

export { NativeDirectoryPicker, pickNativeDirectory, type DirectoryPicker } from "./pick-directory.js";
export {
  adjustJson,
  adjustKernelRemovedSeeds,
  captureInstallStreams,
  installedNpmName,
  installLocalPlugin,
  packageNameOf,
  removeLocalPluginFiles,
  streamNpmInstall,
  withoutPackageDependency,
  type InstallNpmFn,
  type InstallStreams,
  type ResolveSeedPackageFn,
  type SeedPackageInfo,
} from "./plugin-install.js";

type Inputs = InferContractRouterInputs<LocalContract>;
type Outputs = InferContractRouterOutputs<LocalContract>;

/** Backend port implemented by a local daemon installation to serve `@inhuman.tools/rpc-local`. */
export interface LocalRpcPort {
  daemon: {
    shutdown(ctx: RpcRequestContext): Promise<Outputs["daemon"]["shutdown"]>;
  };
  filesystem: {
    pickDirectory(ctx: RpcRequestContext): Promise<Outputs["filesystem"]["pickDirectory"]>;
  };
  plugins: {
    install(input: Inputs["plugins"]["install"], ctx: RpcRequestContext): Promise<Outputs["plugins"]["install"]>;
    remove(input: Inputs["plugins"]["remove"], ctx: RpcRequestContext): Promise<Outputs["plugins"]["remove"]>;
  };
  remote: {
    startLogin(input: Inputs["remote"]["startLogin"], ctx: RpcRequestContext): Promise<Outputs["remote"]["startLogin"]>;
    logout(ctx: RpcRequestContext): Promise<Outputs["remote"]["logout"]>;
  };
}

/** Build the authenticated oRPC router for the `local` plane (`contour: ["local"]`, `allowRemote: false`). */
export function createLocalRouter(port: LocalRpcPort) {
  const osLocal = implement(localContract).$context<RpcRequestContext>().use(planeAuthMiddleware);
  return osLocal.router({
    daemon: {
      shutdown: osLocal.daemon.shutdown.handler(({ context }) => port.daemon.shutdown(context)),
    },
    filesystem: {
      pickDirectory: osLocal.filesystem.pickDirectory.handler(({ context }) => port.filesystem.pickDirectory(context)),
    },
    plugins: {
      install: osLocal.plugins.install.handler(({ input, context }) => port.plugins.install(input, context)),
      remove: osLocal.plugins.remove.handler(({ input, context }) => port.plugins.remove(input, context)),
    },
    remote: {
      startLogin: osLocal.remote.startLogin.handler(({ input, context }) => port.remote.startLogin(input, context)),
      logout: osLocal.remote.logout.handler(({ context }) => port.remote.logout(context)),
    },
  });
}
