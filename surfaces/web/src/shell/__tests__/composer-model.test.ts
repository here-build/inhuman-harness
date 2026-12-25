// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { makeObservable, observable, runInAction } from "mobx";
import { userEvent, within } from "storybook/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Composer } from "../composer.js";
import { naturalName } from "../model-choice.js";

type SessionFace = {
  root: {
    activity: { readonly kind: "idle" };
    autoModeProblems: Record<string, string>;
    uuid: string;
    sessionId: string;
    findRunningTurn: () => { uuid: string; approvalHead: unknown } | null;
    kvs: { connection: string; model: string };
  };
};

type Face = {
  id: string;
  driver: { abilityClaim: string[] };
  live: { models: string[] };
};

class ModelDial {
  attaching = false;
  attachedSessionId: string | null = "s-alpha";
  link: unknown = null;
  requestedTarget: { kind: "kernel" } = { kind: "kernel" };
  projectView = null;
  projectViewFor = () => null;
  projectRows = { list: [] as unknown[] };
  kernelConnected = true;
  readonly runtime = {
    turns: {
      start: (params: unknown) => state.request("runtime.turns.start", params),
      continue: (params: unknown) => state.request("runtime.turns.continue", params),
      cancel: (params: unknown) => state.request("runtime.turns.cancel", params),
    },
    queue: {
      enqueue: (params: unknown) => state.request("runtime.queue.enqueue", params),
    },
    policy: {
      setMode: (params: unknown) => state.request("runtime.policy.setMode", params),
      setClassMode: (params: unknown) => state.request("runtime.policy.setClassMode", params),
    },
    sessions: {
      patchSettings: (params: unknown) => state.request("runtime.sessions.patchSettings", params),
    },
    approvals: {
      decide: (params: unknown) => state.request("runtime.approvals.decide", params),
    },
  };
  readonly control = {
    projects: {
      setClassMode: (params: unknown) => state.request("control.projects.setClassMode", params),
    },
    connections: {
      create: (params: unknown) => state.request("control.connections.create", params),
      startAuth: (params: unknown) => state.request("control.connections.startAuth", params),
      delete: (params: unknown) => state.request("control.connections.delete", params),
    },
    kernel: {
      patchConfig: (params: unknown) => state.request("control.kernel.patchConfig", params),
    },
  };
  readonly flow = {
    submit: (params: unknown) => state.request("flow.submit", params),
    cancel: (params: unknown) => state.request("flow.cancel", params),
  };
  kernelView: {
    approvalAskThrottleMs: number;
    connections: Record<string, Face>;
    botsRoster: Record<string, string>;
    defaultPermissionMode: string;
    kvs: Record<string, string>;
    drivers: Record<string, unknown>;
    projectPaths: string[];
    commands: Record<string, unknown>;
  } = {
    approvalAskThrottleMs: 0,
    connections: {},
    botsRoster: {},
    defaultPermissionMode: "manual",
    kvs: {},
    drivers: {},
    projectPaths: [],
    commands: {},
  };
  session: SessionFace | null = null;
  readonly look = vi.fn();

  constructor() {
    this.kernelView = {
      approvalAskThrottleMs: 0,
      connections: {
        chatgpt: face("chatgpt", ["gpt-6.1-sol", "gpt-6-sol"]),
        grok: face("grok", ["grok-4.7"]),
        web: face("web-keyless", ["unused"], ["web-search"]),
      },
      botsRoster: {},
      defaultPermissionMode: "auto",
      kvs: {},
      drivers: {},
      projectPaths: [],
      commands: {},
    };
    this.session = {
      root: {
        uuid: "root:alpha",
        activity: { kind: "idle" },
        autoModeProblems: {},
        sessionId: "s-alpha",
        findRunningTurn: () => null,
        kvs: observable({ connection: "chatgpt", model: "gpt-6.1-sol" }),
      },
    };
    makeObservable(this, {
      attaching: observable,
      attachedSessionId: observable,
      link: observable.ref,
      kernelView: observable,
      session: observable.ref,
    });
  }
}

