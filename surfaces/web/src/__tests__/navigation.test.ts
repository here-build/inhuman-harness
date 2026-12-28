// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionSummaryRow } from "@inhuman.tools/harness-contract";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { makeObservable, observable, runInAction } from "mobx";
import { userEvent, within } from "storybook/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppRouter } from "../app.js";
import type { Dial } from "../client/dial.js";
import { resetNewSessions } from "../shell/new-session.js";
import { looseSessionHref, projectHref, sessionHref, type RouteTarget } from "../shell/path.js";

// Keep the actual router, context, layout, Composer, Tape, and title handling.
// Only model traversal is replaced: these fixtures are plain observable Dial
// snapshots rather than live SessionDocument instances, and never open a websocket.
vi.mock("@inhuman.tools/harness-transcript/tape-read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@inhuman.tools/harness-transcript/tape-read")>();
  return {
    ...actual,
    tapeCells: (root: { sessionId: string }) => [
      { kind: "user", id: `${root.sessionId}:prompt`, text: `Transcript for ${root.sessionId}` },
    ],
  };
});

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  return { promise, resolve, reject };
}

const projectPath = "/work/navigation";
const sessionTarget = (sessionId: string, path = projectPath): RouteTarget => ({
  kind: "project-session",
  path,
  sessionId,
});

function sessionSnapshot(sessionId: string) {
  return {
    root: {
      uuid: `root:${sessionId}`,
      sessionId,
      path: projectPath,
      title: `Session ${sessionId}`,
      activity: { kind: "idle" as const },
      autoModeProblems: {},
      kvs: {},
      findRunningTurn: () => null,
      agent: { spec: { name: "", adoptNamedRecipe: vi.fn() } },
    },
  };
}

/** Mirror Dial's atomic commit: a pending/failed target never replaces the
 * visible resources, but immediately revokes the old session's action port. */
