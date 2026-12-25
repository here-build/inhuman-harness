import type {
  ProjectRow,
  ShapeDeltaFrame,
  ShapeSubscribeFrame,
  UiSlotRow,
  UpdateLaneName,
} from "@inhuman.tools/harness-contract/schema";
import { autorun, computed } from "mobx";
import { describe, expect, it, vi } from "vitest";

import type { HarnessRpc } from "../client.js";
import { createReadonlyHarnessClient, reconcileProjection, type ShapeTransport } from "../readonly-client.js";

interface ActiveSubscription {
  readonly frame: ShapeSubscribeFrame;
  readonly onDelta: (frame: ShapeDeltaFrame) => void;
  unsubscribed: boolean;
}

function createMemoryTransport() {
  const subscriptions: ActiveSubscription[] = [];
  let nextOffset = 1;

  const transport: ShapeTransport = {
    subscribe(frame, onDelta) {
      const sub: ActiveSubscription = { frame, onDelta, unsubscribed: false };
      subscriptions.push(sub);
      return () => {
        sub.unsubscribed = true;
      };
    },
  };

  const emit = (
    lane: UpdateLaneName,
    options: {
      readonly paramsMatch?: (params: Record<string, unknown> | undefined) => boolean;
      readonly upserts?: Record<string, unknown>[];
      readonly deletes?: string[];
      readonly reset?: boolean;
    },
  ): void => {
    const offset = nextOffset++;
    for (const sub of subscriptions) {
      if (sub.unsubscribed || sub.frame.lane !== lane) continue;
      if (options.paramsMatch !== undefined && !options.paramsMatch(sub.frame.params)) continue;
      sub.onDelta({
        kind: "shape/delta",
        subscriptionId: sub.frame.subscriptionId,
        offset,
        upserts: options.upserts ?? [],
        deletes: options.deletes ?? [],
        reset: options.reset ?? false,
      });
    }
  };

  return {
    transport,
    subscriptions,
    activeSubscriptions: () => subscriptions.filter((sub) => !sub.unsubscribed),
    emit,
  };
}

function createStubRpc() {
  const invoke = vi.fn(async (_input: unknown) => ({ ok: true as const, value: "invoked" }));
  const decide = vi.fn(async (_input: unknown) => ({ settled: true }));
  const runtime = {
    plugins: { invoke },
    approvals: { decide },
  };
  const control = {};
  const flow = {};
  const rpc = {
    runtime,
    control,
    flow,
    createPlaneClient: vi.fn(),
    assetUrl: vi.fn(() => "http://localhost/assets/x"),
    fetchAsset: vi.fn(async () => new Response()),
  } as unknown as HarnessRpc;
  return { rpc, invoke, decide, runtime, control, flow };
}

function makeProjectRow(overrides: Partial<ProjectRow> & { projectId: string; workspacePath: string }): ProjectRow {
  return {
    kernelId: "k1",
    title: overrides.projectId,
    kind: "virtual",
    defaultPermissionMode: "",
    authorizationJson: "{}",
    repoAuthorizationJson: "{}",
    policyWarningsJson: "[]",
    kvsJson: "{}",
    lastUsedModelJson: "{}",
    enabledPluginsJson: "[]",
    pluginConfigsJson: "{}",
    botsRosterJson: "{}",
    trusted: false,
    contentHash: null,
    revision: 1,
    updatedAtMs: 1,
    ...overrides,
  };
}

function makeUiSlotRow(
  sessionId: string,
  slotId: UiSlotRow["slotId"],
  ownerId: string,
  revision: number,
  node: Record<string, unknown>,
): UiSlotRow {
  return {
    id: `${sessionId}:${slotId}:${ownerId}`,
    kernelId: "k1",
    sessionId,
    slotId,
    ownerId,
    revision,
    nodeJson: JSON.stringify(node),
    updatedAtMs: revision,
  };
}

