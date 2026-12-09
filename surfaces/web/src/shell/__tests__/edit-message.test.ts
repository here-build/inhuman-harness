// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { prompt } from "@inhuman.tools/harness-commons";
import {
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  TurnPromptChunk,
  type UserVisualIdentity,
} from "@inhuman.tools/harness-model";
import { Tape } from "@inhuman.tools/harness-transcript";
import { runInAction } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { bindDraft, type DraftPicture, type DraftPocket, fillDraft } from "../draft-slot.js";
import {
  canEditInline,
  canEditMessages,
  commitEdit,
  editCut,
  editMessage,
  restoreMessages,
  restoreTarget,
  type EditClient,
} from "../edit-message.js";
import { FilePreviewProvider } from "../file-sidebar.js";

const HELLO_BYTES = new TextEncoder().encode("hello");

const mocks = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; params: unknown }>,
  rewind: vi.fn<(params: unknown) => Promise<{ ok: boolean }>>(async () => ({ ok: true })),
  start: vi.fn<(params: unknown) => Promise<{ turnId: string; queued: boolean }>>(async () => ({
    turnId: "t-1",
    queued: false,
  })),
  loadVisual: vi.fn<(sessionId: string, visualId: string) => Promise<Uint8Array | null>>(async () => null),
}));

const state = vi.hoisted(() => ({
  dial: {
    link: null as unknown,
    attaching: false,
    attachedSessionId: null as string | null,
    kernel: { root: { connections: {} as Record<string, unknown>, sessions: {} } },
    project: null,
    session: null as { root: SessionDocument["root"] } | null,
    runtime: {
      turns: {
        rewind: (params: unknown) => {
          mocks.calls.push({ method: "turns.rewind", params });
          return mocks.rewind(params);
        },
        start: (params: unknown) => {
          mocks.calls.push({ method: "turns.start", params });
          return mocks.start(params);
        },
      },
    },
    visualPort: () => ({
      sessionId: state.dial.session?.root.uuid ?? "edit",
      loadVisual: (sessionId: string, visualId: string) => {
        mocks.calls.push({ method: "visual", params: { sessionId, id: visualId } });
        return mocks.loadVisual(sessionId, visualId);
      },
    }),
    follow: () => undefined,
    requestedTarget: { kind: "kernel" as const },
  },
}));

vi.mock("../../client/context.js", () => ({
  useDial: () => state.dial,
}));

vi.mock("@inhuman.tools/harness-transcript/context", () => ({
  useTranscriptHost: () => ({
    ...state.dial,
    canEditMessages: () => canEditMessages(state.dial as never),
    canEditMessagesInline: () => canEditInline(state.dial as never),
    editMessage: (turn: SessionTurn) => editMessage(state.dial as never, turn),
    commitMessageEdit: (turn: SessionTurn, editedPrompt: string) => commitEdit(state.dial as never, turn, editedPrompt),
  }),
}));

function pin(tail: SessionTurn | SessionSystemPrompt, text: string, live = false): SessionTurn {
  return new SessionTurn({
    turnTail: tail,
    prompt: prompt.user`${text}`,
    queue: live ? [new TurnPromptChunk()] : [],
    doneWork: [],
    reducerExited: !live,
  });
}

function seat(live = false): { doc: SessionDocument; first: SessionTurn; second: SessionTurn } {
  const doc = SessionDocument.create("edit", "/work/project");
  const first = pin(new SessionSystemPrompt(), "first");
  const second = pin(first, "second", live);
  doc.root.head = second;
  doc.root.tip = second;
  return { doc, first, second };
}

const shot: UserVisualIdentity = {
  id: "pic-1",
  mime: "image/png",
  width: 12,
  height: 8,
  resizedFrom: { width: 24, height: 16 },
  sourcePath: "shot.png",
};

const chip: DraftPicture = {
  key: "pic-1",
  mime: "image/png",
  bytesBase64: "aGVsbG8=",
  width: 12,
  height: 8,
  sourcePath: "shot.png",
};

function stored(visual: UserVisualIdentity, bytesBase64 = "aGVsbG8=") {
  return {
    id: visual.id,
    mime: visual.mime,
    bytesBase64,
    width: visual.width,
    height: visual.height,
    resizedFrom: visual.resizedFrom,
    sourcePath: visual.sourcePath,
  };
}

