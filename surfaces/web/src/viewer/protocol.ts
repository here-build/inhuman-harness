export interface ViewerAttachmentPayload {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly kind: string;
  readonly summary?: string;
  readonly meta?: {
    readonly pageCount?: number;
    readonly sheets?: readonly string[];
    readonly sections?: readonly string[];
    readonly archiveEntries?: number;
    readonly encoding?: string;
  };
}

export type ParentToViewerMessage =
  | { readonly type: "harness-viewer:ping" }
  | {
      readonly type: "harness-viewer:load";
      readonly attachment: ViewerAttachmentPayload;
      readonly bytes: ArrayBuffer;
      readonly scheme?: string;
    };

export type ViewerToParentMessage =
  | { readonly type: "harness-viewer:ready" }
  | { readonly type: "harness-viewer:rendered" }
  | { readonly type: "harness-viewer:error"; readonly message: string }
  | { readonly type: "harness-viewer:download" };

export type ViewerCleanup = () => void;

export function postToParent(message: ViewerToParentMessage): void {
  if (typeof window !== "undefined" && window.parent && window.parent !== window) {
    window.parent.postMessage(message, "*");
  }
}

export function clearContainer(el: HTMLElement): void {
  el.textContent = "";
}