describe("createReadonlyHarnessClient", () => {
  it("tracks fine-grained MobX computed projections with zero spurious recomputations on unrelated rows/slots", () => {
    const mem = createMemoryTransport();
    const stub = createStubRpc();
    const client = createReadonlyHarnessClient({
      transport: mem.transport,
      rpc: stub.rpc,
      kernelId: "k1",
      graceMs: 0,
    });

    let wsAComputes = 0;
    const wsATitles = computed(() => {
      wsAComputes += 1;
      return client.plane.projects.by("workspacePath", "/ws/a").map((row) => row.title);
    });

    let turnProgressComputes = 0;
    const s1TurnProgress = computed(() => {
      turnProgressComputes += 1;
      return client.plane
        .uiSlots("s1")
        .by("slotId", "turn_progress")
        .map((row) => `${row.ownerId}:${row.revision}`);
    });

    const reconciled: string[] = [];
    const stopReconcile = reconcileProjection(
      () =>
        new Map(
          client.plane
            .uiSlots("s1")
            .by("slotId", "turn_progress")
            .map((row) => [row.id, row]),
        ),
      {
        onAdd: (key, row) => reconciled.push(`add:${key}:${row.revision}`),
        onUpdate: (key, row) => reconciled.push(`upd:${key}:${row.revision}`),
        onRemove: (key) => reconciled.push(`rem:${key}`),
      },
      { equals: (prev, next) => prev.revision === next.revision && prev.nodeJson === next.nodeJson },
    );

    const stopA = autorun(() => {
      void wsATitles.get();
    });
    const stopSlots = autorun(() => {
      void s1TurnProgress.get();
    });

    try {
      expect(wsAComputes).toBe(1);
      expect(turnProgressComputes).toBe(1);

      mem.emit("projects", {
        upserts: [
          makeProjectRow({ projectId: "p-a", workspacePath: "/ws/a", title: "Alpha" }),
          makeProjectRow({ projectId: "p-b", workspacePath: "/ws/b", title: "Beta" }),
        ],
      });
      expect(wsATitles.get()).toEqual(["Alpha"]);
      const wsAComputesAfterSeed = wsAComputes;

      // Updating unrelated project /ws/b must not recompute /ws/a.
      mem.emit("projects", {
        upserts: [makeProjectRow({ projectId: "p-b", workspacePath: "/ws/b", title: "Beta v2" })],
      });
      expect(wsAComputes).toBe(wsAComputesAfterSeed);
      expect(wsATitles.get()).toEqual(["Alpha"]);

      // Adding a matching project row for /ws/a does recompute.
      mem.emit("projects", {
        upserts: [makeProjectRow({ projectId: "p-a", workspacePath: "/ws/a", title: "Alpha v2" })],
      });
      expect(wsATitles.get()).toEqual(["Alpha v2"]);
      expect(wsAComputes).toBe(wsAComputesAfterSeed + 1);

      // Seed s1 turn_progress and statusline_left plus s2 turn_progress.
      mem.emit("ui_slots", {
        paramsMatch: (params) => params?.sessionId === "s1",
        upserts: [
          makeUiSlotRow("s1", "turn_progress", "goal", 1, { type: "text", content: "g1" }),
          makeUiSlotRow("s1", "statusline_left", "core", 1, { type: "text", content: "main" }),
        ],
      });
      expect(s1TurnProgress.get()).toEqual(["goal:1"]);
      const slotComputesAfterSeed = turnProgressComputes;

      // Unrelated slotId in same session and another session must not recompute turn_progress.
      mem.emit("ui_slots", {
        paramsMatch: (params) => params?.sessionId === "s1",
        upserts: [makeUiSlotRow("s1", "statusline_left", "core", 2, { type: "text", content: "feat" })],
      });
      mem.emit("ui_slots", {
        paramsMatch: (params) => params?.sessionId === "s2",
        upserts: [makeUiSlotRow("s2", "turn_progress", "goal", 1, { type: "text", content: "other" })],
      });
      expect(turnProgressComputes).toBe(slotComputesAfterSeed);

      // Target slot update and delete propagate through both computed and reconcileProjection.
      mem.emit("ui_slots", {
        paramsMatch: (params) => params?.sessionId === "s1",
        upserts: [makeUiSlotRow("s1", "turn_progress", "goal", 2, { type: "text", content: "g2" })],
      });
      mem.emit("ui_slots", {
        paramsMatch: (params) => params?.sessionId === "s1",
        deletes: ["s1:turn_progress:goal"],
      });
      expect(s1TurnProgress.get()).toEqual([]);
      expect(reconciled).toEqual([
        "add:s1:turn_progress:goal:1",
        "upd:s1:turn_progress:goal:2",
        "rem:s1:turn_progress:goal",
      ]);
    } finally {
      stopA();
      stopSlots();
      stopReconcile.dispose();
      client.dispose();
    }
  });

  it("exposes a strictly readonly frozen plane with zero node lanes or write methods", () => {
    const mem = createMemoryTransport();
    const stub = createStubRpc();
    const client = createReadonlyHarnessClient({
      transport: mem.transport,
      rpc: stub.rpc,
      kernelId: "k1",
      connectAll: true,
    });

    try {
      expect(client.runtime).toBe(stub.runtime);
      expect(client.control).toBe(stub.control);
      expect(client.flow).toBe(stub.flow);
      expect(client.rpc).toBe(stub.rpc);
      expect(Object.isFrozen(client)).toBe(true);
      expect(Object.isFrozen(client.plane)).toBe(true);
      expect(Object.isFrozen(client.plane.projects)).toBe(true);

      const slots = client.plane.uiSlots("s1");
      const children = client.plane.childSessions("s1");
      slots.ready().catch(() => undefined);
      children.ready().catch(() => undefined);
      expect(Object.isFrozen(slots)).toBe(true);
      expect(Object.isFrozen(children)).toBe(true);

      for (const method of ["applyDelta", "applyFrame", "reportError", "set", "delete", "clear"]) {
        expect(method in client.plane.projects).toBe(false);
        expect(method in slots).toBe(false);
      }

      const lanes = mem.subscriptions.map((sub) => sub.frame.lane);
      expect(lanes).not.toContain("scope_nodes");
      expect(lanes).not.toContain("session_nodes");
      expect(lanes).toContain("projects");
      expect(lanes).toContain("ui_slots");
      expect(lanes).toContain("child_sessions");
    } finally {
      client.dispose();
    }
  });

  it("dispatches plugin_invoke and approval_decide UI actions and rejects invalid args_json", async () => {
    const mem = createMemoryTransport();
    const stub = createStubRpc();
    using client = createReadonlyHarnessClient({ transport: mem.transport, rpc: stub.rpc });

    await client.dispatchUiAction("s-1", {
      type: "plugin_invoke",
      plugin: "goal",
      action: "set",
      args_json: JSON.stringify({ text: "Ship it", loops: 2 }),
    });
    expect(stub.invoke).toHaveBeenCalledWith({
      sessionId: "s-1",
      plugin: "goal",
      action: "set",
      input: { text: "Ship it", loops: 2 },
    });

    await client.dispatchUiAction("s-1", {
      type: "plugin_invoke",
      plugin: "goal",
      action: "clear",
    });
    expect(stub.invoke).toHaveBeenLastCalledWith({
      sessionId: "s-1",
      plugin: "goal",
      action: "clear",
      input: {},
    });

    await client.dispatchUiAction("s-1", {
      type: "plugin_invoke",
      plugin: "goal",
      action: "clear",
      args_json: "   ",
    });
    expect(stub.invoke).toHaveBeenLastCalledWith({
      sessionId: "s-1",
      plugin: "goal",
      action: "clear",
      input: {},
    });

    stub.invoke.mockClear();
    await expect(
      client.dispatchUiAction("s-1", {
        type: "plugin_invoke",
        plugin: "goal",
        action: "set",
        args_json: "{not valid json",
      }),
    ).rejects.toThrow(/invalid args_json/i);
    await expect(
      client.dispatchUiAction("s-1", {
        type: "plugin_invoke",
        plugin: "goal",
        action: "set",
        args_json: '["array"]',
      }),
    ).rejects.toThrow(/JSON object/i);
    await expect(
      client.dispatchUiAction("s-1", {
        type: "plugin_invoke",
        plugin: "goal",
        action: "set",
        args_json: "null",
      }),
    ).rejects.toThrow(/JSON object/i);
    expect(stub.invoke).not.toHaveBeenCalled();

    stub.invoke.mockResolvedValueOnce({ ok: false, error: "plugin exploded" } as unknown as {
      ok: true;
      value: string;
    });
    await expect(
      client.dispatchUiAction("s-1", {
        type: "plugin_invoke",
        plugin: "goal",
        action: "tick",
      }),
    ).rejects.toThrow(/plugin exploded/);

    for (const decision of ["allow_once", "allow_session", "allow_always"] as const) {
      await client.dispatchUiAction("s-1", {
        type: "approval_decide",
        approval_id: `apr-${decision}`,
        decision,
      });
      expect(stub.decide).toHaveBeenLastCalledWith({
        sessionId: "s-1",
        approvalId: `apr-${decision}`,
        decision: "allow",
      });
    }

    await client.dispatchUiAction("s-1", {
      type: "approval_decide",
      approval_id: "apr-deny",
      decision: "deny",
    });
    expect(stub.decide).toHaveBeenLastCalledWith({
      sessionId: "s-1",
      approvalId: "apr-deny",
      decision: "deny",
    });

    // When pendingApprovals carries grant options, allow_session and allow_always propagate grant scope & subject.
    const stopApprovals = autorun(() => {
      void client.plane.pendingApprovals.synced;
    });
    const subject = { kind: "tool" as const, name: "Bash" };
    mem.emit("pending_approvals", {
      reset: true,
      upserts: [
        {
          approvalId: "apr-grant-1",
          kernelId: "local",
          sessionId: "s-1",
          turnId: "t-1",
          kind: "ask",
          tool: "Bash",
          object: "ls",
          summary: "Run ls",
          detail: "",
          verdictJson: "{}",
          flagsJson: "[]",
          grantOptionsJson: JSON.stringify([{ subject, label: "Allow Bash" }]),
          ackOptionsJson: "[]",
          widenPath: null,
          escalatedFromSessionId: null,
          createdAtMs: 1,
        },
      ],
    });
    await client.dispatchUiAction("s-1", {
      type: "approval_decide",
      approval_id: "apr-grant-1",
      decision: "allow_session",
    });
    expect(stub.decide).toHaveBeenLastCalledWith({
      sessionId: "s-1",
      approvalId: "apr-grant-1",
      decision: "allow",
      grant: { scope: "session", subject },
    });
    await client.dispatchUiAction("s-1", {
      type: "approval_decide",
      approval_id: "apr-grant-1",
      decision: "allow_always",
    });
    expect(stub.decide).toHaveBeenLastCalledWith({
      sessionId: "s-1",
      approvalId: "apr-grant-1",
      decision: "allow",
      grant: { scope: "project", subject },
    });
    stopApprovals();
  });

  it("tears down all subscriptions cleanly on Symbol.dispose", () => {
    const mem = createMemoryTransport();
    const stub = createStubRpc();
    let capturedClient: ReturnType<typeof createReadonlyHarnessClient>;

    {
      using client = createReadonlyHarnessClient({
        transport: mem.transport,
        rpc: stub.rpc,
        connectAll: true,
      });
      capturedClient = client;
      const slots = client.plane.uiSlots("s1");
      const children = client.plane.childSessions("s1");
      const stop = autorun(() => {
        void slots.size;
        void children.size;
      });
      expect(mem.activeSubscriptions().length).toBeGreaterThanOrEqual(10);
      stop();
    }

    expect(mem.activeSubscriptions()).toEqual([]);
    expect(() => capturedClient.plane.uiSlots("s2")).toThrow(/disposed/i);
  });
});
