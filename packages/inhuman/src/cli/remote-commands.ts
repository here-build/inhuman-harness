/**
 * `inhuman login | logout | remote status`: remote access through the relay.
 * Daemon login/logout run over `@inhuman.tools/rpc-local` (`local.remote.*`) + `flow.{submit,cancel}`;
 * `remote status` reads Electric `kernel_meta` (`KernelStateRow.remoteStatusJson`).
 */
import type { KernelHandle, KernelRpc } from "@inhuman.tools/harness-sdk";
import { localContract } from "@inhuman.tools/rpc-local";
import { Command, Option } from "clipanion";

import { KernelCommand, type ShellContext, type Streams } from "./context.js";
import { driveCliFlow } from "./flow.js";
import { openKernelHandle, openKernelRpc } from "./kernel-client.js";
import { hasSubscribeLane, readLaneSnapshot } from "./lanes.js";
import { ensureServing, parsePort, realServeDeps, serveOutput, webShellInstalled } from "./web-commands.js";

const ENV_HELP = `
      The daemon reads two optional variables from its own environment, so set them before it starts (run
      \`inhuman daemon restart\` if it is already running):

        HARNESS_REMOTE_URL               relay origin (default https://harness.inhuman.tools)
        HARNESS_REMOTE_WORKOS_CLIENT_ID  WorkOS client id (default: the one the relay publishes)
`;

export class LoginCommand extends KernelCommand {
  static paths = [["login"]];
  static usage = Command.Usage({
    category: "Remote",
    description: "start the daemon and web server if needed, then sign this machine in for remote access",
    details: `
      Runs \`inhuman start\` first, so the daemon and the web server are up. Starts a WorkOS device login. Open the printed address, check the code, and approve. The daemon then keeps
      a connection to the relay open and this machine shows up on the remote picker.
      ${ENV_HELP}`,
    examples: [["Name the machine", "$0 login --name laptop"]],
  });

  name = Option.String("--name", { description: "machine name on the remote picker (default: hostname)" });
  browser = Option.Boolean("--browser", true, { description: "open the approval page in a browser" });
  port = Option.String("--port", "8787", { description: "preferred loopback port for the web server" });

  async execute(): Promise<number> {
    const blocked = this.rejectUnsupportedAgentFlags("inhuman login");
    if (blocked !== undefined) return blocked;
    const port = parsePort(this.port);
    if (port === undefined) {
      this.context.writeErr("login: --port must be a whole number");
      return 1;
    }
    if (!(await webShellInstalled(this.context))) return 1;
    const kernel = this.kernelPath();
    return (
      await runRemote({ verb: "login", kernel, name: this.name, browser: this.browser }, this.context, {
        prepare: async () => {
          const door = await ensureServing(realServeDeps, { kernel, port }, serveOutput(this.context));
          this.context.stderr.write(`web: ${door.url}\n`);
        },
      })
    ).code;
  }
}

export class LogoutCommand extends KernelCommand {
  static paths = [["logout"]];
  static usage = Command.Usage({
    category: "Remote",
    description: "drop this machine's remote access login",
  });

  async execute(): Promise<number> {
    const blocked = this.rejectUnsupportedAgentFlags("inhuman logout");
    if (blocked !== undefined) return blocked;
    return (await runRemote({ verb: "logout", kernel: this.kernelPath() }, this.context)).code;
  }
}

export class RemoteCommand extends KernelCommand {
  static paths = [["remote"]];
  static usage = Command.Usage({
    category: "Remote",
    description: "remote access",
  });

  async execute(): Promise<number> {
    const blocked = this.rejectUnsupportedAgentFlags("inhuman remote");
    if (blocked !== undefined) return blocked;
    this.context.stderr.write("Specify a remote command: status\n");
    return 2;
  }
}

export class RemoteStatusCommand extends KernelCommand {
  static paths = [["remote", "status"]];
  static usage = Command.Usage({
    category: "Remote",
    description: "show remote access state",
    details: ENV_HELP,
  });

  json = Option.Boolean("--json", false, { description: "print JSON" });

  async execute(): Promise<number> {
    const blocked = this.rejectUnsupportedAgentFlags("inhuman remote status");
    if (blocked !== undefined) return blocked;
    return (await runRemote({ verb: "status", kernel: this.kernelPath(), json: this.json }, this.context)).code;
  }
}

export type RemoteArgv =
  | { readonly verb: "login"; readonly kernel: string; readonly name?: string | undefined; readonly browser?: boolean }
  | { readonly verb: "logout"; readonly kernel: string }
  | { readonly verb: "status"; readonly kernel: string; readonly json?: boolean };

export type RemoteDeps = {
  readonly rpc?: KernelRpc;
  readonly handle?: Pick<KernelHandle, "subscribeLane" | typeof Symbol.asyncDispose>;
  readonly openBrowser?: (url: string) => void;
  /** Runs before the daemon is asked to log in: `login` brings the daemon and web server up here. */
  readonly prepare?: () => Promise<void>;
};

