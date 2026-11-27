import { flowResult, localProc } from "@inhuman.tools/rpc-core";
import { z } from "zod";

const nonempty = z.string().trim().min(1);
const emptyInput = z.object({}).strict();

export const localContract = {
  daemon: {
    shutdown: localProc({
      target: "kernel",
      method: "POST",
      path: "/local/daemon/shutdown",
      summary: "Gracefully shut down the local daemon process",
      tag: "local.daemon",
    })
      .input(emptyInput)
      .output(z.object({ pid: z.number().int() })),
  },

  filesystem: {
    pickDirectory: localProc({
      target: "kernel",
      method: "POST",
      path: "/local/filesystem/pick-directory",
      summary: "Open the native OS folder chooser dialog and return the picked path without side effects",
      tag: "local.filesystem",
    })
      .input(emptyInput)
      .output(
        z.union([z.object({ picked: z.literal(true), path: z.string() }), z.object({ picked: z.literal(false) })]),
      ),
  },

  plugins: {
    install: localProc({
      target: "kernel",
      method: "POST",
      path: "/local/plugins/install",
      summary: "Install a plugin npm package or local path into the local kernel",
      tag: "local.plugins",
    })
      .input(z.object({ spec: nonempty }).strict())
      .output(z.object({ plugin: z.string(), npmName: z.string(), warning: z.string().optional() })),

    remove: localProc({
      target: "kernel",
      method: "DELETE",
      path: "/local/plugins/{plugin}",
      summary: "Uninstall an installed non-builtin plugin from the local kernel",
      tag: "local.plugins",
    })
      .input(z.object({ plugin: nonempty }).strict())
      .output(z.object({ removed: z.boolean() })),
  },

  remote: {
    startLogin: localProc({
      target: "kernel",
      method: "POST",
      path: "/local/remote/auth",
      summary: "Start WorkOS device login for connecting this machine to Remote Relay",
      tag: "local.remote",
      mayFlow: true,
    })
      .input(z.object({ machineName: nonempty.optional() }).strict())
      .output(flowResult(z.object({ email: z.string(), machineId: z.string() }))),

    logout: localProc({
      target: "kernel",
      method: "DELETE",
      path: "/local/remote/auth",
      summary: "Drop remote access tokens and stop the relay connector",
      tag: "local.remote",
    })
      .input(emptyInput)
      .output(z.object({ wasLoggedIn: z.boolean() })),
  },
};

export type LocalContract = typeof localContract;
