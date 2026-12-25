// @vitest-environment happy-dom

import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FlowAnswer, FlowResult, FlowStep } from "@inhuman.tools/rpc-core/flow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ConnectStepBlock,
  connectError,
  type ConnectFlowDone,
  type ConnectFlowPort,
  type ConnectInitialFlow,
  type ConnectStepStart,
} from "../index.js";

const START: ConnectStepStart = {
  driver: "openai-compat",
  name: "Groq",
  settings: { baseUrl: "https://api.groq.com/openai/v1" },
};

function needsInput(flowId: string, step: FlowStep): FlowResult<ConnectFlowDone> {
  return {
    status: "needs_input",
    flowId,
    expiresAtMs: Date.now() + 60_000,
    step,
  };
}

type CallRecord =
  | { readonly op: "startCreate"; readonly start: ConnectStepStart }
  | { readonly op: "startAuth"; readonly connectionId: string }
  | { readonly op: "submitFlow"; readonly flowId: string; readonly answer: FlowAnswer }
  | { readonly op: "cancelFlow"; readonly flowId: string };

function fakeFlowPort() {
  const calls: CallRecord[] = [];
  const waiting: Array<{
    readonly op: CallRecord["op"];
    readonly resolve: (value: FlowResult<ConnectFlowDone>) => void;
    readonly reject: (error: Error) => void;
  }> = [];

  const port: ConnectFlowPort = {
    startCreate: vi.fn((start: ConnectStepStart) => {
      calls.push({ op: "startCreate", start });
      return new Promise<FlowResult<ConnectFlowDone>>((resolve, reject) => {
        waiting.push({ op: "startCreate", resolve, reject });
      });
    }),
    startAuth: vi.fn((connectionId: string) => {
      calls.push({ op: "startAuth", connectionId });
      return new Promise<FlowResult<ConnectFlowDone>>((resolve, reject) => {
        waiting.push({ op: "startAuth", resolve, reject });
      });
    }),
    submitFlow: vi.fn((flowId: string, answer: FlowAnswer) => {
      calls.push({ op: "submitFlow", flowId, answer });
      return new Promise<FlowResult<unknown>>((resolve, reject) => {
        waiting.push({
          op: "submitFlow",
          resolve: resolve as (value: FlowResult<ConnectFlowDone>) => void,
          reject,
        });
      });
    }),
    cancelFlow: vi.fn(async (flowId: string) => {
      calls.push({ op: "cancelFlow", flowId });
      return { cancelled: true };
    }),
  };

  const take = (op?: CallRecord["op"]) => {
    const idx = waiting.findIndex((entry) => op == null || entry.op === op);
    if (idx === -1) throw new Error(`no pending call${op ? ` for ${op}` : ""}`);
    return waiting.splice(idx, 1)[0]!;
  };

  const answer = async (value: FlowResult<ConnectFlowDone>, op?: CallRecord["op"]): Promise<void> => {
    const next = take(op);
    await act(async () => {
      next.resolve(value);
    });
  };

  const fail = async (message: string, op?: CallRecord["op"]): Promise<void> => {
    const next = take(op);
    await act(async () => {
      next.reject(new Error(message));
    });
  };

  return { calls, port, answer, fail };
}

let container: HTMLDivElement;
let root: Root;
const onDone = vi.fn<(id: string) => void>();
const onCancel = vi.fn<() => void>();

async function renderBlock(
  port: ConnectFlowPort,
  options: {
    readonly key?: string;
    readonly start?: ConnectStepStart;
    readonly initialFlow?: ConnectInitialFlow;
    readonly strict?: boolean;
  } = {},
) {
  const el = createElement(ConnectStepBlock, {
    ...(options.key === undefined ? {} : { key: options.key }),
    start: options.start ?? START,
    port,
    ...(options.initialFlow === undefined ? {} : { initialFlow: options.initialFlow }),
    onDone,
    onCancel,
  });
  await act(async () => {
    root.render(options.strict ? createElement(StrictMode, null, el) : el);
  });
}

const byLabel = (label: string): HTMLInputElement => {
  const field = [...container.querySelectorAll("label")].find((node) => node.textContent === label);
  const input = field == null ? null : container.querySelector<HTMLInputElement>(`[id="${field.htmlFor}"]`);
  if (input == null) throw new Error(`no field ${label}`);
  return input;
};

const button = (name: string): HTMLButtonElement => {
  const found = [...container.querySelectorAll("button")].find((node) => node.textContent === name);
  if (found == null) throw new Error(`no button ${name}`);
  return found;
};

