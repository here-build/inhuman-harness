// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ShapeDeltaFrame, ShapeSubscribeFrame } from "@inhuman.tools/harness-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DialProvider } from "../../client/context.js";
import { Dial } from "../../client/dial.js";
import { ProjectTabs } from "../project-tabs.js";
import { SessionRail } from "../rail-sessions.js";

const peer = vi.hoisted(() => {
  const subs = new Map<
    string,
    { readonly frame: ShapeSubscribeFrame; readonly onDelta: (delta: ShapeDeltaFrame) => void }
  >();
  const rooms: string[] = [];

  class FakeRoomConnection {
    readonly awareness = {
      setLocalState: vi.fn(),
      setLocalStateField: vi.fn(),
      getLocalState: vi.fn(() => null),
      on: vi.fn(),
      off: vi.fn(),
    };
    shouldConnect = true;
    wsconnected = true;
    constructor(
      _origin: string,
      readonly roomname: string,
      readonly doc: unknown,
      readonly options: { readonly subscribeRoomNodes?: boolean } = {},
    ) {
      rooms.push(roomname);
    }
    subscribeLane(frame: ShapeSubscribeFrame, onDelta: (delta: ShapeDeltaFrame) => void): () => void {
      subs.set(frame.lane, { frame, onDelta });
      return () => {
        subs.delete(frame.lane);
      };
    }
    asShapeTransport() {
      return {
        subscribe: (frame: ShapeSubscribeFrame, onDelta: (delta: ShapeDeltaFrame) => void) =>
          this.subscribeLane(frame, onDelta),
      };
    }
    on(): void {}
    off(): void {}
  }

  return { subs, rooms, RoomConnection: FakeRoomConnection };
});

vi.mock("@inhuman.tools/harness-peer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@inhuman.tools/harness-peer")>();
  return {
    ...actual,
    KERNEL_DOC_GUID: "harness:kernel",
    SessionDocument: { connect: vi.fn(() => ({ awareness: {}, root: {} })) },
    publishKernelSeat: vi.fn(),
    publishRevalidationDemand: vi.fn(),
    bindRoomAwareness: vi.fn(() => vi.fn()),
    detachLocalPresence: vi.fn(),
    destroyRoomConnection: vi.fn(),
    waitForSync: vi.fn(async () => undefined),
    createDoc: vi.fn((opts?: { guid?: string }) => ({ guid: opts?.guid ?? "doc", destroy: vi.fn() })),
    RoomConnection: peer.RoomConnection,
  };
});

