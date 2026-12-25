/**
 * `inhuman login | logout | remote status`: routing, open-url FlowStep loop via `local.remote.*` + `flow`,
 * and Electric `kernel_meta` remoteStatusJson rendering.
 */
import { Readable, Writable } from "node:stream";

import type { KernelStateRow } from "@inhuman.tools/harness-contract";
import { createUnixRpc, type KernelHandle, type KernelRpc } from "@inhuman.tools/harness-sdk";
import type { FlowAnswer, FlowResult } from "@inhuman.tools/rpc-core";
import { expect, it } from "vitest";

import { ShellContext, type Streams } from "../context.js";
import { isEvalArgv, makeCli } from "../register.js";
import { runRemote } from "../remote-commands.js";
import { exportWebStaticDir } from "../web-static.js";

function capture() {
  let stdout = "";
  let stderr = "";
  const streams: Streams = {
    stdin: Object.assign(new Readable({ read() {} }), { isTTY: false }) as NodeJS.ReadStream,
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
  };
  return {
    streams,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function fakeRemoteRpc(handlers: {
  readonly startLogin?: (input: { machineName?: string }) => Promise<FlowResult<{ email: string; machineId: string }>>;
  readonly logout?: (input: Record<string, never>) => Promise<{ wasLoggedIn: boolean }>;
  readonly submit?: (input: { flowId: string; answer: FlowAnswer }) => Promise<FlowResult<unknown>>;
}) {
  const base = createUnixRpc("/tmp/unused.sock", {
    fetch: () => Promise.reject(new Error("unexpected fetch")),
  });
  const calls: Array<{ method: string; input: unknown }> = [];
  const rpc: KernelRpc = {
    runtime: base.runtime,
    control: base.control,
    assetUrl: base.assetUrl,
    fetchAsset: base.fetchAsset,
    flow: {
      submit: async (input) => {
        calls.push({ method: "flow.submit", input });
        return await (handlers.submit?.(input) ?? Promise.resolve({ status: "cancelled" }));
      },
      cancel: async (input) => {
        calls.push({ method: "flow.cancel", input });
        return { cancelled: true };
      },
    },
    createPlaneClient: (() => ({
      remote: {
        startLogin: async (input: { machineName?: string }) => {
          calls.push({ method: "local.remote.startLogin", input });
          return await (handlers.startLogin?.(input) ??
            Promise.resolve({ status: "done", result: { email: "v@example.com", machineId: "m1" } }));
        },
        logout: async (input: Record<string, never>) => {
          calls.push({ method: "local.remote.logout", input });
          return await (handlers.logout?.(input) ?? Promise.resolve({ wasLoggedIn: false }));
        },
      },
    })) as unknown as KernelRpc["createPlaneClient"],
    [Symbol.asyncDispose]: () => Promise.resolve(),
  };
  return { rpc, calls };
}

function fakeKernelMetaHandle(status: unknown): Pick<KernelHandle, "subscribeLane" | typeof Symbol.asyncDispose> {
  const row: KernelStateRow = {
    id: "local",
    kernelId: "local",
    defaultModel: "",
    permissionMode: "manual",
    enabledPluginsJson: "[]",
    kvsJson: "{}",
    remoteStatusJson: JSON.stringify(status),
    policyWarningsJson: "[]",
    projectionJson: "{}",
    updatedAtMs: 1,
  };
  return {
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
}

const URL_ = "https://auth.example/device?user_code=ABCD-EFGH";
const OPEN_URL_FLOW: FlowResult<{ email: string; machineId: string }> = {
  status: "needs_input",
  flowId: "f-remote",
  expiresAtMs: Date.now() + 60_000,
  step: {
    kind: "open-url",
    url: URL_,
    code: "ABCD-EFGH",
    description: "Approve this machine for remote access in the browser",
  },
};

it("routes the remote commands", () => {
  const cli = makeCli();
  const ctx = new ShellContext(capture().streams);
  const name = (argv: string[]) => cli.process(argv, ctx).constructor.name;
  expect([
    name(["login"]),
    name(["login", "--name", "laptop"]),
    name(["logout"]),
    name(["remote"]),
    name(["remote", "status", "--json"]),
  ]).toEqual(["LoginCommand", "LoginCommand", "LogoutCommand", "RemoteCommand", "RemoteStatusCommand"]);
  expect(Reflect.get(cli.process(["login", "--name", "laptop"], ctx), "name")).toBe("laptop");
  expect(isEvalArgv(["login", "--name", "laptop"])).toBe(false);
});

it("login prints the address and code, opens the browser, submits flow, and reports the result", async () => {
  const { rpc, calls } = fakeRemoteRpc({
    startLogin: async () => OPEN_URL_FLOW,
    submit: async () => ({ status: "done", result: { email: "v@example.com", machineId: "m1" } }),
  });
  const cap = capture();
  const opened: string[] = [];
  const result = await runRemote({ verb: "login", kernel: "/k", name: "laptop" }, new ShellContext(cap.streams), {
    rpc,
    openBrowser: (url) => opened.push(url),
  });
  expect(result).toEqual({ code: 0 });
  expect(calls).toEqual([
    { method: "local.remote.startLogin", input: { machineName: "laptop" } },
    { method: "flow.submit", input: { flowId: "f-remote", answer: { kind: "opened", url: URL_ } } },
  ]);
  expect(opened).toEqual([URL_]);
  expect(cap.stderr).toContain(URL_);
  expect(cap.stderr).toContain("ABCD-EFGH");
  expect(cap.stdout).toBe("signed in as v@example.com; machine m1\n");
});

it("login --no-browser only prints, and a cancelled login exits 1", async () => {
  const { rpc, calls } = fakeRemoteRpc({
    startLogin: async () => OPEN_URL_FLOW,
    submit: async () => ({ status: "cancelled" }),
  });
  const cap = capture();
  const opened: string[] = [];
  const result = await runRemote({ verb: "login", kernel: "/k", browser: false }, new ShellContext(cap.streams), {
    rpc,
    openBrowser: (url) => opened.push(url),
  });
  expect(result).toEqual({ code: 1 });
  expect(opened).toEqual([]);
  expect(calls[0]).toEqual({ method: "local.remote.startLogin", input: {} });
  expect(cap.stderr).toContain("login cancelled");
});

it("a daemon error is printed and exits 1", async () => {
  const cap = capture();
  const { rpc } = fakeRemoteRpc({
    startLogin: () => Promise.reject(new Error("Remote access is not configured: set HARNESS_REMOTE_WORKOS_CLIENT_ID")),
  });
  const result = await runRemote({ verb: "login", kernel: "/k" }, new ShellContext(cap.streams), { rpc });
  expect(result).toEqual({ code: 1 });
  expect(cap.stderr).toContain("HARNESS_REMOTE_WORKOS_CLIENT_ID");
});

it("logout reports whether anything was signed in", async () => {
  for (const [wasLoggedIn, line] of [
    [true, "signed out of remote access\n"],
    [false, "was not signed in\n"],
  ] as const) {
    const { rpc, calls } = fakeRemoteRpc({ logout: async () => ({ wasLoggedIn }) });
    const cap = capture();
    expect(await runRemote({ verb: "logout", kernel: "/k" }, new ShellContext(cap.streams), { rpc })).toEqual({
      code: 0,
    });
    expect(calls).toEqual([{ method: "local.remote.logout", input: {} }]);
    expect(cap.stdout).toBe(line);
  }
});

it("status reads Electric kernel_meta lane, prints a table, last error, and --json verbatim", async () => {
  const status = {
    loggedIn: false,
    machineId: "m1",
    machineName: "box",
    relayUrl: "https://harness.inhuman.tools",
    connected: false,
    lastError: "The remote-access login expired or was revoked. Run `inhuman login` again.",
  };
  const table = capture();
  await runRemote({ verb: "status", kernel: "/k" }, new ShellContext(table.streams), {
    handle: fakeKernelMetaHandle(status),
  });
  expect(table.stdout).toContain("signed out");
  expect(table.stdout).toContain("box (m1)");
  expect(table.stdout).toContain("last error");
  expect(table.stdout).toContain("run `inhuman login` to sign in");

  const json = capture();
  await runRemote({ verb: "status", kernel: "/k", json: true }, new ShellContext(json.streams), {
    handle: fakeKernelMetaHandle(status),
  });
  expect(JSON.parse(json.stdout)).toEqual(status);

  const on = capture();
  await runRemote({ verb: "status", kernel: "/k" }, new ShellContext(on.streams), {
    handle: fakeKernelMetaHandle({
      ...status,
      loggedIn: true,
      email: "v@example.com",
      connected: true,
      lastError: undefined,
    }),
  });
  expect(on.stdout).toContain("signed in as v@example.com");
  expect(on.stdout).toContain("connected");
});

it("exportWebStaticDir keeps a value that is already set", () => {
  const env: NodeJS.ProcessEnv = { HARNESS_WEB_STATIC_DIR: "/custom" };
  exportWebStaticDir(env);
  expect(env["HARNESS_WEB_STATIC_DIR"]).toBe("/custom");
});