function client(
  root: SessionDocument["root"],
  overrides?: {
    readonly rewind?: typeof mocks.rewind;
    readonly start?: typeof mocks.start;
    readonly loadVisual?: typeof mocks.loadVisual;
  },
): EditClient {
  const rewindFn = overrides?.rewind ?? mocks.rewind;
  const startFn = overrides?.start ?? mocks.start;
  const visualFn = overrides?.loadVisual ?? mocks.loadVisual;
  return {
    attaching: false,
    link: null,
    attachedSessionId: root.uuid,
    session: { root },
    runtime: {
      turns: {
        rewind: ((params: unknown) => {
          mocks.calls.push({ method: "turns.rewind", params });
          return rewindFn(params);
        }) as unknown as EditClient["runtime"]["turns"]["rewind"],
        start: ((params: unknown) => {
          mocks.calls.push({ method: "turns.start", params });
          return startFn(params);
        }) as unknown as EditClient["runtime"]["turns"]["start"],
      } as unknown as EditClient["runtime"]["turns"],
    },
    visualPort: () => ({
      sessionId: root.uuid,
      loadVisual: (sessionId: string, visualId: string) => {
        mocks.calls.push({ method: "visual", params: { sessionId, id: visualId } });
        return visualFn(sessionId, visualId);
      },
    }),
  };
}

describe("edit cut", () => {
  let pocket: DraftPocket;
  let release: (() => void) | null = null;

  beforeEach(() => {
    mocks.calls.length = 0;
    mocks.rewind.mockReset();
    mocks.rewind.mockResolvedValue({ ok: true });
    mocks.start.mockReset();
    mocks.start.mockResolvedValue({ turnId: "t-1", queued: false });
    mocks.loadVisual.mockReset();
    mocks.loadVisual.mockResolvedValue(null);
    pocket = { draft: "", pictures: [], revision: 0, status: "" };
    Reflect.deleteProperty(window, "ReactNativeWebView");
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    release?.();
    release = null;
    Reflect.deleteProperty(window, "ReactNativeWebView");
    window.history.replaceState(null, "", "/");
  });

  function hold(sessionId: string): void {
    release = bindDraft(sessionId, {
      state: pocket,
      refresh: () => undefined,
      focus: () => undefined,
    });
  }

  it("cuts to the previous pin and keeps the selected prompt", () => {
    const { doc, first, second } = seat();
    expect(editCut(second)).toEqual({
      kind: "rewind",
      turnId: first.uuid,
      prompt: "second",
      visuals: [],
      attachments: [],
    });
    expect(editCut(first)).toEqual({ kind: "prefill", prompt: "first", visuals: [], attachments: [] });
    doc.destroy();
  });

  it("names the retained tip when head has moved off it", () => {
    const { doc, first, second } = seat();
    doc.root.rewindHead(first, second);
    expect(restoreTarget(first, doc.root.tip)).toBe(second.uuid);
    expect(restoreTarget(second, second)).toBeNull();
    doc.destroy();
  });

  it("rewinds before filling the draft, and leaves the draft when rewind is refused", async () => {
    const { doc, first, second } = seat();
    hold(doc.root.uuid);
    await editMessage(client(doc.root), second);
    expect(mocks.rewind).toHaveBeenCalledWith({ sessionId: doc.root.uuid, turnId: first.uuid });
    expect(pocket).toMatchObject({ draft: "second", status: "" });

    pocket.draft = "";
    mocks.rewind.mockRejectedValueOnce(new Error("That message could not be edited."));
    await editMessage(client(doc.root), second);
    expect(pocket).toMatchObject({ draft: "", status: "That message could not be edited." });
    doc.destroy();
  });

  it("fills the first message without a rewind", async () => {
    const { doc, first } = seat();
    hold(doc.root.uuid);
    await editMessage(client(doc.root), first);
    expect(mocks.rewind).not.toHaveBeenCalled();
    expect(pocket.draft).toBe("first");
    doc.destroy();
  });

  it("restores the tip and clears a draft that is still the edited prompt", async () => {
    const { doc, first, second } = seat();
    doc.root.rewindHead(first, second);
    hold(doc.root.uuid);
    fillDraft(doc.root.uuid, "second", [chip]);
    const rewind = vi.fn(async () => {
      doc.root.rewindHead(second, second);
      return { ok: true };
    });
    await restoreMessages(client(doc.root, { rewind }), first, doc.root.tip);
    expect(rewind).toHaveBeenCalledWith({ sessionId: doc.root.uuid, turnId: second.uuid });
    expect(pocket.draft).toBe("");
    expect(pocket.pictures).toEqual([]);
    expect(doc.root.head).toBe(second);
    doc.destroy();
  });

  it("keeps pictures when restore keeps a draft that was typed over", async () => {
    const { doc, first, second } = seat();
    doc.root.rewindHead(first, second);
    hold(doc.root.uuid);
    fillDraft(doc.root.uuid, "second", [chip]);
    pocket.draft = "kept";
    const rewind = vi.fn(async () => {
      doc.root.rewindHead(second, second);
      return { ok: true };
    });
    await restoreMessages(client(doc.root, { rewind }), first, doc.root.tip);
    expect(pocket.draft).toBe("kept");
    expect(pocket.pictures).toEqual([chip]);
    doc.destroy();
  });

  it("fetches every picture before rewind and refills the chips", async () => {
    const { doc, first, second } = seat();
    runInAction(() => {
      second.visuals = [shot];
    });
    hold(doc.root.uuid);
    mocks.loadVisual.mockResolvedValue(HELLO_BYTES);
    await editMessage(client(doc.root), second);
    expect(mocks.calls.map((call) => call.method)).toEqual(["visual", "turns.rewind"]);
    expect(mocks.loadVisual).toHaveBeenCalledWith(doc.root.uuid, "pic-1");
    expect(mocks.rewind).toHaveBeenCalledWith({ sessionId: doc.root.uuid, turnId: first.uuid });
    expect(pocket.draft).toBe("second");
    expect(pocket.pictures).toEqual([chip]);
    doc.destroy();
  });

  it("does not rewind or keep a text-only draft when a picture cannot be reopened", async () => {
    const { doc, second } = seat();
    runInAction(() => {
      second.visuals = [shot, { ...shot, id: "pic-2" }];
    });
    hold(doc.root.uuid);
    pocket.draft = "leave this";
    mocks.loadVisual.mockImplementation(async (_sessionId, id) => (id === "pic-1" ? HELLO_BYTES : null));
    await editMessage(client(doc.root), second);
    expect(mocks.calls.map((call) => call.method)).toEqual(["visual", "visual"]);
    expect(pocket).toMatchObject({ draft: "leave this", pictures: [], status: "The picture could not be reopened." });
    doc.destroy();
  });

  it("posts the reopened draft to the native shell inside an embed", async () => {
    const { doc, first, second } = seat();
    runInAction(() => {
      second.visuals = [shot];
    });
    window.history.replaceState(null, "", "/?embed=1");
    const messages: string[] = [];
    Object.defineProperty(window, "ReactNativeWebView", {
      configurable: true,
      value: {
        postMessage(body: string) {
          messages.push(body);
        },
      },
    });
    hold(doc.root.uuid);
    mocks.loadVisual.mockResolvedValue(HELLO_BYTES);
    await editMessage(client(doc.root), second);
    expect(mocks.rewind).toHaveBeenCalledWith({ sessionId: doc.root.uuid, turnId: first.uuid });
    expect(pocket.draft).toBe("second");
    expect(pocket.pictures).toEqual([chip]);
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0] ?? "")).toEqual({
      kind: "inhuman:edit-draft",
      prompt: "second",
      visuals: [stored(shot)],
    });
    doc.destroy();
  });
});

