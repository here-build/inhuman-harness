// @vitest-environment happy-dom

import { act, createElement as h, createRef, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { userEvent, within } from "storybook/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AckBlock,
  ComposerBlock,
  ConfirmDeleteButton,
  ConversationStage,
  FilePreviewPane,
  FilePreviewProvider,
  InspectorDrawer,
  PermissionModeControl,
  PictureChipsBlock,
  PictureDropSurface,
  ProjectTabsBlock,
  QUESTION_LIGHT_TITLE,
  ReasoningEffortControl,
  SessionRailBlock,
  SessionSidebar,
  SettingsModal,
  TerminalBlock,
  VoiceProvider,
  WorkspaceBar,
  WorkspaceShell,
  defineVoiceCatalog,
  enVoiceCatalog,
  pageScheme,
  useFilePreview,
  useScheme,
  type DraftPicture,
} from "../index.js";

let container: HTMLDivElement;
let root: Root;
let user: ReturnType<typeof userEvent.setup>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  user = userEvent.setup({ document });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

async function interact(action: () => unknown) {
  await act(async () => {
    await action();
  });
}

describe("blocks and compositions", () => {
  it("composes WorkspaceShell layouts, semantic surface slots, InspectorDrawer, and SettingsModal", async () => {
    const onInspectClose = vi.fn();
    const onSettingsDismiss = vi.fn();
    const onSelectSetting = vi.fn();
    const renderShell = (props: {
      layout: "rail-left" | "header-top";
      embed?: boolean;
      picking?: boolean;
      activeSetting?: string;
      showSettings?: boolean;
    }) =>
      h(WorkspaceShell, {
        layout: props.layout,
        embed: props.embed,
        picking: props.picking,
        sidebar: h(
          SessionSidebar,
          { open: true, brand: "Acme" },
          h(SessionRailBlock, {
            mode: "project",
            heading: "repo",
            items: [{ key: "s1", href: "#s1", label: "First", light: "idle", selected: true }],
            onNavigate: () => undefined,
          }),
        ),
        stage: h(
          ConversationStage,
          { composer: h("div", { "data-testid": "composer-slot" }, "Composer") },
          h("p", null, "Transcript stage"),
        ),
        inspector: h(
          InspectorDrawer,
          { title: "notes.md", ariaLabel: "Inspector", closeAriaLabel: "Close inspector", onClose: onInspectClose },
          h("pre", null, "preview"),
        ),
        workspaceBar: h(
          WorkspaceBar,
          { mobileNavToggle: { open: false, onToggle: () => undefined } },
          h("span", null, "Tabs"),
        ),
        overlay:
          props.showSettings === false
            ? null
            : h(
                SettingsModal,
                {
                  items: [
                    { id: "general", label: "General" },
                    { id: "runtime", label: "Runtime" },
                  ],
                  activeId: props.activeSetting ?? "general",
                  onSelect: onSelectSetting,
                  onDismiss: onSettingsDismiss,
                },
                h("p", null, "Settings panel"),
              ),
      });

    await render(renderShell({ layout: "rail-left", picking: true }));
    const frame = container.querySelector<HTMLElement>(".frame")!;
    expect({
      layout: frame.dataset.layout ?? null,
      embed: Object.hasOwn(frame.dataset, "embed"),
      hasFrameBody: frame.querySelector(".frame-body") !== null,
      hasBar: frame.querySelector(".project-strip") !== null,
      hasPickerBackdrop: frame.querySelector(".picker-backdrop") !== null,
      sidebarSurface: container.querySelector<HTMLElement>("aside#navigation-rail")?.dataset.surface,
      stageSurface: container.querySelector<HTMLElement>("main.tape")?.dataset.surface,
      hasAnchor: container.querySelector("main.tape > .anchor") !== null,
      inspectorSurface: container.querySelector<HTMLElement>("aside.file-sidebar")?.dataset.surface,
    }).toEqual({
      layout: null,
      embed: false,
      hasFrameBody: true,
      hasBar: true,
      hasPickerBackdrop: true,
      sidebarSurface: "soft",
      stageSurface: "paper",
      hasAnchor: true,
      inspectorSurface: "paper",
    });

    await interact(() => user.click(within(document.body).getByRole("button", { name: "Runtime" })));
    await interact(() => user.click(within(document.body).getByRole("button", { name: "Close" })));
    await render(renderShell({ layout: "rail-left", picking: true, showSettings: false }));
    await interact(() => user.click(within(container).getByRole("button", { name: "Close inspector" })));
    expect({
      inspectClosed: onInspectClose.mock.calls.length,
      selectedSetting: onSelectSetting.mock.calls,
      settingsDismissed: onSettingsDismiss.mock.calls.length,
    }).toEqual({
      inspectClosed: 1,
      selectedSetting: [["runtime"]],
      settingsDismissed: 1,
    });

    await render(renderShell({ layout: "header-top", embed: true }));
    expect({
      layout: frame.dataset.layout,
      embed: frame.dataset.embed !== undefined,
      hasFrameBody: frame.querySelector(".frame-body") !== null,
      hasBar: frame.querySelector(".project-strip") !== null,
      hasPickerBackdrop: frame.querySelector(".picker-backdrop") !== null,
    }).toEqual({
      layout: "header-top",
      embed: true,
      hasFrameBody: false,
      hasBar: false,
      hasPickerBackdrop: false,
    });
  });

  it("propagates custom VoiceProvider labels across blocks", async () => {
    const customVoice = defineVoiceCatalog(
      {
        common: { close: "Close panel" },
        workspace: {
          sessionsLabel: "Workstreams",
          projectsLabel: "Workspaces",
        },
        composer: {
          promptLabel: "Client instruction",
          sendLabel: "Dispatch",
          effortLabel: "Thinking budget",
          permissionModeLabel: "Safety policy",
        },
        settings: { title: "Client Settings" },
      },
      enVoiceCatalog,
    );

    const fieldRef = createRef<HTMLTextAreaElement>();
    const pillRef = createRef<HTMLDivElement>();

    await render(
      h(
        VoiceProvider,
        { catalog: customVoice },
        h("div", null, [
          h(SessionRailBlock, { key: "rail", mode: "project", items: [], onNavigate: () => undefined }),
          h(ProjectTabsBlock, { key: "tabs", activeKey: "a", tabs: [] }),
          h(ComposerBlock, {
            key: "composer",
            notice: "",
            fieldRef,
            pillRef,
            dropEnabled: false,
            onDropFiles: () => undefined,
            pictures: [],
            picturesDisabled: true,
            onRemovePicture: () => undefined,
            onPickPictures: () => undefined,
            slashMenu: null,
            draft: "hello",
            onDraftChange: () => undefined,
            onDraftKeyDown: () => undefined,
            onDraftPaste: () => undefined,
            showSend: true,
            canSend: true,
            onSend: () => undefined,
            lane: h(ReasoningEffortControl, {
              triggerWord: "high",
              selectedKey: "high",
              options: [{ id: "high", label: "High" }],
              onSelect: () => undefined,
            }),
            footer: h(PermissionModeControl, { mode: "auto", onModeChange: () => undefined }),
          }),
          h(SettingsModal, {
            key: "settings",
            items: [{ id: "g", label: "General" }],
            activeId: "g",
            onSelect: () => undefined,
            onDismiss: () => undefined,
          }),
        ]),
      ),
    );

    expect({
      sessionsNav: within(container).queryByRole("navigation", { name: "Workstreams" }) !== null,
      projectsNav: within(container).queryByRole("navigation", { name: "Workspaces" }) !== null,
      prompt: within(container).queryByRole("textbox", { name: "Client instruction" }) !== null,
      send: within(container).queryByRole("button", { name: "Dispatch" }) !== null,
      permissionTrigger: within(container).queryByRole("button", { name: /^Safety policy: auto/ }) !== null,
      effortBtn: within(container).queryByRole("button", { name: "Thinking budget: high" }) !== null,
      settingsNav: within(document.body).queryByRole("navigation", { name: "Client Settings" }) !== null,
      closeBtn: within(document.body).queryByRole("button", { name: "Close panel" }) !== null,
    }).toEqual({
      sessionsNav: true,
      projectsNav: true,
      prompt: true,
      send: true,
      permissionTrigger: true,
      effortBtn: true,
      settingsNav: true,
      closeBtn: true,
    });
  });

  it("pins manual TerminalBlock disclosure choices across outcome updates and reveals unpinned beforematch", async () => {
    const paint = (outcome: "live" | "ok" | "failed") =>
      render(h(TerminalBlock, { command: "cat MixedCase.ts", output: "Exact output", outcome }));

    await paint("live");
    const trigger = within(container).getByRole("button", { name: /cat MixedCase.ts/ });
    const panel = document.querySelector<HTMLElement>(`[id="${trigger.getAttribute("aria-controls")}"]`)!;
    expect({
      expanded: trigger.getAttribute("aria-expanded"),
      labelledByMatch: panel.getAttribute("aria-labelledby") === trigger.id,
    }).toEqual({ expanded: "true", labelledByMatch: true });

    await interact(() => {
      trigger.focus();
      return user.keyboard(" ");
    });
    expect({
      expanded: trigger.getAttribute("aria-expanded"),
      hidden: panel.getAttribute("hidden"),
    }).toEqual({ expanded: "false", hidden: "until-found" });

    await paint("ok");
    const afterOk = trigger.getAttribute("aria-expanded");
    await paint("failed");
    const afterFailed = trigger.getAttribute("aria-expanded");
    expect({ afterOk, afterFailed }).toEqual({ afterOk: "false", afterFailed: "false" });

    await interact(() => root.render(null));
    await paint("ok");
    const unpinnedTrigger = within(container).getByRole("button", { name: /cat MixedCase.ts/ });
    const unpinnedPanel = document.querySelector<HTMLElement>(
      `[id="${unpinnedTrigger.getAttribute("aria-controls")}"]`,
    )!;
    const initiallyExpanded = unpinnedTrigger.getAttribute("aria-expanded");
    await paint("live");
    const liveExpanded = unpinnedTrigger.getAttribute("aria-expanded");
    await paint("ok");
    const settledExpanded = unpinnedTrigger.getAttribute("aria-expanded");
    await interact(() => unpinnedPanel.dispatchEvent(new Event("beforematch")));
    expect({
      initiallyExpanded,
      liveExpanded,
      settledExpanded,
      beforematchExpanded: unpinnedTrigger.getAttribute("aria-expanded"),
      beforematchAriaHidden: unpinnedPanel.getAttribute("aria-hidden"),
      beforematchHiddenAttr: unpinnedPanel.hasAttribute("hidden"),
    }).toEqual({
      initiallyExpanded: "false",
      liveExpanded: "true",
      settledExpanded: "false",
      beforematchExpanded: "true",
      beforematchAriaHidden: "false",
      beforematchHiddenAttr: false,
    });
  });

  it("renders staticReceipt TerminalBlock directly without disclosure chrome or nested shell-identity", async () => {
    const customVoice = defineVoiceCatalog({ transcript: { shellExitCodePrefix: "Exit" } }, enVoiceCatalog);
    await render(
      h(
        VoiceProvider,
        { catalog: customVoice },
        h(TerminalBlock, {
          command: "ls -la",
          directory: "packages",
          output: "total 0\n",
          exitCode: 2,
          outcome: "failed",
          staticReceipt: true,
        }),
      ),
    );

    const section = container.querySelector("section.shell-term.shell-term-static");
    expect(section).not.toBeNull();
    expect(section?.querySelectorAll(".shell-identity")).toHaveLength(1);
    expect(section?.querySelector(".shell-header > .shell-identity")).not.toBeNull();
    expect(section?.querySelector(".shell-header > .shell-exit")?.textContent).toBe("Exit 2");
    expect(within(container).queryByRole("button")).toBeNull();
  });

  it("handles PictureChipsBlock remote/missing previews, PictureDropSurface drops, and AckBlock round-trip", async () => {
    const picture: DraftPicture = {
      key: "pic-1",
      mime: "image/png",
      bytesBase64: "https://example.com/a.png",
      width: 10,
      height: 10,
      sourcePath: "shot.png",
    };
    const label = "shot.png · image/png · 10×10";
    const onRemove = vi.fn();
    await render(
      h(PictureChipsBlock, {
        pictures: [picture, { ...picture, key: "pic-2", bytesBase64: "" }],
        onRemove,
        onPick: vi.fn(),
      }),
    );
    const previews = within(container).getAllByRole<HTMLButtonElement>("button", { name: label });
    const removes = within(container).getAllByRole<HTMLButtonElement>("button", { name: `Remove ${label}` });
    await interact(() => removes[0]!.click());
    expect({
      disabledPreviews: previews.map((btn) => btn.disabled),
      disabledRemoves: removes.map((btn) => btn.disabled),
      removed: onRemove.mock.calls,
    }).toEqual({
      disabledPreviews: [true, true],
      disabledRemoves: [false, false],
      removed: [["pic-1"]],
    });

    const fieldRef = createRef<HTMLDivElement>();
    const onDrop = vi.fn();
    await render(h(PictureDropSurface, { fieldRef, enabled: true, onDrop, children: h("span", null, "Draft") }));
    const data = new DataTransfer();
    const droppedFile = new File(["a"], "one.png", { type: "image/png" });
    data.items.add(droppedFile);
    const drag = async (type: string) => {
      const event = new DragEvent(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: data });
      await interact(() => fieldRef.current?.dispatchEvent(event));
    };
    await drag("dragenter");
    const hotDrop = fieldRef.current?.dataset.drop;
    await drag("drop");
    const afterDrop = fieldRef.current?.dataset.drop ?? null;
    await drag("dragenter");
    await render(h(PictureDropSurface, { fieldRef, enabled: false, onDrop, children: h("span", null, "Draft") }));
    await drag("drop");
    expect({
      hotDrop,
      afterDrop,
      disabledDrop: fieldRef.current?.dataset.drop ?? null,
      dropCalls: onDrop.mock.calls.length,
    }).toEqual({
      hotDrop: "hot",
      afterDrop: null,
      disabledDrop: null,
      dropCalls: 1,
    });

    function AckHarness() {
      const [remember, setRemember] = useState("stale");
      return h(AckBlock, {
        flags: [{ label: "Shell", why: "Runs a command" }],
        choices: [{ key: "0:session", text: "Shell · this session" }],
        remember,
        disabled: false,
        onRemember: setRemember,
      });
    }
    await render(h(AckHarness));
    const select = within(container).getByRole("button", { name: "Just this once Remember" });
    const cleanText = (node: HTMLElement) => node.textContent.replace("▾", "").trim();
    const initialText = cleanText(select);
    await interact(() => user.click(select));
    await interact(() => user.click(within(document.body).getByRole("option", { name: "Shell · this session" })));
    const selectedText = cleanText(select);
    await interact(() => user.click(select));
    await interact(() => user.click(within(document.body).getByRole("option", { name: "Just this once" })));
    expect({
      initialText,
      selectedText,
      resetText: cleanText(select),
    }).toEqual({
      initialText: "Just this once",
      selectedText: "Shell · this session",
      resetText: "Just this once",
    });
  });

  it("handles ConfirmDeleteButton two-step arming, Escape cancel, Cancel button, and Confirm execution", async () => {
    const onConfirm = vi.fn();
    const renderButton = (disabled = false) =>
      render(
        h(ConfirmDeleteButton, {
          label: "Delete",
          ariaLabel: "Delete integration",
          confirmAriaLabel: "Confirm deleting integration",
          disabled,
          onConfirm,
        }),
      );

    await renderButton(false);
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Delete integration"]')!;
    await interact(() => trigger.click());
    expect(onConfirm).toHaveBeenCalledTimes(0);

    const confirmBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Confirm deleting integration"]')!;
    const cancelBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === "Cancel",
    );
    const confirmFocusOnArm = document.activeElement === confirmBtn;

    const parentKeyDown = vi.fn();
    container.addEventListener("keydown", parentKeyDown);
    await interact(() =>
      confirmBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
    );
    container.removeEventListener("keydown", parentKeyDown);
    await Promise.resolve();

    const triggerAfterEscape = container.querySelector<HTMLButtonElement>('button[aria-label="Delete integration"]');
    const disarmedAfterEscape = triggerAfterEscape != null;
    const focusReturnedOnEscape = document.activeElement === triggerAfterEscape;
    const escapeStopped = parentKeyDown.mock.calls.length === 0;

    await interact(() => triggerAfterEscape!.click());
    const cancelAgain = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === "Cancel",
    )!;
    await interact(() => cancelAgain.click());
    await Promise.resolve();
    const triggerAfterCancel = container.querySelector<HTMLButtonElement>('button[aria-label="Delete integration"]')!;
    const focusReturnedOnCancel = document.activeElement === triggerAfterCancel;
    expect(onConfirm).toHaveBeenCalledTimes(0);

    await interact(() => triggerAfterCancel.click());
    const confirmFinal = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Confirm deleting integration"]',
    )!;
    await interact(() => confirmFinal.click());
    const triggerAfterConfirm = container.querySelector<HTMLButtonElement>('button[aria-label="Delete integration"]');

    expect({
      confirmFocusOnArm,
      disarmedAfterEscape,
      focusReturnedOnEscape,
      escapeStopped,
      focusReturnedOnCancel,
      onConfirmCalls: onConfirm.mock.calls.length,
      disarmedAfterConfirm: triggerAfterConfirm != null,
      cancelWasPresent: cancelBtn != null,
    }).toEqual({
      confirmFocusOnArm: true,
      disarmedAfterEscape: true,
      focusReturnedOnEscape: true,
      escapeStopped: true,
      focusReturnedOnCancel: true,
      onConfirmCalls: 1,
      disarmedAfterConfirm: true,
      cancelWasPresent: true,
    });
  });

  it("delegates FilePreviewProvider.open to host onOpen without opening built-in drawer and tracks data-theme scheme", async () => {
    const onOpen = vi.fn();
    function Probe() {
      const preview = useFilePreview();
      const scheme = useScheme();
      return h(
        "button",
        {
          type: "button",
          "data-scheme-probe": scheme,
          onClick: () => preview.open({ path: "notes/summary.md", label: "summary.md" }),
        },
        "Open doc",
      );
    }

    document.documentElement.dataset.theme = "dark";
    try {
      await render(
        h(FilePreviewProvider, { resetKey: "s1", onOpen }, h(Probe), h(FilePreviewPane, { projectPath: "/workspace" })),
      );
      const btn = container.querySelector<HTMLButtonElement>("[data-scheme-probe]")!;
      expect(btn.dataset.schemeProbe).toBe("dark");
      expect(pageScheme()).toBe("dark");

      await interact(() => btn.click());
      expect(onOpen).toHaveBeenCalledWith({ path: "notes/summary.md", label: "summary.md" });
      expect(container.querySelector(".file-sidebar")).toBeNull();

      await interact(() => {
        document.documentElement.dataset.theme = "light";
      });
      await waitForScheme(btn, "light");
      expect(pageScheme()).toBe("light");
    } finally {
      await interact(() => {
        delete document.documentElement.dataset.theme;
      });
    }
  });

  it("follows tail growth when overflow-anchor is unsupported without disturbing manual scroll-up", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const flushFrames = async () => {
      await act(async () => {
        await Promise.resolve();
        while (rafQueue.length > 0) rafQueue.shift()!(performance.now());
      });
    };

    let allowOverflowAnchor = false;
    const supportsSpy = vi.fn((prop: string, val?: string) => {
      if (prop === "overflow-anchor" && val === "auto") return allowOverflowAnchor;
      return true;
    });
    vi.stubGlobal("CSS", { escape: CSS.escape, supports: supportsSpy });

    const stageRef = createRef<HTMLElement>();
    await render(h(ConversationStage, { scrollRef: stageRef }, h("div", null, "token 1")));
    const stage = stageRef.current!;
    let scrollHeight = 500;
    let scrollTop = 300;
    Object.defineProperty(stage, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(stage, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(stage, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    stage.dispatchEvent(new Event("scroll"));

    scrollHeight = 720;
    await render(h(ConversationStage, { scrollRef: stageRef }, h("div", null, "token 1\ntoken 2")));
    await flushFrames();
    expect(scrollTop).toBe(520);

    scrollTop = 100;
    stage.dispatchEvent(new Event("scroll"));
    scrollHeight = 900;
    await render(h(ConversationStage, { scrollRef: stageRef }, h("div", null, "token 1\ntoken 2\ntoken 3")));
    await flushFrames();
    expect(scrollTop).toBe(100);

    allowOverflowAnchor = true;
    await render(h("div"));
    await render(h(ConversationStage, { scrollRef: stageRef }, h("div", null, "token 1")));
    const nativeStage = stageRef.current!;
    let nativeScrollHeight = 500;
    let nativeScrollTop = 300;
    Object.defineProperty(nativeStage, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(nativeStage, "scrollHeight", { configurable: true, get: () => nativeScrollHeight });
    Object.defineProperty(nativeStage, "scrollTop", {
      configurable: true,
      get: () => nativeScrollTop,
      set: (value: number) => {
        nativeScrollTop = value;
      },
    });
    nativeStage.dispatchEvent(new Event("scroll"));
    nativeScrollHeight = 760;
    await render(h(ConversationStage, { scrollRef: stageRef }, h("div", null, "token 1\ntoken 2")));
    await flushFrames();
    expect(nativeScrollTop).toBe(300);
  });

  it("keeps live TerminalBlock pinned to tail until the user scrolls up manually", async () => {
    await render(h(TerminalBlock, { command: "tail -f log", output: "line 1", outcome: "live" }));
    const scroller = container.querySelector<HTMLPreElement>(".shell-out")!;
    let scrollHeight = 400;
    let scrollTop = 300;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });

    await render(h(TerminalBlock, { command: "tail -f log", output: "line 1\nline 2", outcome: "live" }));
    expect(scrollTop).toBe(400);

    scrollTop = 50;
    scroller.dispatchEvent(new Event("scroll"));
    scrollHeight = 520;
    await render(h(TerminalBlock, { command: "tail -f log", output: "line 1\nline 2\nline 3", outcome: "live" }));
    expect(scrollTop).toBe(50);
  });

  it("renders running dots, approval question, muted question with hover explanation, and idle spacer", async () => {
    await render(
      h(SessionRailBlock, {
        mode: "project",
        heading: "repo",
        items: [
          { key: "run", href: "#run", label: "Running session", light: "running", selected: false },
          { key: "ask", href: "#ask", label: "Approval session", light: "waiting-for-you", selected: false },
          { key: "q", href: "#q", label: "Question session", light: "question", selected: false },
          { key: "idle", href: "#idle", label: "Idle session", light: "idle", selected: false },
        ],
        onNavigate: () => undefined,
      }),
    );

    const runLight = container.querySelector('[data-state="running"]');
    expect(runLight?.getAttribute("aria-label")).toBe("running");
    expect(runLight?.querySelectorAll(".rail-light-dot").length).toBe(4);

    const askLight = container.querySelector('[data-state="waiting-for-you"]');
    expect(askLight?.getAttribute("aria-label")).toBe("waiting for approval");
    expect(askLight?.getAttribute("title")).toBe("Waiting for approval");
    expect(askLight?.querySelector("svg")).not.toBeNull();

    const questionLight = container.querySelector('[data-state="question"]');
    expect(questionLight?.getAttribute("aria-label")).toBe(QUESTION_LIGHT_TITLE);
    expect(questionLight?.getAttribute("title")).toBe(QUESTION_LIGHT_TITLE);
    expect(questionLight?.querySelector("svg")).not.toBeNull();
    const questionRow = container.querySelector('a[href="#q"]')?.closest("li");
    expect(questionRow?.getAttribute("title")).toContain(QUESTION_LIGHT_TITLE);

    const idleLink = container.querySelector('a[href="#idle"]');
    expect(idleLink?.querySelector<HTMLElement>(".rail-light")?.dataset.state).toBeUndefined();
  });
});

async function waitForScheme(node: HTMLElement, expected: string): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
  for (let i = 0; i < 10 && node.dataset.schemeProbe !== expected; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  expect(node.dataset.schemeProbe).toBe(expected);
}
