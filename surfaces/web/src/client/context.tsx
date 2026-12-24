import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { bindBlobCache } from "@inhuman.tools/harness-transcript/blob-cache";
import {
  type TranscriptHost,
  type TranscriptKernelRoot,
  type TranscriptProjectRoot,
  type TranscriptSessionGlance,
  TranscriptProvider,
} from "@inhuman.tools/harness-transcript/context";
import { createPrettyToolCallFormatter } from "@inhuman.tools/harness-transcript/pretty-tool";
import { registerLanguageGuesser } from "@inhuman.tools/harness-transcript/tool-receipt";
import { SyntaxHighlightProvider } from "@inhuman.tools/harness-ui";

import { canEditInline, canEditMessages, commitEdit, editMessage } from "../shell/edit-message.js";
import { wasmSyntaxHighlighter } from "../shell/highlight.js";
import { LinkNotice } from "../shell/link-notice.js";
import { wasmGuessLang } from "../shell/syntax-wasm.js";
import type { Dial } from "./dial.js";

registerLanguageGuesser(wasmGuessLang);

const DialContext = createContext<Dial | null>(null);

type WorkflowSource = {
  workflow?(
    sessionId: string,
    jobUuid: string,
    onFrame: (
      graph: Parameters<NonNullable<TranscriptHost["workflow"]>>[2] extends (g: infer G, d: boolean) => void
        ? G
        : never,
      done: boolean,
    ) => void,
    signal: AbortSignal,
  ): void;
};

const EMPTY_PROJECTS: ReadonlyMap<string, { readonly root: TranscriptProjectRoot }> = new Map();

function kernelRootWithPendingApprovals(dial: Dial): TranscriptKernelRoot {
  return {
    get kvs() {
      return dial.kernelView.kvs;
    },
    get connections() {
      return dial.kernelView.connections;
    },
    get projects() {
      return dial.kernelView.projects;
    },
    get sessionsById() {
      const base = dial.kernelView.sessionsById;
      const approvals = dial.pendingApprovals.list;
      if (approvals.length === 0) return base;
      let merged: Record<string, TranscriptSessionGlance | undefined> | null = null;
      for (const approval of approvals) {
        if (approval.kind === "ack" || approval.sessionId === "") continue;
        merged ??= { ...base };
        const existing = merged[approval.sessionId];
        const askLine = approval.summary.trim();
        merged[approval.sessionId] = {
          ...existing,
          asking: true,
          unfinished: "ask",
          ...(askLine === "" ? {} : { askLine }),
        };
      }
      return merged ?? base;
    },
    pluginTool: (wireName) => dial.kernelView.pluginTool(wireName),
  };
}

/** Adapts a reference {@link Dial} controller into a {@link TranscriptHost} for `@inhuman.tools/harness-transcript`. */
export function createDialTranscriptHost(dial: Dial): TranscriptHost {
  const maybeWorkflow = (dial as WorkflowSource).workflow;
  const kernelHost = { root: kernelRootWithPendingApprovals(dial) };
  return {
    get session() {
      return dial.session;
    },
    get project() {
      const view = dial.projectView;
      return view == null ? null : { root: view };
    },
    get kernel() {
      return dial.kernelConnected ? kernelHost : null;
    },
    get link() {
      return dial.link;
    },
    get attaching() {
      return dial.attaching;
    },
    get requestedTarget() {
      return dial.requestedTarget;
    },
    get projects() {
      return EMPTY_PROJECTS;
    },
    projectFor: (pathOrId) => dial.projectViewFor(pathOrId),
    get visuals() {
      return dial.visualPort();
    },
    get attachments() {
      return typeof (dial as { attachmentPort?: unknown }).attachmentPort === "function" ? dial.attachmentPort() : null;
    },
    get uiSlots() {
      return dial.uiSlots;
    },
    onUiAction: (target) => {
      void dial.dispatchUiAction(target);
    },
    peek: (sessionId, signal) => dial.peek(sessionId, signal),
    ...(typeof maybeWorkflow === "function"
      ? {
          workflow: (sessionId, jobUuid, onFrame, signal) =>
            maybeWorkflow.call(dial, sessionId, jobUuid, onFrame, signal),
        }
      : {}),
    canEditMessages: () => canEditMessages(dial),
    canEditMessagesInline: () => canEditInline(dial),
    editMessage: (turn) => editMessage(dial, turn),
    commitMessageEdit: (turn, prompt) => commitEdit(dial, turn, prompt),
    formatToolCall: createPrettyToolCallFormatter(() => (dial.kernelConnected ? dial.kernelView : null)),
    renderLinkNotice: () => <LinkNotice />,
  };
}

export function DialProvider({ children, dial }: { readonly children: ReactNode; readonly dial: Dial }) {
  // The tape reads blob text over HTTP `/assets/sessions/:sessionId/blobs/:sha256` from the active session.
  useEffect(() => bindBlobCache(dial.blobPort()), [dial]);
  const host = useMemo(() => createDialTranscriptHost(dial), [dial]);
  return (
    <DialContext.Provider value={dial}>
      <SyntaxHighlightProvider highlighter={wasmSyntaxHighlighter}>
        <TranscriptProvider host={host}>{children}</TranscriptProvider>
      </SyntaxHighlightProvider>
    </DialContext.Provider>
  );
}

export function useDial(): Dial {
  const dial = useContext(DialContext);
  if (dial == null) throw new Error("DialProvider missing");
  return dial;
}
