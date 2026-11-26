// @vitest-environment happy-dom

import { act, createElement as h, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { runInAction } from "mobx";
import { userEvent, within } from "storybook/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { kernel, session, StoryDial } from "../../__stories__/world.js";
import { overridesOf, PermissionMode } from "../permission-mode.js";

let dial: StoryDial;
vi.mock("../../client/context.js", () => ({ useDial: () => dial }));

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const opened = session({ id: "rules-session", turns: [] });
  dial = new StoryDial({ kernel: kernel({ wires: [] }), sessions: [opened] });
  await dial.follow({ kind: "session", sessionId: opened.root.sessionId });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const trigger = () => within(container).getByRole<HTMLButtonElement>("button", { name: /^Permission mode:/ });
const panel = () => within(document.body).getByRole("dialog", { name: "Permission mode" });

async function openPanel(user: ReturnType<typeof userEvent.setup>) {
  await act(async () => user.click(trigger()));
  return panel();
}

describe("permission mode", () => {
  it("opens the whole control from the mode word without changing mode and restores focus on Escape", async () => {
    runInAction(() => {
      dial.session!.root.permissionMode = "manual";
    });
    const user = userEvent.setup({ document });
    await act(async () => root.render(h(PermissionMode)));
    const word = trigger();
    expect(word.textContent).toBe("manual");
    expect(word.dataset.mode).toBe("manual");
    const opened = await openPanel(user);
    expect(within(opened).getByRole<HTMLInputElement>("radio", { name: /^manual/ }).checked).toBe(true);
    expect(within(opened).getByRole("region", { name: "Presets" })).toBeDefined();
    expect(dial.calls.filter((call) => call.method === "runtime.policy.setMode")).toEqual([]);
    await act(async () => user.tab());
    await act(async () => user.keyboard("{Escape}"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(within(document.body).queryByRole("dialog")).toBeNull();
    expect(word.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(word);
  });

  it("flags a classifier failure on the mode word itself and clears it", async () => {
    const sessionRoot = dial.session?.root;
    if (sessionRoot == null) throw new Error("The test session is not attached");
    runInAction(() => {
      sessionRoot.permissionMode = "auto";
      sessionRoot.kvs.judgeConnection = "local";
      sessionRoot.kvs.judgeModel = "judge";
    });
    await act(async () => root.render(h(PermissionMode)));
    expect(trigger().dataset.mode).toBe("auto");
    expect(trigger().dataset.problem).toBeUndefined();
    await act(async () =>
      runInAction(() => {
        sessionRoot.autoModeProblems["local\njudge"] = "No models loaded";
      }),
    );
    expect(trigger().dataset.problem).toBe("");
    expect(trigger().getAttribute("aria-label")).toContain("No models loaded");
    await act(async () =>
      runInAction(() => {
        delete sessionRoot.autoModeProblems["local\njudge"];
      }),
    );
    expect(trigger().dataset.problem).toBeUndefined();
  });

  it("reads overrides by scope and source", () => {
    const sessionLayer = JSON.stringify({
      manual: { classes: { "package-install": "allow" } },
      auto: { classes: { "package-install": "allow" } },
      yolo: { classes: { "package-install": "allow" } },
    });
    const rows = overridesOf(
      { authorizationUserJson: "", authorizationProjectJson: "", authorizationOverlayJson: sessionLayer },
      "manual",
      "",
    );
    expect({
      install: rows.find((row) => row.id === "package-install"),
      network: rows.find((row) => row.id === "network-egress"),
    }).toEqual({
      install: { id: "package-install", effective: "always", session: "always", project: null, source: "session" },
      network: { id: "network-egress", effective: "manual", session: null, project: null, source: "" },
    });
  });

  it("offers always only on unrisky classes and writes a pick at the chosen scope", async () => {
    runInAction(() => {
      dial.session!.root.permissionMode = "manual";
    });
    const user = userEvent.setup({ document });
    await act(async () => root.render(h(PermissionMode)));
    const opened = await openPanel(user);
    const install = within(opened).getByRole("radiogroup", { name: "Installs packages" });
    const credential = within(opened).getByRole("radiogroup", { name: "Touches credentials" });
    expect(within(credential).queryByRole("radio", { name: "always" })).toBeNull();
    await act(async () => user.click(within(opened).getByRole("radio", { name: "this project" })));
    await act(async () => user.click(within(install).getByRole("radio", { name: "always" })));
    expect(dial.calls.filter((call) => call.method === "control.projects.setClassMode")).toEqual([
      {
        method: "control.projects.setClassMode",
        params: { projectId: dial.session!.root.path, classId: "package-install", mode: "always" },
      },
    ]);
  });

  it("applies a preset as its mode plus its class rules", async () => {
    runInAction(() => {
      dial.session!.root.permissionMode = "manual";
    });
    const user = userEvent.setup({ document });
    await act(async () => root.render(h(PermissionMode)));
    const opened = await openPanel(user);
    await act(async () => user.click(within(opened).getByRole("button", { name: /^Auto, edit files freely/ })));
    const sessionId = dial.session!.root.sessionId;
    expect(dial.calls.filter((call) => call.method.startsWith("runtime.policy."))).toEqual([
      { method: "runtime.policy.setMode", params: { sessionId, mode: "auto" } },
      { method: "runtime.policy.setClassMode", params: { sessionId, classId: "workspace-write", mode: "always" } },
    ]);
  });

  it("keeps staged/seed precedence local without RPCs and disables the word when disconnected", async () => {
    type Mode = NonNullable<ComponentProps<typeof PermissionMode>["staged"]>;
    const onStage = vi.fn();
    function Staged() {
      const [staged, setStaged] = useState<Mode | null>(null);
      return h(PermissionMode, {
        seed: "auto",
        staged,
        onStage: (mode) => {
          onStage(mode);
          setStaged(mode);
        },
      });
    }

    const user = userEvent.setup({ document });
    await act(async () => root.render(h(PermissionMode, { staged: "yolo", seed: "auto", onStage: vi.fn() })));
    expect(trigger().textContent).toBe("yolo");
    expect(trigger().dataset.mode).toBe("yolo");

    await act(async () => root.render(h(Staged)));
    const opened = await openPanel(user);
    // Without a live session the panel holds the modes alone.
    expect(within(opened).queryByRole("region", { name: "Presets" })).toBeNull();
    expect(within(opened).queryByRole("region", { name: "Per-class rules" })).toBeNull();
    await act(async () => user.click(within(opened).getByRole("radio", { name: /^yolo/ })));
    expect(onStage).toHaveBeenCalledExactlyOnceWith("yolo");
    expect(trigger().textContent).toBe("yolo");
    expect(dial.calls).toEqual([]);

    dial.kernel?.destroy();
    dial = new StoryDial({ kernel: null, portless: true });
    await act(async () => root.render(h(PermissionMode)));
    expect(trigger().disabled).toBe(true);
    expect(dial.calls).toEqual([]);

    const offlineStage = vi.fn();
    await act(async () => root.render(h(PermissionMode, { seed: "yolo", onStage: offlineStage })));
    expect(trigger().disabled).toBe(false);
    const offline = await openPanel(user);
    await act(async () => user.click(within(offline).getByRole("radio", { name: /^auto/ })));
    expect(offlineStage).toHaveBeenCalledExactlyOnceWith("auto");
    expect(dial.calls).toEqual([]);
  });

  it("routes live mode changes to session vs kernel and follows external MobX updates", async () => {
    const opened = dial.session!;
    runInAction(() => {
      opened.root.permissionMode = "manual";
      dial.kernel!.root.defaultPermissionMode = "yolo";
    });
    const sessionSetMode = vi.spyOn(dial.runtime.policy, "setMode");
    const kernelPatch = vi.spyOn(dial.control.kernel, "patchConfig");
    const user = userEvent.setup({ document });

    await act(async () => root.render(h(PermissionMode)));
    const live = await openPanel(user);
    await act(async () => user.click(within(live).getByRole("radio", { name: /^yolo/ })));
    expect(sessionSetMode).toHaveBeenCalledExactlyOnceWith({ sessionId: opened.root.sessionId, mode: "yolo" });
    expect(kernelPatch).not.toHaveBeenCalled();

    await act(async () =>
      runInAction(() => {
        opened.root.permissionMode = "auto";
      }),
    );
    expect(trigger().textContent).toBe("auto");

    await act(async () => root.unmount());
    root = createRoot(container);
    dial.session?.destroy();
    for (const project of dial.projects.values()) project.destroy();
    dial.kernel?.destroy();
    dial = new StoryDial({ kernel: kernel({ wires: [] }) });
    runInAction(() => {
      dial.kernel!.root.defaultPermissionMode = "manual";
    });
    await act(async () => root.render(h(PermissionMode)));
    const kernelPanel = await openPanel(user);
    await act(async () => user.click(within(kernelPanel).getByRole("radio", { name: /^auto/ })));
    expect(dial.calls).toEqual([{ method: "control.kernel.patchConfig", params: { defaultPermissionMode: "auto" } }]);
    expect(trigger().textContent).toBe("auto");
  });
});