class NavigationDial {
  kernelConnected = true;
  readonly kernelView = observable({
    projects: { [projectPath]: "" } as Record<string, string>,
    projectPaths: [projectPath] as string[],
    sessionsById: {
      alpha: { title: "Session alpha", status: "reading", lastPrompt: "" },
      beta: { title: "Session beta", status: "reading", lastPrompt: "" },
    } as Record<string, unknown>,
    botsRoster: {} as Record<string, string>,
    kvs: {} as Record<string, string>,
    defaultPermissionMode: "manual",
    approvalAskThrottleMs: 0,
    drivers: {} as Record<string, unknown>,
    commands: {} as Record<string, unknown>,
    // Something is connected, so the frame is the workspace and not the first-run splash.
    connections: { chatgpt: { id: "chatgpt", driver: { name: "chatgpt", abilityClaim: ["completion"] } } } as Record<
      string,
      unknown
    >,
    pluginTool: () => undefined,
  });
  readonly projectMap = new Map<
    string,
    {
      path: string;
      projectId: string;
      sessions: SessionSummaryRow[];
      botsRoster: Record<string, string>;
      kvs: Record<string, string>;
      defaultPermissionMode: string;
      commands: Record<string, unknown>;
    }
  >([
    [
      projectPath,
      {
        path: projectPath,
        projectId: projectPath,
        sessions: [
          {
            sessionId: "alpha",
            kernelId: "local",
            projectId: projectPath,
            title: "Session alpha",
            workspacePath: projectPath,
            mode: "assistant",
            permissionMode: "manual",
            running: false,
            headTurnId: "t1",
            parentSessionId: null,
            parentCallId: null,
            depth: 0,
            revision: 1,
            createdAtMs: 1,
            lastActiveAtMs: Number.NaN,
            archivedAtMs: null,
            pendingApprovalCount: 0,
            isActive: false,
          },
          {
            sessionId: "beta",
            kernelId: "local",
            projectId: projectPath,
            title: "Session beta",
            workspacePath: projectPath,
            mode: "assistant",
            permissionMode: "manual",
            running: false,
            headTurnId: "t2",
            parentSessionId: null,
            parentCallId: null,
            depth: 0,
            revision: 1,
            createdAtMs: 2,
            lastActiveAtMs: Number.NaN,
            archivedAtMs: null,
            pendingApprovalCount: 0,
            isActive: false,
          },
        ],
        botsRoster: {},
        kvs: {},
        defaultPermissionMode: "manual",
        commands: {},
      },
    ],
  ]);
  projectView: (typeof this.projectMap extends Map<string, infer V> ? V : never) | null = null;
  projectViewFor(pathOrId: string) {
    return this.projectMap.get(pathOrId) ?? null;
  }
  readonly local = null;
  readonly kernelMeta = { list: [] as unknown[], synced: false, size: 0 };
  readonly projectRows = { list: [] as unknown[], synced: false, size: 0 };
  readonly connections = { list: [] as unknown[], synced: false, size: 0 };
  readonly activeSessions = { list: [] as SessionSummaryRow[], synced: false, size: 0 };
  readonly recentSessions = observable({
    list: [...this.projectMap.get(projectPath)!.sessions] as SessionSummaryRow[],
    synced: true,
    size: 2,
  });
  readonly childSessions = { list: [] as unknown[], synced: false, size: 0 };
  readonly pendingApprovals = { list: [] as unknown[], synced: false, size: 0 };
  readonly grants = { list: [] as unknown[], synced: false, size: 0 };
  readonly scmResources = { list: [] as unknown[], synced: false, size: 0 };
  readonly blobPort = () => null;
  readonly visualPort = () => null;
  session: ReturnType<typeof sessionSnapshot> | null = null;
  attachedSessionId: string | null = null;
  target: RouteTarget = { kind: "kernel" };
  requestedTarget: RouteTarget = { kind: "kernel" };
  attaching = true;
  link: { kind: string } | null = null;
  readonly request = vi.fn<(_method: string, _params: unknown) => Promise<{ ok: boolean }>>(async () => ({
    ok: true,
  }));
  readonly createSession = vi.fn(async (input: unknown) => {
    await this.request("runtime.sessions.create", input);
    return { sessionId: "minted-1" };
  });
  readonly runtime = {
    turns: {
      start: (params: unknown) => this.request("runtime.turns.start", params),
      continue: (params: unknown) => this.request("runtime.turns.continue", params),
      cancel: (params: unknown) => this.request("runtime.turns.cancel", params),
    },
    policy: {
      setMode: (params: unknown) => this.request("runtime.policy.setMode", params),
      setClassMode: (params: unknown) => this.request("runtime.policy.setClassMode", params),
    },
    sessions: {
      patchSettings: (params: unknown) => this.request("runtime.sessions.patchSettings", params),
    },
    approvals: {
      decide: (params: unknown) => this.request("runtime.approvals.decide", params),
    },
  };
  readonly control = {
    projects: {
      setClassMode: (params: unknown) => this.request("control.projects.setClassMode", params),
    },
    connections: {
      create: (params: unknown) => this.request("control.connections.create", params),
      startAuth: (params: unknown) => this.request("control.connections.startAuth", params),
      delete: (params: unknown) => this.request("control.connections.delete", params),
    },
    kernel: {
      patchConfig: (params: unknown) => this.request("control.kernel.patchConfig", params),
    },
  };
  readonly flow = {
    submit: (params: unknown) => this.request("flow.submit", params),
    cancel: (params: unknown) => this.request("flow.cancel", params),
  };
  readonly look = vi.fn();
  readonly gates = new Map<string, ReturnType<typeof deferred>>();
  private generation = 0;

  constructor() {
    makeObservable(this, {
      projectView: observable.ref,
      session: observable.ref,
      attachedSessionId: observable,
      target: observable.ref,
      requestedTarget: observable.ref,
      attaching: observable,
      link: observable.ref,
    });
  }

