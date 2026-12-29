import type { ShapeDeltaFrame, UiNode, UiSlotRow } from "@inhuman.tools/harness-contract";
import {
  KernelDocument,
  KernelRoot,
  ProjectDocument,
  SessionDocument,
  STATUSLINE_NOTE_SEP,
} from "@inhuman.tools/harness-model";
import { Client, type HarnessRpc, type PlaneClient } from "../../sdk/index.js";
import { localContract, type LocalContract } from "@inhuman.tools/rpc/local";
import { autorun, runInAction } from "mobx";
import { describe, expect, it, vi } from "vitest";

import { openTuiLanes } from "../lanes.js";
import type { StatuslinePaintInstance, UiSlotPaintInstance } from "../paint-dom.js";
import { createPaintReader } from "../paint-transport.js";
import { Tea } from "../tea.js";
import { projectBlockUiSlots, projectStatuslineLeftSlot, renderUiNodeCompact } from "../ui-slot-text.js";

function statuslineOf(reader: ReturnType<typeof createPaintReader>): StatuslinePaintInstance {
  const node = reader.root?.children.find((child): child is StatuslinePaintInstance => child.kind === "statusline");
  if (node === undefined) throw new Error("missing statusline node in paint tree");
  return node;
}

function uiSlotsOf(reader: ReturnType<typeof createPaintReader>): UiSlotPaintInstance[] {
  return (reader.root?.children ?? []).filter((child): child is UiSlotPaintInstance => child.kind === "ui_slot");
}

function slotRow(overrides: Partial<UiSlotRow> & Pick<UiSlotRow, "slotId" | "ownerId" | "nodeJson">): UiSlotRow {
  const sessionId = overrides.sessionId ?? "s1";
  return {
    id: overrides.id ?? `${sessionId}:${overrides.slotId}:${overrides.ownerId}`,
    kernelId: overrides.kernelId ?? "k1",
    sessionId,
    slotId: overrides.slotId,
    ownerId: overrides.ownerId,
    revision: overrides.revision ?? 1,
    nodeJson: overrides.nodeJson,
    updatedAtMs: overrides.updatedAtMs ?? 1_000,
  };
}

function fakeRpc(): HarnessRpc {
  return {
    runtime: {} as HarnessRpc["runtime"],
    control: {} as HarnessRpc["control"],
    flow: {} as HarnessRpc["flow"],
    createPlaneClient: ((contract: unknown) => {
      if (contract === localContract) return {} as PlaneClient<LocalContract>;
      throw new Error("unexpected contract");
    }) as HarnessRpc["createPlaneClient"],
    assetUrl: () => "http://daemon.local/assets/stub",
    fetchAsset: async () => new Response(null, { status: 404 }),
  };
}

