// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { makeObservable, observable, runInAction } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Splash } from "../splash.js";

const offer = (name: string, baseUrl: string | null, live: boolean, description = name) => ({
  name,
  description,
  live,
  adoptable: true,
  settings: baseUrl == null ? {} : { baseUrl },
});
const driver = (name: string, offers: readonly object[]) => ({
  name,
  description: name,
  abilityClaim: ["completion"],
  offers,
});

const compat = (local: readonly object[]) =>
  driver("openai-compat", [
    ...local,
    offer("OpenAI-compatible", null, false, "Any OpenAI-compatible endpoint"),
    offer("OpenAI", "https://api.openai.com/v1", false),
    offer("Groq", "https://api.groq.com/openai/v1", false),
    offer("Mistral", "https://api.mistral.ai/v1", false),
  ]);

const drivers = (local: readonly object[] = []) => ({
  "openai-compat": compat(local),
  nous: driver("nous", [offer("Nous Portal", "https://inference-api.nousresearch.com/v1", true, "Nous inference")]),
  grok: driver("grok", [offer("Grok", "https://cli-chat-proxy.grok.com/v1", true, "Grok subscription")]),
  openrouter: driver("openrouter", [offer("OpenRouter", "https://openrouter.ai/api/v1", true, "OpenRouter API")]),
  chatgpt: driver("chatgpt", [offer("ChatGPT", "https://chatgpt.com/backend-api/codex", true, "ChatGPT subscription")]),
});

const state = vi.hoisted(() => ({ dial: null as unknown }));

class SplashDial {
  attaching = false;
  link: unknown = null;
  readonly connectionsCreate = vi.fn<(_input: unknown) => Promise<unknown>>(async () => ({ status: "cancelled" }));
  readonly connectionsStartAuth = vi.fn<(_input: unknown) => Promise<unknown>>(async () => ({ status: "cancelled" }));
  readonly connectionsDelete = vi.fn<(_input: unknown) => Promise<unknown>>(async () => ({ deleted: true }));
  readonly flowSubmit = vi.fn<(_input: unknown) => Promise<unknown>>(async () => ({ status: "cancelled" }));
  readonly flowCancel = vi.fn<(_input: unknown) => Promise<unknown>>(async () => ({ cancelled: true }));
  readonly kernelPatchConfig = vi.fn<(_input: Record<string, unknown>) => Promise<unknown>>(async (input) => {
    runInAction(() => {
      if (!this.kernelConnected) return;
      const kvs = this.kernelView.kvs;
      if (typeof input.decisionConnectionId === "string") kvs.decisionConnection = input.decisionConnectionId;
      if (typeof input.decisionModel === "string") kvs.decisionModel = input.decisionModel;
      if (typeof input.embeddingMode === "string") kvs.embeddingMode = input.embeddingMode;
      if (input.auxiliaryOnboardingDone === true) kvs.auxiliaryOnboardingDone = "true";
    });
    return { ok: true };
  });
  readonly control = {
    connections: {
      create: this.connectionsCreate,
      startAuth: this.connectionsStartAuth,
      delete: this.connectionsDelete,
    },
    kernel: {
      patchConfig: this.kernelPatchConfig,
    },
  };
  readonly flow = {
    submit: this.flowSubmit,
    cancel: this.flowCancel,
  };
  kernelConnected = true;
  kernelView: {
    drivers: Record<string, unknown>;
    connections: Record<string, unknown>;
    kvs: Record<string, string | undefined>;
  } = observable({
    drivers: drivers() as Record<string, unknown>,
    connections: {},
    kvs: {},
  });
  readonly look = vi.fn();

  constructor() {
    makeObservable(this, {
      attaching: observable,
      link: observable.ref,
      kernelConnected: observable,
    });
  }
}

vi.mock("../../client/context.js", () => ({
  useDial: () => state.dial,
}));

const dial = () => state.dial as SplashDial;

let container: HTMLDivElement;
let root: Root;

const names = (cluster: string) =>
  [...container.querySelectorAll(`.cluster[data-group="${cluster}"] .tile-name`)].map((node) => node.textContent);
