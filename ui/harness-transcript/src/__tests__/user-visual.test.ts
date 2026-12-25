// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { prompt } from "@inhuman.tools/harness-commons";
import {
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  type UserVisualIdentity,
} from "@inhuman.tools/harness-model";
import type { VisualAssetPort } from "@inhuman.tools/harness-ui";
import { runInAction } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { groupBeats } from "../tape-beats.js";
import { projectUserTurn, type TapeCell } from "../tape-read.js";
import { BeatTimeline } from "../tape.js";

const fetchVisual = vi.hoisted(() =>
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(
    async () => new Response(null, { status: 404 }),
  ),
);

const state = vi.hoisted(() => {
  const dial: { visuals: VisualAssetPort | null } = { visuals: null };
  return { dial };
});

vi.mock("../context.js", () => ({
  useTranscriptHost: () => state.dial,
}));

const shot: UserVisualIdentity = {
  id: "pic-1",
  mime: "image/png",
  width: 12,
  height: 8,
  resizedFrom: { width: 24, height: 16 },
  sourcePath: "shot.png",
};

function turn(text: string): SessionTurn {
  return new SessionTurn({
    turnTail: new SessionSystemPrompt(),
    prompt: prompt.user`${text}`,
    queue: [],
    doneWork: [],
    reducerExited: true,
  });
}

async function renderCells(
  cells: readonly TapeCell[],
  sessionId?: string,
): Promise<{ container: HTMLDivElement; view: Root }> {
  const container = document.createElement("div");
  document.body.append(container);
  const view = createRoot(container);
  await act(async () => {
    view.render(createElement(BeatTimeline, { beats: groupBeats(cells), sessionId, onOpen: () => undefined }));
  });
  return { container, view };
}

describe("picture cells", () => {
  const opened: SessionDocument[] = [];

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    fetchVisual.mockReset();
    fetchVisual.mockResolvedValue(new Response(null, { status: 404 }));
    state.dial.visuals = {
      sessionId: "sess-1",
      fetch: fetchVisual,
      headers: () => ({ authorization: "Bearer test-tok" }),
    };
  });

  afterEach(() => {
    for (const doc of opened) doc.destroy();
    opened.length = 0;
  });

  function seat(text: string): SessionTurn {
    const doc = SessionDocument.create(`pics-${opened.length}`, "/work/project");
    opened.push(doc);
    const seated = turn(text);
    doc.root.head = seated;
    return seated;
  }

  it("keeps a user cell when the caption is empty and the turn has a picture", () => {
    const pictured = seat("");
    runInAction(() => {
      pictured.visuals = [shot];
    });
    expect(projectUserTurn(pictured, "/work/project").filter((cell) => cell.kind === "user")).toEqual([
      { kind: "user", id: `${pictured.uuid}:user`, text: "", visuals: [shot] },
    ]);
    const spoken = seat("hello");
    expect(projectUserTurn(spoken, "/work/project").find((cell) => cell.kind === "user")).toMatchObject({
      text: "hello",
      visuals: [],
    });
    expect(projectUserTurn(seat(""), "/work/project").some((cell) => cell.kind === "user")).toBe(false);
  });

  it("paints the identity line and hydrates a data url from HTTP /assets/sessions/:sessionId/visuals/:id", async () => {
    fetchVisual.mockResolvedValue(
      new Response(new TextEncoder().encode("hello"), {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
    const { container, view } = await renderCells(
      [{ kind: "user", id: "user", text: "", visuals: [{ ...shot, sourcePath: "https://cdn.example/shot.png" }] }],
      "sess-override",
    );
    const open = container.querySelector(
      'button[aria-label="Image 1 · image/png · 12×8 · resized from 24×16 · https://cdn.example/shot.png"]',
    );
    expect(open).not.toBeNull();
    expect(container.textContent).not.toContain("Image 1 ·");
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("data:image/png;base64,aGVsbG8=");
    expect(fetchVisual).toHaveBeenCalledTimes(1);
    expect(fetchVisual).toHaveBeenCalledWith(
      "/assets/sessions/sess-override/visuals/pic-1",
      expect.objectContaining({
        method: "GET",
        headers: { authorization: "Bearer test-tok" },
      }),
    );
    expect(
      [...container.querySelectorAll("img")].every((node) => node.getAttribute("src")?.startsWith("data:") === true),
    ).toBe(true);
    await act(async () => {
      view.unmount();
    });
    container.remove();
  });

  it("keeps the identity line when the picture cannot be loaded or returns non-image content", async () => {
    fetchVisual.mockResolvedValue(
      new Response("<html>not-an-image</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );
    const { container, view } = await renderCells([{ kind: "user", id: "user", text: "see", visuals: [shot] }]);
    expect(container.querySelector(".user-picture")?.getAttribute("title")).toBe(
      "Image 1 · image/png · 12×8 · resized from 24×16 · shot.png",
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".user-picture-miss")?.textContent).toBe("The picture could not be loaded.");
    await act(async () => {
      view.unmount();
    });
    container.remove();
  });
});