describe("openTuiLanes ui_slots subscription", () => {
  function makeStubClient(args: { sessionId: string; hasKernel: boolean; hasSession: boolean }) {
    const callbacks = new Map<string, (delta: ShapeDeltaFrame) => void>();
    const unsubscribe = vi.fn();
    const subscribeLane = vi.fn(
      (request: { lane: string; params?: unknown }, onDelta?: (d: ShapeDeltaFrame) => void) => {
        if (onDelta !== undefined) callbacks.set(request.lane, onDelta);
        return unsubscribe;
      },
    );
    const client = {
      sessionId: args.sessionId,
      kernelProvider: args.hasKernel ? {} : null,
      sessionProvider: args.hasSession ? {} : null,
      subscribeLane,
    } as unknown as Client;
    return { client, subscribeLane, callbacks, unsubscribe };
  }

  it("skips subscribing when offline or sessionId is empty", () => {
    const offline = makeStubClient({ sessionId: "s1", hasKernel: false, hasSession: false });
    const offlineLanes = openTuiLanes(offline.client);
    expect(offline.subscribeLane).not.toHaveBeenCalled();
    offlineLanes[Symbol.dispose]();

    const noSession = makeStubClient({ sessionId: "", hasKernel: true, hasSession: true });
    const noSessionLanes = openTuiLanes(noSession.client);
    expect(noSession.subscribeLane.mock.calls.some(([req]) => req.lane === "ui_slots")).toBe(false);
    noSessionLanes[Symbol.dispose]();
  });

  it("subscribes with sessionId when session or kernel room is open, applies deltas, and disposes", () => {
    for (const flags of [
      { hasKernel: false, hasSession: true },
      { hasKernel: true, hasSession: false },
    ]) {
      const stub = makeStubClient({ sessionId: "s-42", ...flags });
      const lanes = openTuiLanes(stub.client);
      const call = stub.subscribeLane.mock.calls.find(([req]) => req.lane === "ui_slots");
      expect(call?.[0]).toMatchObject({
        lane: "ui_slots",
        params: { sessionId: "s-42" },
      });

      const onDelta = stub.callbacks.get("ui_slots");
      expect(onDelta).toBeDefined();

      const row = slotRow({
        sessionId: "s-42",
        slotId: "turn_progress",
        ownerId: "goal",
        nodeJson: JSON.stringify({ type: "status_item", label: "Goal", status: "active", detail: "ship it" }),
      });
      expect(Object.isFrozen(lanes.uiSlots)).toBe(true);
      expect("applyDelta" in lanes.uiSlots).toBe(false);
      expect("dispose" in lanes.uiSlots).toBe(false);

      onDelta!({ kind: "shape/delta", subscriptionId: "sub", offset: 1, upserts: [row], deletes: [] });
      expect(lanes.uiSlots.synced).toBe(true);
      expect(lanes.uiSlots.list).toEqual([row]);

      onDelta!({ kind: "shape/delta", subscriptionId: "sub", offset: 2, upserts: [], deletes: [row.id] });
      expect(lanes.uiSlots.list).toEqual([]);

      onDelta!({ kind: "shape/delta", subscriptionId: "sub", offset: 3, upserts: [row], deletes: [] });
      onDelta!({ kind: "shape/delta", subscriptionId: "sub", offset: 4, reset: true, upserts: [], deletes: [] });
      expect(lanes.uiSlots.list).toEqual([]);

      const expectedUnsubCalls = stub.subscribeLane.mock.calls.length;
      lanes[Symbol.dispose]();
      expect(stub.unsubscribe).toHaveBeenCalledTimes(expectedUnsubCalls);
    }
  });

  it("isolates uiSlots.by('slotId', 'turn_progress') from statusline_left updates", () => {
    const stub = makeStubClient({ sessionId: "s-idx", hasKernel: false, hasSession: true });
    const lanes = openTuiLanes(stub.client);
    const onDelta = stub.callbacks.get("ui_slots");
    expect(onDelta).toBeDefined();

    const observed: (readonly UiSlotRow[])[] = [];
    const stop = autorun(() => {
      observed.push(lanes.uiSlots.by("slotId", "turn_progress"));
    });
    try {
      expect(observed).toHaveLength(1);
      expect(observed[0]).toEqual([]);

      const statusRow = slotRow({
        sessionId: "s-idx",
        slotId: "statusline_left",
        ownerId: "core",
        nodeJson: JSON.stringify({ type: "text", content: "branch" }),
      });
      onDelta!({ kind: "shape/delta", subscriptionId: "sub", offset: 1, upserts: [statusRow], deletes: [] });
      expect(observed).toHaveLength(1);

      onDelta!({
        kind: "shape/delta",
        subscriptionId: "sub",
        offset: 2,
        upserts: [{ ...statusRow, revision: 2, nodeJson: JSON.stringify({ type: "text", content: "updated" }) }],
        deletes: [],
      });
      expect(observed).toHaveLength(1);

      const progressRow = slotRow({
        sessionId: "s-idx",
        slotId: "turn_progress",
        ownerId: "goal",
        nodeJson: JSON.stringify({ type: "status_item", label: "Goal", status: "active" }),
      });
      onDelta!({ kind: "shape/delta", subscriptionId: "sub", offset: 3, upserts: [progressRow], deletes: [] });
      expect(observed).toHaveLength(2);
      expect(observed[1]).toEqual([progressRow]);

      onDelta!({ kind: "shape/delta", subscriptionId: "sub", offset: 4, upserts: [], deletes: [statusRow.id] });
      expect(observed).toHaveLength(2);
    } finally {
      stop();
      lanes[Symbol.dispose]();
    }
  });
});