const labels = () => [...container.querySelectorAll(".cluster h2")].map((node) => node.textContent);
const tile = (name: string) => {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button.tile")].find(
    (node) => node.querySelector(".tile-name")?.textContent === name,
  );
  if (found == null) throw new Error(`no tile ${name}`);
  return found;
};
const search = () => container.querySelector<HTMLInputElement>('input[type="search"]');
async function click(node: Element) {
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
async function render() {
  await act(async () => {
    root.render(createElement(Splash));
  });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.dial = new SplashDial();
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

describe("first-run splash", () => {
  it("does not bypass disabled providers by submitting a single search result", async () => {
    runInAction(() => {
      dial().link = { kind: "unanswered" };
    });
    await render();
    await type(search()!, "Groq");
    expect(tile("Groq").disabled).toBe(true);
    await act(async () => {
      search()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector(".splash-clusters")).not.toBeNull();
    expect(container.textContent).not.toContain("Connected. Opening your workspace");
    expect(container.querySelector(".connect-step")).toBeNull();
  });
  it("clusters the providers, subscriptions first", async () => {
    await render();
    expect(labels()).toEqual(["Subscriptions", "Gateways", "On this machine", "Custom endpoint", "With an API key"]);
    expect(names("subscription")).toEqual(["ChatGPT", "Grok"]);
    expect(names("gateway")).toEqual(["OpenRouter", "Nous Portal"]);
    expect(names("custom")).toEqual(["OpenAI-compatible"]);
    expect(names("key")).toEqual(["OpenAI", "Groq", "Mistral"]);
    expect(container.querySelector("h1")?.textContent).toBe("Connect a model");
  });

  it("sizes tiles by cluster and tells a plan how it signs in", async () => {
    await render();
    const size = (cluster: string) =>
      container.querySelector<HTMLElement>(`.cluster[data-group="${cluster}"] .tiles`)?.dataset.size;
    expect([size("subscription"), size("gateway"), size("key")]).toEqual(["large", "medium", "small"]);
    expect(tile("ChatGPT").textContent).toContain("Sign in through the browser");
    expect(tile("ChatGPT").textContent).toContain("Uses your ChatGPT plan");
    // The dense tiles carry the name; the rest is a tooltip, not clutter.
    expect(tile("Groq").textContent).toBe("Groq");
  });

  it("says nothing is detected, quietly, then shows servers as they are found", async () => {
    await render();
    expect(container.querySelector('.cluster[data-group="local"] .cluster-note')?.textContent).toBe(
      "Start Ollama or LM Studio and it shows up here.",
    );
    expect(names("local")).toEqual([]);

    await act(async () => {
      runInAction(() => {
        dial().kernelView.drivers = drivers([
          offer("Ollama", "http://127.0.0.1:11434/v1", true, "Local OpenAI-compat :11434"),
        ]);
      });
    });
    expect(names("local")).toEqual(["Ollama"]);
    expect(container.querySelector('.cluster[data-group="local"] .cluster-note')).toBeNull();
    expect(tile("Ollama").textContent).toContain("Running: Ollama");
    expect(tile("Ollama").textContent).toContain("localhost:11434");
    expect(tile("Ollama").querySelector(".live-dot")).not.toBeNull();
  });

  it("looks at the drivers while it is open and lets go when it is not", async () => {
    await render();
    expect(dial().look.mock.lastCall).toEqual([[], ["chatgpt", "grok", "openrouter", "nous", "openai-compat"]]);
    await act(async () => {
      root.render(createElement("div"));
    });
    expect(dial().look.mock.lastCall).toEqual([[], []]);
  });

  it("filters the API-key providers, and Enter takes the only match", async () => {
    await render();
    const field = search();
    if (field == null) throw new Error("no search");
    expect(field.getAttribute("aria-label")).toBe("Search providers that take an API key");
    await type(field, "gr");
    expect(names("key")).toEqual(["Groq"]);
    // Subscriptions are not filtered away: the search is the key cluster's.
    expect(names("subscription")).toEqual(["ChatGPT", "Grok"]);
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(dial().connectionsCreate).toHaveBeenCalledWith({
      source: { kind: "driver", driver: "openai-compat" },
      name: "Groq",
      settings: { baseUrl: "https://api.groq.com/openai/v1" },
    });

    await act(async () => {
      root.render(createElement("div"));
    });
    await render();
    const again = search();
    if (again == null) throw new Error("no search");
    await type(again, "zzz");
    expect(container.querySelector('.cluster[data-group="key"] .cluster-note')?.textContent).toBe(
      "No provider matches.",
    );
  });

  it("runs the Flow step in place of the grid on the control plane, and returns focus on cancel", async () => {
    dial().connectionsCreate.mockResolvedValueOnce({
      status: "needs_input",
      flowId: "p1",
      expiresAtMs: Date.now() + 60_000,
      step: { kind: "input", title: "API key", secret: true },
    });
    await render();
    await click(tile("Groq"));
    expect(dial().connectionsCreate).toHaveBeenCalledWith({
      source: { kind: "driver", driver: "openai-compat" },
      name: "Groq",
      settings: { baseUrl: "https://api.groq.com/openai/v1" },
    });
    expect(container.querySelector(".connect-step")).not.toBeNull();
    expect(container.querySelector(".splash-clusters")).toBeNull();
    expect(container.querySelector("label")?.textContent).toBe("API key");

    const cancel = [...container.querySelectorAll("button")].find((node) => node.textContent === "Cancel");
    if (cancel == null) throw new Error("no cancel");
    await click(cancel);
    expect(dial().flowCancel).toHaveBeenCalledWith({ flowId: "p1" });
    expect(container.querySelector(".connect-step")).toBeNull();
    expect(document.activeElement).toBe(tile("Groq"));
  });

  it("disables the tiles when link is present or kernel is absent", async () => {
    await act(async () => {
      runInAction(() => {
        dial().link = { kind: "reconnecting" };
      });
    });
    await render();
    expect(tile("ChatGPT").disabled).toBe(true);
    expect(tile("Groq").disabled).toBe(true);

    await act(async () => {
      runInAction(() => {
        dial().link = null;
        dial().kernelConnected = false;
      });
    });
    expect(container.querySelector("button.tile")).toBeNull();
  });

  it("says it is connected while the kernel catches up", async () => {
    dial().connectionsCreate.mockResolvedValueOnce({
      status: "done",
      result: { connectionId: "chatgpt" },
    });
    await render();
    await click(tile("ChatGPT"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Connected. Opening your workspace");
    expect(container.querySelector('[role="status"]')?.hasAttribute("data-waiting")).toBe(false);
    expect(container.querySelector(".link-glyph")?.hasAttribute("data-waiting")).toBe(false);
    expect(container.querySelector(".link-glyph")?.hasAttribute("data-settled")).toBe(true);
  });

  it("advances through Stage 2 (required Decision model) and Stage 3 (optional Embedding model) when auxiliary drivers are present", async () => {
    runInAction(() => {
      dial().kernelView.drivers = {
        ...drivers(),
        "local-ml": { name: "local-ml", description: "Local HF", abilityClaim: ["embedding", "decision"], offers: [] },
        "auxiliary-api": {
          name: "auxiliary-api",
          description: "Auxiliary API",
          abilityClaim: ["embedding", "decision"],
          offers: [],
        },
      };
      dial().kernelView.connections = {
        openrouter: {
          name: "OpenRouter",
          driver: { name: "openrouter", abilityClaim: ["completion"] },
          configuration: {},
          live: { models: ["google/gemini-2.5-flash-lite", "anthropic/claude-sonnet-4.5"] },
        },
      };
      dial().kernelView.kvs = {};
    });

    await render();
    expect(container.querySelector("h1")?.textContent).toBe("Select a decision model");

    const saveDecisionBtn = [...container.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("Save decision model"),
    );
    expect(saveDecisionBtn).toBeDefined();
    await click(saveDecisionBtn!);

    expect(dial().kernelPatchConfig).toHaveBeenCalledWith({
      decisionConnectionId: "openrouter",
      decisionModel: "google/gemini-2.5-flash-lite",
      judgeConnectionId: "openrouter",
      judgeModel: "google/gemini-2.5-flash-lite",
    });

    // Automatically transitions to Stage 3 (Embedding model)
    expect(container.querySelector("h1")?.textContent).toBe("Configure memory vector search");
    const caption = container.querySelector('[data-testid="aux-recommendation-caption"]')?.textContent ?? "";
    expect(caption).toContain("Global (MTEB(Multilingual, v2))");

    const offTab = [...container.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("Off (FTS lexical only)"),
    );
    expect(offTab).toBeDefined();
    await click(offTab!);

    const finishBtn = [...container.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("Finish setup"),
    );
    expect(finishBtn).toBeDefined();
    await click(finishBtn!);

    expect(dial().kernelPatchConfig).toHaveBeenLastCalledWith({
      embeddingMode: "off",
      embeddingConnectionId: null,
      embeddingModel: null,
      auxiliaryOnboardingDone: true,
    });
  });
});
