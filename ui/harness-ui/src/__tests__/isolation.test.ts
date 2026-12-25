// @vitest-environment happy-dom

import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FilePreviewPanel } from "../blocks/file-preview.js";
import { InspectorDrawer } from "../compositions/inspector-drawer.js";
import { WorkspaceBar } from "../compositions/workspace-bar.js";
import { naturalName, projectNames } from "../lib/names.js";
import { VoiceProvider, defineVoiceCatalog, enVoiceCatalog } from "../voice/index.js";

describe("wave 4B-2a white-label isolation (#40)", () => {
  const roots: Root[] = [];

  afterEach(async () => {
    await act(async () => {
      for (const root of roots.splice(0)) root.unmount();
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  function mount(): HTMLElement {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    return container;
  }

  async function renderInto(rootIndex: number, element: ReturnType<typeof h>): Promise<void> {
    await act(async () => {
      roots[rootIndex]!.render(element);
    });
  }

  it("provides canonical naturalName and projectNames helpers", () => {
    expect(naturalName("anthropic/claude-3.7-sonnet:thinking")).toBe("Claude 3.7 Sonnet");
    expect(projectNames(["/w/here.build/harness", "/w/here.build/harness/packages/harness", "/w/kley"])).toEqual(
      new Map([
        ["/w/here.build/harness", "here.build/harness"],
        ["/w/here.build/harness/packages/harness", "packages/harness"],
        ["/w/kley", "kley"],
      ]),
    );
  });

  it("renders FilePreviewPanel via InspectorDrawer with loadFile DI and standard HTTP non-HTML responses", async () => {
    const container = mount();

    await renderInto(
      0,
      h(FilePreviewPanel, {
        file: { path: "src/app.ts", label: "src/app.ts" },
        projectPath: "/repo",
        loadFile: async () => ({ kind: "text" as const, text: "export const ok = true;" }),
        onClose: () => undefined,
      }),
    );

    await vi.waitFor(() => {
      expect(container.querySelector("aside.file-sidebar .file-sidebar-head h2.mono")?.textContent).toBe("src/app.ts");
      expect(container.querySelector("aside.file-sidebar .file-sidebar-body pre")?.textContent).toContain(
        "export const ok = true;",
      );
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input.includes("spa-fallback")) {
          return new Response("<!doctype html><html><body>SPA</body></html>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        return new Response("plain white-label text", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }),
    );

    await renderInto(
      0,
      h(FilePreviewPanel, {
        file: { path: "notes.txt", label: "notes.txt" },
        projectPath: "/repo",
        onClose: () => undefined,
      }),
    );

    await vi.waitFor(() => {
      expect(container.textContent).toContain("plain white-label text");
    });

    await renderInto(
      0,
      h(FilePreviewPanel, {
        file: { path: "spa-fallback.ts", label: "spa-fallback.ts" },
        projectPath: "/repo",
        onClose: () => undefined,
      }),
    );

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Could not open this file.");
    });
  });

  it("uses clear MobileNavToggle labels and VoiceCatalog overrides in WorkspaceBar and InspectorDrawer", async () => {
    const voice = defineVoiceCatalog(
      {
        ...enVoiceCatalog,
        common: { ...enVoiceCatalog.common, close: "Dismiss" },
        workspace: {
          ...enVoiceCatalog.workspace,
          browseLabel: "Explore",
          closeInspectorLabel: "Hide inspector",
        },
      },
      enVoiceCatalog,
    );
    const container = mount();

    await renderInto(
      0,
      h(VoiceProvider, {
        catalog: voice,
        children: h(
          "div",
          null,
          h(WorkspaceBar, {
            mobileNavToggle: {
              open: false,
              whenClosedAriaLabel: "Show drawer",
              whenOpenAriaLabel: "Hide drawer",
              onToggle: () => undefined,
            },
          }),
          h(InspectorDrawer, { title: "info.md", onClose: () => undefined }, h("p", null, "Body")),
        ),
      }),
    );

    const toggle = container.querySelector<HTMLButtonElement>("button[aria-controls='navigation-rail']")!;
    expect(toggle.textContent).toBe("Explore");
    expect(toggle.getAttribute("aria-label")).toBe("Show drawer");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("button[aria-label='Hide inspector']")).not.toBeNull();

    await renderInto(
      0,
      h(VoiceProvider, {
        catalog: voice,
        children: h(WorkspaceBar, {
          mobileNavToggle: {
            open: true,
            whenClosedAriaLabel: "Show drawer",
            whenOpenAriaLabel: "Hide drawer",
            onToggle: () => undefined,
          },
        }),
      }),
    );

    const openToggle = container.querySelector<HTMLButtonElement>("button[aria-controls='navigation-rail']")!;
    expect(openToggle.textContent).toBe("Dismiss");
    expect(openToggle.getAttribute("aria-label")).toBe("Hide drawer");
    expect(openToggle.getAttribute("aria-expanded")).toBe("true");
  });
});
