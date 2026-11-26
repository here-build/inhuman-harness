// @vitest-environment happy-dom

import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DriverSpec } from "@inhuman.tools/expectations";
import type { FlowStep } from "@inhuman.tools/rpc-core/flow";
import { runInAction } from "mobx";
import { userEvent, within } from "storybook/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { kernel, session, StoryDial, type ConnectScripts, type WireSpec } from "../../__stories__/world.js";
import { SettingsDialog } from "../settings.js";

let dial: StoryDial;
vi.mock("../../client/context.js", () => ({ useDial: () => dial }));

let container: HTMLDivElement;
let root: Root;
let user: ReturnType<typeof userEvent.setup>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  dial = new StoryDial({ kernel: kernel({ wires: [] }) });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  user = userEvent.setup({ document });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  dial.kernel?.destroy();
  delete document.documentElement.dataset.scheme;
  window.localStorage.removeItem("inhuman.scheme");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function click(name: string) {
  await act(async () => user.click(within(document.body).getByRole("button", { name })));
}

async function fill(label: string, value: string) {
  const input = within(document.body).getByLabelText(label) as HTMLInputElement | HTMLTextAreaElement;
  await act(async () => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

describe("SettingsDialog", () => {
  it("writes trimmed Skills fields with multiline body and clears body after save", async () => {
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Skills");

    const scope = within(document.body).getByLabelText("Where");
    expect(scope.getAttribute("aria-haspopup")).toBe("listbox");
    await act(async () => user.click(scope));
    await act(async () => user.click(within(document.body).getByRole("option", { name: "Home" })));

    await fill("Name", "  review-new  ");
    await fill("Description", "Verify code changes");
    const body = '  Keep literal values.\n{"case": "MixedCase"}\n';
    const textarea = await fill("Body", body);
    expect(textarea.tagName).toBe("TEXTAREA");

    await click("Save skill");
    expect(dial.calls.find((call) => call.method === "control.skills.upsert")?.params).toEqual({
      name: "review-new",
      description: "Verify code changes",
      body,
    });
    expect(within(document.body).getByRole("status").textContent).toBe("Skill saved.");
    expect(within(document.body).getByLabelText<HTMLTextAreaElement>("Body").value).toBe("");
  });

  it("validates Runtime fields, saves TriggerRange sliders to control.kernel.patchConfig, and preserves input on RPC failure", async () => {
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Runtime");

    await fill("Turns to keep", "not a number");
    await click("Save");
    expect(dial.calls.some((call) => call.method === "control.kernel.patchConfig")).toBe(false);
    expect(within(document.body).getByRole("status").textContent).toContain("need numbers");

    await fill("Turns to keep", "12");
    const soft = within(document.body).getByLabelText<HTMLInputElement>("Soft trigger");
    await act(async () => {
      soft.focus();
      await user.keyboard("{ArrowLeft}{ArrowLeft}");
    });
    expect(soft.value).toBe("78");

    await click("Save");
    expect(dial.calls.find((call) => call.method === "control.kernel.patchConfig")?.params).toMatchObject({
      compactKeepTurns: 12,
      compactTriggers: { soft: "78%", hard: "90%" },
    });
    expect(within(document.body).getByRole("status").textContent).toBe("Runtime settings saved.");

    vi.spyOn(dial.control.kernel, "patchConfig").mockRejectedValueOnce(new Error("Could not save runtime settings."));
    await fill("Turns to keep", "13");
    expect(within(document.body).queryByRole("status")).toBeNull();
    await click("Save");
    const failure = within(document.body).getByRole("status");
    expect(failure.textContent).toBe("Could not save runtime settings.");
    expect(failure.classList.contains("text-danger")).toBe(true);
    expect(within(document.body).getByLabelText<HTMLInputElement>("Turns to keep").value).toBe("13");
  });
});

const WEB_WIRES: readonly WireSpec[] = [
  { id: "tavily", name: "Tavily", models: [], can: ["web-search", "web-extract"], keyMask: "tvly-…9" },
  { id: "grok", name: "Grok", models: ["grok-4.7"], can: ["completion", "web-search"] },
  { id: "web-keyless", name: "web-keyless", models: [], can: ["web-search", "web-extract"] },
];

/** A world with an open session, so kernel-scope KV writes have a port. */
async function openWebWorld(wires: readonly WireSpec[], connect?: ConnectScripts) {
  dial.kernel?.destroy();
  const opened = session({ id: "web-session", turns: [] });
  dial = new StoryDial({ kernel: kernel({ wires }), sessions: [opened], connect });
  await dial.follow({ kind: "session", sessionId: opened.root.sessionId });
}

async function chooseOption(label: string, option: string) {
  const trigger = within(document.body).getByLabelText(label);
  await act(async () => user.click(trigger));
  await act(async () => user.click(within(document.body).getByRole("option", { name: option })));
}

describe("Web section", () => {
  it("pins search and extract independently and returns to Auto", async () => {
    await openWebWorld(WEB_WIRES);
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Web");

    await chooseOption("Search provider", "Tavily");
    expect(dial.calls.find((call) => call.method === "control.kernel.patchConfig")?.params).toEqual({
      webSearchConnectionId: "tavily",
    });
    expect(dial.kernel!.root.kvs["web-search-connection"]).toBe("tavily");

    // Grok claims completion + web-search: it is a search candidate, never an extract one.
    const extract = within(document.body).getByLabelText("Extract provider");
    await act(async () => user.click(extract));
    expect(within(document.body).queryByRole("option", { name: "Grok" })).toBeNull();
    await act(async () => user.click(within(document.body).getByRole("option", { name: "web-keyless" })));
    expect(dial.kernel!.root.kvs["web-extract-connection"]).toBe("web-keyless");
    expect(dial.kernel!.root.kvs["web-search-connection"]).toBe("tavily");

    await chooseOption("Search provider", "Auto");
    expect(dial.kernel!.root.kvs["web-search-connection"]).toBeUndefined();
  });

  it("toggles the keyless fallback in kernel scope and warns when nothing else serves web", async () => {
    await openWebWorld([WEB_WIRES[2]]);
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Web");

    const toggle = within(document.body).getByRole("checkbox", { name: "Use as fallback" }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await act(async () => user.click(toggle));
    expect(
      dial.calls.filter((call) => call.method === "control.kernel.patchConfig").map((call) => call.params),
    ).toContainEqual({ webKeylessFallback: false });
    expect(within(document.body).getByRole("status").textContent).toContain("No other web provider is connected");

    await act(async () => user.click(toggle));
    expect(dial.kernel!.root.kvs["web.keyless_fallback"]).toBe("true");
    expect(within(document.body).queryByRole("status")).toBeNull();
  });

  it("adopts a keyed vendor through the Flow API-key step", async () => {
    const step: FlowStep = { kind: "input", title: "Exa API key", secret: true };
    await openWebWorld(WEB_WIRES, {
      exa: [step, { done: "exa", wire: { id: "exa", name: "Exa", models: [], can: ["web-search", "web-extract"] } }],
    });
    runInAction(() => {
      dial.kernel!.root.drivers["exa"] = new DriverSpec({
        name: "exa",
        description: "Exa neural search",
        abilityClaim: ["web-search", "web-extract"],
      });
    });
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Web");
    await click("Add API key");
    await act(async () => user.click(within(document.body).getByRole("button", { name: /Exa neural search/ })));

    expect(dial.calls.find((call) => call.method === "control.connections.create")?.params).toEqual({
      source: { kind: "driver", driver: "exa" },
    });
    await fill("Exa API key", "exa-key-123");
    await click("Continue");
    expect(dial.calls.find((call) => call.method === "flow.submit")?.params).toMatchObject({
      answer: { kind: "text", input: "exa-key-123" },
    });
    expect(dial.kernel!.root.connections["exa"]).toBeDefined();
    expect(within(document.body).getAllByText("Exa").length).toBeGreaterThan(0);
    expect(within(document.body).queryByLabelText("Exa API key")).toBeNull();
  });

  it("keeps web-only providers out of Connections and Models", async () => {
    await openWebWorld(WEB_WIRES);
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));

    await click("Connections");
    expect(within(document.body).queryByText("Tavily")).toBeNull();
    expect(within(document.body).getByText("Grok")).toBeTruthy();

    await click("Models");
    expect(within(document.body).queryByText("Tavily")).toBeNull();
    expect(within(document.body).getByText("Grok")).toBeTruthy();

    await click("Web");
    expect(within(document.body).getAllByText("Tavily").length).toBeGreaterThan(0);
  });

  it("persists Appearance color-scheme selection", async () => {
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    const darkRadio = within(document.body).getByRole("radio", { name: "Dark" });
    await act(async () => user.click(darkRadio));
    expect(document.documentElement.dataset.scheme).toBe("dark");
    expect(window.localStorage.getItem("inhuman.scheme")).toBe("dark");

    const systemRadio = within(document.body).getByRole("radio", { name: "System" });
    await act(async () => user.click(systemRadio));
    expect(document.documentElement.dataset.scheme).toBeUndefined();
    expect(window.localStorage.getItem("inhuman.scheme")).toBeNull();
  });

  it("cancels an active Flow step when Settings unmounts before completion", async () => {
    const step: FlowStep = { kind: "input", title: "Exa API key", secret: true };
    await openWebWorld(WEB_WIRES, {
      exa: [step, { done: "exa", wire: { id: "exa", name: "Exa", models: [], can: ["web-search", "web-extract"] } }],
    });
    runInAction(() => {
      dial.kernel!.root.drivers["exa"] = new DriverSpec({
        name: "exa",
        description: "Exa neural search",
        abilityClaim: ["web-search", "web-extract"],
      });
    });
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Web");
    await click("Add API key");
    await act(async () => user.click(within(document.body).getByRole("button", { name: /Exa neural search/ })));

    expect(within(document.body).getByLabelText("Exa API key")).toBeTruthy();
    await act(async () => root.unmount());

    expect(dial.calls.filter((call) => call.method === "flow.cancel").map((call) => call.params)).toContainEqual({
      flowId: expect.any(String),
    });
  });

  it("defaults Skills scope to Home when no project is open and omits This project", async () => {
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Skills");

    const scope = within(document.body).getByLabelText("Where");
    expect(scope.textContent).toContain("Home");
    await act(async () => user.click(scope));
    expect(within(document.body).queryByRole("option", { name: "This project" })).toBeNull();
    await act(async () => user.click(within(document.body).getByRole("option", { name: "Home" })));

    await fill("Name", "home-default");
    await fill("Description", "Home skill");
    await fill("Body", "body\n");
    await click("Save skill");

    const writeCall = dial.calls.find((call) => call.method === "control.skills.upsert")?.params as Record<
      string,
      unknown
    >;
    expect(writeCall).toEqual({
      name: "home-default",
      description: "Home skill",
      body: "body\n",
    });
    expect("project" in writeCall).toBe(false);
  });

  it("writes Web routing pins and fallback via control RPC without an open session", async () => {
    dial.kernel?.destroy();
    dial = new StoryDial({ kernel: kernel({ wires: WEB_WIRES }) });
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Web");

    await chooseOption("Search provider", "Tavily");
    expect(dial.calls.find((call) => call.method === "control.kernel.patchConfig")?.params).toEqual({
      webSearchConnectionId: "tavily",
    });
    expect(dial.kernel!.root.kvs["web-search-connection"]).toBe("tavily");

    const toggle = within(document.body).getByRole("checkbox", { name: "Use as fallback" }) as HTMLInputElement;
    await act(async () => user.click(toggle));
    expect(dial.kernel!.root.kvs["web.keyless_fallback"]).toBe("false");
  });

  it("collapses TUI-only Runtime settings behind a closed Disclosure by default", async () => {
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Runtime");

    const trigger = within(document.body).getByRole("button", { name: "Terminal (TUI) settings" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    const panel = within(document.body).getByLabelText("Status line").closest(".gp-disclosure-panel");
    expect(panel?.hasAttribute("hidden")).toBe(true);

    await act(async () => user.click(trigger));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(panel?.hasAttribute("hidden")).toBe(false);
    expect(within(document.body).getByLabelText("Status line")).toBeTruthy();
    expect(within(document.body).getByLabelText("Status refresh")).toBeTruthy();
    expect(within(document.body).getByLabelText("Super key")).toBeTruthy();
    expect(within(document.body).getByLabelText("Hide floor-allow calls on the compact tape")).toBeTruthy();
  });
});
