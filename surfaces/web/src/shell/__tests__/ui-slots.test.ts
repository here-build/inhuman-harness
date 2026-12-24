// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UiSlotRow } from "@inhuman.tools/harness-contract";
import type { UiActionTarget, UiNode } from "@inhuman.tools/harness-core";
import {
  CompletionExpectation,
  CompletionJob,
  SessionDocument,
  SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
} from "@inhuman.tools/harness-model";
import { Tape } from "@inhuman.tools/harness-transcript";
import { TranscriptProvider, type TranscriptHost } from "@inhuman.tools/harness-transcript/context";
import { parseUiSlots, UI_SLOT_MAX_DEPTH, UI_SLOT_MAX_NODES } from "@inhuman.tools/harness-transcript/ui-slots";
import { FilePreviewProvider } from "@inhuman.tools/harness-ui";
import { UiNodeView } from "@inhuman.tools/harness-ui/blocks/ui-node-view";
import { observable, runInAction } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";

function slotRow(
  slotId: UiSlotRow["slotId"],
  ownerId: string,
  node: unknown,
  overrides: Partial<UiSlotRow> = {},
): UiSlotRow {
  return {
    id: `s1:${slotId}:${ownerId}`,
    kernelId: "k1",
    sessionId: "s1",
    slotId,
    ownerId,
    revision: 1,
    nodeJson: typeof node === "string" ? node : JSON.stringify(node),
    updatedAtMs: 1_000,
    ...overrides,
  };
}

function deepNode(depth: number): UiNode {
  let current: UiNode = { type: "text", content: "leaf" };
  for (let i = 1; i < depth; i += 1) {
    current = { type: "stack", direction: "vertical", children: [current] };
  }
  return current;
}

function wideNode(count: number): UiNode {
  return {
    type: "stack",
    direction: "vertical",
    children: Array.from({ length: count - 1 }, (_, index) => ({
      type: "text" as const,
      content: `item-${index}`,
    })),
  };
}

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(async () => {
  await act(async () => {
    mountedRoot?.unmount();
  });
  mountedRoot = null;
  mountedContainer?.remove();
  mountedContainer = null;
  vi.unstubAllGlobals();
});

async function mount(node: ReturnType<typeof createElement>): Promise<HTMLDivElement> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mountedContainer = document.createElement("div");
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  await act(async () => {
    mountedRoot!.render(node);
  });
  return mountedContainer;
}