const state: {
  request: ReturnType<typeof vi.fn<(method: string, params: unknown) => Promise<unknown>>>;
  dial: ModelDial | null;
} = vi.hoisted(() => ({
  request: vi.fn<(method: string, params: unknown) => Promise<unknown>>(async () => ({ ok: true })),
  dial: null,
}));

vi.mock("../../client/context.js", () => ({
  useDial: () => {
    if (state.dial == null) throw new Error("dial missing");
    return state.dial;
  },
}));

function face(id: string, models: readonly string[], can: readonly string[] = ["completion"]): Face {
  return { id, driver: { abilityClaim: [...can] }, live: { models: [...models] } };
}

function openDial(): ModelDial {
  return new ModelDial();
}

let container: HTMLDivElement;
let root: Root;

function element<T extends Element>(selector: string): T {
  const node = container.querySelector<T>(selector);
  if (node == null) throw new Error(`missing ${selector}`);
  return node;
}

function dial(): ModelDial {
  const current = state.dial;
  if (current == null) throw new Error("dial missing");
  return current;
}

async function render(): Promise<void> {
  await act(async () => {
    root.render(createElement(Composer));
  });
}

const trigger = (): HTMLButtonElement => element<HTMLButtonElement>(".model-trigger");

/** Providers in the root menu, in painted order. */
const wireRows = (): string[] =>
  [...container.querySelectorAll(".model-wire")].map((row) => row.firstElementChild?.textContent.trim() ?? "");

/** The model the closed picker names. */
const shownModel = (): string | null => trigger().getAttribute("aria-label");

/** Search results as `connection · model`, in painted order. */
const optionNodes = (): Element[] => [...container.querySelectorAll('[role="group"] [role="option"]')];
function options(): string[] {
  return optionNodes().map(
    (option) => `${option.closest('[role="group"]')?.getAttribute("aria-label")} · ${option.textContent.trim()}`,
  );
}
const selected = (): string[] =>
  options().filter((_, index) => optionNodes()[index]?.getAttribute("aria-selected") === "true");