  readonly follow = vi.fn(async (target: RouteTarget): Promise<void> => {
    const generation = ++this.generation;
    runInAction(() => {
      this.requestedTarget = target;
      this.attaching = true;
      this.link = null;
      this.attachedSessionId = null;
    });
    try {
      const sessionId = "sessionId" in target ? target.sessionId : null;
      if (sessionId != null) {
        const gate = this.gates.get(sessionId);
        this.gates.delete(sessionId);
        await gate?.promise;
      }
      if (generation !== this.generation) return;
      runInAction(() => {
        this.target = target;
        // Preserve the exact directory resource across sibling sessions.
        this.projectView = "path" in target ? (this.projectMap.get(target.path) ?? null) : null;
        this.session = sessionId == null ? null : sessionSnapshot(sessionId);
        this.attachedSessionId = sessionId;
        this.attaching = false;
      });
    } catch {
      if (generation !== this.generation) return;
      runInAction(() => {
        this.link = { kind: "unreachable" };
        this.attaching = false;
      });
    }
  });

  hold(sessionId: string) {
    const gate = deferred();
    this.gates.set(sessionId, gate);
    return gate;
  }
}

let container: HTMLDivElement;
let root: Root;
let router: ReturnType<typeof createAppRouter>;

async function mount(dial: NavigationDial, href = sessionHref(projectPath, "alpha")) {
  router = createAppRouter(dial as unknown as Dial);
  router.update({
    history: createMemoryHistory({ initialEntries: [href] }),
    context: { dial: dial as unknown as Dial },
  });
  await act(async () => {
    root.render(createElement(RouterProvider, { router }));
    await router.load();
  });
  await settled();
}

async function settled() {
  await act(async () => {
    await vi.waitFor(() => expect(router.state.status).toBe("idle"));
  });
}

function element<T extends Element>(selector: string): T {
  const node = container.querySelector<T>(selector);
  expect(node, selector).not.toBeNull();
  return node!;
}

function button(label: string): HTMLButtonElement {
  const node = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent.trim() === label || candidate.getAttribute("aria-label") === label,
  );
  expect(node, `button: ${label}`).toBeDefined();
  return node!;
}

/** Rail rows are links, so they open in a new tab like any other link. */
function link(label: string): HTMLAnchorElement {
  const node = [...container.querySelectorAll("a[href]")].find((candidate) => candidate.textContent.trim() === label);
  expect(node, `link: ${label}`).toBeDefined();
  return node as HTMLAnchorElement;
}

const draft = () => element<HTMLTextAreaElement>('textarea[aria-label="Message draft"]');
const transcript = () => element<HTMLElement>(".transcript");

