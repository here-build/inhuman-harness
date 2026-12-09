import type { ViewerAttachmentPayload, ViewerCleanup } from "../protocol.js";

function isRemoteHttpUrl(value: string | null): boolean {
  if (value === null) return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.startsWith("//");
}

function sanitizeDocxDom(container: HTMLElement): void {
  for (const el of container.querySelectorAll("script, iframe, object, embed")) {
    el.remove();
  }
  for (const media of container.querySelectorAll("img, audio, video, source, image")) {
    const src = media.getAttribute("src") ?? media.getAttribute("href");
    if (isRemoteHttpUrl(src)) {
      media.removeAttribute("src");
      media.removeAttribute("srcset");
      media.removeAttribute("href");
    }
  }
  for (const link of container.querySelectorAll("a[href]")) {
    const href = link.getAttribute("href") ?? "";
    if (/^\s*javascript:/i.test(href)) {
      link.removeAttribute("href");
    } else {
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
    }
  }
}

export async function renderDocxDocument(
  root: HTMLElement,
  _attachment: ViewerAttachmentPayload,
  bytes: Uint8Array,
): Promise<ViewerCleanup> {
  const { renderAsync } = await import("docx-preview");
  const scroll = document.createElement("div");
  scroll.className = "v-scroll";
  const host = document.createElement("div");
  host.className = "v-docx-host";
  scroll.append(host);
  root.append(scroll);

  await renderAsync(Uint8Array.from(bytes), host, undefined, {
    inWrapper: true,
    ignoreWidth: false,
    ignoreHeight: false,
    breakPages: true,
    useBase64URL: true,
  });
  sanitizeDocxDom(host);
  return () => {
    host.textContent = "";
  };
}
