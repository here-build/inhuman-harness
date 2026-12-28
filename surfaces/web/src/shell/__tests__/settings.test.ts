// @vitest-environment happy-dom

import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DriverSpec } from "@inhuman.tools/harness-model/expectations";
import { InstalledPlugin } from "@inhuman.tools/harness-model";
import type { FlowStep } from "@inhuman.tools/rpc/flow";
import { runInAction } from "mobx";
import { userEvent, within } from "storybook/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  kernel,
  PROJECT,
  project,
  session,
  StoryDial,
  WIRES,
  type ConnectScripts,
  type WireSpec,
} from "../../__stories__/world.js";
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

async function blur(input: HTMLElement) {
  await act(async () => {
    input.focus();
    input.blur();
  });
}

async function chooseOption(label: string, option: string | RegExp) {
  const trigger = within(document.body).getByLabelText(label);
  await act(async () => user.click(trigger));
  await act(async () => user.click(within(document.body).getByRole("option", { name: option })));
}

describe("SettingsDialog", () => {
  it("omits the redundant Connections dump and opens directly on grouped Models navigation", async () => {
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    expect(within(document.body).queryByRole("button", { name: "Connections" })).toBeNull();
    expect(within(document.body).getByRole("dialog", { name: "Models" })).toBeTruthy();
    expect(within(document.body).getByText("Providers")).toBeTruthy();
    expect(within(document.body).getByText("Extensions")).toBeTruthy();
    expect(within(document.body).getByText("Policy & Runtime")).toBeTruthy();
  });

  it("writes trimmed Skills fields, clears body after save, and loads existing skills via Edit", async () => {
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Skills");

    const scope = within(document.body).getByLabelText("Stored in");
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

    // Clicking Edit loads the saved skill back into the form preserving leading indentation.
    await click("Edit review-new");
    expect(within(document.body).getByLabelText<HTMLInputElement>("Name").value).toBe("review-new");
    expect(within(document.body).getByLabelText<HTMLInputElement>("Description").value).toBe("Verify code changes");
    expect(within(document.body).getByLabelText<HTMLTextAreaElement>("Body").value).toBe(body.trimEnd());
  });

  it("live-applies Runtime & Interface fields on commit/slider release, validates inputs, and preserves draft on RPC failure", async () => {
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Runtime & Interface");
    expect(within(document.body).queryByRole("button", { name: "Save" })).toBeNull();

    const turnsInput = await fill("Turns to keep", "not a number");
    await blur(turnsInput);
    expect(dial.calls.some((call) => call.method === "control.kernel.patchConfig")).toBe(false);
    expect(within(document.body).getByRole("status").textContent).toContain("whole number of 1 or more");

    const validTurns = await fill("Turns to keep", "12");
    await blur(validTurns);
    expect(dial.calls.find((call) => call.method === "control.kernel.patchConfig")?.params).toEqual({
      compactKeepTurns: 12,
    });

    const soft = within(document.body).getByLabelText<HTMLInputElement>("Soft trigger");
    await act(async () => {
      soft.focus();
      await user.keyboard("{ArrowLeft}{ArrowLeft}");
    });
    expect(soft.value).toBe("78");
    expect(
      dial.calls.filter((call) => call.method === "control.kernel.patchConfig").map((call) => call.params),
    ).toContainEqual({
      compactTriggers: { soft: "78%", hard: "90%" },
    });

    vi.spyOn(dial.control.kernel, "patchConfig").mockRejectedValueOnce(new Error("Could not save runtime settings."));
    const failingTurns = await fill("Turns to keep", "13");
    await blur(failingTurns);
    const failure = within(document.body).getByRole("status");
    expect(failure.textContent).toContain("Could not save runtime settings.");
    expect(failure.classList.contains("settings-notice")).toBe(true);
    expect(within(document.body).getByLabelText<HTMLInputElement>("Turns to keep").value).toBe("13");
  });

  it("live-applies Memory & Auxiliary Decision model and Embedding mode in paired Provider + Model rows without requiring a Save button", async () => {
    dial.kernel?.destroy();
    dial = new StoryDial({ kernel: kernel({ wires: WIRES }) });
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Memory & Auxiliary");
    expect(within(document.body).queryByRole("button", { name: /Save auxiliary/i })).toBeNull();
    expect(within(document.body).queryByText(/Reserved/)).toBeNull();

    await chooseOption("Decision provider", "ChatGPT");
    expect(
      dial.calls.filter((call) => call.method === "control.kernel.patchConfig").map((call) => call.params),
    ).toContainEqual({
      decisionConnectionId: "chatgpt",
      decisionModel: "gpt-6.1-sol",
      judgeConnectionId: "chatgpt",
      judgeModel: "gpt-6.1-sol",
      auxiliaryOnboardingDone: true,
    });

    // Provider and model share a .settings-pair horizontal row, and the hint sits inside the label row.
    const decisionPair = within(document.body).getByLabelText("Decision provider").closest(".settings-pair");
    expect(decisionPair).not.toBeNull();
    const modelInput = within(decisionPair as HTMLElement).getByRole("combobox", { name: "Decision model" });
    expect(modelInput.closest(".settings-setting")?.querySelector(".gp-field-label-row .settings-hint")).not.toBeNull();

    // Selecting another discovered model from the combobox live-applies immediately.
    await act(async () =>
      user.click(within(decisionPair as HTMLElement).getByRole("button", { name: /Show suggestions/ })),
    );
    await act(async () => user.click(within(document.body).getByRole("option", { name: "gpt-6-mini" })));
    expect(dial.kernel!.root.kvs.decisionModel).toBe("gpt-6-mini");

    await chooseOption("Embedding mode", /Remote API/);
    expect(dial.kernel!.root.kvs.embeddingMode).toBe("api");
    expect(within(document.body).getByLabelText("Embedding provider").closest(".settings-pair")).not.toBeNull();
  });

  it("renders Foreground bot toggle only for plugins that declare bots", async () => {
    runInAction(() => {
      dial.kernel!.root.plugins.goal = new InstalledPlugin({
        pluginName: "goal",
        enabled: true,
        foreground: true,
        hasForegroundBot: true,
      });
      dial.kernel!.root.plugins["offload-tingle"] = new InstalledPlugin({
        pluginName: "offload-tingle",
        enabled: true,
        foreground: true,
        hasForegroundBot: false,
      });
    });
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Plugins");

    expect(within(document.body).getByRole("switch", { name: "goal foreground bot" })).toBeTruthy();
    expect(within(document.body).queryByRole("switch", { name: "offload-tingle foreground bot" })).toBeNull();
  });

  it("edits Global and Project permission rules in Permissions and offers explicit Current session overrides", async () => {
    dial.kernel?.destroy();
    const proj = project(PROJECT, []);
    const opened = session({ id: "perm-session", project: PROJECT, turns: [] });
    dial = new StoryDial({
      kernel: kernel({ projects: [PROJECT], wires: WIRES }),
      projects: [proj],
      sessions: [opened],
    });
    await dial.follow({ kind: "session", sessionId: opened.root.sessionId });

    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Permissions");

    // Current session bar lets the operator override the open session separately.
    const sessionRegion = within(document.body).getByRole("region", { name: "Current session overrides" });
    await act(async () => user.click(within(sessionRegion).getByRole("radio", { name: "Session: yolo" })));
    expect(dial.calls.find((call) => call.method === "runtime.policy.setMode")?.params).toEqual({
      sessionId: opened.root.sessionId,
      mode: "yolo",
    });

    // Project scope is selected by default when a project is open; toggling a class writes project policy.
    const installGroup = within(document.body).getByRole("radiogroup", { name: "Installs packages" });
    await act(async () => user.click(within(installGroup).getByRole("radio", { name: "always" })));
    expect(dial.calls.find((call) => call.method === "control.projects.setClassMode")?.params).toEqual({
      projectId: PROJECT,
      classId: "package-install",
      mode: "always",
    });

    // Switching to Global defaults writes global authorization via patchConfig.
    const scopeGroup = within(document.body).getByRole("radiogroup", { name: "Policy scope" });
    await act(async () => user.click(within(scopeGroup).getByRole("radio", { name: "Global defaults" })));
    const globalModeRadios = within(document.body).getByRole("radiogroup", { name: "Global permission mode" });
    await act(async () => user.click(within(globalModeRadios).getByRole("radio", { name: /^manual/ })));
    expect(
      dial.calls.filter((call) => call.method === "control.kernel.patchConfig").map((call) => call.params),
    ).toContainEqual({ defaultPermissionMode: "manual" });
  });
});