describe("wave 4B-1 LiveShape rail and project tabs (#38)", () => {
  const roots: Root[] = [];
  const dials: Dial[] = [];

  beforeEach(() => {
    peer.subs.clear();
    peer.rooms.length = 0;
  });

  afterEach(async () => {
    await act(async () => {
      for (const root of roots.splice(0)) root.unmount();
    });
    for (const dial of dials.splice(0)) dial.close();
    document.body.innerHTML = "";
  });

  it("renders OverviewSessions and ProjectTabs pulses from LiveShapes without opening project rooms", async () => {
    const dial = new Dial("ws://localhost", { snapshotStore: null });
    dials.push(dial);
    await dial.follow({ kind: "kernel" });

    const projectsSub = peer.subs.get("projects")!;
    projectsSub.onDelta({
      kind: "shape/delta",
      subscriptionId: projectsSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          projectId: "/work/alpha",
          kernelId: "local",
          title: "Alpha",
          kind: "local",
          workspacePath: "/work/alpha",
          defaultPermissionMode: "manual",
          authorizationJson: "",
          repoAuthorizationJson: "",
          policyWarningsJson: "[]",
          kvsJson: "{}",
          lastUsedModelJson: "{}",
          enabledPluginsJson: "[]",
          pluginConfigsJson: "{}",
          botsRosterJson: "{}",
          trusted: true,
          contentHash: null,
          revision: 1,
          updatedAtMs: 1,
        },
        {
          projectId: "/work/beta",
          kernelId: "local",
          title: "Beta",
          kind: "local",
          workspacePath: "/work/beta",
          defaultPermissionMode: "manual",
          authorizationJson: "",
          repoAuthorizationJson: "",
          policyWarningsJson: "[]",
          kvsJson: "{}",
          lastUsedModelJson: "{}",
          enabledPluginsJson: "[]",
          pluginConfigsJson: "{}",
          botsRosterJson: "{}",
          trusted: true,
          contentHash: null,
          revision: 1,
          updatedAtMs: 1,
        },
      ],
      deletes: [],
    });

    const recentSub = peer.subs.get("recent_sessions")!;
    recentSub.onDelta({
      kind: "shape/delta",
      subscriptionId: recentSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          sessionId: "s-alpha",
          kernelId: "local",
          projectId: "/work/alpha",
          title: "Alpha Ask",
          workspacePath: "/work/alpha",
          mode: "assistant",
          permissionMode: "manual",
          running: true,
          headTurnId: "t-1",
          parentSessionId: null,
          parentCallId: null,
          depth: 0,
          revision: 1,
          createdAtMs: 100,
          lastActiveAtMs: 500,
          archivedAtMs: null,
        },
        {
          sessionId: "s-beta",
          kernelId: "local",
          projectId: "/work/beta",
          title: "Beta Run",
          workspacePath: "/work/beta",
          mode: "assistant",
          permissionMode: "manual",
          running: true,
          headTurnId: "t-2",
          parentSessionId: null,
          parentCallId: null,
          depth: 0,
          revision: 1,
          createdAtMs: 200,
          lastActiveAtMs: 400,
          archivedAtMs: null,
        },
        {
          sessionId: "s-child",
          kernelId: "local",
          projectId: "/work/beta",
          title: "Subagent Hidden",
          workspacePath: "/work/beta",
          mode: "assistant",
          permissionMode: "manual",
          running: true,
          headTurnId: "t-3",
          parentSessionId: "s-beta",
          parentCallId: "call-1",
          depth: 1,
          revision: 1,
          createdAtMs: 210,
          lastActiveAtMs: 450,
          archivedAtMs: null,
        },
      ],
      deletes: [],
    });

    const approvalsSub = peer.subs.get("pending_approvals")!;
    approvalsSub.onDelta({
      kind: "shape/delta",
      subscriptionId: approvalsSub.frame.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          approvalId: "ask-1",
          kernelId: "local",
          sessionId: "s-alpha",
          turnId: "t-1",
          kind: "ask",
          object: "shell",
          summary: "npm test",
          createdAtMs: 300,
        },
        {
          approvalId: "ack-1",
          kernelId: "local",
          sessionId: "s-beta",
          turnId: "t-2",
          kind: "ack",
          object: "shell",
          summary: "echo ok",
          createdAtMs: 301,
        },
      ],
      deletes: [],
    });

    expect(peer.rooms).toEqual(["kernel"]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(DialProvider, {
          dial,
          children: createElement(
            "div",
            null,
            createElement(ProjectTabs, {
              go: vi.fn(),
              pane: { kind: "overview" },
              onBrowseBots: vi.fn(),
              onMint: vi.fn(),
            }),
            createElement(SessionRail, {
              go: vi.fn(),
              pane: { kind: "overview" },
              selectedSessionId: null,
              onMint: vi.fn(),
            }),
          ),
        }),
      );
    });

    const text = container.textContent;
    expect(text).toContain("Alpha Ask");
    expect(text).toContain("Beta Run");
    expect(text).not.toContain("Subagent Hidden");
    const runningLight = container.querySelector('[aria-label="running"]');
    expect(runningLight).not.toBeNull();
    expect(runningLight?.querySelectorAll(".rail-light-dot").length).toBe(4);
    expect(container.querySelector('[data-state="waiting-for-you"]')).not.toBeNull();
    expect(text).toContain("1");
  });
});
