// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { prompt } from "@inhuman.tools/harness-commons";
import {
  SessionDocument,
  SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
  type UserAttachmentIdentity,
} from "@inhuman.tools/harness-model";
import { FilePreviewProvider, type AttachmentAssetPort, type AttachmentPreviewDialogProps } from "@inhuman.tools/harness-ui";
import { runInAction } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { groupBeats } from "../tape-beats.js";
import { projectUserTurn, type TapeCell } from "../tape-read.js";
import { BeatTimeline, Tape } from "../tape.js";

const downloadMock = vi.hoisted(() => vi.fn());

const state = vi.hoisted(() => {
  const dial: {
    session: { readonly root: SessionRoot } | null;
    project: null;
    kernel: null;
    link: null;
    attaching: false;
    requestedTarget: { readonly kind: string };
    projects: ReadonlyMap<string, never>;
    attachments: AttachmentAssetPort | null;
    canEditMessages?: () => boolean;
    canEditMessagesInline?: () => boolean;
    commitMessageEdit?: (turn: SessionTurn, prompt: string) => Promise<string | null>;
    renderUserAttachments?: (attachments: readonly UserAttachmentIdentity[]) => unknown;
    renderAttachmentPreview?: (props: AttachmentPreviewDialogProps) => unknown;
  } = {
    session: null,
    project: null,
    kernel: null,
    link: null,
    attaching: false,
    requestedTarget: { kind: "kernel" },
    projects: new Map<string, never>(),
    attachments: null,
  };
  return { dial };
});

vi.mock("../context.js", () => ({
  useTranscriptHost: () => state.dial,
}));

const PREVIEW_BLOB_ID = "e".repeat(64);

const samplePdf: UserAttachmentIdentity = {
  id: "att-1",
  name: "contract.pdf",
  mime: "application/pdf",
  size: 2048,
  kind: "pdf",
  summary: "4 pages",
  meta: {
    pageCount: 4,
    preview: {
      blobId: PREVIEW_BLOB_ID,
      mime: "image/webp",
      width: 240,
      height: 320,
    },
  },
};

const sampleTxt: UserAttachmentIdentity = {
  id: "att-txt",
  name: "notes.txt",
  mime: "text/plain",
  size: 120,
  kind: "text",
  meta: {
    encoding: "utf-8",
    inlined: true,
    previewText: "First line\nSecond line",
  },
};

const sampleDoc: UserAttachmentIdentity = {
  id: "att-doc",
  name: "legacy.doc",
  mime: "application/msword",
  size: 4096,
  kind: "doc",
  summary: "2 sections",
};

async function renderCells(
  cells: readonly TapeCell[],
  sessionId?: string,
): Promise<{ container: HTMLDivElement; view: Root }> {
  const container = document.createElement("div");
  document.body.append(container);
  const view = createRoot(container);
  await act(async () => {
    view.render(
      createElement(BeatTimeline, {
        beats: groupBeats(cells),
        sessionId,
        onOpen: () => undefined,
      }),
    );
  });
  return { container, view };
}