export async function runRemote(
  args: RemoteArgv,
  streams: ShellContext,
  deps: RemoteDeps = {},
): Promise<{ code: number }> {
  try {
    if (args.verb === "login") await deps.prepare?.();
    if (args.verb === "status") {
      return await withHandle(args.kernel, deps, (handle) => runStatus(handle, streams, args.json === true));
    }
    const owned = deps.rpc === undefined;
    const rpc = deps.rpc ?? (await openKernelRpc(args.kernel));
    try {
      if (args.verb === "login") {
        return await runLogin(rpc, streams, args, deps);
      }
      return await runLogout(rpc, streams);
    } finally {
      if (owned) await rpc[Symbol.asyncDispose]();
    }
  } catch (error) {
    streams.writeErr(error);
    return { code: 1 };
  }
}

async function runLogin(
  rpc: KernelRpc,
  streams: ShellContext,
  args: Extract<RemoteArgv, { verb: "login" }>,
  deps: RemoteDeps,
): Promise<{ code: number }> {
  const local = rpc.createPlaneClient(localContract);
  const initial = await local.remote.startLogin(args.name === undefined ? {} : { machineName: args.name });
  const completed = await driveCliFlow(initial, rpc.flow, streams, {
    noBrowser: args.browser === false,
    openBrowser: deps.openBrowser,
    formatOpenUrl: (step) => {
      const code = step.code ?? userCode(step.url);
      streams.stderr.write(`Approve this machine for remote access:\n  ${step.url}\n`);
      if (code !== undefined && code !== "") {
        streams.stderr.write(`Check that the page shows the code ${code}.\n`);
      }
      streams.stderr.write("Waiting for approval...\n");
    },
  });
  if (completed.status === "cancelled") {
    streams.writeErr("login cancelled");
    return { code: 1 };
  }
  const reply = completed.result;
  const who = reply.email === "" ? "signed in" : `signed in as ${reply.email}`;
  streams.stdout.write(`${who}; machine ${reply.machineId}\n`);
  return { code: 0 };
}

function userCode(url: string): string | undefined {
  try {
    return new URL(url).searchParams.get("user_code") ?? undefined;
  } catch {
    return undefined;
  }
}

async function runLogout(rpc: KernelRpc, streams: Streams): Promise<{ code: number }> {
  const local = rpc.createPlaneClient(localContract);
  const reply = await local.remote.logout({});
  streams.stdout.write(reply.wasLoggedIn ? "signed out of remote access\n" : "was not signed in\n");
  return { code: 0 };
}

type StatusReply = {
  loggedIn: boolean;
  email?: string;
  machineId: string;
  machineName: string;
  relayUrl: string;
  connected: boolean;
  lastError?: string;
};

async function withHandle(
  kernel: string,
  deps: RemoteDeps,
  run: (handle: Pick<KernelHandle, "subscribeLane">) => Promise<{ code: number }>,
): Promise<{ code: number }> {
  if (deps.handle !== undefined) return await run(deps.handle);
  if (hasSubscribeLane(deps.rpc)) return await run(deps.rpc);
  const handle = await openKernelHandle(kernel);
  try {
    return await run(handle);
  } finally {
    await handle[Symbol.asyncDispose]();
  }
}

function parseRemoteStatus(rawJson: string): StatusReply {
  const parsed = JSON.parse(rawJson) as Partial<StatusReply>;
  if (
    typeof parsed.loggedIn !== "boolean" ||
    typeof parsed.machineId !== "string" ||
    typeof parsed.machineName !== "string" ||
    typeof parsed.relayUrl !== "string" ||
    typeof parsed.connected !== "boolean"
  ) {
    throw new TypeError("remote status is unavailable");
  }
  return parsed as StatusReply;
}

async function runStatus(
  handle: Pick<KernelHandle, "subscribeLane">,
  streams: Streams,
  json: boolean,
): Promise<{ code: number }> {
  const rows = await readLaneSnapshot(handle, "kernel_meta", {});
  const row = rows[0];
  if (row === undefined) throw new Error("remote status is unavailable (kernel_meta missing)");
  const status = parseRemoteStatus(row.remoteStatusJson);
  if (json) {
    streams.stdout.write(`${JSON.stringify(status)}\n`);
    return { code: 0 };
  }
  const rowsOut: Array<[string, string]> = [
    [
      "remote access",
      status.loggedIn ? `signed in${status.email === undefined ? "" : ` as ${status.email}`}` : "signed out",
    ],
    ["machine", `${status.machineName} (${status.machineId})`],
    ["relay", status.relayUrl],
    ["connection", status.connected ? "connected" : status.loggedIn ? "not connected (retrying)" : "off"],
    ...(status.lastError === undefined ? [] : ([["last error", status.lastError]] as Array<[string, string]>)),
  ];
  const width = Math.max(...rowsOut.map(([label]) => label.length));
  streams.stdout.write(`${rowsOut.map(([label, value]) => `${label.padEnd(width)}  ${value}`).join("\n")}\n`);
  if (!status.loggedIn) streams.stdout.write("run `inhuman login` to sign in\n");
  return { code: 0 };
}