describe("edit control", () => {
  let container: HTMLDivElement;
  let view: Root;
  let open: SessionDocument | null = null;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.calls.length = 0;
    mocks.rewind.mockReset();
    mocks.rewind.mockResolvedValue({ ok: true });
    mocks.start.mockReset();
    mocks.start.mockResolvedValue({ turnId: "t-1", queued: false });
    mocks.loadVisual.mockReset();
    mocks.loadVisual.mockResolvedValue(null);
    Reflect.deleteProperty(window, "ReactNativeWebView");
    window.history.replaceState(null, "", "/");
    state.dial.attaching = false;
    state.dial.attachedSessionId = null;
    state.dial.link = null;
    state.dial.session = null;
    container = document.createElement("div");
    document.body.append(container);
    view = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      view.unmount();
    });
    container.remove();
    open?.destroy();
    open = null;
  });

  function editButton(): HTMLButtonElement | undefined {
    return [...container.querySelectorAll<HTMLButtonElement>("button.message-edit")].at(1);
  }

  function actionButton(label: string): HTMLButtonElement | undefined {
    return [...container.querySelectorAll<HTMLButtonElement>(".message-edit-actions button")].find(
      (button) => button.textContent === label,
    );
  }

  function typeText(field: HTMLTextAreaElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }

  it("edits the later message in its own block and resends it", async () => {
    const { doc, first, second } = seat();
    open = doc;
    const pocket: DraftPocket = { draft: "untouched", pictures: [], revision: 0, status: "" };
    const unbind = bindDraft(doc.root.uuid, {
      state: pocket,
      refresh: () => undefined,
      focus: () => undefined,
    });
    state.dial.session = { root: doc.root };
    state.dial.attachedSessionId = doc.root.uuid;
    mocks.rewind.mockImplementation(async (params) => {
      if (params != null && typeof params === "object" && "turnId" in params) doc.root.rewindHead(first, second);
      return { ok: true };
    });

    await act(async () => {
      view.render(createElement(FilePreviewProvider, { resetKey: "edit" }, createElement(Tape)));
    });
    expect(container.querySelectorAll("button.message-edit")).toHaveLength(2);

    // Opening the field cuts nothing and leaves the composer draft alone.
    await act(async () => {
      editButton()?.click();
    });
    const field = container.querySelector<HTMLTextAreaElement>("textarea.message-edit-field");
    expect(field?.value).toBe("second");
    expect(mocks.calls).toEqual([]);
    expect(pocket.draft).toBe("untouched");

    await act(async () => {
      typeText(field as HTMLTextAreaElement, "second, revised");
    });
    await act(async () => {
      actionButton("Send")?.click();
      await mocks.start.mock.results.at(-1)?.value;
    });

    expect(mocks.calls.map((call) => call.method)).toEqual(["turns.rewind", "turns.start"]);
    expect(mocks.rewind).toHaveBeenCalledWith({ sessionId: doc.root.uuid, turnId: first.uuid });
    expect(mocks.start).toHaveBeenCalledWith({ sessionId: doc.root.uuid, prompt: "second, revised" });
    expect(pocket.draft).toBe("untouched");
    expect(container.querySelector("textarea.message-edit-field")).toBeNull();
    unbind();
  });

  it("cancels an inline edit without touching the tape or the draft", async () => {
    const { doc } = seat();
    open = doc;
    state.dial.session = { root: doc.root };
    state.dial.attachedSessionId = doc.root.uuid;
    await act(async () => {
      view.render(createElement(FilePreviewProvider, { resetKey: "edit" }, createElement(Tape)));
    });
    await act(async () => {
      editButton()?.click();
    });
    const field = container.querySelector<HTMLTextAreaElement>("textarea.message-edit-field");
    await act(async () => {
      typeText(field as HTMLTextAreaElement, "never sent");
    });
    await act(async () => {
      actionButton("Cancel")?.click();
    });
    expect(mocks.calls).toEqual([]);
    expect(container.querySelector("textarea.message-edit-field")).toBeNull();
    expect(container.textContent).toContain("second");
    expect(container.textContent).not.toContain("never sent");
  });

  it("hides edit while a turn is running", async () => {
    const { doc } = seat(true);
    open = doc;
    state.dial.session = { root: doc.root };
    state.dial.attachedSessionId = doc.root.uuid;
    await act(async () => {
      view.render(createElement(FilePreviewProvider, { resetKey: "edit" }, createElement(Tape)));
    });
    expect(container.querySelector("button.message-edit")).toBeNull();
    expect(container.textContent).toContain("second");
  });

  it("keeps the message and shows the notice in the block when the cut is refused", async () => {
    const { doc } = seat();
    open = doc;
    state.dial.session = { root: doc.root };
    state.dial.attachedSessionId = doc.root.uuid;
    await act(async () => {
      view.render(createElement(FilePreviewProvider, { resetKey: "edit" }, createElement(Tape)));
    });

    await act(async () => {
      editButton()?.click();
    });
    expect(mocks.calls).toEqual([]);
    expect(container.textContent).toContain("second");

    mocks.rewind.mockRejectedValueOnce(new Error("Rewind refused."));
    await act(async () => {
      actionButton("Send")?.click();
      await Promise.resolve();
    });
    expect(mocks.rewind).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".message-edit-status")?.textContent).toBe("Rewind refused.");
    expect(container.querySelector("textarea.message-edit-field")).not.toBeNull();

    await act(async () => {
      actionButton("Cancel")?.click();
    });
    expect(container.querySelector("textarea.message-edit-field")).toBeNull();
    expect(container.textContent).toContain("second");
  });
});