async function searchFor(text: string): Promise<void> {
  const field = element<HTMLInputElement>('input[aria-label="Search by model name"]');
  await act(async () => {
    // Bypass React's value tracker, just as a browser edit would.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Search reaches every provider, so a test picks the way a hurried user does. */
async function pick(choice: { readonly connection: string; readonly model: string }): Promise<void> {
  await searchFor(choice.model);
  const option = optionNodes()[options().indexOf(`${choice.connection} · ${naturalName(choice.model)}`)];
  if (!(option instanceof HTMLElement)) throw new TypeError(`no option ${choice.model}`);
  await act(async () => {
    option.click();
  });
}

// happy-dom has no popover API. The browser owns open and dismiss; the test only clicks options.
if (!("hidePopover" in HTMLElement.prototype)) {
  Object.defineProperty(HTMLElement.prototype, "hidePopover", { value: () => undefined });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.request.mockReset();
  state.request.mockImplementation(async (method) =>
    method === "runtime.approvals.decide" ? { settled: true } : { ok: true },
  );
  state.dial = openDial();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("composer model choice", () => {
  it("names the permission mode in the field and writes a pick", async () => {
    await render();
    const word = within(container).getByRole("button", { name: /^Permission mode:/ });
    expect(word.textContent).toBe("auto");
    expect(word.closest(".composer-pill")).not.toBeNull();
    const user = userEvent.setup({ document });
    await act(async () => {
      await user.click(word);
    });
    const group = within(document.body).getByRole("radiogroup", { name: "Permission mode" });
    expect(within(group).getByRole<HTMLInputElement>("radio", { name: /^auto/ }).checked).toBe(true);
    await act(async () => {
      await user.click(within(group).getByRole("radio", { name: /^manual/ }));
    });
    expect(state.request).toHaveBeenCalledWith("runtime.policy.setMode", { sessionId: "s-alpha", mode: "manual" });
  });

  it("sits under the draft and names each wire when more than one is listed", async () => {
    await render();
    const order = [...container.querySelectorAll("textarea, .model-trigger")].map((node) =>
      node instanceof HTMLTextAreaElement ? "draft" : "model",
    );
    expect(order).toEqual(["draft", "model"]);
    expect(trigger().disabled).toBe(false);
    expect(trigger().getAttribute("aria-label")).toBe("Model: GPT 6.1 Sol");
    expect(trigger().querySelector("svg")).toBeNull();
    expect(trigger().textContent).toContain("chatgpt");
    expect(wireRows()).toEqual(["chatgpt", "grok"]);
    // Every fixture model has a "g": one query lists them all, across providers.
    await searchFor("g");
    expect(options()).toEqual(["chatgpt · GPT 6.1 Sol", "chatgpt · GPT 6 Sol", "grok · Grok 4.7"]);
    expect(selected()).toEqual(["chatgpt · GPT 6.1 Sol"]);
    await searchFor("4.7");
    expect(options()).toEqual(["grok · Grok 4.7"]);
  });

  it("looks at every listed wire while the menu is open, so their accounts poll", async () => {
    await render();
    const menu = container.querySelector(".model-picker");
    if (menu == null) throw new Error("menu missing");
    const toggle = async (newState: "open" | "closed"): Promise<void> => {
      await act(async () => {
        menu.dispatchEvent(Object.assign(new Event("toggle"), { newState }));
      });
    };
    await toggle("open");
    await toggle("closed");
    expect(dial().look.mock.calls).toEqual([
      [["chatgpt", "grok"], []],
      [[], []],
    ]);
  });

  it("writes connection and model atomically via runtime.sessions.patchSettings and shows the choice when echoed", async () => {
    await render();
    await pick({ connection: "chatgpt", model: "gpt-6.1-sol" });
    expect(state.request).not.toHaveBeenCalled();

    await pick({ connection: "grok", model: "grok-4.7" });
    expect(state.request.mock.calls).toEqual([
      ["runtime.sessions.patchSettings", { sessionId: "s-alpha", connectionId: "grok", model: "grok-4.7" }],
    ]);
    expect(shownModel()).toBe("Model: GPT 6.1 Sol");

    const session = dial().session;
    if (session == null) throw new Error("session missing");
    await act(async () => {
      runInAction(() => {
        session.root.kvs.connection = "grok";
        session.root.kvs.model = "grok-4.7";
      });
    });
    expect(shownModel()).toBe("Model: Grok 4.7");
  });

  it("keeps the current model when patchSettings fails", async () => {
    state.request.mockRejectedValueOnce(new Error("Could not change the model."));
    await render();
    await pick({ connection: "grok", model: "grok-4.7" });
    expect(state.request.mock.calls).toEqual([
      ["runtime.sessions.patchSettings", { sessionId: "s-alpha", connectionId: "grok", model: "grok-4.7" }],
    ]);
    expect(container.textContent).toContain("Could not change the model.");
    expect(shownModel()).toBe("Model: GPT 6.1 Sol");
  });

  it("shows the current model as text when no completion catalog is listed", async () => {
    await render();
    await act(async () => {
      runInAction(() => {
        // Connected, but nothing lists models yet: the model is named, not offered.
        dial().kernelView.connections = { chatgpt: face("chatgpt", []) };
      });
    });
    expect(container.querySelector(".model-trigger")).toBeNull();
    expect(container.textContent).toContain("GPT 6.1 Sol");

    await act(async () => {
      runInAction(() => {
        dial().session = null;
      });
    });
    expect(container.querySelector(".composer")).toBeNull();
    expect(container.querySelector('textarea[aria-label="Message draft"]')).toBeNull();
    expect(container.textContent).not.toContain("Model");
  });

  it("stays available during a running turn and locks while the session is detached", async () => {
    const session = dial().session;
    if (session == null) throw new Error("session missing");
    session.root.findRunningTurn = () => ({ uuid: "turn", approvalHead: null });
    await render();
    expect(trigger().disabled).toBe(false);

    await act(async () => {
      runInAction(() => {
        dial().attachedSessionId = null;
      });
    });
    expect(trigger().disabled).toBe(true);
  });

  it("asks the daemon to cancel and drops the running chrome without writing the turn", async () => {
    const session = dial().session;
    if (session == null) throw new Error("session missing");
    const turn = observable({
      uuid: "pz0s0K8mtrirZ97",
      approvalHead: null,
      cancelRequested: false,
      get cutOff() {
        return this.cancelRequested;
      },
    });
    session.root.findRunningTurn = () => turn;
    await render();
    const stop = button("Stop");
    expect(stop.disabled).toBe(false);
    expect(container.querySelector('button[aria-label="Send"]')).toBeNull();
    await act(async () => {
      stop.click();
    });
    expect(turn.cancelRequested).toBe(false);
    expect(state.request).toHaveBeenCalledWith("runtime.turns.cancel", {
      sessionId: "s-alpha",
      turnId: "pz0s0K8mtrirZ97",
    });
    expect(container.querySelector('button[aria-label="Stop"]')).toBeNull();
  });

  it("keeps stop visible while typing during a live turn and queues follow-ups on send", async () => {
    await render();
    expect(container.querySelector('button[aria-label="Send"], button[aria-label="Stop"]')).toBeNull();
    await typeDraft("hello");
    expect(button("Send").disabled).toBe(false);
    expect(container.querySelector('button[aria-label="Stop"]')).toBeNull();

    const session = dial().session;
    if (session == null) throw new Error("session missing");
    // The turn is not observable. The next draft edit is what re-reads it.
    session.root.findRunningTurn = () => ({ uuid: "turn", approvalHead: null, cutOff: false });
    await typeDraft("hello!");
    expect(button("Send").disabled).toBe(false);
    expect(button("Stop").disabled).toBe(false);

    await act(async () => {
      button("Send").click();
    });
    expect(state.request).toHaveBeenCalledWith("runtime.queue.enqueue", {
      sessionId: "s-alpha",
      prompt: "hello!",
    });
    const draft = element<HTMLTextAreaElement>('textarea[aria-label="Message draft"]');
    expect(draft.value).toBe("");
    expect(button("Stop").disabled).toBe(false);
    expect(container.querySelector('button[aria-label="Send"]')).toBeNull();
  });
});

describe("composer approval", () => {
  it("answers through runtime.approvals.decide and leaves the leaf to the daemon", async () => {
    const session = dial().session;
    if (session == null) throw new Error("session missing");
    const head = observable({ uuid: "ask-1", humanApprove: null as boolean | null, approvalComment: null });
    session.root.findRunningTurn = () => ({ uuid: "turn", cutOff: false, approvalHead: head });
    await render();
    await act(async () => {
      button("Deny").click();
    });
    expect({ calls: state.request.mock.calls, approve: head.humanApprove, comment: head.approvalComment }).toEqual({
      calls: [["runtime.approvals.decide", { sessionId: "s-alpha", approvalId: "ask-1", decision: "deny" }]],
      approve: null,
      comment: null,
    });
  });
});

function button(label: string): HTMLButtonElement {
  const node = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent.trim() === label || candidate.getAttribute("aria-label") === label,
  );
  if (!(node instanceof HTMLButtonElement)) throw new TypeError(label);
  return node;
}

async function typeDraft(value: string): Promise<void> {
  const draft = element<HTMLTextAreaElement>('textarea[aria-label="Message draft"]');
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setValue == null) throw new Error("textarea value setter missing");
  await act(async () => {
    setValue.call(draft, value);
    draft.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