async function typeDraft(value: string) {
  await act(async () => {
    // Bypass React's value tracker, just as a browser edit would.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(draft(), value);
    draft().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(label: string) {
  await act(async () => button(label).click());
}

async function open(label: string) {
  await act(async () => link(label).click());
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetNewSessions();
  if (!("hidePopover" in HTMLElement.prototype)) {
    Object.defineProperty(HTMLElement.prototype, "hidePopover", { value: () => undefined });
  }
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("live application navigation", () => {
  it("restores each project's last session when switching project tabs", async () => {
    const dial = new NavigationDial();
    const otherPath = "/work/other";
    runInAction(() => {
      dial.kernelView.projects[otherPath] = "";
      dial.kernelView.projectPaths.push(otherPath);
      const otherSessions: SessionSummaryRow[] = ["alpha", "beta"].map((sessionId, idx) => ({
        sessionId: `${otherPath}:${sessionId}`,
        kernelId: "local",
        projectId: otherPath,
        title: `Session ${sessionId}`,
        workspacePath: otherPath,
        mode: "assistant",
        permissionMode: "manual",
        running: false,
        headTurnId: `t-${idx}`,
        parentSessionId: null,
        parentCallId: null,
        depth: 0,
        revision: 1,
        createdAtMs: idx,
        lastActiveAtMs: Number.NaN,
        archivedAtMs: null,
        pendingApprovalCount: 0,
        isActive: false,
      }));
      dial.projectMap.set(otherPath, {
        path: otherPath,
        projectId: otherPath,
        sessions: otherSessions,
        botsRoster: {},
        kvs: {},
        defaultPermissionMode: "manual",
        commands: {},
      });
      dial.recentSessions.list.push(...otherSessions);
    });
    await mount(dial);
    await open("other");
    await settled();
    expect(dial.target).toEqual({ kind: "project", path: otherPath });
    await open("Session beta");
    await settled();
    expect(dial.target).toEqual(sessionTarget(`${otherPath}:beta`, otherPath));
    await open("navigation");
    await settled();
    expect(dial.target).toEqual(sessionTarget("alpha"));
    expect(link("navigation").getAttribute("href")).toBe(sessionHref(projectPath, "alpha"));
    await open("other");
    await settled();
    expect(dial.target).toEqual(sessionTarget(`${otherPath}:beta`, otherPath));
  });

  it("does not remember failed selections or reset the kept transcript's scroll during attachment", async () => {
    const dial = new NavigationDial();
    await mount(dial);
    const port = element<HTMLElement>("main.tape");
    Object.defineProperties(port, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 500 },
    });
    await act(async () => {
      port.scrollTop = 420;
      port.dispatchEvent(new Event("scroll"));
    });
    const gate = dial.hold("beta");
    await open("Session beta");
    expect(port.scrollTop).toBe(420);
    expect(link("navigation").getAttribute("href")).toBe(sessionHref(projectPath, "alpha"));
    await act(async () => gate.reject(new Error("offline")));
    await settled();
    expect(port.scrollTop).toBe(420);
    await open("Overview");
    await settled();
    await open("navigation");
    await settled();
    expect(dial.target).toEqual(sessionTarget("alpha"));
    expect(port.scrollTop).toBe(420);
  });

  it("restores the reading position per session and keeps tail-following sessions at the tail", async () => {
    const dial = new NavigationDial();
    await mount(dial);
    const port = element<HTMLElement>("main.tape");
    Object.defineProperties(port, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 500 },
    });
    await act(async () => {
      port.scrollTop = 420;
      port.dispatchEvent(new Event("scroll"));
    });
    await open("Session beta");
    await settled();
    expect(port.scrollTop).toBe(2000);
    await act(async () => {
      port.scrollTop = 1500;
      port.dispatchEvent(new Event("scroll"));
    });
    await open("Session alpha");
    await settled();
    expect(port.scrollTop).toBe(420);
    Object.defineProperty(port, "scrollHeight", { configurable: true, value: 2400 });
    await open("Session beta");
    await settled();
    expect(port.scrollTop).toBe(2400);
  });

  it("places the Inhuman heading in the sidebar without a title bar and keeps navigation collapsible", async () => {
    await mount(new NavigationDial());
    element<HTMLElement>("aside");
    expect(element<HTMLElement>("aside h1").textContent).toBe("Inhuman");
    expect(button("Settings").classList).toContain("project-corner");
    expect(container.querySelector(":scope > div > header")).toBeNull();
    expect(container.querySelectorAll("h1")).toHaveLength(1);

    const toggle = button("Browse");
    const navigation = element<HTMLElement>("#navigation-rail");
    expect(toggle.getAttribute("aria-controls")).toBe(navigation.id);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(navigation.dataset.open).toBeUndefined();
    await click("Browse");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(navigation.dataset.open).toBeDefined();
    await open("Session beta");
    await settled();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(navigation.dataset.open).toBeUndefined();
  });

  it("keeps the project parent and shell DOM stable during a deferred sibling attachment and its commit", async () => {
    const dial = new NavigationDial();
    await mount(dial);
    const projectMatch = router.state.matches.find((match) => match.routeId === "/p/$path");
    expect(projectMatch).toBeDefined();
    expect(router.routesById["/p/$path/s/$sessionId"].parentRoute).toBe(router.routesById["/p/$path"]);
    const sidebar = element<HTMLElement>("aside");
    const navigation = element<HTMLElement>('nav[aria-label="All projects"]');
    const list = link("Session beta").closest("ul");
    const row = link("Session beta");
    const port = element<HTMLElement>('main[aria-label="Conversation"]');
    const textarea = draft();
    const directory = dial.projectView;
    const retainedDom = () => ({
      sidebar: element("aside") === sidebar,
      navigation: element('nav[aria-label="All projects"]') === navigation,
      sessionRow: link("Session beta") === row,
      sessionList: row.closest("ul") === list,
      transcriptPort: element("main") === port,
      editor: draft() === textarea,
    });
    const allRetained = {
      sidebar: true,
      navigation: true,
      sessionRow: true,
      sessionList: true,
      transcriptPort: true,
      editor: true,
    };
    await typeDraft("a draft must not be sent during attachment");
    expect(button("Send").disabled).toBe(false);
    port.scrollTop = 81;
    const gate = dial.hold("beta");

    await open("Session beta");
    // Cross the real router's pending threshold too: retaining nodes only in
    // the first synchronous frame would miss pendingComponent remounts.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect({ requested: dial.requestedTarget, committed: dial.target, attaching: dial.attaching }).toEqual({
      requested: sessionTarget("beta"),
      committed: sessionTarget("alpha"),
      attaching: true,
    });
    expect(navigation.textContent).not.toContain("Opening the session");
    expect(transcript().textContent).toContain("Session alpha");
    expect({ dom: retainedDom(), scroll: port.scrollTop }).toEqual({ dom: allRetained, scroll: 81 });
    // Draft editing is local and remains available; only remote actions lock.
    expect({
      editable: !textarea.disabled,
      sendDisabled: button("Send").disabled,
      stop: container.querySelector('button[aria-label="Stop"]'),
      port: dial.attachedSessionId,
    }).toEqual({
      editable: true,
      sendDisabled: true,
      stop: null,
      port: null,
    });

    await act(async () => gate.resolve());
    await settled();
    expect(router.state.matches.find((match) => match.routeId === "/p/$path")?.id).toBe(projectMatch?.id);
    expect(dial.projectView).toBe(directory);
    expect(dial.target).toEqual(sessionTarget("beta"));
    expect(transcript().textContent).toContain("Session beta");
    expect(transcript().textContent).not.toContain("Session alpha");
    expect(retainedDom()).toEqual(allRetained);
    expect(textarea.disabled).toBe(false);
  });

  it("retains independent drafts across session switches and reloads a revisited inactive binding", async () => {
    const dial = new NavigationDial();
    await mount(dial);
    const textarea = draft();
    await typeDraft("alpha draft stays here");
    expect(button("Send").disabled).toBe(false);
    await open("Session beta");
    await settled();
    expect(draft()).toBe(textarea);
    expect(draft().value).toBe("");
    await typeDraft("beta's separate draft");
    const oldBeta = dial.session;
    await open("Session alpha");
    await settled();
    expect(draft()).toBe(textarea);
    expect(draft().value).toBe("alpha draft stays here");
    expect(
      dial.follow.mock.calls.filter(([target]) => "sessionId" in target && target.sessionId === "alpha"),
    ).toHaveLength(2);

    const callsBeforeBack = dial.follow.mock.calls.length;
    await act(async () => router.history.back());
    await settled();
    expect(dial.follow).toHaveBeenCalledTimes(callsBeforeBack + 1);
    expect(dial.follow).toHaveBeenLastCalledWith(sessionTarget("beta"), expect.any(AbortSignal));
    expect(dial.session).not.toBe(oldBeta);
    expect(dial.target).toEqual(sessionTarget("beta"));
    expect(draft()).toBe(textarea);
    expect(draft().value).toBe("beta's separate draft");
    expect(dial.request).not.toHaveBeenCalled();
  });

  it("keeps the old transcript and draft on failure, with unavailable actions until retry commits", async () => {
    const dial = new NavigationDial();
    await mount(dial);
    await typeDraft("do not send to the wrong session");
    const textarea = draft();
    const oldSession = dial.session;
    const oldTitle = transcript().textContent;
    const gate = dial.hold("beta");
    await open("Session beta");
    expect(draft().disabled).toBe(false);
    expect(button("Send").disabled).toBe(true);
    await act(async () => gate.reject(new Error("offline")));
    await settled();

    expect(dial.attaching).toBe(false);
    expect(dial.target).toEqual(sessionTarget("alpha"));
    expect(dial.requestedTarget).toEqual(sessionTarget("beta"));
    expect(dial.session).toBe(oldSession);
    expect(transcript().textContent).toContain(oldTitle);
    expect(transcript().textContent).toContain("Session alpha");
    // The kernel is up, so the notice sits by the composer, not over the kept transcript.
    expect(container.querySelector(".composer-column .link-notice")?.textContent).toContain(
      "Can’t reach the harness daemon",
    );
    expect(transcript().textContent).not.toContain("Session beta");
    expect(draft()).toBe(textarea);
    expect(draft().value).toBe("do not send to the wrong session");
    expect(draft().disabled).toBe(false);
    expect(button("Send").disabled).toBe(true);
    expect(container.querySelector('button[aria-label="Stop"]')).toBeNull();
    await click("Send");
    await act(async () => draft().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(dial.request).not.toHaveBeenCalled();

    await click("Retry");
    expect(dial.follow).toHaveBeenLastCalledWith(sessionTarget("beta"));
    expect(dial.target).toEqual(sessionTarget("beta"));
    expect(transcript().textContent).toContain("Session beta");
    expect(container.querySelector(".link-notice")).toBeNull();
    expect(draft()).toBe(textarea);
    expect(draft().disabled).toBe(false);
    expect(draft().value).toBe("");
  });

  it("routes encoded project and session segments without splitting or double decoding", async () => {
    const dial = new NavigationDial();
    const path = "/work/a b/#notes?x=1/%2F/日本語";
    const id = "session/with space?and#percent%2F";
    await mount(dial, projectHref(path));
    expect(dial.follow).toHaveBeenLastCalledWith({ kind: "project", path }, expect.any(AbortSignal));
    await act(async () => {
      await router.navigate({ href: sessionHref(path, id) });
    });
    await settled();
    expect(dial.follow).toHaveBeenLastCalledWith(sessionTarget(id, path), expect.any(AbortSignal));
    expect(transcript().textContent).toContain(`Session ${id}`);
    expect(router.state.matches.find((match) => match.routeId === "/p/$path")?.params.path).toBe(path);
    await act(async () => {
      await router.navigate({ href: looseSessionHref(id) });
    });
    await settled();
    expect(dial.follow).toHaveBeenLastCalledWith({ kind: "session", sessionId: id }, expect.any(AbortSignal));
    expect(transcript().textContent).toContain(`Session ${id}`);
    await act(async () => {
      await router.navigate({ href: "/" });
    });
    await settled();
    expect(dial.follow).toHaveBeenLastCalledWith({ kind: "kernel" }, expect.any(AbortSignal));
    expect(container.querySelector('textarea[aria-label="Message draft"]')).toBeNull();
  });

  it("names the project from the route when the room has not committed", async () => {
    const dial = new NavigationDial();
    await mount(dial, projectHref(projectPath));
    await settled();
    await act(async () => {
      runInAction(() => {
        dial.projectView = null;
        dial.session = null;
        dial.target = { kind: "kernel" };
        dial.link = { kind: "unanswered" };
      });
    });
    expect(dial.requestedTarget).toEqual({ kind: "project", path: projectPath });
    expect(transcript().textContent).toContain("navigation");
    expect(transcript().textContent).toContain("Open a session, or write a first message below to start another.");
    expect(transcript().textContent).not.toContain("Your workspace");
  });

  it("keeps a new session on the project until the first message is sent", async () => {
    const dial = new NavigationDial();
    Object.assign(dial.kernelView, {
      kvs: { connection: "chatgpt", model: "gpt-6.1-sol" },
    });
    Object.assign(dial.kernelView.connections, {
      chatgpt: {
        id: "chatgpt",
        driver: { name: "chatgpt", abilityClaim: ["completion"] },
        live: { models: ["gpt-6.1-sol", "grok-4.7"] },
      },
    });
    await mount(dial);
    expect(dial.createSession).not.toHaveBeenCalled();

    await click("New session in navigation");
    await settled();
    expect(dial.createSession).not.toHaveBeenCalled();
    expect(dial.requestedTarget).toEqual({ kind: "project", path: projectPath });
    expect(document.activeElement).toBe(draft());
    expect(element<HTMLButtonElement>(".model-trigger").getAttribute("aria-label")).toBe("Model: GPT 6.1 Sol");

    await pickListed("grok-4.7", "Grok 4.7");
    expect(element<HTMLButtonElement>(".model-trigger").getAttribute("aria-label")).toBe("Model: Grok 4.7");
    expect(dial.request).not.toHaveBeenCalled();
    const user = userEvent.setup({ document });
    await act(async () => {
      await user.click(within(container).getByRole("button", { name: /^Permission mode:/ }));
    });
    await act(async () => {
      await user.click(within(document.body).getByRole("radio", { name: /^yolo/ }));
    });
    expect(within(container).getByRole("button", { name: /^Permission mode:/ }).textContent).toBe("yolo");
    expect(dial.request).not.toHaveBeenCalled();
    await typeDraft("hello stage");

    await open("Session beta");
    await settled();
    expect(dial.createSession).not.toHaveBeenCalled();
    expect(dial.request).not.toHaveBeenCalled();
    expect(transcript().textContent).toContain("Session beta");

    await click("New session in navigation");
    await settled();
    expect(draft().value).toBe("hello stage");
    expect(element<HTMLButtonElement>(".model-trigger").getAttribute("aria-label")).toBe("Model: Grok 4.7");
    await click("Send");
    await settled();
    expect(dial.createSession).toHaveBeenCalledTimes(1);
    const id = "minted-1";
    expect(dial.follow).toHaveBeenCalledWith(
      { kind: "project-session", path: projectPath, sessionId: id },
      expect.any(AbortSignal),
    );
    await act(async () => {
      await vi.waitFor(() =>
        expect(dial.request).toHaveBeenCalledWith("runtime.turns.start", { sessionId: id, prompt: "hello stage" }),
      );
    });
    expect(dial.request.mock.calls).toEqual([
      [
        "runtime.sessions.create",
        {
          scope: { kind: "project", projectId: projectPath },
          settings: { connectionId: "chatgpt", model: "grok-4.7" },
        },
      ],
      ["runtime.policy.setMode", { sessionId: id, mode: "yolo" }],
      ["runtime.turns.start", { sessionId: id, prompt: "hello stage" }],
    ]);
    expect(dial.createSession).toHaveBeenCalledTimes(1);
  });
});

/** Picks a model from the single-provider list or via search when present. */
async function pickListed(model: string, label: string) {
  const field = container.querySelector<HTMLInputElement>('input[aria-label="Search by model name"]');
  if (field != null) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, model);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const option = [...container.querySelectorAll('[role="option"]')].find((node) => node.textContent.includes(label));
  expect(option, label).toBeDefined();
  await act(async () => {
    if (!(option instanceof HTMLElement)) throw new TypeError(`no option ${label}`);
    option.click();
  });
}
