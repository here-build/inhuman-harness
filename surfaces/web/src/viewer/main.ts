import "./viewer.css";

import {
  clearContainer,
  postToParent,
  type ParentToViewerMessage,
  type ViewerAttachmentPayload,
  type ViewerCleanup,
} from "./protocol.js";

let currentCleanup: ViewerCleanup | null = null;

export function renderUnsupportedCard(root: HTMLElement, attachment: ViewerAttachmentPayload): ViewerCleanup {
  clearContainer(root);
  const scroll = document.createElement("div");
  scroll.className = "v-scroll";
  const card = document.createElement("div");
  card.className = "v-unsupported";

  const heading = document.createElement("h3");
  heading.textContent = attachment.name;
  const reason = document.createElement("p");
  if (attachment.kind === "doc" || attachment.kind === "xls") {
    reason.textContent = `Legacy binary format (.${attachment.kind}) cannot be rendered directly in the browser viewer. Download the file to view it locally.`;
  } else {
    reason.textContent = `In-browser preview is not available for ${attachment.kind.toUpperCase()} files. Download the file to view it locally.`;
  }

  const dlBtn = document.createElement("button");
  dlBtn.type = "button";
  dlBtn.className = "v-btn";
  dlBtn.dataset.active = "true";
  dlBtn.textContent = `Download ${attachment.name}`;
  dlBtn.addEventListener("click", () => {
    postToParent({ type: "harness-viewer:download" });
  });

  card.append(heading, reason, dlBtn);
  scroll.append(card);
  root.append(scroll);
  return () => undefined;
}

async function renderAttachmentInto(
  root: HTMLElement,
  attachment: ViewerAttachmentPayload,
  bytes: Uint8Array,
  backBar?: { readonly label: string; readonly onBack: () => void },
): Promise<ViewerCleanup> {
  clearContainer(root);
  let target = root;
  if (backBar !== undefined) {
    const bar = document.createElement("div");
    bar.className = "v-toolbar";
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "v-btn";
    backBtn.textContent = `← ${backBar.label}`;
    backBtn.addEventListener("click", backBar.onBack);
    const title = document.createElement("span");
    title.textContent = attachment.name;
    bar.append(backBtn, title);

    const inner = document.createElement("div");
    inner.style.display = "flex";
    inner.style.flexDirection = "column";
    inner.style.flex = "1 1 auto";
    inner.style.minHeight = "0";
    root.append(bar, inner);
    target = inner;
  }

  switch (attachment.kind) {
    case "pdf": {
      const { renderPdfDocument } = await import("./renderers/pdf.js");
      return renderPdfDocument(target, attachment, bytes);
    }
    case "docx": {
      const { renderDocxDocument } = await import("./renderers/docx.js");
      return renderDocxDocument(target, attachment, bytes);
    }
    case "xlsx":
    case "csv":
    case "ods": {
      const { renderSpreadsheetDocument } = await import("./renderers/spreadsheet.js");
      return renderSpreadsheetDocument(target, attachment, bytes);
    }
    case "text":
    case "markdown":
    case "json":
    case "code": {
      const { renderTextDocument } = await import("./renderers/text.js");
      return renderTextDocument(target, attachment, bytes);
    }
    case "rtf": {
      const { renderRtfDocument } = await import("./renderers/archive-and-docs.js");
      return renderRtfDocument(target, attachment, bytes);
    }
    case "odt": {
      const { renderOdtDocument } = await import("./renderers/archive-and-docs.js");
      return renderOdtDocument(target, attachment, bytes);
    }
    case "zip": {
      const { renderZipDocument } = await import("./renderers/archive-and-docs.js");
      return renderZipDocument(target, attachment, bytes, async (subAttachment, subBytes, onBack) => {
        currentCleanup?.();
        currentCleanup = null;
        currentCleanup = await renderAttachmentInto(root, subAttachment, subBytes, {
          label: attachment.name,
          onBack: () => {
            currentCleanup?.();
            currentCleanup = null;
            onBack();
          },
        });
      });
    }
    default:
      return renderUnsupportedCard(target, attachment);
  }
}

function bootViewer(): void {
  const root = document.getElementById("viewer-root");
  if (!root) return;

  window.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as ParentToViewerMessage | null;
    if (data == null || typeof data !== "object") return;
    if (data.type === "harness-viewer:ping") {
      postToParent({ type: "harness-viewer:ready" });
      return;
    }
    if (data.type === "harness-viewer:load") {
      if (data.scheme === "light" || data.scheme === "dark") {
        document.documentElement.dataset.scheme = data.scheme;
      }
      currentCleanup?.();
      currentCleanup = null;
      const bytes = new Uint8Array(data.bytes);
      void renderAttachmentInto(root, data.attachment, bytes)
        .then((cleanup) => {
          currentCleanup = cleanup;
          postToParent({ type: "harness-viewer:rendered" });
        })
        .catch((error: unknown) => {
          postToParent({
            type: "harness-viewer:error",
            message: error instanceof Error ? error.message : String(error),
          });
        });
    }
  });

  window.addEventListener("beforeunload", () => {
    currentCleanup?.();
    currentCleanup = null;
  });

  postToParent({ type: "harness-viewer:ready" });
}

if (typeof document !== "undefined" && document.getElementById("viewer-root") !== null) {
  bootViewer();
}