describe("ui-slot-text compact projection", () => {
  it("renders all status sigils and node variants cleanly, sanitizing control chars", () => {
    const statuses = [
      ["pending", "○"],
      ["active", "◐"],
      ["limbo", "?"],
      ["completed", "✓"],
      ["dropped", "·"],
      ["blocked", "⊘"],
      ["exhausted", "!"],
      ["failed", "■"],
    ] as const;
    for (const [status, sigil] of statuses) {
      expect(renderUiNodeCompact({ type: "status_item", label: "T", status })).toBe(`${sigil} T`);
    }

    const nodes: [UiNode, string][] = [
      [{ type: "empty" }, ""],
      [{ type: "text", content: "hi\x1b[31m\tthere\n" }, "hi[31m there "],
      [{ type: "badge", label: "beta" }, "[beta]"],
      [{ type: "status_item", label: "Build", status: "active", detail: "step 6b" }, "◐ Build · step 6b"],
      [{ type: "key_value", key: "branch", value: "main" }, "branch: main"],
      [{ type: "progress", label: "Sync", current: 2, total: 5, status: "active" }, "◐ Sync 2/5"],
      [{ type: "progress", label: "Runs", current: 3 }, "Runs 3"],
      [
        {
          type: "list",
          ordered: true,
          items: [{ type: "empty" }, { type: "text", content: "first" }, { type: "text", content: "second" }],
        },
        "1. first · 2. second",
      ],
      [{ type: "diff", before: "a\nb", after: "c", label: "foo.ts" }, "diff: foo.ts"],
      [{ type: "diff", before: "a\nb", after: "c" }, "diff -2/+1"],
      [
        {
          type: "action",
          label: "Retry",
          target: { type: "plugin_invoke", plugin: "p", action: "retry" },
        },
        "[Retry]",
      ],
      [
        {
          type: "stack",
          direction: "horizontal",
          gap: "normal",
          children: [{ type: "badge", label: "ok" }, { type: "empty" }, { type: "text", content: "done" }],
        },
        "[ok]  done",
      ],
      [
        {
          type: "stack",
          direction: "vertical",
          children: [
            { type: "text", content: "top" },
            { type: "text", content: "bot" },
          ],
        },
        "top · bot",
      ],
    ];
    for (const [node, expected] of nodes) {
      expect(renderUiNodeCompact(node)).toBe(expected);
    }
  });

  it("projects statusline_left sorted by ownerId,id and returns null when absent/empty/invalid", () => {
    expect(projectStatuslineLeftSlot([])).toBeNull();
    expect(
      projectStatuslineLeftSlot([
        slotRow({ slotId: "statusline_left", ownerId: "core", nodeJson: JSON.stringify({ type: "empty" }) }),
        slotRow({ slotId: "statusline_left", ownerId: "bad-json", nodeJson: "{not json" }),
        slotRow({ slotId: "statusline_left", ownerId: "bad-schema", nodeJson: JSON.stringify({ type: "bogus" }) }),
        slotRow({
          slotId: "turn_progress",
          ownerId: "goal",
          nodeJson: JSON.stringify({ type: "status_item", label: "Goal", status: "active" }),
        }),
      ]),
    ).toBeNull();

    const rows = [
      slotRow({
        id: "s1:statusline_left:zeta",
        slotId: "statusline_left",
        ownerId: "zeta",
        nodeJson: JSON.stringify({ type: "badge", label: "z" }),
      }),
      slotRow({
        id: "s1:statusline_left:alpha-2",
        slotId: "statusline_left",
        ownerId: "alpha",
        nodeJson: JSON.stringify({ type: "text", content: "a2" }),
      }),
      slotRow({
        id: "s1:statusline_left:alpha-1",
        slotId: "statusline_left",
        ownerId: "alpha",
        nodeJson: JSON.stringify({ type: "text", content: "a1" }),
      }),
    ];
    expect(projectStatuslineLeftSlot(rows)).toBe("a1 · a2 · [z]");

    // Core statusline_left preserves STATUSLINE_NOTE_SEP while plugin rows strip it.
    expect(
      projectStatuslineLeftSlot([
        slotRow({
          slotId: "statusline_left",
          ownerId: "core",
          nodeJson: JSON.stringify({ type: "text", content: `main${STATUSLINE_NOTE_SEP}note` }),
        }),
        slotRow({
          slotId: "statusline_left",
          ownerId: "plugin-x",
          nodeJson: JSON.stringify({ type: "text", content: `hi${STATUSLINE_NOTE_SEP}spoof` }),
        }),
      ]),
    ).toBe(`main · hispoof${STATUSLINE_NOTE_SEP}note`);
  });

  it("projects real tasks and goal turn_progress rows, ignoring malformed entries and rewind empties", () => {
    const tasksRow = slotRow({
      slotId: "turn_progress",
      ownerId: "tasks",
      nodeJson: JSON.stringify({
        type: "list",
        items: [
          { type: "status_item", label: "Build feature", status: "active", detail: "Implement UI slots" },
          { type: "status_item", label: "t2", status: "completed" },
        ],
      }),
    });
    const goalRow = slotRow({
      slotId: "turn_progress",
      ownerId: "goal",
      nodeJson: JSON.stringify({
        type: "status_item",
        label: "Goal",
        status: "active",
        detail: "2 loops left — ship step 6b",
      }),
    });
    const malformed = slotRow({
      slotId: "turn_progress",
      ownerId: "broken",
      nodeJson: "{invalid",
    });

    const projected = projectBlockUiSlots([tasksRow, malformed, goalRow]);
    expect(projected).toEqual([goalRow, tasksRow]);
    expect(projected.map((row) => renderUiNodeCompact(JSON.parse(row.nodeJson) as UiNode)).join(" · ")).toBe(
      "◐ Goal · 2 loops left — ship step 6b · ◐ Build feature · Implement UI slots · ✓ t2",
    );

    const afterRewind = [
      slotRow({ slotId: "turn_progress", ownerId: "tasks", nodeJson: JSON.stringify({ type: "empty" }) }),
      slotRow({ slotId: "turn_progress", ownerId: "goal", nodeJson: JSON.stringify({ type: "empty" }) }),
    ];
    expect(projectBlockUiSlots(afterRewind)).toEqual([]);
  });

  it("projects block-level ui slots in deterministic order and drops statusline, empty, and malformed rows", () => {
    const header = slotRow({
      slotId: "session_header",
      ownerId: "banner",
      nodeJson: JSON.stringify({ type: "badge", label: "Header" }),
    });
    const goal = slotRow({
      slotId: "turn_progress",
      ownerId: "goal",
      nodeJson: JSON.stringify({ type: "progress", label: "Build", current: 2, total: 5 }),
    });
    const inline = slotRow({
      slotId: "transcript_inline",
      ownerId: "patch",
      nodeJson: JSON.stringify({ type: "diff", before: "a", after: "b", label: "x.ts" }),
    });
    const sidebar = slotRow({
      slotId: "sidebar_panel",
      ownerId: "metrics",
      nodeJson: JSON.stringify({ type: "key_value", key: "queue", value: "0" }),
    });
    const rows = [
      sidebar,
      slotRow({
        slotId: "statusline_left",
        ownerId: "core",
        nodeJson: JSON.stringify({ type: "text", content: "hi" }),
      }),
      slotRow({ slotId: "turn_progress", ownerId: "empty", nodeJson: JSON.stringify({ type: "empty" }) }),
      slotRow({ slotId: "turn_progress", ownerId: "bad-json", nodeJson: "{" }),
      slotRow({ slotId: "turn_progress", ownerId: "bad-schema", nodeJson: JSON.stringify({ type: "bogus" }) }),
      inline,
      goal,
      header,
    ];
    expect(projectBlockUiSlots(rows)).toEqual([header, goal, inline, sidebar]);
  });
});

