// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectRow, SessionSummaryRow } from "@inhuman.tools/harness-contract";
import { SessionDocument } from "@inhuman.tools/harness-model";
import {
  KernelProjectionView,
  LiveShape,
  type ActiveSessionIndexName,
  type GrantIndexName,
  type PendingApprovalIndexName,
  type ProjectIndexName,
  type RecentSessionIndexName,
  type ScmResourceIndexName,
} from "@inhuman.tools/scope-plane";
import { runInAction } from "mobx";
import { userEvent, within } from "storybook/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FileSidebar } from "../file-sidebar.js";
import { projectHref, sessionHref } from "../path.js";
import { ProjectTabs } from "../project-tabs.js";
import { SessionRail } from "../rail-sessions.js";

const state = vi.hoisted(() => ({ dial: null as unknown }));
vi.mock("../../client/context.js", () => ({ useDial: () => state.dial }));

let container: HTMLDivElement;
let root: Root;

function makeProjectRow(path: string, botsRoster: Record<string, string> = {}): ProjectRow {
  return {
    projectId: path,
    kernelId: "local",
    title: "",
    kind: "local",
    workspacePath: path,
    defaultPermissionMode: "manual",
    authorizationJson: "",
    repoAuthorizationJson: "",
    policyWarningsJson: "[]",
    kvsJson: "{}",
    lastUsedModelJson: "{}",
    enabledPluginsJson: "[]",
    pluginConfigsJson: "{}",
    botsRosterJson: JSON.stringify(botsRoster),
    trusted: true,
    contentHash: null,
    revision: 1,
    updatedAtMs: 0,
  };
}

function makeSessionRow(
  sessionId: string,
  path: string,
  overrides: Partial<SessionSummaryRow> = {},
): SessionSummaryRow {
  return {
    sessionId,
    kernelId: "local",
    projectId: path,
    title: "",
    workspacePath: path,
    mode: "assistant",
    permissionMode: "manual",
    running: false,
    headTurnId: null,
    parentSessionId: null,
    parentCallId: null,
    depth: 0,
    revision: 1,
    createdAtMs: 0,
    lastActiveAtMs: 0,
    archivedAtMs: null,
    pendingApprovalCount: 0,
    isActive: false,
    ...overrides,
  };
}

