import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  controlContract,
  flowContract,
  listProcedures,
  REASONING_EFFORTS as CONTRACT_EFFORTS,
  runtimeContract,
  type AnyContractRouter,
  type ContractEntry,
} from "@inhuman.tools/harness-contract";
import { REASONING_EFFORTS } from "@inhuman.tools/plugin-sdk";
import { REASONING_EFFORTS as SCHEMA_EFFORTS } from "@inhuman.tools/rpc-core/schemas";
import type { RpcRequestContext } from "@inhuman.tools/rpc-core/server";
import { localContract } from "@inhuman.tools/rpc-local";
import { describe, expect, it, onTestFinished } from "vitest";

import { createTestExtraRpcPlanes } from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { createKernelHttpRpc } from "../rpc/handler.js";

function routeUrl(routePath: string): string {
  const substituted = routePath.replaceAll(/\{[^}]+\}/g, "test-id");
  return `http://harness.local/rpc${substituted}`;
}

function buildProbeRequest(entry: ContractEntry): Request {
  const { method, path } = entry.procedure["~orpc"].route;
  const httpMethod = method ?? "POST";
  const url = routeUrl(path ?? "/");
  if (httpMethod === "GET" || httpMethod === "DELETE") {
    return new Request(url, { method: httpMethod });
  }
  return new Request(url, {
    method: httpMethod,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ __parityProbe: true }),
  });
}

function allMountedProcedures(): Array<{ readonly plane: string; readonly entry: ContractEntry }> {
  const contracts: ReadonlyArray<readonly [string, AnyContractRouter]> = [
    ["runtime", runtimeContract],
    ["control", controlContract],
    ["flow", flowContract],
    ["local", localContract],
  ];
  return contracts.flatMap(([plane, router]) => listProcedures(router).map((entry) => ({ plane, entry })));
}