describe("user attachment cells", () => {
  const opened: SessionDocument[] = [];

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    downloadMock.mockReset();
    state.dial.session = null;
    state.dial.attachments = {
      sessionId: "sess-1",
      viewerUrl: "/viewer.html",
      downloadAttachment: downloadMock,
      fetch: async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    };
    state.dial.canEditMessages = undefined;
    state.dial.canEditMessagesInline = undefined;
    state.dial.commitMessageEdit = undefined;
    state.dial.renderUserAttachments = undefined;
    state.dial.renderAttachmentPreview = undefined;
  });

  afterEach(() => {
    for (const doc of opened) doc.destroy();
    opened.length = 0;
  });

  function seat(text: string): { readonly doc: SessionDocument; readonly turn: SessionTurn } {
    const doc = SessionDocument.create(`atts-${opened.length}`, "/work/project");
    opened.push(doc);
    const seated = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`${text}`,
      queue: [],
      doneWork: [],
      reducerExited: true,
    });
    doc.root.head = seated;
    return { doc, turn: seated };
  }

  it("projects attachment-only turns without polluting text", () => {
    const { turn: t } = seat("");
    runInAction(() => {
      t.attachments = [samplePdf];
    });
    expect(projectUserTurn(t, "/work/project").filter((cell) => cell.kind === "user")).toEqual([
      { kind: "user", id: `${t.uuid}:user`, text: "", visuals: [], attachments: [samplePdf] },
    ]);
  });

  it("renders PDF thumbnails, text snippet chips, DOC badges, opens preview dialog on click, and triggers download inside modal", async () => {
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:thumb-1");
    const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    const { container, view } = await renderCells([
      { kind: "user", id: "user-1", text: "please review", attachments: [samplePdf, sampleTxt, sampleDoc] },
    ]);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const section = container.querySelector("section.tape-user");
    expect(section?.getAttribute("data-copy")).toBe("please review");

    const chips = [...container.querySelectorAll("button.user-attachment-chip")] as HTMLButtonElement[];
    expect(chips).toHaveLength(3);
    expect(chips[0]?.querySelector("img.user-attachment-thumb")?.getAttribute("src")).toBe("blob:thumb-1");
    expect(chips[1]?.querySelector(".user-attachment-text-thumb")?.textContent).toBe("First line\nSecond line");
    expect(chips[2]?.querySelector(".user-attachment-badge-label")?.textContent).toBe("DOC");

    // Clicking DOC chip opens default ModalDialog explaining why legacy binary cannot be previewed
    await act(async () => {
      chips[2]?.click();
    });
    expect(downloadMock).not.toHaveBeenCalled();
    const modal = document.body.querySelector(".attachment-preview-dialog");
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain("legacy.doc");
    expect(modal?.textContent).toContain("Download");

    const dlBtn = [...document.body.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Download legacy.doc"),
    );
    await act(async () => {
      dlBtn?.click();
    });
    expect(downloadMock).toHaveBeenCalledWith("sess-1", {
      id: "att-doc",
      name: "legacy.doc",
      mime: "application/msword",
    });

    await act(async () => {
      view.unmount();
    });
    container.remove();
    createUrlSpy.mockRestore();
    revokeUrlSpy.mockRestore();
  });

  it("supports host.renderAttachmentPreview override when clicking a chip", async () => {
    state.dial.renderAttachmentPreview = (props) =>
      createElement(
        "div",
        { className: "custom-preview-modal" },
        `${props.attachment.name}:${props.viewerUrl}`,
        createElement("button", { type: "button", className: "custom-close", onClick: props.onClose }, "Close"),
      );

    const { container, view } = await renderCells([
      { kind: "user", id: "user-2", text: "open custom", attachments: [samplePdf] },
    ]);

    const chip = container.querySelector("button.user-attachment-chip") as HTMLButtonElement | null;
    await act(async () => {
      chip?.click();
    });

    expect(document.body.querySelector(".attachment-preview-dialog")).toBeNull();
    expect(container.querySelector(".custom-preview-modal")?.textContent).toContain("contract.pdf:/viewer.html");

    await act(async () => {
      (container.querySelector(".custom-close") as HTMLButtonElement | null)?.click();
    });
    expect(container.querySelector(".custom-preview-modal")).toBeNull();

    await act(async () => {
      view.unmount();
    });
    container.remove();
  });

  it("supports host.renderUserAttachments override and inline editing with empty text when attachment is present", async () => {
    const { doc, turn: t } = seat("");
    runInAction(() => {
      t.attachments = [samplePdf];
    });
    const commitMock = vi.fn(async () => null);
    state.dial.session = { root: doc.root };
    state.dial.canEditMessages = () => true;
    state.dial.canEditMessagesInline = () => true;
    state.dial.commitMessageEdit = commitMock;
    state.dial.renderUserAttachments = (atts) =>
      createElement("div", { className: "custom-att-slot" }, atts.map((a) => a.name).join(","));

    const container = document.createElement("div");
    document.body.append(container);
    const view = createRoot(container);
    await act(async () => {
      view.render(createElement(FilePreviewProvider, null, createElement(Tape)));
    });
    expect(container.querySelector(".custom-att-slot")?.textContent).toBe("contract.pdf");

    const editBtn = container.querySelector("button.message-edit") as HTMLButtonElement | null;
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn?.click();
    });

    const sendBtn = container.querySelector("button.message-edit-send") as HTMLButtonElement | null;
    expect(sendBtn?.disabled).toBe(false);
    await act(async () => {
      sendBtn?.click();
    });
    expect(commitMock).toHaveBeenCalledWith(t, "");

    await act(async () => {
      view.unmount();
    });
    container.remove();
  });
});