describe("Tea ui_slots projection", () => {
  it("keeps statusline_left compact and emits native ui_slot paint nodes for block slots", async () => {
    const callbacks = new Map<string, (delta: ShapeDeltaFrame) => void>();
    const sessionProvider = {
      on: () => undefined,
      off: () => undefined,
      subscribeLane: (request: { lane: string }, onDelta?: (delta: ShapeDeltaFrame) => void) => {
        if (onDelta !== undefined) callbacks.set(request.lane, onDelta);
        return () => undefined;
      },
    } as unknown as Client["sessionProvider"];
    const client = new Client(
      "/tmp/k",
      "/tmp/p",
      "s1",
      KernelDocument.bootstrap(new KernelRoot()),
      ProjectDocument.create("/tmp/p"),
      SessionDocument.create("s1", "/tmp/p"),
      sessionProvider,
      null,
      null,
      fakeRpc(),
    );
    const reader = createPaintReader();
    const tea = new Tea(client, (batch) => {
      for (const msg of batch) reader.apply(msg);
    });
    const emitSlots = (delta: ShapeDeltaFrame) => {
      const onDelta = callbacks.get("ui_slots");
      if (onDelta === undefined) throw new Error("ui_slots lane was not subscribed");
      onDelta(delta);
    };
    try {
      runInAction(() => {
        client.sessionRoot.statuslineLeft = `fallback${STATUSLINE_NOTE_SEP}base note`;
      });
      tea.flushPaint();
      expect(statuslineOf(reader).left).toBe("fallback");
      expect(statuslineOf(reader).note).toBe("base note");
      expect(uiSlotsOf(reader)).toEqual([]);

      const statusRow = slotRow({
        slotId: "statusline_left",
        ownerId: "core",
        nodeJson: JSON.stringify({ type: "text", content: `slot-left${STATUSLINE_NOTE_SEP}slot note` }),
      });
      const goalNode = {
        type: "stack",
        direction: "vertical",
        children: [
          { type: "progress", label: "Build", current: 1, total: 4, status: "active" },
          { type: "status_item", label: "Goal", status: "active", detail: "1 loop left" },
        ],
      };
      const goalRow = slotRow({
        slotId: "turn_progress",
        ownerId: "goal",
        nodeJson: JSON.stringify(goalNode),
      });
      const headerRow = slotRow({
        slotId: "session_header",
        ownerId: "banner",
        nodeJson: JSON.stringify({ type: "badge", label: "Live", tone: "success" }),
      });
      emitSlots({
        kind: "shape/delta",
        subscriptionId: "ui",
        offset: 1,
        upserts: [statusRow, goalRow, headerRow],
        deletes: [],
      });
      tea.flushPaint();
      expect(statuslineOf(reader).left).toBe("slot-left");
      expect(statuslineOf(reader).note).toBe("slot note");
      const mounted = uiSlotsOf(reader);
      expect(mounted).toHaveLength(2);
      expect(mounted[0]).toMatchObject({ slotId: "session_header", ownerId: "banner", nodeJson: headerRow.nodeJson });
      expect(mounted[1]).toMatchObject({ slotId: "turn_progress", ownerId: "goal", nodeJson: goalRow.nodeJson });
      const goalPaintRef = mounted[1];

      // Updating nodeJson patches the existing ui_slot paint node in place.
      const updatedGoalJson = JSON.stringify({
        type: "progress",
        label: "Build",
        current: 4,
        total: 4,
        status: "completed",
      });
      emitSlots({
        kind: "shape/delta",
        subscriptionId: "ui",
        offset: 2,
        upserts: [
          slotRow({
            slotId: "statusline_left",
            ownerId: "core",
            revision: 2,
            nodeJson: JSON.stringify({ type: "text", content: "slot-only" }),
          }),
          slotRow({
            slotId: "turn_progress",
            ownerId: "goal",
            revision: 2,
            nodeJson: updatedGoalJson,
          }),
        ],
        deletes: [],
      });
      tea.flushPaint();
      expect(statuslineOf(reader).left).toBe("slot-only");
      expect(statuslineOf(reader).note).toBe("");
      expect(uiSlotsOf(reader)[1]).toBe(goalPaintRef);
      expect(uiSlotsOf(reader)[1]?.nodeJson).toBe(updatedGoalJson);

      // Setting a block slot to empty removes its paint node cleanly.
      emitSlots({
        kind: "shape/delta",
        subscriptionId: "ui",
        offset: 3,
        upserts: [
          slotRow({
            slotId: "session_header",
            ownerId: "banner",
            revision: 2,
            nodeJson: JSON.stringify({ type: "empty" }),
          }),
        ],
        deletes: [],
      });
      tea.flushPaint();
      expect(uiSlotsOf(reader).map((node) => node.slotId)).toEqual(["turn_progress"]);

      // Deleting slots on rewind restores sessionRoot.statuslineLeft and removes all ui_slot nodes.
      emitSlots({
        kind: "shape/delta",
        subscriptionId: "ui",
        offset: 4,
        upserts: [],
        deletes: [statusRow.id, goalRow.id, headerRow.id],
      });
      tea.flushPaint();
      expect(statuslineOf(reader).left).toBe("fallback");
      expect(statuslineOf(reader).note).toBe("base note");
      expect(uiSlotsOf(reader)).toEqual([]);
    } finally {
      tea[Symbol.dispose]();
      await client[Symbol.asyncDispose]();
    }
  });
});