describe("declarative ui_slots", () => {
  it("parses valid turn_progress task list and goal status rows while rejecting malformed, empty, or oversized nodes", () => {
    const tasksNode: UiNode = {
      type: "list",
      items: [
        { type: "status_item", label: "First task", status: "completed" },
        { type: "status_item", label: "Second task", status: "active", detail: "in progress" },
      ],
    };
    const goalNode: UiNode = {
      type: "status_item",
      label: "Goal",
      status: "exhausted",
      detail: "0 loops left · Ship",
    };
    const rows: UiSlotRow[] = [
      slotRow("turn_progress", "tasks", tasksNode),
      slotRow("turn_progress", "goal", goalNode),
      slotRow("turn_progress", "bad-json", "{not json"),
      slotRow("turn_progress", "bad-schema", { type: "unknown" }),
      slotRow("turn_progress", "empty", { type: "empty" }),
      slotRow("turn_progress", "too-deep", deepNode(UI_SLOT_MAX_DEPTH + 1)),
      slotRow("turn_progress", "too-wide", wideNode(UI_SLOT_MAX_NODES + 1)),
      slotRow("turn_progress", "blank-action", {
        type: "action",
        label: "Broken",
        target: { type: "plugin_invoke", plugin: "  ", action: "run" },
      }),
      slotRow("session_header", "other-slot", { type: "badge", label: "Header" }),
    ];

    const parsed = parseUiSlots(rows, "turn_progress");
    expect(parsed.map((slot) => slot.ownerId)).toEqual(["goal", "tasks"]);
    expect(parsed[0]?.node).toEqual(goalNode);
    expect(parsed[1]?.node).toEqual(tasksNode);
    expect(parseUiSlots(undefined, "turn_progress")).toEqual([]);
  });

  it("renders turn_progress slots through UiNodeView and dispatches plugin_invoke and approval_decide actions", async () => {
    const actions: UiActionTarget[] = [];
    const pluginTarget: UiActionTarget = {
      type: "plugin_invoke",
      plugin: "tasks",
      action: "complete",
      args_json: JSON.stringify({ taskId: "t1" }),
    };
    const approvalTarget: UiActionTarget = {
      type: "approval_decide",
      approval_id: "appr-1",
      decision: "allow_once",
    };
    const node: UiNode = {
      type: "stack",
      direction: "horizontal",
      gap: "tight",
      children: [
        { type: "status_item", label: "Goal", status: "blocked", detail: "awaiting approval" },
        { type: "action", label: "Complete", target: pluginTarget },
        { type: "action", label: "Allow once", target: approvalTarget, tone: "success" },
      ],
    };

    const el = await mount(
      createElement(UiNodeView, {
        node,
        onAction: (target) => actions.push(target),
      }),
    );

    expect(el.textContent).toContain("Goal");
    expect(el.textContent).toContain("awaiting approval");
    const buttons = [...el.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Complete", "Allow once"]);

    await act(async () => {
      buttons[0]?.click();
      buttons[1]?.click();
    });

    expect(actions).toEqual([pluginTarget, approvalTarget]);
  });

  it("reflects atomic ui_slots rewinds in Tape immediately without synthetic events", async () => {
    const expectation = new CompletionExpectation({ connectionId: "test" });
    expectation.responseText = "Working";
    const speech = new CompletionJob({ expectation });
    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      queue: [],
      doneWork: [speech],
      reducerExited: true,
    });
    turn.pushChild(speech);
    const root = new SessionRoot({ sessionId: "s1", path: "/tmp/web" });
    root.head = turn;
    const doc = SessionDocument.bootstrap(root);

    const store = observable<{ uiSlots: UiSlotRow[] }>({
      uiSlots: [
        slotRow(
          "turn_progress",
          "tasks",
          {
            type: "list",
            items: [
              { type: "status_item", label: "Sidebar task", status: "active" },
              { type: "status_item", label: "Follow-up", status: "completed" },
            ],
          },
          { revision: 2 },
        ),
        slotRow("session_header", "goal", {
          type: "badge",
          label: "Ship declarative slots",
          tone: "info",
        }),
      ],
    });
    const dispatched: UiActionTarget[] = [];
    const host: TranscriptHost = {
      session: { root },
      project: null,
      kernel: { root: { projects: {}, sessions: {} } as never },
      link: null,
      attaching: false,
      requestedTarget: { kind: "session", sessionId: "s1" },
      projects: new Map(),
      get uiSlots() {
        return store.uiSlots;
      },
      onUiAction: (target) => dispatched.push(target),
      peek: async () => {
        throw new Error("peek unavailable");
      },
    };

    try {
      const el = await mount(
        createElement(
          FilePreviewProvider,
          { resetKey: "s1" },
          createElement(TranscriptProvider, { host }, createElement(Tape)),
        ),
      );
      expect(el.querySelector('[data-slot-id="session_header"]')?.textContent).toContain("Ship declarative slots");
      expect(el.querySelector('[data-slot-id="turn_progress"]')?.textContent).toContain("Follow-up");

      // Rewind by replacing the slot row with its earlier snapshot.
      await act(async () => {
        runInAction(() => {
          store.uiSlots = [
            slotRow(
              "turn_progress",
              "tasks",
              {
                type: "status_item",
                label: "Sidebar task",
                status: "pending",
              },
              { revision: 1 },
            ),
          ];
        });
      });

      expect(el.querySelector('[data-slot-id="session_header"]')).toBeNull();
      const progressText = el.querySelector('[data-slot-id="turn_progress"]')?.textContent ?? "";
      expect(progressText).toContain("Sidebar task");
      expect(progressText).not.toContain("Follow-up");

      // Removing all rows leaves zero slot region markup.
      await act(async () => {
        runInAction(() => {
          store.uiSlots = [];
        });
      });
      expect(el.querySelector("[data-slot-id]")).toBeNull();
      expect(dispatched).toEqual([]);
    } finally {
      doc.destroy();
    }
  });
});
