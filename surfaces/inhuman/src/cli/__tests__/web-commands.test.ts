/**
 * `inhuman start | web | login`: the daemon/door/browser decisions against fakes, the door record file, and routing.
 * The detached process and the real daemon are covered end to end by the packed-install check.
 */
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import { ensureWebToken, webTokenPath } from "@inhuman.tools/harness";
import { createUnixRpc, type KernelRpc } from "@inhuman.tools/harness-tui/sdk";
import { afterEach, expect, it } from "vitest";

import { ShellContext, type Streams } from "../context.js";
import { isEvalArgv, makeCli } from "../register.js";
import { runRemote } from "../remote-commands.js";
import {
  ensureServing,
  runStart,
  runWeb,
  shouldAutoRegisterCwd,
  StartCommand,
  WebCommand,
  type ServeDeps,
} from "../web-commands.js";
import {
  clearDoorRecord,
  doorRecordPath,
  liveDoor,
  parseDoorRecord,
  writeDoorRecord,
  type DoorRecord,
} from "../web-door.js";

const DOOR: DoorRecord = { pid: 4242, port: 8787, url: "http://127.0.0.1:8787/" };

function fakes(over: { running: boolean; door?: DoorRecord; registerError?: Error }) {
  const calls: string[] = [];
  const opened: string[] = [];
  const registered: Array<{ kernel: string; workspacePath: string }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps: ServeDeps = {
    daemonRunning: () => {
      calls.push("probe");
      return Promise.resolve(over.running);
    },
    ensure: () => {
      calls.push("ensure");
      return Promise.resolve();
    },
    findDoor: () => {
      calls.push("findDoor");
      return Promise.resolve(over.door);
    },
    startDoor: (_kernel, port) => {
      calls.push(`startDoor:${port}`);
      return Promise.resolve(DOOR);
    },
    openBrowser: (url) => {
      opened.push(url);
    },
    registerProject: (kernel, workspacePath) => {
      calls.push(`registerProject:${workspacePath}`);
      registered.push({ kernel, workspacePath });
      return over.registerError ? Promise.reject(over.registerError) : Promise.resolve();
    },
  };
  return {
    deps,
    calls,
    opened,
    registered,
    out,
    err,
    output: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) },
  };
}

it("start: probes before ensure, starts a door, prints the URL and never opens a browser", async () => {
  const f = fakes({ running: false });
  const code = await runStart(f.deps, { kernel: "/k", port: 8787 }, f.output);
  expect(code).toBe(0);
  expect(f.calls).toEqual(["probe", "ensure", "findDoor", "startDoor:8787"]);
  expect(f.out).toEqual([DOOR.url]);
  expect(f.err).toEqual(["daemon: started"]);
  expect(f.opened).toEqual([]);
});

it("start: reuses a live door instead of starting a second one", async () => {
  const f = fakes({ running: true, door: { ...DOOR, port: 9000, url: "http://127.0.0.1:9000/" } });
  await runStart(f.deps, { kernel: "/k", port: 8787 }, f.output);
  expect(f.calls).toEqual(["probe", "ensure", "findDoor"]);
  expect(f.out).toEqual(["http://127.0.0.1:9000/"]);
  expect(f.err).toEqual(["daemon: already running", "web: reusing running door"]);
});

it("web: opens the browser on a fresh daemon", async () => {
  const f = fakes({ running: false });
  await runWeb(f.deps, { kernel: "/k", port: 8787, browser: true }, f.output);
  expect(f.out).toEqual([DOOR.url]);
  expect(f.opened).toEqual([DOOR.url]);
});

it("web: opens the browser even when the daemon was already running", async () => {
  const f = fakes({ running: true });
  await runWeb(f.deps, { kernel: "/k", port: 8787, browser: true }, f.output);
  expect(f.err).toContain("daemon: already running");
  expect(f.opened).toEqual([DOOR.url]);
});

it("web --no-browser prints the URL and never opens one", async () => {
  const f = fakes({ running: false });
  await runWeb(f.deps, { kernel: "/k", port: 8787, browser: false }, f.output);
  expect(f.opened).toEqual([]);
  expect(f.out).toEqual([DOOR.url]);
});

