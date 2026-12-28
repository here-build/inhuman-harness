import { Readable, Writable } from "node:stream";

import type { KernelStateRow } from "@inhuman.tools/harness-contract";
import { createUnixRpc, type KernelHandle, type KernelRpc } from "@inhuman.tools/harness-tui/sdk";
import { describe, expect, it, vi } from "vitest";

import { ShellContext } from "../context.js";
import { runInstallPlugin, runListPlugins, runRemovePlugin } from "../install-command.js";
import { makeCli } from "../register.js";

function capture(tty = false) {
  let stdout = "";
  let stderr = "";
  const context = new ShellContext({
    stdin: Object.assign(new Readable({ read() {} }), { isTTY: tty }) as NodeJS.ReadStream,
    stdout: new Writable({
      write(chunk, _enc, cb) {
        stdout += String(chunk);
        cb();
      },
    }) as NodeJS.WriteStream,
    stderr: new Writable({
      write(chunk, _enc, cb) {
        stderr += String(chunk);
        cb();
      },
    }) as NodeJS.WriteStream,
  });
  return {
    context,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function fakeLocalRpc(handlers: {
  readonly install?: (input: { spec: string }) => Promise<{ plugin: string; npmName: string }>;
  readonly remove?: (input: { plugin: string }) => Promise<{ removed: boolean }>;
}): KernelRpc {
  const rpc = createUnixRpc("/tmp/unused.sock", {
    fetch: () => Promise.reject(new Error("unexpected fetch")),
  });
  return {
    runtime: rpc.runtime,
    control: rpc.control,
    flow: rpc.flow,
    assetUrl: rpc.assetUrl,
    fetchAsset: rpc.fetchAsset,
    createPlaneClient: () =>
      ({
        plugins: {
          install:
            handlers.install ?? (() => Promise.resolve({ plugin: "goal", npmName: "@inhuman.tools/plugin-goal" })),
          remove: handlers.remove ?? (() => Promise.resolve({ removed: true })),
        },
      }) as never,
    [Symbol.asyncDispose]: () => Promise.resolve(),
  };
}

describe("install & uninstall commands", () => {
  it("routes install --remove and uninstall", () => {
    const cli = makeCli();
    const ctx = capture().context;
    const installRemove = cli.process(["install", "--remove", "goal", "--yes"], ctx);
    expect(installRemove.constructor.name).toBe("InstallCommand");
    expect(Reflect.get(installRemove, "remove")).toBe(true);
    expect(Reflect.get(installRemove, "yes")).toBe(true);

    const uninstall = cli.process(["uninstall", "goal"], ctx);
    expect(uninstall.constructor.name).toBe("UninstallCommand");
    expect(Reflect.get(uninstall, "plugin")).toBe("goal");
  });

  it("installs a plugin via local.plugins.install", async () => {
    const installSpy = vi.fn(async (input: { spec: string }) => ({
      plugin: "goal",
      npmName: input.spec,
    }));
    const cap = capture();
    const res = await runInstallPlugin({ kernel: "/k", spec: "@inhuman.tools/plugin-goal" }, cap.context, {
      rpc: fakeLocalRpc({ install: installSpy }),
    });
    expect(res).toEqual({ code: 0 });
    expect(installSpy).toHaveBeenCalledWith({ spec: "@inhuman.tools/plugin-goal" });
    expect(cap.stdout).toBe("installed goal (@inhuman.tools/plugin-goal)\n");
  });

  it("confirms interactively pre-call before calling local.plugins.remove", async () => {
    const removeSpy = vi.fn(async () => ({ removed: true }));
    const aborted = capture(true);
    const declRes = await runRemovePlugin({ kernel: "/k", plugin: "goal" }, aborted.context, {
      rpc: fakeLocalRpc({ remove: removeSpy }),
      readLine: async () => "n",
    });
    expect(declRes).toEqual({ code: 1 });
    expect(removeSpy).not.toHaveBeenCalled();
    expect(aborted.stderr).toContain("Remove plugin goal?");
    expect(aborted.stderr).toContain("aborted");

    const accepted = capture(true);
    const accRes = await runRemovePlugin({ kernel: "/k", plugin: "goal" }, accepted.context, {
      rpc: fakeLocalRpc({ remove: removeSpy }),
      readLine: async () => "y",
    });
    expect(accRes).toEqual({ code: 0 });
    expect(removeSpy).toHaveBeenCalledWith({ plugin: "goal" });
    expect(accepted.stdout).toBe("removed goal\n");
  });

  it("skips prompt when --yes", async () => {
    const removeSpy = vi.fn(async () => ({ removed: true }));
    const cap = capture(true);
    const res = await runRemovePlugin({ kernel: "/k", plugin: "goal", yes: true }, cap.context, {
      rpc: fakeLocalRpc({ remove: removeSpy }),
      readLine: () => Promise.reject(new Error("should not prompt")),
    });
    expect(res).toEqual({ code: 0 });
    expect(removeSpy).toHaveBeenCalledWith({ plugin: "goal" });
  });

  it("lists installed plugins from Electric kernel_meta projection", async () => {
    const row: KernelStateRow = {
      id: "local",
      kernelId: "local",
      defaultModel: "",
      permissionMode: "manual",
      enabledPluginsJson: "[]",
      kvsJson: "{}",
      remoteStatusJson: "{}",
      policyWarningsJson: "[]",
      projectionJson: JSON.stringify({
        plugins: {
          goal: {
            pluginName: "goal",
            sourceNpm: "@inhuman.tools/plugin-goal",
            sourceVersion: "1.2.3",
            enabled: true,
            problem: null,
          },
          broken: {
            pluginName: "broken",
            sourceNpm: "",
            sourceVersion: "",
            enabled: false,
            problem: "failed to load",
          },
        },
      }),
      updatedAtMs: 1,
    };
    const handle: Pick<KernelHandle, "subscribeLane" | typeof Symbol.asyncDispose> = {
      subscribeLane: (request, onDelta) => {
        onDelta?.({
          kind: "shape/delta",
          subscriptionId: request.subscriptionId,
          offset: 1,
          reset: true,
          upserts: [row],
          deletes: [],
        });
        return () => undefined;
      },
      [Symbol.asyncDispose]: () => Promise.resolve(),
    };

    const jsonCap = capture();
    expect(await runListPlugins({ kernel: "/k", json: true }, jsonCap.context, { handle })).toEqual({ code: 0 });
    expect(JSON.parse(jsonCap.stdout)).toEqual({
      plugins: [
        { name: "broken", sourceNpm: "", version: "", enabled: false, problem: "failed to load" },
        {
          name: "goal",
          sourceNpm: "@inhuman.tools/plugin-goal",
          version: "1.2.3",
          enabled: true,
          problem: null,
        },
      ],
    });

    const textCap = capture();
    expect(await runListPlugins({ kernel: "/k" }, textCap.context, { handle })).toEqual({ code: 0 });
    expect(textCap.stdout).toBe(
      "broken  (builtin)  [disabled]  error: failed to load\ngoal  (@inhuman.tools/plugin-goal)  [enabled]\n",
    );
  });
});
