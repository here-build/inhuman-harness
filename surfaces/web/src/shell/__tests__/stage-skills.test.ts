// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ScmResourceRow } from "@inhuman.tools/harness-contract";
import { observable, runInAction } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { peekSession, resetNewSessions } from "../new-session.js";
import { StageComposer } from "../stage-composer.js";

const createSession = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ sessionId: "minted-1" })));
const navigate = vi.hoisted(() => vi.fn(async (_target: { href: string }) => undefined));
const setMode = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ mode: "auto" })));
const dialHolder = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../client/context.js", () => ({ useDial: () => dialHolder.current }));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ navigate }) }));

function makeSkillRow(over: {
  id: string;
  name: string;
  scope: "project" | "kernel";
  scopeId: string;
  description: string;
  reserved?: boolean;
}): ScmResourceRow {
  return {
    id: over.id,
    kernelId: "local",
    scope: over.scope,
    scopeId: over.scopeId,
    kind: "skill",
    name: over.name,
    source: `---\ndescription: ${over.description}\n---\nbody\n`,
    sha256: "abc",
    updatedAtMs: 0,
  };
}

const dial = {
  link: null,
  createSession,
  runtime: { policy: { setMode } },
  projects: new Map<
    string,
    {
      readonly root: {
        readonly projectId?: string;
        readonly path?: string;
        readonly commands?: Record<string, unknown>;
      };
    }
  >(),
  project: null,
  projectRows: { list: [] as { projectId: string; workspacePath: string }[] },
  scmResources: observable({ list: [] as ScmResourceRow[] }),
  kernel: {
    root: observable({
      connections: {},
      drivers: {},
      kvs: {},
      commands: {} as Record<string, unknown>,
      defaultPermissionMode: "manual",
    }),
  },
};
dialHolder.current = dial;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;
function field(): HTMLTextAreaElement {
  const node = container.querySelector("textarea");
  if (!(node instanceof HTMLTextAreaElement)) throw new TypeError("draft missing");
  return node;
}
async function render(path = "/work/alpha"): Promise<void> {
  await act(async () => root.render(createElement(StageComposer, { path })));
}
async function type(value: string): Promise<void> {
  await act(async () => {
    const node = field();
    node.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(node, value);
    node.setSelectionRange(value.length, value.length);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function press(key: string): Promise<void> {
  await act(async () => {
    field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

describe("stage skill slash menu", () => {
  beforeEach(() => {
    createSession.mockReset().mockResolvedValue({ sessionId: "minted-1" });
    setMode.mockReset().mockResolvedValue({ mode: "auto" });
    navigate.mockClear();
    resetNewSessions();
    runInAction(() => {
      dial.kernel.root.commands = { undo: { name: "undo" } };
      dial.projects.clear();
      dial.scmResources.list = [
        makeSkillRow({
          id: "alpha-undo",
          name: "undo",
          scope: "project",
          scopeId: "/work/alpha",
          description: "A skill, not the host command",
        }),
      ];
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetNewSessions();
  });

  it("derives qualified invoke from scm_resources, completes, then stages literal skill arguments", async () => {
    await render();
    await type("/un");
    expect(document.body.querySelector('[role="option"]')?.textContent).toContain("/skill:undo");
    await press("Enter");
    expect(field().value).toBe("/skill:undo ");
    expect(navigate).not.toHaveBeenCalled();
    await type("/skill:undo explain the change");
    await press("Enter");
    expect(createSession).toHaveBeenCalledWith({
      scope: { kind: "project", projectId: "/work/alpha" },
    });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(peekSession("minted-1")?.prompt).toBe("/skill:undo explain the change");
  });

  it("filters project skills strictly to the active staged project", async () => {
    runInAction(() => {
      dial.scmResources.list.push(
        makeSkillRow({
          id: "beta-review",
          name: "review",
          scope: "project",
          scopeId: "/work/beta",
          description: "Review changes",
        }),
      );
    });
    await render("/work/alpha");
    await type("/");
    expect(document.body.querySelector('[role="listbox"]')?.textContent).toContain("/skill:undo");
    expect(document.body.querySelector('[role="listbox"]')?.textContent).not.toContain("/review");

    await render("/work/beta");
    await type("/");
    expect(document.body.querySelector('[role="listbox"]')?.textContent).toContain("/review");
    expect(document.body.querySelector('[role="listbox"]')?.textContent).not.toContain("/skill:undo");
  });

  it("updates skill qualification reactively when scm_resources and command reservations change", async () => {
    await render();
    await type("/");
    expect(document.body.querySelector('[role="option"]')?.textContent).toContain("/skill:undo");
    await act(async () => {
      runInAction(() => {
        dial.scmResources.list = [
          ...dial.scmResources.list,
          makeSkillRow({
            id: "home-undo",
            name: "undo",
            scope: "kernel",
            scopeId: "kernel",
            description: "Home undo skill",
          }),
        ];
      });
    });
    const labels = [...document.body.querySelectorAll('[role="option"]')].map((n) => n.textContent);
    expect(labels.some((text) => text.includes("/skill:undo"))).toBe(true);
    expect(labels.some((text) => text.includes("/home:undo"))).toBe(true);
  });

  it("keeps ordinary message sending usable when no skills match", async () => {
    runInAction(() => {
      dial.scmResources.list = [];
    });
    await render();
    await type("/");
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();
    await type("ordinary message");
    await press("Enter");
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("preserves the staged draft and announces the error when navigation fails", async () => {
    navigate.mockRejectedValueOnce(new Error("Navigation failed."));
    await render();
    await type("staged draft");
    await press("Enter");
    expect(field().value).toBe("staged draft");
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Navigation failed.");
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(peekSession("minted-1")).toBeNull();
  });
});