describe("harness-contract parity", () => {
  it("keeps reasoning-effort vocabularies aligned across harness-contract, rpc-core/schemas, and plugin-sdk", () => {
    expect([...CONTRACT_EFFORTS]).toEqual([...REASONING_EFFORTS]);
    expect([...SCHEMA_EFFORTS]).toEqual([...REASONING_EFFORTS]);
  });

  it("declares unique HTTP method+path routes across runtime, control, flow, and local contracts", () => {
    const entries = allMountedProcedures();
    const routes = entries.map(({ entry }) => {
      const route = entry.procedure["~orpc"].route;
      return `${route.method ?? "POST"} ${route.path ?? "/"}`;
    });
    expect(new Set(routes).size).toBe(routes.length);
  });

  it("createKernelHttpRpc mounts every procedure across all 4 contracts and enforces fail-closed role/contour/remote auth", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-parity-k-"));
    const kernel = new KernelDaemon(root);
    await kernel.ready;
    const httpRpc = createKernelHttpRpc(kernel, {
      extraRpcPlanes: createTestExtraRpcPlanes({
        pickDirectory: async () => null,
        onShutdown: () => undefined,
      }),
    });
    const bareRpc = createKernelHttpRpc(kernel);
    onTestFinished(async () => {
      bareRpc.dispose();
      httpRpc.dispose();
      await kernel[Symbol.asyncDispose]();
      rmSync(root, { recursive: true, force: true });
    });

    const entries = allMountedProcedures();
    expect(entries.length).toBeGreaterThan(40);

    const misses: string[] = [];
    for (const { plane, entry } of entries) {
      const pathLabel = `${plane}.${entry.path.join(".")}`;

      // 1. Missing/invalid principal -> 401 UNAUTHORIZED (also proves the route is mounted)
      const missingAuthCtx = {
        requestId: randomUUID(),
        contour: "local",
        remote: false,
        principal: undefined,
      } as unknown as RpcRequestContext;
      const unauthRes = await httpRpc.handleRpc(buildProbeRequest(entry), missingAuthCtx);
      if (unauthRes?.status !== 401) misses.push(`${pathLabel} missing principal -> ${String(unauthRes?.status)}`);

      const badRoleCtx = {
        requestId: randomUUID(),
        contour: "local",
        remote: false,
        principal: { tenantId: "local", kernelId: kernel.kernelId, role: "guest" },
      } as unknown as RpcRequestContext;
      const badRoleRes = await httpRpc.handleRpc(buildProbeRequest(entry), badRoleCtx);
      if (badRoleRes?.status !== 401) misses.push(`${pathLabel} invalid role -> ${String(badRoleRes?.status)}`);

      // 2. Role gating: client cannot call operator planes (control, local)
      if (entry.meta.audience === "operator") {
        const clientRes = await httpRpc.handleRpc(buildProbeRequest(entry), {
          requestId: randomUUID(),
          contour: "local",
          remote: false,
          principal: { tenantId: "local", kernelId: kernel.kernelId, role: "client" },
        });
        if (clientRes?.status !== 403) misses.push(`${pathLabel} client role -> ${String(clientRes?.status)}`);
      }

      // 3. Contour gating: local-only procedures reject server contour with 403
      if (!entry.meta.contours.includes("server")) {
        const serverRes = await httpRpc.handleRpc(buildProbeRequest(entry), {
          requestId: randomUUID(),
          contour: "server",
          remote: false,
          principal: { tenantId: "t1", kernelId: kernel.kernelId, role: "operator" },
        });
        if (serverRes?.status !== 403) misses.push(`${pathLabel} server contour -> ${String(serverRes?.status)}`);
      }

      // 4. Remote gating: allowRemote=false procedures reject remote=true with 403
      if (!entry.meta.allowRemote) {
        const remoteRes = await httpRpc.handleRpc(buildProbeRequest(entry), {
          requestId: randomUUID(),
          contour: "local",
          remote: true,
          principal: { tenantId: "local", kernelId: kernel.kernelId, role: "operator" },
        });
        if (remoteRes?.status !== 403) misses.push(`${pathLabel} remote transport -> ${String(remoteRes?.status)}`);
      }

      // 5. Authorized operator context passes auth middleware (never 401/403/undefined)
      const authedRes = await httpRpc.handleRpc(buildProbeRequest(entry), {
        requestId: randomUUID(),
        contour: "local",
        remote: false,
        principal: { tenantId: "local", kernelId: kernel.kernelId, role: "operator" },
      });
      if (authedRes === undefined || authedRes.status === 401 || authedRes.status === 403) {
        misses.push(`${pathLabel} authed -> ${String(authedRes?.status)}`);
      }

      // 6. Bare createKernelHttpRpc without extraRpcPlanes does not mount local procedures
      if (plane === "local") {
        const bareRes = await bareRpc.handleRpc(buildProbeRequest(entry), {
          requestId: randomUUID(),
          contour: "local",
          remote: false,
          principal: { tenantId: "local", kernelId: kernel.kernelId, role: "operator" },
        });
        if (bareRes !== undefined) misses.push(`${pathLabel} unexpectedly mounted on bareRpc (${bareRes.status})`);
      }
    }
    expect(misses).toEqual([]);

    // 7. Live port dispatch (past schema validation): runtime-port & control-port actually execute against KernelDaemon.
    const operatorCtx = (): RpcRequestContext => ({
      requestId: randomUUID(),
      contour: "local",
      remote: false,
      principal: { tenantId: "local", kernelId: kernel.kernelId, role: "operator" },
    });
    const patchConfigRes = await httpRpc.handleRpc(
      new Request("http://harness.local/rpc/control/kernel/config", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contextGlowRemaining: "25%" }),
      }),
      operatorCtx(),
    );
    const missingSessionRes = await httpRpc.handleRpc(
      new Request("http://harness.local/rpc/runtime/sessions/no-such-session/title", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "New Title" }),
      }),
      operatorCtx(),
    );
    const missingProjectRes = await httpRpc.handleRpc(
      new Request("http://harness.local/rpc/control/projects/no-such-project", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Updated" }),
      }),
      operatorCtx(),
    );
    expect({
      patchStatus: patchConfigRes?.status,
      glowAfterPatch: kernel.doc.root.contextGlowRemaining,
      missingSessionStatus: missingSessionRes?.status,
      missingProjectStatus: missingProjectRes?.status,
    }).toEqual({
      patchStatus: 200,
      glowAfterPatch: "25%",
      missingSessionStatus: 404,
      missingProjectStatus: 404,
    });
  });
});
