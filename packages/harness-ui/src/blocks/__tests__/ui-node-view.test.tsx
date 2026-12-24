// @vitest-environment happy-dom

import { act, createElement as h, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UiActionTarget, UiNode } from "@inhuman.tools/harness-core";
import { userEvent, within } from "storybook/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UiNodeView } from "../../index.js";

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

describe("UiNodeView", () => {
  it("renders empty as null", async () => {
    await render(h(UiNodeView, { node: { type: "empty" } }));
    expect(container.innerHTML).toBe("");
  });

  it("renders text, badge, status_item, key_value, and tone classes without raw HTML injection", async () => {
    const htmlPayload = "<img src=x onerror=alert(1)>";
    const node: UiNode = {
      type: "stack",
      direction: "vertical",
      gap: "normal",
      children: [
        { type: "text", content: htmlPayload, tone: "danger" },
        { type: "badge", label: "PASS", tone: "success" },
        { type: "status_item", label: "compile", status: "active", detail: "2 files" },
        { type: "status_item", label: "lint", status: "failed" },
        { type: "key_value", key: "latency", value: "42ms", tone: "warning" },
      ],
    };

    await render(h(UiNodeView, { node, className: "custom-root" }));

    const rootStack = container.querySelector<HTMLElement>('[data-ui-node="stack"]')!;
    expect(rootStack.classList.contains("custom-root")).toBe(true);
    expect(rootStack.dataset.direction).toBe("vertical");
    expect(rootStack.dataset.gap).toBe("normal");

    // Text stays escaped text node, never parsed HTML.
    const textEl = container.querySelector<HTMLElement>('[data-ui-node="text"]')!;
    expect(textEl.textContent).toBe(htmlPayload);
    expect(textEl.querySelector("img")).toBeNull();
    expect(textEl.classList.contains("ui-node-tone-danger")).toBe(true);

    const badgeEl = container.querySelector<HTMLElement>('[data-ui-node="badge"]')!;
    expect(badgeEl.textContent).toBe("PASS");
    expect(badgeEl.classList.contains("ui-node-tone-success")).toBe(true);

    const statusEls = container.querySelectorAll<HTMLElement>('[data-ui-node="status_item"]');
    expect(statusEls).toHaveLength(2);
    expect(statusEls[0]!.dataset.status).toBe("active");
    expect(statusEls[0]!.classList.contains("ui-node-tone-info")).toBe(true);
    expect(statusEls[0]!.textContent).toContain("compile");
    expect(statusEls[0]!.textContent).toContain("2 files");
    expect(statusEls[1]!.dataset.status).toBe("failed");
    expect(statusEls[1]!.classList.contains("ui-node-tone-danger")).toBe(true);

    const kvEl = container.querySelector<HTMLElement>('[data-ui-node="key_value"]')!;
    expect(kvEl.textContent).toContain("latency:");
    expect(kvEl.querySelector(".ui-node-kv-value")?.classList.contains("ui-node-tone-warning")).toBe(true);
  });

  it("renders determinate, zero-total, and indeterminate progress bars", async () => {
    const node: UiNode = {
      type: "stack",
      direction: "vertical",
      gap: "tight",
      children: [
        { type: "progress", label: "tests", current: 7, total: 10, status: "completed" },
        { type: "progress", label: "zero", current: 2, total: 0 },
        { type: "progress", label: "scan", current: 5, status: "active" },
      ],
    };

    await render(h(UiNodeView, { node }));

    const bars = container.querySelectorAll<HTMLProgressElement>("progress.ui-node-progress-bar");
    expect(bars).toHaveLength(3);
    expect(bars[0]!.value).toBe(7);
    expect(bars[0]!.max).toBe(10);
    expect(bars[1]!.value).toBe(0);
    expect(bars[1]!.max).toBe(1);
    expect(bars[2]!.hasAttribute("value")).toBe(false);
    expect(container.textContent).toContain("7 / 10");
    expect(container.textContent).toContain("5 · in progress");
  });

  it("renders nested list and diff nodes cleanly", async () => {
    const node: UiNode = {
      type: "stack",
      direction: "horizontal",
      gap: "tight",
      children: [
        {
          type: "list",
          ordered: true,
          items: [
            { type: "text", content: "one", tone: "neutral" },
            {
              type: "list",
              ordered: false,
              items: [{ type: "text", content: "nested", tone: "muted" }],
            },
          ],
        },
        {
          type: "diff",
          label: "src/app.ts",
          before: "const a = 1;\nconst b = 2;",
          after: "const a = 3;",
        },
      ],
    };

    await render(h(UiNodeView, { node }));

    const ol = container.querySelector("ol.ui-node-list");
    const ul = ol?.querySelector("ul.ui-node-list");
    expect(ol).not.toBeNull();
    expect(ul).not.toBeNull();
    expect(ul?.querySelector('[data-ui-node="text"]')?.classList.contains("ui-node-tone-muted")).toBe(true);

    const diffEl = container.querySelector<HTMLElement>('[data-ui-node="diff"]')!;
    expect(diffEl.querySelector(".ui-node-diff-label")?.textContent).toBe("src/app.ts");
    const removed = diffEl.querySelectorAll(".ui-node-diff-removed");
    const added = diffEl.querySelectorAll(".ui-node-diff-added");
    expect(removed).toHaveLength(2);
    expect(removed[0]!.textContent).toBe("- const a = 1;");
    expect(added).toHaveLength(1);
    expect(added[0]!.textContent).toBe("+ const a = 3;");
  });

  it("dispatches plugin_invoke and approval_decide targets and respects disabled actions", async () => {
    const dispatched: UiActionTarget[] = [];
    const pluginTarget: UiActionTarget = {
      type: "plugin_invoke",
      plugin: "git-ui",
      action: "stage",
      args_json: '{"path":"README.md"}',
    };
    const approvalTarget: UiActionTarget = {
      type: "approval_decide",
      approval_id: "appr-42",
      decision: "allow_once",
    };

    const node: UiNode = {
      type: "stack",
      direction: "horizontal",
      gap: "tight",
      children: [
        { type: "action", label: "Stage", target: pluginTarget, tone: "info" },
        { type: "action", label: "Allow once", target: approvalTarget, tone: "danger" },
        { type: "action", label: "Disabled", target: approvalTarget, disabled: true },
      ],
    };

    await render(h(UiNodeView, { node, onAction: (target) => dispatched.push(target) }));

    const stageBtn = within(container).getByRole("button", { name: "Stage" });
    const allowBtn = within(container).getByRole("button", { name: "Allow once" });
    const disabledBtn = within(container).getByRole<HTMLButtonElement>("button", { name: "Disabled" });

    expect(stageBtn.classList.contains("ui-node-tone-info")).toBe(true);
    expect(allowBtn.classList.contains("ui-node-tone-danger")).toBe(true);
    expect(allowBtn.dataset.variant).toBe("danger");
    expect(disabledBtn.disabled).toBe(true);

    await act(async () => {
      await user.click(stageBtn);
      await user.click(allowBtn);
      disabledBtn.click();
    });

    expect(dispatched).toEqual([pluginTarget, approvalTarget]);
  });
});