function makeTestDial(paths: readonly string[], sessions: readonly SessionSummaryRow[] = []) {
  const kernelMeta = new LiveShape<string, any>((row) => row.id);
  const projectRows = new LiveShape<string, ProjectRow, ProjectRow, ProjectIndexName>((row) => row.projectId, {
    indexes: { workspacePath: (row) => row.workspacePath, kind: (row) => row.kind },
  });
  const connections = new LiveShape<string, any>((row) => row.id);
  const activeSessions = new LiveShape<string, SessionSummaryRow, SessionSummaryRow, ActiveSessionIndexName>(
    (row) => row.sessionId,
    {
      indexes: {
        projectId: (row) => row.projectId,
        workspacePath: (row) => row.workspacePath,
        parentSessionId: (row) => row.parentSessionId,
      },
    },
  );
  const recentSessions = new LiveShape<string, SessionSummaryRow, SessionSummaryRow, RecentSessionIndexName>(
    (row) => row.sessionId,
    {
      indexes: {
        projectId: (row) => row.projectId,
        workspacePath: (row) => row.workspacePath,
      },
    },
  );
  const pendingApprovals = new LiveShape<string, any, any, PendingApprovalIndexName>((row) => row.approvalId, {
    indexes: { sessionId: (row) => row.sessionId },
  });
  const grants = new LiveShape<string, any, any, GrantIndexName>((row) => row.id, {
    indexes: { scope: (row) => row.scope, sessionId: (row) => row.sessionId, kind: (row) => row.kind },
  });
  const scmResources = new LiveShape<string, any, any, ScmResourceIndexName>((row) => row.id, {
    indexes: { kind: (row) => row.kind, scope: (row) => row.scope, scopeId: (row) => row.scopeId },
  });

  kernelMeta.applyDelta({
    kind: "shape/delta",
    subscriptionId: kernelMeta.subscriptionId,
    offset: 1,
    reset: true,
    upserts: [
      {
        id: "local",
        kernelId: "local",
        defaultModel: "",
        permissionMode: "manual",
        enabledPluginsJson: "[]",
        kvsJson: "{}",
        remoteStatusJson: "",
        policyWarningsJson: "[]",
        projectionJson: "{}",
        updatedAtMs: 0,
      },
    ],
    deletes: [],
  });
  projectRows.applyDelta({
    kind: "shape/delta",
    subscriptionId: projectRows.subscriptionId,
    offset: 1,
    reset: true,
    upserts: paths.map((p) => makeProjectRow(p)),
    deletes: [],
  });
  recentSessions.applyDelta({
    kind: "shape/delta",
    subscriptionId: recentSessions.subscriptionId,
    offset: 1,
    reset: true,
    upserts: [...sessions],
    deletes: [],
  });

  const kernelView = new KernelProjectionView({
    kernelMeta: kernelMeta.asReadonly(),
    projects: projectRows.asReadonly(),
    connections: connections.asReadonly(),
    activeSessions: activeSessions.asReadonly(),
    recentSessions: recentSessions.asReadonly(),
    pendingApprovals: pendingApprovals.asReadonly(),
    grants: grants.asReadonly(),
    scmResources: scmResources.asReadonly(),
  });

  return {
    kernelConnected: true,
    kernelView,
    projectRows: projectRows.asReadonly(),
    activeSessions: activeSessions.asReadonly(),
    recentSessions: recentSessions.asReadonly(),
    pendingApprovals: pendingApprovals.asReadonly(),
    projectViewFor: (pathOrId: string) => kernelView.projectFor(pathOrId),
    session: null as SessionDocument | null,
    link: null,
    requestedTarget: { kind: "kernel" },
    setProjects(nextPaths: readonly string[]) {
      projectRows.applyDelta({
        kind: "shape/delta",
        subscriptionId: projectRows.subscriptionId,
        offset: 2,
        reset: true,
        upserts: nextPaths.map((p) => makeProjectRow(p)),
        deletes: [],
      });
    },
    upsertSessions(rows: readonly SessionSummaryRow[], deletes: readonly string[] = []) {
      recentSessions.applyDelta({
        kind: "shape/delta",
        subscriptionId: recentSessions.subscriptionId,
        offset: 2,
        reset: false,
        upserts: [...rows],
        deletes: [...deletes],
      });
    },
  };
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function type(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function railWorld() {
  const sessions = Array.from({ length: 9 }, (_, index) =>
    makeSessionRow(`s${index}`, "/work", {
      title: index === 0 ? "Autumn campaign launch" : `Session ${index}`,
      lastActiveAtMs: index,
      headTurnId: `t${index}`,
    }),
  );
  state.dial = makeTestDial(["/work"], sessions);
}

async function renderRail(kind: "overview" | "project", go = vi.fn(), onMint = vi.fn()) {
  await act(async () => {
    root.render(
      createElement(SessionRail, {
        pane: kind === "overview" ? { kind } : { kind, path: "/work" },
        selectedSessionId: "s0",
        go,
        onMint,
      }),
    );
  });
}

describe("session navigation migration", () => {
  it.each([
    ["overview", false],
    ["project", false],
    ["overview", true],
    ["project", true],
  ] as const)("updates the selected %s row title without remounting (attached: %s)", async (kind, attached) => {
    const dial = makeTestDial(
      ["/work"],
      [makeSessionRow("s0", "/work", { title: "Original title", lastActiveAtMs: Date.now() })],
    );
    const session = attached ? SessionDocument.create("s0", "/work") : null;
    if (session != null) {
      runInAction(() => {
        session.root.manualTitle = "Original title";
      });
    }
    dial.session = session;
    state.dial = dial;
    try {
      await renderRail(kind);
      expect(container.querySelector("a")?.textContent).toContain("Original title");
      await act(async () => {
        runInAction(() => {
          if (session != null) session.root.manualTitle = "Updated title";
          else
            dial.upsertSessions([
              makeSessionRow("s0", "/work", { title: "Updated title", lastActiveAtMs: Date.now() }),
            ]);
        });
      });
      expect(container.querySelector("a")?.textContent).toContain("Updated title");
    } finally {
      await act(async () => root.unmount());
      session?.destroy();
    }
  });

  it.each(["overview", "project"] as const)(
    "adds and removes %s sessions live before metadata arrives",
    async (kind) => {
      const dial = makeTestDial(["/work"]);
      state.dial = dial;
      try {
        await renderRail(kind);
        expect(container.querySelectorAll("a")).toHaveLength(0);
        await act(async () => {
          dial.upsertSessions([makeSessionRow("new", "/work")]);
        });
        expect(container.querySelectorAll("a")).toHaveLength(0);
        await act(async () => {
          dial.upsertSessions([makeSessionRow("new", "/work", { title: "First message", headTurnId: "t1" })]);
        });
        expect(container.querySelector("a")?.textContent).toContain("First message");
        await act(async () => {
          dial.upsertSessions([], ["new"]);
        });
        expect(container.querySelectorAll("a")).toHaveLength(0);
      } finally {
        await act(async () => root.unmount());
      }
    },
  );

  it.each(["overview", "project"] as const)(
    "labels the %s search and supports filtering and clearing",
    async (kind) => {
      railWorld();
      await renderRail(kind);
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      const label = container.querySelector("label")!;
      expect(label.textContent).toBe("Filter sessions");
      expect(label.htmlFor).toBe(input.id);
      expect(container.querySelectorAll("a")).toHaveLength(9);
      await type(input, "Autumn");
      expect(container.querySelectorAll("a")).toHaveLength(1);
      expect(container.querySelector("a")?.textContent).toContain("Autumn campaign launch");
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(input.value).toBe("");
      expect(container.querySelectorAll("a")).toHaveLength(9);
    },
  );

  it("retains real links, modified-click browser behavior, selection and independent creation", async () => {
    railWorld();
    const go = vi.fn();
    const onMint = vi.fn();
    await renderRail("project", go, onMint);
    const row = container.querySelector<HTMLAnchorElement>('a[aria-current="page"]')!;
    expect(row.getAttribute("href")).toBe(sessionHref("/work", "s0"));
    expect(row.classList.contains("rail-session-row")).toBe(true);
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(row.classList.contains("label")).toBe(false);
    await act(async () => row.focus());
    expect(document.activeElement).toBe(row);
    for (const modifier of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, [modifier]: true });
      await act(async () => {
        row.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(go).not.toHaveBeenCalled();
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      row.dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
    expect(go).toHaveBeenCalledExactlyOnceWith(sessionHref("/work", "s0"));
    const create = container.querySelector<HTMLButtonElement>('button[aria-label="New session in work"]')!;
    await act(async () => create.focus());
    expect(document.activeElement).toBe(create);
    await act(async () => create.click());
    expect(onMint).toHaveBeenCalledExactlyOnceWith("/work");
    expect(go).toHaveBeenCalledTimes(1);
  });
});

describe("file preview recovery", () => {
  it("announces quiet loading and lets a failed request be retried without losing close", async () => {
    let finish!: (response: Response) => void;
    const fetch = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce(
        new Response(new TextEncoder().encode("Recovered notes"), { headers: { "x-harness-file": "1" } }),
      );
    vi.stubGlobal("fetch", fetch);
    const close = vi.fn();
    await act(async () => {
      root.render(
        createElement(FileSidebar, {
          file: { path: "notes.txt", label: "notes.txt" },
          projectPath: "/work",
          onClose: close,
        }),
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Opening…");
    expect(container.querySelector(".file-sidebar-body")?.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    await act(async () => finish(new Response("", { status: 404 })));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("File not found.");
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Try again")!;
    await act(async () => retry.click());
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(container.querySelector("pre")?.textContent).toBe("Recovered notes");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector(".file-sidebar-body")?.getAttribute("aria-busy")).toBe("false");
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close file"]')!.click());
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("project tabs and menu", () => {
  const path = "/work/precision";
  let user: ReturnType<typeof userEvent.setup>;
  let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    user = userEvent.setup({ document });
    writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
    state.dial = makeTestDial([path], [makeSessionRow("s1", path, { title: "Session 1", headTurnId: "t1" })]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function renderTabs(projectSessions?: ReadonlyMap<string, string>) {
    const go = vi.fn();
    const onMint = vi.fn();
    await act(async () => {
      root.render(
        createElement(ProjectTabs, {
          pane: { kind: "project", path },
          projectSessions,
          go,
          onMint,
          onBrowseBots: vi.fn(),
          onAdd: vi.fn(),
        }),
      );
    });
    return { go, onMint };
  }

  const trigger = () => within(container).getByRole("button", { name: "precision menu" });
  const item = (name: string) => within(document.body).getByRole("menuitem", { name });
  const popup = () => document.body.querySelector<HTMLElement>(".gp-native-popover");
  const settleFocus = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

  it("handles remembered session links, modifier clicks, remote Add omission, and live MobX projects", async () => {
    for (const [sessionId, expectedHref] of [
      [undefined, projectHref(path)],
      ["s1", sessionHref(path, "s1")],
      ["missing", projectHref(path)],
    ] as const) {
      const { go, onMint } = await renderTabs(sessionId === undefined ? undefined : new Map([[path, sessionId]]));
      const link = within(container).getByRole("link", { name: "precision" });
      expect(link.getAttribute("href")).toBe(expectedHref);
      for (const modifier of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) {
        const event = new MouseEvent("click", { bubbles: true, cancelable: true, [modifier]: true });
        await act(async () => {
          link.dispatchEvent(event);
        });
        expect(event.defaultPrevented).toBe(false);
      }
      expect(go).not.toHaveBeenCalled();
      const plain = new MouseEvent("click", { bubbles: true, cancelable: true });
      await act(async () => {
        link.dispatchEvent(plain);
      });
      expect(plain.defaultPrevented).toBe(true);
      expect(go).toHaveBeenCalledExactlyOnceWith(expectedHref);
      expect(onMint).not.toHaveBeenCalled();
    }

    await act(async () => {
      root.render(
        createElement(ProjectTabs, {
          pane: { kind: "project", path },
          go: vi.fn(),
          onMint: vi.fn(),
          onBrowseBots: vi.fn(),
        }),
      );
    });
    expect(within(container).queryByRole("button", { name: "Add" })).toBeNull();

    const liveDial = makeTestDial([path]);
    const emptyPath = "/work/empty-project";
    state.dial = liveDial;
    await act(async () => {
      root.render(
        createElement(ProjectTabs, {
          pane: { kind: "overview" },
          go: vi.fn(),
          onMint: vi.fn(),
          onBrowseBots: vi.fn(),
          onAdd: vi.fn(),
          adding: true,
        }),
      );
    });
    expect(within(container).getByRole<HTMLButtonElement>("button", { name: "Add" }).disabled).toBe(true);
    expect(within(container).queryByRole("link", { name: "empty-project" })).toBeNull();
    await act(async () => {
      liveDial.setProjects([path, emptyPath]);
    });
    expect(within(container).getByRole("link", { name: "empty-project" }).getAttribute("href")).toBe(
      projectHref(emptyPath),
    );
  });

  it("handles New session minting and Copy path pending/600ms Copied/retry/dismiss cleanup", async () => {
    const { go, onMint } = await renderTabs();
    await act(async () => trigger().focus());
    await act(async () => user.keyboard("{ArrowDown}{ArrowDown}{Enter}"));
    expect(onMint).toHaveBeenCalledExactlyOnceWith(path);
    expect(go).not.toHaveBeenCalled();
    expect(popup()).toBeNull();
    await settleFocus();
    expect(document.activeElement).toBe(trigger());

    let finish!: () => void;
    writeText.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () => user.click(trigger()));
    await act(async () => user.click(item("Copy path")));
    expect(item("Copy path").getAttribute("aria-disabled")).toBe("true");
    expect(popup()).not.toBeNull();

    vi.useFakeTimers();
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(popup()).not.toBeNull();
    await act(async () => finish());
    expect(item("Copied")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(599);
    });
    expect(popup()).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(popup()).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(40);
    });
    expect(document.activeElement).toBe(trigger());
    vi.useRealTimers();

    writeText.mockRejectedValueOnce(new Error("Permission denied"));
    await act(async () => user.click(trigger()));
    await act(async () => user.click(item("Copy path")));
    expect(within(document.body).getByRole("alert").textContent).toContain("Could not copy path");
    await act(async () => user.click(item("Copy path")));
    expect(item("Copied")).toBeTruthy();

    let staleFinish!: () => void;
    writeText.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          staleFinish = resolve;
        }),
    );
    await act(async () => user.keyboard("{Escape}"));
    await settleFocus();
    await act(async () => user.click(trigger()));
    await act(async () => user.click(item("Copy path")));
    await act(async () => user.keyboard("{Escape}"));
    await settleFocus();
    await act(async () => user.click(trigger()));
    await act(async () => staleFinish());
    expect(item("Copy path")).toBeTruthy();
  });
});
