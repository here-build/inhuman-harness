import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { asSystemPrompt, asUserPrompt } from "@inhuman.tools/harness-commons";
import type { PendingApprovalRow, UiSlotRow } from "@inhuman.tools/harness-contract/schema";
import { SessionSystemPrompt, SessionTurn } from "@inhuman.tools/harness-model/session";
import { daemonSocketPath } from "@inhuman.tools/harness-sdk/paths";
import { createUnixSocketFetch } from "@inhuman.tools/rpc-core/node";
import { createSharedPgliteKvStore } from "@inhuman.tools/scope-plane-postgres/pglite";
import { runInAction } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { HarnessDaemon } from "../daemon/server/HarnessDaemon.js";
import { createPortableHarnessServer, MultiKernelRegistry } from "../portable-server.js";
import { MemorySecretsVault } from "../secrets.js";

type SseMessage = {
  readonly event: string;
  readonly data: Record<string, unknown>;
};

function createSseReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  async function nextEvent(timeoutMs = 5_000): Promise<SseMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const separatorIndex = buffer.indexOf("\n\n");
      if (separatorIndex !== -1) {
        const block = buffer.slice(0, separatorIndex);
        buffer = buffer.slice(separatorIndex + 2);
        let event = "message";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        return {
          event,
          data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE event; buffered=${JSON.stringify(buffer)}`);
      }
      const chunk = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out reading SSE chunk")), remaining);
        void reader
          .read()
          .then((result) => {
            clearTimeout(timer);
            resolve(result);
            return undefined;
          })
          .catch((error: unknown) => {
            clearTimeout(timer);
            reject(error);
          });
      });
      if (chunk.done) {
        throw new Error(`SSE stream closed before expected event; buffered=${JSON.stringify(buffer)}`);
      }
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  }

  async function close(): Promise<void> {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  return { nextEvent, close };
}

describe("UHP v1 HTTP & SSE routes", () => {
  it("enforces bearer auth, runs lifecycle commands, streams live SSE ui_slots/approvals/turn events, and cleans up on disconnect", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-uhp-")));
    const daemon = new HarnessDaemon(root);
    await daemon.listen();
    const kernel = await daemon.kernel();
    const socketPath = daemonSocketPath(root);
    const rawFetch = createUnixSocketFetch(socketPath);
    const authedFetch = createUnixSocketFetch(socketPath, () => daemon.server.localToken);

    onTestFinished(async () => {
      await daemon[Symbol.asyncDispose]();
      rmSync(root, { recursive: true, force: true });
    });

    // 1. Auth gate matches /rpc: missing or invalid bearer token returns 401.
    const unauthCreate = await rawFetch(
      new Request("http://localhost/uhp/v1/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: { kind: "global" } }),
      }),
    );
    expect(unauthCreate.status).toBe(401);

    const wrongTokenEvents = await rawFetch(
      new Request("http://localhost/uhp/v1/runs/any/events", {
        method: "GET",
        headers: { authorization: "Bearer wrong-token" },
      }),
    );
    expect(wrongTokenEvents.status).toBe(401);

    // 2. Unknown run returns 404 on SSE stream; malformed JSON / invalid schema return 400.
    const missingEvents = await authedFetch(new Request("http://localhost/uhp/v1/runs/missing-run/events"));
    expect(missingEvents.status).toBe(404);

    const badJson = await authedFetch(
      new Request("http://localhost/uhp/v1/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      }),
    );
    expect(badJson.status).toBe(400);

    const badSchema = await authedFetch(
      new Request("http://localhost/uhp/v1/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(badSchema.status).toBe(400);

    // 3. Create a real session/run via POST /uhp/v1/runs.
    const createRes = await authedFetch(
      new Request("http://localhost/uhp/v1/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: { kind: "global" }, title: "UHP Live Test" }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { type: string; sessionId: string; turnId: string | null };
    expect(created.type).toBe("createRun");
    expect(created.sessionId).toBeTruthy();
    expect(created.turnId).toBeNull();
    const runId = created.sessionId;

    // Track laneHub subscriptions so we can verify zero leaks on disconnect.
    const activeClients = new Set<string>();
    const origSubscribe = kernel.laneHub.subscribe.bind(kernel.laneHub);
    kernel.laneHub.subscribe = (frame, sink, clientId) => {
      if (clientId?.startsWith("uhp:")) activeClients.add(clientId);
      const stop = origSubscribe(frame, sink, clientId);
      return () => {
        if (clientId?.startsWith("uhp:")) activeClients.delete(clientId);
        stop();
      };
    };

    // Seed a ui_slots row before connecting to prove initial snapshot re-projection.
    const slotRow1: UiSlotRow = {
      id: `${runId}:turn_progress:goal`,
      kernelId: kernel.kernelId,
      sessionId: runId,
      slotId: "turn_progress",
      ownerId: "goal",
      revision: 1,
      nodeJson: JSON.stringify({
        type: "status_item",
        label: "Goal",
        status: "active",
        detail: "Initial snapshot",
      }),
      updatedAtMs: Date.now(),
    };
    await kernel.db.batch((tx) => {
      tx.set("ui_slots", slotRow1);
    });

    // 4. Open SSE stream and receive re-projected ui_slots snapshot + live updates.
    const streamController = new AbortController();
    const sseRes = await authedFetch(
      new Request(`http://localhost/uhp/v1/runs/${encodeURIComponent(runId)}/events`, {
        method: "GET",
        signal: streamController.signal,
      }),
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.headers.get("cache-control")).toContain("no-cache");
    expect(sseRes.body).not.toBeNull();
    const sse = createSseReader(sseRes.body!);
    onTestFinished(async () => {
      streamController.abort();
      await sse.close();
    });

    const initialSlotEvent = await sse.nextEvent();
    expect(initialSlotEvent).toEqual({
      event: "run.slot",
      data: {
        type: "run.slot",
        sessionId: runId,
        slot: "turn_progress",
        ownerId: "goal",
        revision: 1,
        node: {
          type: "status_item",
          label: "Goal",
          status: "active",
          detail: "Initial snapshot",
        },
      },
    });
    expect(activeClients.size).toBe(1);

    // Push a live ui_slots update while connected.
    const slotRow2: UiSlotRow = {
      ...slotRow1,
      revision: 2,
      nodeJson: JSON.stringify({
        type: "status_item",
        label: "Goal",
        status: "completed",
        detail: "Live update",
      }),
      updatedAtMs: Date.now() + 1,
    };
    await kernel.db.batch((tx) => {
      tx.set("ui_slots", slotRow2);
    });
    const updatedSlotEvent = await sse.nextEvent();
    expect(updatedSlotEvent).toEqual({
      event: "run.slot",
      data: {
        type: "run.slot",
        sessionId: runId,
        slot: "turn_progress",
        ownerId: "goal",
        revision: 2,
        node: {
          type: "status_item",
          label: "Goal",
          status: "completed",
          detail: "Live update",
        },
      },
    });

    // Push a live pending_approvals row.
    const approvalRow: PendingApprovalRow = {
      approvalId: "apr-uhp-1",
      kernelId: kernel.kernelId,
      sessionId: runId,
      turnId: "turn-uhp-1",
      kind: "ask",
      tool: "shell",
      object: "rm -rf dist",
      summary: "Delete dist directory",
      detail: "",
      verdictJson: "{}",
      flagsJson: "[]",
      grantOptionsJson: "[]",
      ackOptionsJson: "[]",
      widenPath: null,
      escalatedFromSessionId: null,
      createdAtMs: Date.now(),
    };
    await kernel.db.batch((tx) => {
      tx.set("pending_approvals", approvalRow);
    });
    const approvalEvent = await sse.nextEvent();
    expect(approvalEvent).toMatchObject({
      event: "run.approval_required",
      data: {
        type: "run.approval_required",
        sessionId: runId,
        turnId: "turn-uhp-1",
        approvalId: "apr-uhp-1",
        title: "Delete dist directory",
      },
    });

    // Seat a real turn on the session document, observe run.started, then cancel via POST /cancel.
    const session = await kernel.resolveSession(runId);
    expect(session).toBeDefined();
    const turn = new SessionTurn({
      turnTail: session!.doc.root.head ?? new SessionSystemPrompt({ constitution: asSystemPrompt("test") }),
      prompt: asUserPrompt("Wait to be cancelled"),
    });
    runInAction(() => {
      session!.doc.root.seatHead(turn);
    });
    const startedEvent = await sse.nextEvent();
    expect(startedEvent).toEqual({
      event: "run.started",
      data: {
        type: "run.started",
        sessionId: runId,
        turnId: turn.uuid,
      },
    });

    const cancelRes = await authedFetch(
      new Request(`http://localhost/uhp/v1/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ turnId: turn.uuid }),
      }),
    );
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ type: "cancelRun", ok: true });
    expect(turn.cancelRequested).toBe(true);

    const terminalEvent = await sse.nextEvent();
    expect(["run.cancelled", "run.failed"]).toContain(terminalEvent.event);
    expect(terminalEvent.data).toMatchObject({
      sessionId: runId,
      turnId: turn.uuid,
    });

    // Approval decide & plugin invoke endpoints route cleanly.
    const decideRes = await authedFetch(
      new Request(`http://localhost/uhp/v1/runs/${encodeURIComponent(runId)}/approvals/apr-missing`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "deny" }),
      }),
    );
    expect(decideRes.status).toBe(200);
    expect(await decideRes.json()).toMatchObject({ type: "decideApproval", settled: false });

    const pluginRes = await authedFetch(
      new Request(`http://localhost/uhp/v1/runs/${encodeURIComponent(runId)}/plugins/nonexistent/ping`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      }),
    );
    expect(pluginRes.status).toBe(200);
    expect(await pluginRes.json()).toMatchObject({
      type: "invokePluginAction",
      result: { ok: false },
    });

    // 5. Disconnect SSE and verify zero dangling laneHub listeners remain.
    streamController.abort();
    await sse.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(activeClients.size).toBe(0);

    // 6. Reconnect cleanly re-projects current ui_slots state.
    const reconnectController = new AbortController();
    const sseRes2 = await authedFetch(
      new Request(`http://localhost/uhp/v1/runs/${encodeURIComponent(runId)}/events`, {
        method: "GET",
        signal: reconnectController.signal,
      }),
    );
    expect(sseRes2.status).toBe(200);
    const sse2 = createSseReader(sseRes2.body!);
    onTestFinished(async () => {
      reconnectController.abort();
      await sse2.close();
    });
    const reprojected = await sse2.nextEvent();
    expect(reprojected).toEqual(updatedSlotEvent);
    reconnectController.abort();
    await sse2.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(activeClients.size).toBe(0);
  });

  it("mounts /uhp/v1/* behind the same auth gate on createPortableHarnessServer", async () => {
    const db = await createSharedPgliteKvStore("uhp_portable_auth");
    const registry = new MultiKernelRegistry({
      db,
      ownsDb: false,
      createSecretsVault: () => new MemorySecretsVault(),
    });
    const server = createPortableHarnessServer({
      registry,
      authenticate: (req) => {
        if (req.headers.authorization !== "Bearer secret-portable") return null;
        return { tenantId: "tenant-1", kernelId: "k-uhp-portable", role: "operator" };
      },
    });
    const addr = await server.listen(0, "127.0.0.1");
    onTestFinished(async () => {
      await server[Symbol.asyncDispose]();
      await db.close();
    });

    const unauth = await fetch(`${addr.url}/uhp/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: { kind: "global" } }),
    });
    expect(unauth.status).toBe(401);

    const created = await fetch(`${addr.url}/uhp/v1/runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer secret-portable",
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: { kind: "global" }, title: "Portable UHP" }),
    });
    expect(created.status).toBe(201);
    const payload = (await created.json()) as { type: string; sessionId: string; turnId: string | null };
    expect(payload).toMatchObject({ type: "createRun", turnId: null });
    expect(payload.sessionId).toBeTruthy();
  });
});