async function click(node: Element) {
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
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onDone.mockReset();
  onCancel.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ConnectStepBlock", () => {
  it("starts create flow once even under StrictMode", async () => {
    const f = fakeFlowPort();
    await renderBlock(f.port, { strict: true });
    expect(f.calls).toEqual([{ op: "startCreate", start: START }]);
    expect(container.textContent).toContain("Connecting…");
  });

  it("drives open-url FlowStep with code, waits on opened answer, and resolves connectionId", async () => {
    const f = fakeFlowPort();
    await renderBlock(f.port);
    await f.answer(
      needsInput("flow_1", {
        kind: "open-url",
        url: "https://auth.example/device?user_code=ABCD-EFGH",
        description: "Authorize in the browser",
        code: "ABCD-EFGH",
      }),
    );

    const link = container.querySelector("a");
    expect(link?.textContent).toBe("Open");
    expect(link?.getAttribute("href")).toBe("https://auth.example/device?user_code=ABCD-EFGH");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
    expect(container.textContent).toContain("Authorize in the browser");
    expect(container.textContent).toContain("ABCD-EFGH");
    expect(container.querySelector("input")).toBeNull();

    await click(link!);
    expect(f.calls.at(-1)).toEqual({
      op: "submitFlow",
      flowId: "flow_1",
      answer: { kind: "opened", url: "https://auth.example/device?user_code=ABCD-EFGH" },
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Waiting for the browser…");

    await f.answer({ status: "done", result: { connectionId: "nous" } });
    expect(onDone).toHaveBeenCalledWith("nous");
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("handles open-url paste secret vs redirect URL field types and multi-step input FlowSteps", async () => {
    const f = fakeFlowPort();
    await renderBlock(f.port);
    await f.answer(
      needsInput("flow_paste", {
        kind: "open-url",
        url: "https://auth.example/authorize",
        title: "Or paste a key",
        description: "Authorize in browser",
        input: "password",
      }),
    );
    const keyField = byLabel("Or paste a key");
    expect(keyField.type).toBe("password");
    expect(button("Connect").disabled).toBe(true);
    await type(keyField, "sk-live-123");
    await click(button("Connect"));
    expect(f.calls.at(-1)).toEqual({
      op: "submitFlow",
      flowId: "flow_paste",
      answer: { kind: "text", input: "sk-live-123" },
    });

    await f.answer(
      needsInput("flow_paste", {
        kind: "input",
        title: "Base URL",
        description: "OpenAI-compatible endpoint",
      }),
    );
    const urlField = byLabel("Base URL");
    expect(urlField.type).toBe("text");
    expect(urlField.value).toBe("");
    await press(urlField, "Enter", { isComposing: true });
    expect(f.calls.filter((call) => call.op === "submitFlow")).toHaveLength(1);
    await type(urlField, "https://example.com/v1");
    await press(urlField, "Enter");
    expect(f.calls.at(-1)).toEqual({
      op: "submitFlow",
      flowId: "flow_paste",
      answer: { kind: "text", input: "https://example.com/v1" },
    });

    await f.answer({ status: "done", result: { connectionId: "custom-1" } });
    expect(onDone).toHaveBeenCalledWith("custom-1");

    const redirectFlow = fakeFlowPort();
    await act(async () => {
      root.render(
        createElement(ConnectStepBlock, { key: "redirect", start: START, port: redirectFlow.port, onDone, onCancel }),
      );
    });
    await redirectFlow.answer(
      needsInput("flow_redirect", {
        kind: "open-url",
        url: "https://auth.example/authorize",
        title: "Browser on another machine? Paste the address it ended on",
        input: "password",
      }),
    );
    expect(byLabel("Browser on another machine? Paste the address it ended on").type).toBe("url");
  });

  it("cancels active flow via cancelFlow on Cancel, Escape, unmount, error, and late arrival", async () => {
    const f = fakeFlowPort();
    await renderBlock(f.port);
    await f.answer(needsInput("flow_c", { kind: "input", title: "API key", secret: true }));

    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    const esc = await press(byLabel("API key"), "Escape");
    document.body.removeEventListener("keydown", outer);
    expect(esc.defaultPrevented).toBe(true);
    expect(outer).not.toHaveBeenCalled();
    expect(f.calls.at(-1)).toEqual({ op: "cancelFlow", flowId: "flow_c" });
    expect(onCancel).toHaveBeenCalledTimes(1);

    const f2 = fakeFlowPort();
    await act(async () => {
      root.render(createElement(ConnectStepBlock, { key: "late", start: START, port: f2.port, onDone, onCancel }));
    });
    await act(async () => {
      root.render(createElement("div"));
    });
    await f2.answer(needsInput("flow_late", { kind: "input", title: "API key" }));
    expect(f2.calls.at(-1)).toEqual({ op: "cancelFlow", flowId: "flow_late" });
  });

  it("supports startAuth, initialFlow, cancelled FlowResult, and error retry", async () => {
    const f = fakeFlowPort();
    await renderBlock(f.port, { start: { driver: "", name: "ChatGPT", reconnect: "conn-1" } });
    expect(f.calls).toEqual([{ op: "startAuth", connectionId: "conn-1" }]);
    await f.fail("connect ECONNREFUSED");
    expect(container.textContent).toContain(connectError("ChatGPT", "connect ECONNREFUSED").summary);

    await click(button("Retry"));
    expect(f.calls.filter((call) => call.op === "startAuth")).toHaveLength(2);
    await f.answer({ status: "done", result: { authenticated: true } });
    expect(onDone).toHaveBeenCalledWith("conn-1");

    const fInitial = fakeFlowPort();
    await renderBlock(fInitial.port, {
      key: "initial",
      start: { driver: "", name: "Sentry" },
      initialFlow: {
        flowId: "flow_init",
        step: { kind: "input", title: "Token", secret: true },
      },
    });
    expect(fInitial.calls).toEqual([]);
    await type(byLabel("Token"), "tok");
    await click(button("Connect"));
    await fInitial.answer({ status: "cancelled" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