it("web auto-registers a project cwd, skips homedir/root/--no-register, and tolerates registration errors", async () => {
  expect(shouldAutoRegisterCwd("/tmp/my-repo", "/Users/alice")).toBe(true);
  expect(shouldAutoRegisterCwd("/Users/alice", "/Users/alice")).toBe(false);
  expect(shouldAutoRegisterCwd("/", "/Users/alice")).toBe(false);
  expect(shouldAutoRegisterCwd(undefined, "/Users/alice")).toBe(false);

  const projectDir = join(tmpdir(), "inhuman-web-project");
  const ok = fakes({ running: true, door: DOOR });
  await runWeb(ok.deps, { kernel: "/k", port: 8787, browser: true, cwd: projectDir, register: true }, ok.output);
  expect(ok.registered).toEqual([{ kernel: "/k", workspacePath: projectDir }]);
  expect(ok.opened).toEqual([DOOR.url]);

  const skippedFlag = fakes({ running: true, door: DOOR });
  await runWeb(
    skippedFlag.deps,
    { kernel: "/k", port: 8787, browser: false, cwd: projectDir, register: false },
    skippedFlag.output,
  );
  expect(skippedFlag.registered).toEqual([]);

  const skippedHome = fakes({ running: true, door: DOOR });
  await runWeb(
    skippedHome.deps,
    { kernel: "/k", port: 8787, browser: false, cwd: homedir(), register: true },
    skippedHome.output,
  );
  expect(skippedHome.registered).toEqual([]);

  const skippedRoot = fakes({ running: true, door: DOOR });
  await runWeb(skippedRoot.deps, { kernel: "/k", port: 8787, browser: false, cwd: "/", register: true }, skippedRoot.output);
  expect(skippedRoot.registered).toEqual([]);

  const bestEffort = fakes({ running: true, door: DOOR, registerError: new Error("already exists") });
  const code = await runWeb(
    bestEffort.deps,
    { kernel: "/k", port: 8787, browser: true, cwd: projectDir, register: true },
    bestEffort.output,
  );
  expect(code).toBe(0);
  expect(bestEffort.out).toEqual([DOOR.url]);
  expect(bestEffort.opened).toEqual([DOOR.url]);
});

it("propagates an ensure failure and starts no door", async () => {
  const f = fakes({ running: false });
  const deps: ServeDeps = { ...f.deps, ensure: () => Promise.reject(new Error("daemon sock is dead")) };
  await expect(runStart(deps, { kernel: "/k", port: 8787 }, f.output)).rejects.toThrow("sock is dead");
  expect(f.calls).not.toContain("startDoor:8787");
});

it("login brings the daemon and door up before it asks the daemon to log in", async () => {
  const f = fakes({ running: false });
  const order: string[] = [];
  const base = createUnixRpc("/tmp/unused.sock", {
    fetch: () => Promise.reject(new Error("unexpected fetch")),
  });
  const rpc: KernelRpc = {
    runtime: base.runtime,
    control: base.control,
    flow: base.flow,
    assetUrl: base.assetUrl,
    fetchAsset: base.fetchAsset,
    createPlaneClient: (() => ({
      remote: {
        startLogin: async () => {
          order.push("local.remote.startLogin");
          return { status: "done" as const, result: { email: "a@b.c", machineId: "m1" } };
        },
        logout: async () => ({ wasLoggedIn: false }),
      },
    })) as unknown as KernelRpc["createPlaneClient"],
    [Symbol.asyncDispose]: () => Promise.resolve(),
  };
  const sink = new Writable({ write: (_c, _e, cb) => cb() }) as NodeJS.WriteStream;
  const context = new ShellContext({
    stdin: Object.assign(new Readable({ read() {} }), { isTTY: false }) as NodeJS.ReadStream,
    stdout: sink,
    stderr: sink,
  });
  const result = await runRemote({ verb: "login", kernel: "/k", browser: false }, context, {
    rpc,
    prepare: async () => {
      await ensureServing(f.deps, { kernel: "/k", port: 8787 }, f.output);
      order.push("serving");
    },
  });
  expect(result.code).toBe(0);
  expect(order).toEqual(["serving", "local.remote.startLogin"]);
  expect(f.calls).toEqual(["probe", "ensure", "findDoor", "startDoor:8787"]);
  expect(f.opened).toEqual([]);
});

