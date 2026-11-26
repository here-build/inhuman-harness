/**
 * The typed `@inhuman.tools/harness-client` against a real `HarnessDaemon` on a real unix socket:
 * `createUnixHarnessClient`, `createHarnessClient`, `ORPCError`, `isRpcContractError`,
 * `flow.submit` (`driveFlow`), pure plane WS (`connectUnixWebSocket`), and `/assets/*`.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHarnessClient, isRpcContractError, ORPCError, webSocketTransport } from "@inhuman.tools/harness-client";
import { connectUnixWebSocket, createUnixHarnessClient } from "@inhuman.tools/harness-client/node";
import { daemonSocketPath } from "@inhuman.tools/harness-sdk/paths";
import type { FlowAnswer, FlowResult, FlowStep } from "@inhuman.tools/rpc-core/flow";
import { createUnixSocketFetch } from "@inhuman.tools/rpc-core/node";
import { localContract } from "@inhuman.tools/rpc-local";
import { describe, expect, it } from "vitest";

import { createTestExtraRpcPlanes } from "./rpc-test-helper.js";
import { HarnessDaemon } from "../daemon/server/HarnessDaemon.js";

async function driveFlow<T>(
  flow: ReturnType<typeof createUnixHarnessClient>["flow"],
  initial: FlowResult<T>,
  answer: (step: FlowStep) => FlowAnswer | Promise<FlowAnswer>,
): Promise<FlowResult<T>> {
  let current = initial;
  while (current.status === "needs_input") {
    const reply = await answer(current.step);
    const submitted = await flow.submit({ flowId: current.flowId, answer: reply });
    current = submitted as FlowResult<T>;
  }
  return current;
}

describe("harness-client against a daemon", () => {
  it("typed HTTP oRPC v2 calls, ORPCError codes, flows via flow.submit, pure WS lanes, and /assets/* over the unix socket", async () => {
    const kernelRoot = realpathSync(mkdtempSync(join(tmpdir(), "harness-hc-kernel-")));
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "harness-hc-workspace-")));
    const daemon = new HarnessDaemon(kernelRoot, {
      extraRpcPlanes: createTestExtraRpcPlanes({ pickDirectory: async () => workspace }),
    });
    await daemon.listen();
    const socketPath = daemonSocketPath(kernelRoot);
    const client = createUnixHarnessClient({ socketPath });
    const directClient = createHarnessClient({
      baseUrl: "http://localhost",
      token: daemon.server.localToken,
      fetch: createUnixSocketFetch(socketPath, daemon.server.localToken),
    });
    const kernelWs = await connectUnixWebSocket({ socketPath, target: { host: "kernel" } });
    const kernelTransport = webSocketTransport(kernelWs);
    const laneMessages: string[] = [];
    const unsubMessages = kernelTransport.onMessage((text) => laneMessages.push(text));
    try {
      // Pure plane WS subscribes to Electric `connections` lane and sees initial web-keyless connection.
      kernelTransport.send(
        JSON.stringify({ kind: "shape/subscribe", subscriptionId: "conns-1", lane: "connections", params: {} }),
      );
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5_000;
        const tick = (): void => {
          if (laneMessages.some((msg) => msg.includes("web-keyless"))) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error("timed out waiting for connections lane delta"));
            return;
          }
          setTimeout(tick, 20);
        };
        tick();
      });
      expect(laneMessages.some((msg) => msg.includes("web-keyless"))).toBe(true);

      // Typed errors keep the daemon's ORPCError code.
      const bad = await client.control.connections
        .patch({ connectionId: "nope", name: "x" })
        .catch((error: unknown) => error);
      expect(bad).toBeInstanceOf(ORPCError);
      expect(bad).toMatchObject({ code: "NOT_FOUND" });
      expect(isRpcContractError(bad)).toBe(true);

      const missingSession = await client.runtime.sessions
        .rename({ sessionId: "missing", title: "x" })
        .catch((error: unknown) => error);
      expect(missingSession).toBeInstanceOf(ORPCError);
      expect(missingSession).toMatchObject({ code: "NOT_FOUND" });
      expect(isRpcContractError(missingSession)).toBe(true);

      // Kernel-scoped config writes work via control.kernel.patchConfig.
      expect(await client.control.kernel.patchConfig({ webKeylessFallback: false })).toEqual({ ok: true });
      const kernelDaemon = await daemon.kernel();
      expect(kernelDaemon.doc.root.kvs["web.keyless_fallback"]).toBe("false");
      expect(await directClient.control.kernel.patchConfig({ webKeylessFallback: null })).toEqual({ ok: true });
      expect(kernelDaemon.doc.root.kvs["web.keyless_fallback"]).toBeUndefined();

      // A multi-step connection creation flow is driven via flow.submit.
      const steps: FlowStep[] = [];
      const started = await client.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "OpenAI-compatible",
      });
      const completed = await driveFlow(client.flow, started, (step) => {
        steps.push(step);
        return { kind: "text", input: steps.length === 1 ? "https://example.test/v1" : "" };
      });
      expect(completed).toEqual({ status: "done", result: { connectionId: "example-test" } });
      expect(steps).toHaveLength(2);
      expect(steps[0]).toMatchObject({ kind: "input" });
      expect(steps[1]).toMatchObject({ kind: "input", secret: true });

      // Extensible local plane works via createPlaneClient(localContract).
      const localPlane = client.createPlaneClient(localContract);
      await expect(localPlane.filesystem.pickDirectory({})).resolves.toEqual({ picked: true, path: workspace });

      // Project + session creation and runtime settings over HTTP oRPC v2 + /assets/* fetch.
      await client.control.projects.create({ kind: "local", workspacePath: workspace });
      await expect(
        client.runtime.sessions.create({ sessionId: "s1", scope: { kind: "project", projectId: workspace } }),
      ).resolves.toEqual({ sessionId: "s1" });
      await expect(client.runtime.sessions.patchSettings({ sessionId: "s1", context: "dark" })).resolves.toEqual({
        ok: true,
      });
      const project = await daemon.project(workspace);
      expect(project.sessions.s1?.root.kvs.context).toBe("dark");
      expect((await client.fetchAsset("s1", "blobs", "0".repeat(64))).status).toBe(404);
    } finally {
      unsubMessages();
      kernelTransport.close();
      kernelWs.close();
      await daemon[Symbol.asyncDispose]();
      rmSync(kernelRoot, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 60_000);
});
