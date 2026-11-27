/**
 * `local.remote.*` + `flow.*` over the kernel daemon, against a fake WorkOS on global fetch,
 * plus remote/server/client contour gates and `kernel_state` DB projection.
 */
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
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
  onTestFinished(async () => {
    clients.dispose();
    rpc.dispose();
    await kernel[Symbol.asyncDispose]();
    await rm(root, { recursive: true, force: true });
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

  it("runs WorkOS device-flow lifecycle: initial state, missing client id, open-url flow + remote submit 403, 0600 secrets, logout, and dismiss cancel", async () => {
    const { kernel, root, rpc, clients } = await open();
    const first = kernel.remoteStatus();
    const second = kernel.remoteStatus();
    await kernel.flushKernel();
    const initialRow = await kernel.db.get("kernel_state", kernel.kernelId);

    // Missing client id fails loudly before issuing any device flow.
    vi.stubEnv("HARNESS_REMOTE_WORKOS_CLIENT_ID", "");
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ workosClientId: "" })));
    const missingClientErr = await clients.local.remote.startLogin({}).catch((error: unknown) => error);

    // Real WorkOS device flow + remote caller rejected from submitting local flow.
    vi.stubEnv("HARNESS_REMOTE_WORKOS_CLIENT_ID", "client_test");
    fakeWorkos();
    const initial = await clients.local.remote.startLogin({ machineName: "Studio" });
    if (initial.status !== "needs_input") throw new Error("expected needs_input");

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

    const completed = await clients.driveFlow(initial, () => ({
      kind: "opened",
      url: "https://auth.example/device?user_code=AAAA-BBBB",
    }));
    await kernel.flushKernel();
    const loggedInRow = await kernel.db.get("kernel_state", kernel.kernelId);
    const loggedInStatus = kernel.remoteStatus();

    const secretsFile = join(root, "secrets.json");
    const refreshToken = JSON.parse(await readFile(secretsFile, "utf8")).connections["remote:tokens"].refreshToken;
    const secretsMode = (await stat(secretsFile)).mode & 0o777;

    const logoutRes = await clients.local.remote.logout({});
    const afterLogout = kernel.remoteStatus();

    // Cancelling an open-url flow leaves remote status logged out.
    const cancelInit = await clients.local.remote.startLogin({});
    const cancelled = await clients.driveFlow(cancelInit, () => ({ kind: "dismiss" }));

    expect({
      initialLoggedIn: first.loggedIn,
      initialConnected: first.connected,
      machineIdStable: second.machineId === first.machineId,
      initialProjected: JSON.parse(initialRow?.remoteStatusJson ?? "{}"),
      missingClientIdError:
        missingClientErr instanceof Error && /HARNESS_REMOTE_WORKOS_CLIENT_ID/.test(missingClientErr.message),
      step: initial.step,
      remoteFlowErr: isRpcContractError(remoteFlowErr)
        ? { code: remoteFlowErr.code, status: remoteFlowErr.status }
        : null,
      completed,
      loggedInStatus,
      loggedInProjected: JSON.parse(loggedInRow?.remoteStatusJson ?? "{}"),
      refreshToken,
      secretsMode,
      logoutRes,
      afterLogout: { loggedIn: afterLogout.loggedIn, machineId: afterLogout.machineId },
      cancelled,
      loggedInAfterCancel: kernel.remoteStatus().loggedIn,
    }).toMatchObject({
      initialLoggedIn: false,
      initialConnected: false,
      machineIdStable: true,
      initialProjected: { loggedIn: false, connected: false, machineId: first.machineId },
      missingClientIdError: true,
      step: {
        kind: "open-url",
        url: "https://auth.example/device?user_code=AAAA-BBBB",
        code: "AAAA-BBBB",
      },
      remoteFlowErr: { code: "FORBIDDEN", status: 403 },
      completed: { status: "done", result: { email: "v@example.com", machineId: first.machineId } },
      loggedInStatus: {
        loggedIn: true,
        email: "v@example.com",
        machineId: first.machineId,
        machineName: "Studio",
        connected: false,
      },
      loggedInProjected: { loggedIn: true, email: "v@example.com", machineName: "Studio" },
      refreshToken: "r1",
      secretsMode: 0o600,
      logoutRes: { wasLoggedIn: true },
      afterLogout: { loggedIn: false, machineId: first.machineId },
      cancelled: { status: "cancelled" },
      loggedInAfterCancel: false,
    });
  });

  it("rejects remote, server-contour, and client-role callers on local.remote.*", async () => {
    const { kernel } = await open();
    const extraRpcPlanes = createTestExtraRpcPlanes();
    const callers = {
      remote: createKernelTestClients(kernel, { contour: "local", remote: true, role: "operator", extraRpcPlanes }),
      server: createKernelTestClients(kernel, { contour: "server", remote: false, role: "operator", extraRpcPlanes }),
      client: createKernelTestClients(kernel, { contour: "local", remote: false, role: "client", extraRpcPlanes }),
    };
    onTestFinished(() => {
      for (const caller of Object.values(callers)) caller.dispose();
    });

    const outcome: Record<string, { login: string; logout: string }> = {};
    for (const [label, caller] of Object.entries(callers)) {
      const loginErr = await caller.local.remote.startLogin({}).catch((error: unknown) => error);
      const logoutErr = await caller.local.remote.logout({}).catch((error: unknown) => error);
      outcome[label] = {
        login: isRpcContractError(loginErr) ? `${loginErr.code}:${loginErr.status}` : String(loginErr),
        logout: isRpcContractError(logoutErr) ? `${logoutErr.code}:${logoutErr.status}` : String(logoutErr),
      };
    }

    expect(outcome).toEqual({
      remote: { login: "FORBIDDEN:403", logout: "FORBIDDEN:403" },
      server: { login: "FORBIDDEN:403", logout: "FORBIDDEN:403" },
      client: { login: "FORBIDDEN:403", logout: "FORBIDDEN:403" },
    });
  });
});
