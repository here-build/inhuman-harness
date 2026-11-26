// @vitest-environment happy-dom

import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { connectError, type ConnectFlowDone, type ConnectFlowPort } from "@inhuman.tools/harness-ui";
import type { FlowResult, FlowStep } from "@inhuman.tools/rpc-core/flow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConnectStep } from "../connect-step.js";

const START = { driver: "openai-compat", name: "Groq", settings: { baseUrl: "https://api.groq.com/openai/v1" } };

const park = (flowId: string, step: FlowStep): FlowResult<ConnectFlowDone> => ({
  status: "needs_input",
  flowId,
  expiresAtMs: Date.now() + 60_000,
  step,
});
const done = (connectionId: string): FlowResult<ConnectFlowDone> => ({
  status: "done",
  result: { connectionId },
});
const cancelled = (): FlowResult<ConnectFlowDone> => ({ status: "cancelled" });

const OPEN: FlowStep = {
  kind: "open-url",
  url: "https://auth.example/authorize",
  description: "Authorize in the browser",
};
const PASTE: FlowStep = {
  kind: "open-url",
  url: "https://auth.example/authorize",
  description: "Authorize in the browser",
  title: "Or paste a key",
  input: "password",
};
const REDIRECT: FlowStep = {
  kind: "open-url",
  url: "https://auth.example/authorize",
  description: "Authorize in the browser",
  title: "Browser on another machine? Paste the address it ended on",
  input: "password",
};
const KEY: FlowStep = {
  kind: "input",
  title: "API key",
  description: "Paste your key.",
  secret: true,
};

type Call = { readonly method: string; readonly params: Record<string, unknown> };

/** A daemon that answers each typed Flow call when the test says so. */
function daemon() {
  const calls: Call[] = [];
  const waiting: Array<{ call: Call; resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  const push = <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const call = { method, params };
    calls.push(call);
    return new Promise<T>((resolve, reject) =>
      waiting.push({ call, resolve: resolve as (value: unknown) => void, reject }),
    );
  };
  const port: ConnectFlowPort = {
    startCreate: vi.fn((start) =>
      push<FlowResult<ConnectFlowDone>>("startCreate", start as unknown as Record<string, unknown>),
    ),
    startAuth: vi.fn((connectionId) => push<FlowResult<ConnectFlowDone>>("startAuth", { connectionId })),
    submitFlow: vi.fn((flowId, answer) => push<FlowResult<unknown>>("submitFlow", { flowId, answer })),
    cancelFlow: vi.fn((flowId) => push<unknown>("cancelFlow", { flowId })),
  };
  /** Answer the call that has waited longest, or the one for `method`. */
  const take = (method?: string) => {
    const at = waiting.findIndex((entry) => method == null || entry.call.method === method);
    if (at === -1) throw new Error("no call is waiting");
    return waiting.splice(at, 1)[0]!;
  };
  const answer = async (value: unknown, method?: string): Promise<void> => {
    const next = take(method);
    await act(async () => {
      next.resolve(value);
    });
  };
  const fail = async (message: string, method?: string): Promise<void> => {
    const next = take(method);
    await act(async () => {
      next.reject(new Error(message));
    });
  };
  return { calls, port, answer, fail };
}

let container: HTMLDivElement;
let root: Root;
const onDone = vi.fn();
const onCancel = vi.fn();

async function render(port: ConnectFlowPort, strict = false) {
  const step = createElement(ConnectStep, { start: START, port, onDone, onCancel });
  await act(async () => {
    root.render(strict ? createElement(StrictMode, null, step) : step);
  });
}

