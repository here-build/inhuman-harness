/**
 * The typed `@inhuman.tools/harness-peer/client` against a real `HarnessDaemon` on a real unix socket:
 * `createUnixHarnessClient`, `createHarnessClient`, `ORPCError`, `isRpcContractError`,
 * `flow.submit` (`driveFlow`), pure plane WS (`connectUnixWebSocket`), and `/assets/*`.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHarnessClient, isRpcContractError, ORPCError, webSocketTransport } from "@inhuman.tools/harness-peer/client";
import { connectUnixWebSocket, createUnixHarnessClient } from "@inhuman.tools/harness-peer/client/node";
import { daemonSocketPath } from "@inhuman.tools/harness-commons/paths";
import type { FlowAnswer, FlowResult, FlowStep } from "@inhuman.tools/rpc/flow";
import { createUnixSocketFetch } from "@inhuman.tools/rpc/node";
import { localContract } from "@inhuman.tools/rpc/local";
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

      const badConn = await client.control.connections
        .patch({ connectionId: "nope", name: "x" })
        .catch((error: unknown) => error);
      const missingSession = await client.runtime.sessions
        .rename({ sessionId: "missing", title: "x" })
        .catch((error: unknown) => error);

      const kernelDaemon = await daemon.kernel();
      const setFallback = await client.control.kernel.patchConfig({ webKeylessFallback: false });
      const kvAfterSet = kernelDaemon.doc.root.kvs["web.keyless_fallback"];
      const clearFallback = await directClient.control.kernel.patchConfig({ webKeylessFallback: null });
      const kvAfterClear = kernelDaemon.doc.root.kvs["web.keyless_fallback"];

      const steps: FlowStep[] = [];
      const started = await client.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "OpenAI-compatible",
      });
      const completedFlow = await driveFlow(client.flow, started, (step) => {
        steps.push(step);
        return { kind: "text", input: steps.length === 1 ? "https://example.test/v1" : "" };
      });

      const localPlane = client.createPlaneClient(localContract);
      const picked = await localPlane.filesystem.pickDirectory({});

      await client.control.projects.create({ kind: "local", workspacePath: workspace });
      const createdSess = await client.runtime.sessions.create({
        sessionId: "s1",
        scope: { kind: "project", projectId: workspace },
      });
      const patchedSess = await client.runtime.sessions.patchSettings({ sessionId: "s1", context: "dark" });
      const project = await daemon.project(workspace);
      const missingBlobStatus = (await client.fetchAsset("s1", "blobs", "0".repeat(64))).status;

      expect({
        hasWebKeylessDelta: laneMessages.some((msg) => msg.includes("web-keyless")),
        badConn: badConn instanceof ORPCError && isRpcContractError(badConn) ? badConn.code : null,
        missingSession:
          missingSession instanceof ORPCError && isRpcContractError(missingSession) ? missingSession.code : null,
        configPatch: { setFallback, kvAfterSet, clearFallback, kvAfterClear },
        flow: {
          completed: completedFlow,
          stepKinds: steps.map((s) =>
            s.kind === "input" ? `${s.kind}:${s.secret === true ? "secret" : "plain"}` : s.kind,
          ),
        },
        picked,
        session: {
          createdSess,
          patchedSess,
          contextKv: project.sessions.s1?.root.kvs.context,
          missingBlobStatus,
        },
      }).toEqual({
        hasWebKeylessDelta: true,
        badConn: "NOT_FOUND",
        missingSession: "NOT_FOUND",
        configPatch: {
          setFallback: { ok: true },
          kvAfterSet: "false",
          clearFallback: { ok: true },
          kvAfterClear: undefined,
        },
        flow: {
          completed: { status: "done", result: { connectionId: "example-test" } },
          stepKinds: ["input:plain", "input:secret"],
        },
        picked: { picked: true, path: workspace },
        session: {
          createdSess: { sessionId: "s1" },
          patchedSess: { ok: true },
          contextKv: "dark",
          missingBlobStatus: 404,
        },
      });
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
