// @vitest-environment happy-dom

import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AttachmentPreviewModal,
  VoiceProvider,
  enVoiceCatalog,
  sessionBlobAssetUrl,
} from "../index.js";

describe("AttachmentPreviewModal", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("mounts a sandboxed iframe and transfers fetched bytes upon harness-viewer:ready", async () => {
    const fileBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const fetchMock = vi.fn(async () => new Response(fileBytes, { status: 200 }));
    const onDownload = vi.fn(async () => undefined);
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        h(
          VoiceProvider,
          { catalog: enVoiceCatalog },
          h(AttachmentPreviewModal, {
            attachment: {
              id: "att-1",
              name: "report.pdf",
              mime: "application/pdf",
              size: 1024,
              kind: "pdf",
              summary: "3 pages",
            },
            sessionId: "sess-1",
            assetUrl: "/assets/sessions/sess-1/attachments/att-1",
            viewerUrl: "/viewer.html",
            previewUrl: sessionBlobAssetUrl("sess-1", "a".repeat(64)),
            port: { sessionId: "sess-1", fetch: fetchMock },
            onDownload,
            onClose,
          }),
        ),
      );
    });

    const iframe = document.body.querySelector("iframe.attachment-preview-frame") as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("src")).toBe("/viewer.html");

    const postMessageSpy = vi.fn();
    Object.defineProperty(iframe!, "contentWindow", {
      configurable: true,
      value: { postMessage: postMessageSpy },
    });

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "harness-viewer:ready" },
          source: iframe!.contentWindow,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/assets/sessions/sess-1/attachments/att-1",
      expect.objectContaining({ method: "GET" }),
    );
    expect(postMessageSpy).toHaveBeenCalledTimes(1);
    const [payload, targetOrigin, transfer] = postMessageSpy.mock.calls[0] as [
      { type: string; attachment: { id: string }; bytes: ArrayBuffer },
      string,
      ArrayBuffer[],
    ];
    expect(payload.type).toBe("harness-viewer:load");
    expect(payload.attachment.id).toBe("att-1");
    expect(targetOrigin).toBe("*");
    expect(transfer).toHaveLength(1);
    expect(transfer[0]).toBe(payload.bytes);
  });

  it("explains why legacy .doc/.xls attachments cannot be previewed and lets the user download them", async () => {
    const onDownload = vi.fn(async () => undefined);
    await act(async () => {
      root.render(
        h(
          VoiceProvider,
          { catalog: enVoiceCatalog },
          h(AttachmentPreviewModal, {
            attachment: {
              id: "att-legacy",
              name: "old.doc",
              mime: "application/msword",
              size: 4096,
              kind: "doc",
              summary: "2 sections",
              meta: { sections: ["Intro"] },
            },
            sessionId: "sess-1",
            assetUrl: "/assets/sessions/sess-1/attachments/att-legacy",
            viewerUrl: "/viewer.html",
            previewUrl: null,
            port: { sessionId: "sess-1" },
            onDownload,
            onClose: vi.fn(),
          }),
        ),
      );
    });

    expect(document.body.querySelector("iframe.attachment-preview-frame")).toBeNull();
    const reason = document.body.querySelector(".attachment-preview-unsupported-reason");
    expect(reason?.textContent).toContain(".doc");
    expect(reason?.textContent).toContain("Download");

    const dlBtn = [...document.body.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Download old.doc"),
    );
    expect(dlBtn).toBeDefined();
    await act(async () => {
      dlBtn?.click();
    });
    expect(onDownload).toHaveBeenCalledTimes(1);
  });
});