const text = () => container.textContent;
const byLabel = (label: string) => {
  const field = [...container.querySelectorAll("label")].find((node) => node.textContent === label);
  const input = field == null ? null : container.querySelector<HTMLInputElement>(`[id="${field.htmlFor}"]`);
  if (input == null) throw new Error(`no field ${label}`);
  return input;
};
const button = (name: string) => {
  const found = [...container.querySelectorAll("button")].find((node) => node.textContent === name);
  if (found == null) throw new Error(`no button ${name}`);
  return found;
};
async function click(node: Element) {
  // A link's default action is to navigate: the page under test reaches no network.
  node.addEventListener("click", (event) => event.preventDefault(), { once: true });
  await act(async () => {
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}
async function type(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function press(node: Element, key: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    node.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  onDone.mockReset();
  onCancel.mockReset();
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

describe("connect step", () => {
  it("starts the flow once, even where effects replay", async () => {
    const d = daemon();
    await render(d.port, true);
    expect(d.calls).toEqual([{ method: "startCreate", params: START }]);
    expect(text()).toContain("Connecting…");
  });

  it("opens the link, waits for the browser, and finishes with the connection", async () => {
    const d = daemon();
    await render(d.port);
    await d.answer(park("p1", OPEN));
    const link = container.querySelector("a");
    expect(link?.textContent).toBe("Open");
    expect(link?.getAttribute("href")).toBe("https://auth.example/authorize");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
    expect(text()).toContain("Authorize in the browser");
    expect(container.querySelector("input")).toBeNull();

    if (link == null) throw new Error("no link");
    await click(link);
    expect(d.calls.at(-1)).toEqual({
      method: "submitFlow",
      params: { flowId: "p1", answer: { kind: "opened", url: "https://auth.example/authorize" } },
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Waiting for the browser…");
    expect(container.querySelector("a")).toBeNull();

    await d.answer(done("chatgpt"));
    expect(onDone).toHaveBeenCalledWith("chatgpt");
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancels a sign-in in flight and ignores however the in-flight call ends", async () => {
    for (const ending of ["refused", "error"] as const) {
      onDone.mockReset();
      onCancel.mockReset();
      const d = daemon();
      await render(d.port);
      await d.answer(park("p1", OPEN));
      const link = container.querySelector("a");
      if (link == null) throw new Error("no link");
      await click(link);
      await click(button("Cancel"));
      expect(d.calls.at(-1)).toEqual({ method: "cancelFlow", params: { flowId: "p1" } });
      expect(onCancel).toHaveBeenCalledTimes(1);
      // The held `opened` call is still open; the daemon ends it as it aborts the sign-in.
      if (ending === "refused") await d.answer(cancelled(), "submitFlow");
      else await d.fail("sign-in aborted", "submitFlow");
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onDone).not.toHaveBeenCalled();
      expect(text()).not.toContain("sign-in aborted");
      await act(async () => {
        root.render(createElement("div"));
      });
    }
  });

  it("takes a pasted key beside the link, and a redirect address in the clear", async () => {
    const d = daemon();
    await render(d.port);
    await d.answer(park("p1", PASTE));
    const field = byLabel("Or paste a key");
    expect(field.type).toBe("password");
    expect(field.getAttribute("autocomplete")).toBe("off");
    expect(field.getAttribute("spellcheck")).toBe("false");
    expect(button("Connect").disabled).toBe(true);
    await type(field, "sk-live-123");
    await click(button("Connect"));
    expect(d.calls.at(-1)).toEqual({
      method: "submitFlow",
      params: { flowId: "p1", answer: { kind: "text", input: "sk-live-123" } },
    });
    await d.answer(done("grok"));
    expect(onDone).toHaveBeenCalledWith("grok");

    const redirect = daemon();
    await act(async () => {
      root.render(createElement(ConnectStep, { key: "redirect", start: START, port: redirect.port, onDone, onCancel }));
    });
    await redirect.answer(park("p1", REDIRECT));
    const address = byLabel("Browser on another machine? Paste the address it ended on");
    expect(address.type).toBe("url");
    expect(address.getAttribute("autocomplete")).toBe("off");
    expect(address.getAttribute("spellcheck")).toBe("false");
  });

  it("asks for a labeled secret field, then the next thing the daemon wants", async () => {
    const d = daemon();
    await render(d.port);
    await d.answer(park("p1", KEY));
    const field = byLabel("API key");
    expect(field.type).toBe("password");
    expect(field.getAttribute("autocomplete")).toBe("off");
    expect(text()).toContain("Paste your key.");
    await type(field, "gsk_abc");
    const composing = await press(field, "Enter", { isComposing: true });
    expect(composing.defaultPrevented).toBe(false);
    expect(d.calls.some((call) => call.method === "submitFlow")).toBe(false);
    await press(field, "Enter");
    expect(d.calls.at(-1)).toEqual({
      method: "submitFlow",
      params: { flowId: "p1", answer: { kind: "text", input: "gsk_abc" } },
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Connecting…");

    await d.answer(park("p1", { kind: "input", title: "Base URL" }));
    expect(byLabel("Base URL").type).toBe("text");
    expect(byLabel("Base URL").value).toBe("");
  });

  it("sends cancelFlow from a field", async () => {
    const d = daemon();
    await render(d.port);
    await d.answer(park("p1", KEY));
    await click(button("Cancel"));
    expect(d.calls.at(-1)).toEqual({ method: "cancelFlow", params: { flowId: "p1" } });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("leaves the flow on Esc, without closing what holds it", async () => {
    const d = daemon();
    await render(d.port);
    await d.answer(park("p1", KEY));
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      byLabel("API key").dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    document.body.removeEventListener("keydown", outer);
    expect(outer).not.toHaveBeenCalled();
    expect(d.calls.at(-1)).toEqual({ method: "cancelFlow", params: { flowId: "p1" } });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("sends unrecognized steps to the terminal notice, and still lets go", async () => {
    const d = daemon();
    await render(d.port);
    await d.answer(park("p1", { kind: "notice", message: "hi" } as unknown as FlowStep));
    expect(text()).toContain("Finish this in the terminal: /connect");
    expect(container.querySelector("input")).toBeNull();
    await click(button("Cancel"));
    expect(d.calls.at(-1)).toEqual({ method: "cancelFlow", params: { flowId: "p1" } });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("says what went wrong and retries from the start", async () => {
    const d = daemon();
    await render(d.port);
    await d.fail("connect ECONNREFUSED");
    const copy = connectError("Groq", "connect ECONNREFUSED");
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain(copy.summary);
    const details = button("Details");
    expect(details.getAttribute("aria-expanded")).toBe("false");
    await click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(`[id="${details.getAttribute("aria-controls")}"]`)?.textContent).toBe(copy.detail);
    await click(button("Retry"));
    expect(d.calls.map((call) => call.method)).toEqual(["startCreate", "startCreate"]);
    await d.answer(park("p1", KEY));
    expect(byLabel("API key")).toBeTruthy();
  });

  it("releases the flow it holds when an answer fails, so Retry starts clean", async () => {
    const d = daemon();
    await render(d.port);
    await d.answer(park("p1", KEY));
    await type(byLabel("API key"), "k");
    await click(button("Connect"));
    await d.fail("socket closed", "submitFlow");
    expect(text()).toContain("socket closed");
    expect(container.querySelector("details")).toBeNull();
    expect(d.calls.at(-1)).toEqual({ method: "cancelFlow", params: { flowId: "p1" } });
  });

  it("treats a cancelled result as the end of the flow, and an unknown answer as an error", async () => {
    const d = daemon();
    await render(d.port);
    await d.answer(cancelled());
    expect(onCancel).toHaveBeenCalledTimes(1);

    const e = daemon();
    await act(async () => {
      root.render(createElement(ConnectStep, { key: "again", start: START, port: e.port, onDone, onCancel }));
    });
    await e.answer({ status: "done", result: { something: "else" } });
    expect(text()).toContain("does not know");
  });

  it("releases the flow it holds when it is torn down", async () => {
    const d = daemon();
    await render(d.port);
    await d.answer(park("p1", KEY));
    await act(async () => {
      root.render(createElement("div"));
    });
    expect(d.calls.at(-1)).toEqual({ method: "cancelFlow", params: { flowId: "p1" } });
  });

  it.each([done("connected-after-dismissal"), cancelled()])(
    "ignores a terminal reply after the step is gone (%j)",
    async (reply) => {
      const d = daemon();
      await render(d.port);
      await act(async () => root.render(createElement("div")));
      await d.answer(reply);
      expect({ done: onDone.mock.calls, cancelled: onCancel.mock.calls }).toEqual({ done: [], cancelled: [] });
    },
  );

  it("cancels a flow that arrives after the step is gone", async () => {
    const d = daemon();
    await render(d.port);
    await act(async () => {
      root.render(createElement("div"));
    });
    await d.answer(park("late", KEY));
    expect(d.calls.at(-1)).toEqual({ method: "cancelFlow", params: { flowId: "late" } });
  });
});
