/**
 * `local.remote.*` + `flow.*` over the kernel daemon, against a fake WorkOS on global fetch,
 * plus remote/server/client contour gates and `kernel_state` DB projection.
 */
import { mkdtemp, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import {
  createKernelTestClients,
  createTestExtraRpcPlanes,
  isRpcContractError,
  type KernelTestRpcClients,
} from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { createKernelHttpRpc, type KernelHttpRpc } from "../rpc/handler.js";

async function open(): Promise<{
  readonly kernel: KernelDaemon;
  readonly root: string;
  readonly rpc: KernelHttpRpc;
  readonly clients: KernelTestRpcClients;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "harness-remote-")));
  const kernel = new KernelDaemon(root);
  await kernel.ready;
  const rpc = createKernelHttpRpc(kernel, { extraRpcPlanes: createTestExtraRpcPlanes() });
  const clients = createKernelTestClients(kernel, {
    contour: "local",
    remote: false,
    rpc,
  });
  onTestFinished(() => {
    clients.dispose();
    rpc.dispose();
    kernel[Symbol.dispose]();
  });
  return { kernel, root, rpc, clients };
}

function fakeWorkos(): void {
  vi.stubGlobal("fetch", (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/authorize/device")) {
      return Promise.resolve(
        Response.json({
          device_code: "dev-1",
          user_code: "AAAA-BBBB",
          verification_uri: "https://auth.example/device",
          verification_uri_complete: "https://auth.example/device?user_code=AAAA-BBBB",
          expires_in: 300,
          interval: 0,
        }),
      );
    }
    return Promise.resolve(
      Response.json({
        access_token: "a.e30.s",
        refresh_token: "r1",
        expires_in: 3600,
        user: { id: "user_1", email: "v@example.com" },
      }),
    );
  });
}

describe("local.remote over the kernel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("status is logged out with a stable machine id", async () => {
    const { kernel } = await open();
    const first = kernel.remoteStatus();
    const second = kernel.remoteStatus();
    expect(first).toMatchObject({ loggedIn: false, connected: false });
    expect(second.machineId).toBe(first.machineId);

    await kernel.flushKernel();
    const row = await kernel.db.get("kernel_state", kernel.kernelId);
    expect(JSON.parse(row?.remoteStatusJson ?? "{}")).toMatchObject({
      loggedIn: false,
      connected: false,
      machineId: first.machineId,
    });
  });

  it("rejects remote, server-contour, and client-role callers on local.remote.*", async () => {
    const { kernel } = await open();
    const extraRpcPlanes = createTestExtraRpcPlanes();
    const remoteClients = createKernelTestClients(kernel, {
      contour: "local",
      remote: true,
      role: "operator",
      extraRpcPlanes,
    });
    const serverClients = createKernelTestClients(kernel, {
      contour: "server",
      remote: false,
      role: "operator",
      extraRpcPlanes,
    });
    const clientRole = createKernelTestClients(kernel, {
      contour: "local",
      remote: false,
      role: "client",
      extraRpcPlanes,
    });
    onTestFinished(() => {
      remoteClients.dispose();
      serverClients.dispose();
      clientRole.dispose();
    });

    for (const denied of [remoteClients, serverClients, clientRole]) {
      const loginErr = await denied.local.remote.startLogin({}).catch((error: unknown) => error);
      expect(isRpcContractError(loginErr)).toBe(true);
      expect(loginErr).toMatchObject({ code: "FORBIDDEN", status: 403 });

      const logoutErr = await denied.local.remote.logout({}).catch((error: unknown) => error);
      expect(isRpcContractError(logoutErr)).toBe(true);
      expect(logoutErr).toMatchObject({ code: "FORBIDDEN", status: 403 });
    }
  });

  it("login fails with a clear message when the relay publishes no client id", async () => {
    vi.stubEnv("HARNESS_REMOTE_WORKOS_CLIENT_ID", "");
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ workosClientId: "" })));
    const { clients } = await open();
    await expect(clients.local.remote.startLogin({})).rejects.toThrow(/HARNESS_REMOTE_WORKOS_CLIENT_ID/);
  });

  it("login emits open-url flow step, stores tokens on driveFlow, logout drops them", async () => {
    vi.stubEnv("HARNESS_REMOTE_WORKOS_CLIENT_ID", "client_test");
    fakeWorkos();
    const { kernel, root, rpc, clients } = await open();
    const initial = await clients.local.remote.startLogin({ machineName: "Studio" });
    expect(initial.status).toBe("needs_input");
    if (initial.status !== "needs_input") throw new Error("expected needs_input");
    expect(initial.step).toMatchObject({
      kind: "open-url",
      url: "https://auth.example/device?user_code=AAAA-BBBB",
      code: "AAAA-BBBB",
    });

    // Remote caller cannot resume a local flow.
    const remoteClients = createKernelTestClients(kernel, {
      contour: "local",
      remote: true,
      role: "operator",
      rpc,
    });
    onTestFinished(() => remoteClients.dispose());
    const remoteFlowErr = await remoteClients.flow
      .submit({ flowId: initial.flowId, answer: { kind: "opened", url: "https://auth.example/device" } })
      .catch((error: unknown) => error);
    expect(remoteFlowErr).toMatchObject({ code: "FORBIDDEN", status: 403 });

    const completed = await clients.driveFlow(initial, () => ({
      kind: "opened",
      url: "https://auth.example/device?user_code=AAAA-BBBB",
    }));
    expect(completed).toEqual({
      status: "done",
      result: { email: "v@example.com", machineId: expect.any(String) },
    });
    if (
      completed.status !== "done" ||
      typeof completed.result !== "object" ||
      completed.result === null ||
      !("machineId" in completed.result) ||
      typeof completed.result.machineId !== "string"
    ) {
      throw new Error("expected done");
    }

    expect(kernel.remoteStatus()).toMatchObject({
      loggedIn: true,
      email: "v@example.com",
      machineId: completed.result.machineId,
      machineName: "Studio",
      connected: false,
    });
    await kernel.flushKernel();
    const loggedInRow = await kernel.db.get("kernel_state", kernel.kernelId);
    expect(JSON.parse(loggedInRow?.remoteStatusJson ?? "{}")).toMatchObject({
      loggedIn: true,
      email: "v@example.com",
      machineName: "Studio",
    });

    const file = join(root, "secrets.json");
    expect(JSON.parse(await readFile(file, "utf8")).connections["remote:tokens"].refreshToken).toBe("r1");
    expect((await stat(file)).mode & 0o777).toBe(0o600);

    expect(await clients.local.remote.logout({})).toEqual({ wasLoggedIn: true });
    expect(kernel.remoteStatus()).toMatchObject({
      loggedIn: false,
      machineId: completed.result.machineId,
    });
  });

  it("cancelling the open-url flow cancels without logging in", async () => {
    vi.stubEnv("HARNESS_REMOTE_WORKOS_CLIENT_ID", "client_test");
    fakeWorkos();
    const { kernel, clients } = await open();
    const initial = await clients.local.remote.startLogin({});
    expect(initial.status).toBe("needs_input");
    const cancelled = await clients.driveFlow(initial, () => ({ kind: "dismiss" }));
    expect(cancelled).toEqual({ status: "cancelled" });
    expect(kernel.remoteStatus()).toMatchObject({ loggedIn: false });
  });
});