const WEB_WIRES: readonly WireSpec[] = [
  { id: "tavily", name: "Tavily", models: [], can: ["web-search", "web-extract"], keyMask: "tvly-…9" },
  { id: "grok", name: "Grok", models: ["grok-4.7"], can: ["completion", "web-search"] },
  { id: "web-keyless", name: "web-keyless", models: [], can: ["web-search", "web-extract"] },
];

async function openWebWorld(wires: readonly WireSpec[], connect?: ConnectScripts) {
  dial.kernel?.destroy();
  const opened = session({ id: "web-session", turns: [] });
  dial = new StoryDial({ kernel: kernel({ wires }), sessions: [opened], connect });
  await dial.follow({ kind: "session", sessionId: opened.root.sessionId });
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

    const extract = within(document.body).getByLabelText("Extract provider");
    await act(async () => user.click(extract));
    expect(within(document.body).queryByRole("option", { name: "Grok" })).toBeNull();
    await act(async () => user.click(within(document.body).getByRole("option", { name: "Public free tiers" })));
    expect(dial.kernel!.root.kvs["web-extract-connection"]).toBe("web-keyless");
    expect(dial.kernel!.root.kvs["web-search-connection"]).toBe("tavily");

    await chooseOption("Search provider", "Auto");
    expect(dial.kernel!.root.kvs["web-search-connection"]).toBeUndefined();
  });

  it("toggles the public free-tier fallback in kernel scope and warns when nothing else serves web", async () => {
    await openWebWorld([WEB_WIRES[2]]);
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Web");

    const toggle = within(document.body).getByRole("switch", { name: "Use as fallback" }) as HTMLInputElement;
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
    await click("Add web provider");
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

  it("keeps web-only providers out of Models", async () => {
    await openWebWorld(WEB_WIRES);
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));

    expect(within(document.body).queryByText("Tavily")).toBeNull();
    expect(within(document.body).getByText("Grok")).toBeTruthy();

    await click("Web");
    expect(within(document.body).getAllByText("Tavily").length).toBeGreaterThan(0);
  });

  it("persists Appearance color-scheme selection inside Runtime & Interface", async () => {
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Runtime & Interface");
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
    await click("Add web provider");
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

    const scope = within(document.body).getByLabelText("Stored in");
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

    const toggle = within(document.body).getByRole("switch", { name: "Use as fallback" }) as HTMLInputElement;
    await act(async () => user.click(toggle));
    expect(dial.kernel!.root.kvs["web.keyless_fallback"]).toBe("false");
  });

  it("collapses TUI-only settings behind a closed Disclosure by default", async () => {
    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Runtime & Interface");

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
    expect(
      within(document.body).getByRole("switch", { name: "Hide routine read and search calls in compact view" }),
    ).toBeTruthy();
  });

  it("displays discovered native decision protocol badge, features, and decisionModels in Memory & Auxiliary and Models facts", async () => {
    dial.kernel?.destroy();
    dial = new StoryDial({ kernel: kernel({ wires: WIRES }) });
    runInAction(() => {
      const conn = dial.kernel!.root.connections.openrouter;
      if (conn !== undefined) {
        conn.stampProcess({
          readyState: conn.readyState,
          error: conn.error,
          live: {
            ...conn.live,
            capabilities: ["completion", "decision"],
            decisionModels: ["typesafe/jev-1.14"],
            decision: {
              protocol: "jev",
              endpointUrl: "https://openrouter.ai/api/v1/decisions",
              native: true,
              features: ["noul", "choice", "score", "images", "batch"],
            },
          },
        });
      }
    });

    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    expect(within(document.body).getByText("Native Jev / SystemOne (noul, choice, score, images, batch)")).toBeTruthy();
    expect(within(document.body).getByText("1 (typesafe/jev-1.14)")).toBeTruthy();

    await click("Memory & Auxiliary");
    await chooseOption("Decision provider", "OpenRouter");

    const status = within(document.body).getByTestId("decision-protocol-status");
    expect(status.textContent).toContain("Native Jev / SystemOne");
    expect(status.textContent).toContain("noul, choice, score, images, batch");
    expect(status.textContent).toContain("1 decision model");
    expect(dial.kernel!.root.kvs.decisionModel).toBe("typesafe/jev-1.14");
  });

  it("renders needs_input flow and rebinds dangling decisionConnectionId when connecting an auxiliary API", async () => {
    dial.kernel?.destroy();
    dial = new StoryDial({ kernel: kernel({ wires: WIRES }) });
    runInAction(() => {
      dial.kernel!.root.kvs.decisionConnection = "auxiliary-api";
      dial.kernel!.root.kvs.judgeConnection = "auxiliary-api";
    });
    const createSpy = vi.spyOn(dial.control.connections, "create").mockResolvedValue({
      status: "needs_input",
      flowId: "aux-flow-1",
      expiresAtMs: Date.now() + 60_000,
      step: {
        kind: "input",
        title: "Model ID",
        description: "Enter the decision model ID.",
      } satisfies FlowStep,
    });
    const submitSpy = vi.spyOn(dial.flow, "submit").mockResolvedValue({
      status: "done",
      result: { connectionId: "levanto" },
    });

    await act(async () => root.render(h(SettingsDialog, { onDismiss: vi.fn() })));
    await click("Memory & Auxiliary");
    await click("Connect Auxiliary API");
    await fill("API endpoint URL", "https://api.levanto.ai/v1");
    await click("Connect and apply");

    expect(createSpy).toHaveBeenCalledWith({
      source: { kind: "driver", driver: "auxiliary-api" },
      settings: { baseUrl: "https://api.levanto.ai/v1" },
      secrets: {},
    });
    // The ConnectStep prompt must appear instead of silently leaving the UI unchanged.
    expect(within(document.body).getByText("Model ID")).toBeTruthy();

    await fill("Model ID", "jev-latest");
    await click("Continue");

    expect(submitSpy).toHaveBeenCalledWith({
      flowId: "aux-flow-1",
      answer: { kind: "text", input: "jev-latest" },
    });
    expect(dial.kernel!.root.kvs.decisionConnection).toBe("levanto");
    expect(dial.kernel!.root.kvs.judgeConnection).toBe("levanto");
  });
});
