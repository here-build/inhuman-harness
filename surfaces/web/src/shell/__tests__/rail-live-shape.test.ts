// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { runInAction } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DialProvider } from "../../client/context.js";
import { Dial } from "../../client/dial.js";
import { ProjectTabs } from "../project-tabs.js";
import { SessionRail } from "../rail-sessions.js";

describe("wave 4B-1 LiveShape rail and project tabs (#38)", () => {
  const roots: Root[] = [];
  const dials: Dial[] = [];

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

    runInAction(() => {
      dial.kernel = {
        awareness: {},
        root: {
          projects: { "/work/alpha": "", "/work/beta": "" },
          sessions: {},
          botsRoster: {},
        },
      } as never;

      dial.recentSessions.applyDelta({
        kind: "shape/delta",
        subscriptionId: dial.recentSessions.subscriptionId,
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

      dial.pendingApprovals.applyDelta({
        kind: "shape/delta",
        subscriptionId: dial.pendingApprovals.subscriptionId,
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
    });

    expect(dial.projects.size).toBe(0);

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
