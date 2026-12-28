import { homedir } from "node:os";
import { parse, resolve } from "node:path";

import { daemonRunning } from "@inhuman.tools/harness";
import { Client, openExternalUrl } from "@inhuman.tools/harness-tui/sdk";
import { Command, Option } from "clipanion";

import { KernelCommand, type ShellContext } from "./context.js";
import { ensureClient } from "./ensure-client.js";
import { importShell } from "./shell-import.js";
import { liveDoor, startDoor, type DoorRecord } from "./web-door.js";

export type ServeDeps = {
  readonly daemonRunning: (kernel: string) => Promise<boolean>;
  readonly ensure: (kernel: string) => Promise<void>;
  readonly findDoor: (kernel: string) => Promise<DoorRecord | undefined>;
  readonly startDoor: (kernel: string, port: number) => Promise<DoorRecord>;
  readonly openBrowser: (url: string) => void;
  readonly registerProject?: (kernel: string, workspacePath: string) => Promise<void>;
};

export type ServeOptions = {
  readonly kernel: string;
  readonly port: number;
};

export type WebOptions = ServeOptions & {
  readonly browser: boolean;
  readonly cwd?: string;
  readonly register?: boolean;
};

/** True when `cwd` is a concrete project directory (not empty, filesystem root, or home directory). */
export function shouldAutoRegisterCwd(cwd: string | undefined, home = homedir()): cwd is string {
  if (cwd === undefined || cwd.trim() === "") return false;
  const resolved = resolve(cwd);
  if (resolved === parse(resolved).root) return false;
  if (resolved === resolve(home)) return false;
  return true;
}

export type ServeOutput = {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
};

/**
 * Daemon up and web door up, both left running in the background. Progress goes to `err`; the caller
 * decides what to print and whether to open a browser. Shared by `start`, `web` and `login`.
 */
export async function ensureServing(deps: ServeDeps, options: ServeOptions, output: ServeOutput): Promise<DoorRecord> {
  const wasRunning = await deps.daemonRunning(options.kernel);
  await deps.ensure(options.kernel);
  output.err(wasRunning ? "daemon: already running" : "daemon: started");
  const live = await deps.findDoor(options.kernel);
  if (live !== undefined) {
    output.err("web: reusing running door");
    return live;
  }
  return deps.startDoor(options.kernel, options.port);
}

/** `inhuman start`: serve in the background, print the URL, never open a browser. */
export async function runStart(deps: ServeDeps, options: ServeOptions, output: ServeOutput): Promise<number> {
  const door = await ensureServing(deps, options, output);
  output.out(door.url);
  return 0;
}

/** `inhuman web`: serve in the background, register cwd as a local project when appropriate, print the URL, and open the browser unless told not to. */
export async function runWeb(deps: ServeDeps, options: WebOptions, output: ServeOutput): Promise<number> {
  const door = await ensureServing(deps, options, output);
  if (options.register !== false && deps.registerProject !== undefined && shouldAutoRegisterCwd(options.cwd)) {
    try {
      await deps.registerProject(options.kernel, resolve(options.cwd));
    } catch {
      // Best-effort: already-registered projects or transient errors must not block opening the browser.
    }
  }
  output.out(door.url);
  if (options.browser) deps.openBrowser(door.url);
  return 0;
}

async function registerLocalProject(kernel: string, workspacePath: string): Promise<void> {
  await using rpc = await Client.rpc(kernel);
  await rpc.control.projects.create({ kind: "local", workspacePath });
}

export const realServeDeps: ServeDeps = {
  daemonRunning: (kernel) => daemonRunning(kernel),
  ensure: (kernel) => ensureClient(kernel),
  findDoor: (kernel) => liveDoor(kernel),
  startDoor,
  openBrowser: openExternalUrl,
  registerProject: registerLocalProject,
};

export function serveOutput(context: ShellContext): ServeOutput {
  return {
    out: (line) => context.stdout.write(`${line}\n`),
    err: (line) => context.stderr.write(`${line}\n`),
  };
}

export function parsePort(value: string): number | undefined {
  if (value.trim() === "") return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

/** Fails with the install hint before the daemon starts, not after. */
export async function webShellInstalled(context: ShellContext): Promise<boolean> {
  const web = await importShell(
    context,
    { label: "web shell", specifier: "@inhuman.tools/harness-web-app/server" },
    () => import("@inhuman.tools/harness-web-app/server"),
  );
  return web !== undefined;
}

abstract class ServeCommand extends KernelCommand {
  abstract readonly verb: string;
  port = Option.String("--port", "8787", { description: "preferred loopback port; a free one is picked when busy" });

  protected async serve(run: (kernel: string, port: number) => Promise<number>): Promise<number> {
    const port = parsePort(this.port);
    if (port === undefined) {
      this.context.writeErr(`${this.verb}: --port must be an integer between 1 and 65535`);
      return 2;
    }
    if (!(await webShellInstalled(this.context))) return 1;
    try {
      return await run(this.kernelPath(), port);
    } catch (error) {
      this.context.writeErr(error);
      return 1;
    }
  }
}

export class StartCommand extends ServeCommand {
  static paths = [["start"]];
  static usage = Command.Usage({
    category: "Client",
    description: "start the daemon and its web server in the background, print the URL, and return",
    details: `
      Leaves the daemon and a loopback web server running. Does not open a browser; use \`inhuman web\` for that.
    `,
  });
  readonly verb = "start";

  execute(): Promise<number> {
    return this.serve((kernel, port) => runStart(realServeDeps, { kernel, port }, serveOutput(this.context)));
  }
}

export class WebCommand extends ServeCommand {
  static paths = [["web"]];
  static usage = Command.Usage({
    category: "Client",
    description: "start the daemon and web server if needed, then open the web client in the browser",
  });
  readonly verb = "web";

  noBrowser = Option.Boolean("--no-browser", false, { description: "print the URL without opening a browser" });
  noRegister = Option.Boolean("--no-register", false, {
    description: "do not register the current directory as a project",
  });

  execute(): Promise<number> {
    return this.serve((kernel, port) =>
      runWeb(
        realServeDeps,
        { kernel, port, browser: !this.noBrowser, cwd: this.context.cwd, register: !this.noRegister },
        serveOutput(this.context),
      ),
    );
  }
}
