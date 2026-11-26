// @vitest-environment happy-dom
/**
 * Every story mounts over its frozen world and plays through.
 * Tape stories mount the transcript alone; the rest mount the whole app.
 * A story that throws, or a tape cell that falls back to its fence, fails here
 * before anyone opens Storybook.
 */
import { readdirSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { composeStories, setProjectAnnotations } from "@storybook/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import preview from "../../.storybook/preview.js";

type StoryModule = Parameters<typeof composeStories>[0];
type Playable = { run(context: { readonly canvasElement: HTMLElement }): Promise<void> };

const modules: Record<string, StoryModule> = import.meta.glob<StoryModule>(
  [
    "../__stories__/*.stories.tsx",
    "../../../../packages/harness-ui/stories/*.stories.tsx",
    "../../../../packages/harness-transcript/stories/*.stories.tsx",
  ],
  { eager: true },
);

// happy-dom has no popover API. The platform owns open and dismiss; stories only need the calls to land.
for (const name of ["showPopover", "hidePopover", "togglePopover"] as const) {
  if (!(name in HTMLElement.prototype)) Object.defineProperty(HTMLElement.prototype, name, { value: () => false });
}

setProjectAnnotations(preview);

beforeAll(() => {
  // No daemon serves `/file` here, as none does in Storybook: the sidebar meets the same 404.
  globalThis.fetch = async () => new Response("", { status: 404 });
});

let canvases: HTMLElement[] = [];
afterEach(() => {
  for (const canvas of canvases) canvas.remove();
  canvases = [];
});

// Keep the inventory check beside the eager glob: changing the catalog must
// invalidate cached glob transforms before mounting newly added stories (including Lego compositions).
it("includes every story file in the current catalog", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const expected = [
    "../__stories__",
    "../../../../packages/harness-ui/stories",
    "../../../../packages/harness-transcript/stories",
  ].flatMap((rel) =>
    readdirSync(resolvePath(here, rel))
      .filter((file) => file.endsWith(".stories.tsx"))
      .map((file) => `${rel}/${file}`),
  );
  expect(Object.keys(modules)).toEqual(expect.arrayContaining(expected));
});

describe.each(Object.entries(modules))("%s", (_, module) => {
  const stories = Object.entries(composeStories(module) as Record<string, Playable>);
  it.each(stories)("%s mounts and plays", async (_name, story) => {
    const canvasElement = document.createElement("div");
    document.body.append(canvasElement);
    canvases.push(canvasElement);
    await story.run({ canvasElement });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(canvasElement.textContent).not.toBe("");
    expect(canvasElement.textContent).not.toContain("could not be shown");
  });
});