describe("edit commit", () => {
  beforeEach(() => {
    mocks.calls.length = 0;
    mocks.rewind.mockReset();
    mocks.rewind.mockResolvedValue({ ok: true });
    mocks.start.mockReset();
    mocks.start.mockResolvedValue({ turnId: "t-1", queued: false });
    mocks.loadVisual.mockReset();
    mocks.loadVisual.mockResolvedValue(null);
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it("cuts before the turn and resends the edited prompt without touching the draft", async () => {
    const { doc, first, second } = seat();
    const pocket: DraftPocket = { draft: "keep", pictures: [], revision: 0, status: "" };
    const unbind = bindDraft(doc.root.uuid, {
      state: pocket,
      refresh: () => undefined,
      focus: () => undefined,
    });
    const rewind = vi.fn(async (params: unknown) => {
      if (params != null && typeof params === "object" && "turnId" in params) doc.root.rewindHead(first, second);
      return { ok: true };
    });
    const start = vi.fn(async () => ({ turnId: "t-1", queued: false }));
    const notice = await commitEdit(client(doc.root, { rewind, start }), second, "second, revised");
    expect(notice).toBeNull();
    expect(mocks.calls.map((call) => call.method)).toEqual(["turns.rewind", "turns.start"]);
    expect(rewind).toHaveBeenCalledWith({ sessionId: doc.root.uuid, turnId: first.uuid });
    expect(start).toHaveBeenCalledWith({ sessionId: doc.root.uuid, prompt: "second, revised" });
    expect(pocket.draft).toBe("keep");
    unbind();
    doc.destroy();
  });

  it("resends the first message without a rewind", async () => {
    const { doc, first } = seat();
    const notice = await commitEdit(client(doc.root), first, "first, revised");
    expect(notice).toBeNull();
    expect(mocks.calls.map((call) => call.method)).toEqual(["turns.start"]);
    expect(mocks.start).toHaveBeenCalledWith({ sessionId: doc.root.uuid, prompt: "first, revised" });
    doc.destroy();
  });

  it("sends the reopened pictures with the edited prompt", async () => {
    const { doc, second } = seat();
    runInAction(() => {
      second.visuals = [shot];
    });
    mocks.loadVisual.mockResolvedValue(HELLO_BYTES);
    const notice = await commitEdit(client(doc.root), second, "with the picture");
    expect(notice).toBeNull();
    expect(mocks.calls.map((call) => call.method)).toEqual(["visual", "turns.rewind", "turns.start"]);
    expect(mocks.start).toHaveBeenCalledWith({
      sessionId: doc.root.uuid,
      prompt: "with the picture",
      visuals: [{ mime: "image/png", bytesBase64: "aGVsbG8=", sourcePath: "shot.png" }],
    });
    doc.destroy();
  });

  it("puts head back on the retained tip when the send fails after the cut", async () => {
    const { doc, first, second } = seat();
    const rewind = vi.fn(async (params: unknown) => {
      const turnId =
        params != null && typeof params === "object" && "turnId" in params && typeof params.turnId === "string"
          ? params.turnId
          : null;
      if (turnId === first.uuid) {
        doc.root.rewindHead(first, second);
        return { ok: true };
      }
      if (turnId === second.uuid) {
        doc.root.rewindHead(second, second);
        return { ok: true };
      }
      return { ok: true };
    });
    const start = vi.fn(async () => {
      throw new Error("Message was not accepted.");
    });
    const notice = await commitEdit(client(doc.root, { rewind, start }), second, "second, revised");
    expect(notice).toBe("Message was not accepted.");
    expect(doc.root.head).toBe(second);
    expect(rewind).toHaveBeenCalledWith({ sessionId: doc.root.uuid, turnId: second.uuid });
    doc.destroy();
  });

  it("refuses an empty edit without an RPC", async () => {
    const { doc, second } = seat();
    const notice = await commitEdit(client(doc.root), second, "   ");
    expect(notice).toBe("The message is empty.");
    expect(mocks.calls).toEqual([]);
    doc.destroy();
  });

  it("does not cut when a picture cannot be reopened", async () => {
    const { doc, second } = seat();
    runInAction(() => {
      second.visuals = [shot, { ...shot, id: "pic-2" }];
    });
    mocks.loadVisual.mockImplementation(async (_sessionId, id) => (id === "pic-1" ? HELLO_BYTES : null));
    const notice = await commitEdit(client(doc.root), second, "revised");
    expect(notice).toBe("The picture could not be reopened.");
    expect(mocks.calls.map((call) => call.method)).toEqual(["visual", "visual"]);
    doc.destroy();
  });

  it("preserves attachment references across rewind + resend even with empty text", async () => {
    const { doc, second } = seat();
    const attachment = {
      id: "att-keep-1",
      name: "brief.pdf",
      mime: "application/pdf",
      size: 1024,
      kind: "pdf" as const,
    };
    runInAction(() => {
      second.attachments = [attachment];
    });
    const notice = await commitEdit(client(doc.root), second, "");
    expect(notice).toBeNull();
    expect(mocks.calls.map((call) => call.method)).toEqual(["turns.rewind", "turns.start"]);
    expect(mocks.start).toHaveBeenCalledWith({
      sessionId: doc.root.uuid,
      prompt: "",
      attachments: [{ id: "att-keep-1" }],
    });
    doc.destroy();
  });
});