it("parses the door record strictly", () => {
  expect(parseDoorRecord(JSON.stringify(DOOR))).toEqual(DOOR);
  expect(parseDoorRecord("not json")).toBeUndefined();
  expect(parseDoorRecord(JSON.stringify({ pid: "1", port: 1, url: "x" }))).toBeUndefined();
  expect(parseDoorRecord(JSON.stringify({ pid: 0, port: 1, url: "x" }))).toBeUndefined();
});

let dir: string | undefined;
afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

it("liveDoor needs a live pid and an answering URL; clearDoorRecord only removes its own", async () => {
  dir = await mkdtemp(join(tmpdir(), "ihdoor-"));
  expect(await liveDoor(dir)).toBeUndefined();
  await writeDoorRecord(dir, DOOR);
  expect((await stat(doorRecordPath(dir))).mode & 0o777).toBe(0o600);
  const probe = (alive: boolean, answers: boolean) => ({
    alive: () => alive,
    answers: () => Promise.resolve(answers),
  });
  expect(await liveDoor(dir, probe(true, true))).toEqual(DOOR);
  expect(await liveDoor(dir, probe(false, true))).toBeUndefined();
  expect(await liveDoor(dir, probe(true, false))).toBeUndefined();
  await clearDoorRecord(dir, 1);
  expect(await liveDoor(dir, probe(true, true))).toEqual(DOOR);
  await clearDoorRecord(dir, DOOR.pid);
  expect(await liveDoor(dir, probe(true, true))).toBeUndefined();
  await writeFile(doorRecordPath(dir), "{broken");
  expect(await liveDoor(dir, probe(true, true))).toBeUndefined();
});

it("liveDoor asks the real URL: a listening server counts, a closed port does not", async () => {
  dir = await mkdtemp(join(tmpdir(), "ihdoor-"));
  const server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = `http://127.0.0.1:${port}/`;
  await writeDoorRecord(dir, { pid: process.pid, port, url });
  expect(await liveDoor(dir)).toEqual({ pid: process.pid, port, url });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  expect(await liveDoor(dir)).toBeUndefined();
});

it("ensureWebToken mints an owner-only secret once and reuses it across door restarts", async () => {
  dir = await mkdtemp(join(tmpdir(), "ihdoor-"));
  const first = await ensureWebToken(dir);
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  expect((await stat(webTokenPath(dir))).mode & 0o777).toBe(0o600);
  // A restarting door keeps the same secret, so an open tab's session cookie stays valid.
  expect(await ensureWebToken(dir)).toBe(first);
  await rm(webTokenPath(dir), { force: true });
  expect(await ensureWebToken(dir)).not.toBe(first);
});

it("routes `start` and `web` with their flags and keeps them out of eval routing", () => {
  const streams: Streams = {
    stdin: Object.assign(new Readable({ read() {} }), { isTTY: false }) as NodeJS.ReadStream,
    stdout: new Writable({ write: (_c, _e, cb) => cb() }) as NodeJS.WriteStream,
    stderr: new Writable({ write: (_c, _e, cb) => cb() }) as NodeJS.WriteStream,
  };
  const cli = makeCli();
  const context = new ShellContext(streams);
  const start = cli.process(["start", "--kernel", "/k", "--port", "9001"], context);
  expect(start).toBeInstanceOf(StartCommand);
  expect(Reflect.get(start, "port")).toBe("9001");
  const web = cli.process(["web", "--kernel", "/k", "--port", "9001", "--no-browser", "--no-register"], context);
  expect(web).toBeInstanceOf(WebCommand);
  expect(Reflect.get(web, "noBrowser")).toBe(true);
  expect(Reflect.get(web, "noRegister")).toBe(true);
  expect(() => cli.process(["open"], context)).toThrow();
  expect(isEvalArgv(["start", "--mode", "x"])).toBe(false);
  expect(isEvalArgv(["web", "--mode", "x"])).toBe(false);
  expect(isEvalArgv(["web-door", "--kernel", "/k"])).toBe(false);
});
