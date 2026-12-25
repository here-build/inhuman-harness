import { stop } from "@inhuman.tools/harness";
import { Command } from "clipanion";

import { KernelCommand } from "./context.js";
import { ensureClient } from "./ensure-client.js";

export class DaemonCommand extends KernelCommand {
  static paths = [["daemon"]];
  static usage = Command.Usage({
    category: "Daemon",
    description: "start or stop the daemon",
  });

  async execute(): Promise<number> {
    this.context.stderr.write("Specify a daemon command: start, stop, restart\n");
    return 2;
  }
}

export class DaemonStartCommand extends KernelCommand {
  static paths = [["daemon", "start"]];
  static usage = Command.Usage({
    category: "Daemon",
    description: "start the daemon",
  });

  async execute(): Promise<number> {
    return runDaemon(this, async () => {
      await ensureClient(this.kernelPath());
      this.context.stderr.write("daemon: running\n");
    });
  }
}

export class DaemonStopCommand extends KernelCommand {
  static paths = [["daemon", "stop"]];
  static usage = Command.Usage({
    category: "Daemon",
    description: "stop the daemon",
  });

  async execute(): Promise<number> {
    return runDaemon(this, async () => {
      await stop(this.kernelPath());
      this.context.stderr.write("daemon: stopped\n");
    });
  }
}

export class DaemonRestartCommand extends KernelCommand {
  static paths = [["daemon", "restart"]];
  static usage = Command.Usage({
    category: "Daemon",
    description: "restart the daemon",
  });

  async execute(): Promise<number> {
    return runDaemon(this, async () => {
      await ensureClient(this.kernelPath(), { restart: true });
      this.context.stderr.write("daemon: restarted\n");
    });
  }
}

async function runDaemon(cmd: KernelCommand, run: () => Promise<void>): Promise<number> {
  try {
    await run();
    return 0;
  } catch (error) {
    cmd.context.writeErr(error);
    return 1;
  }
}
