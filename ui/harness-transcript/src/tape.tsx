import {
  Component,
  createContext,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  Fragment,
  lazy,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
  Suspense,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { SlotId, UiSlotRow } from "@inhuman.tools/harness-contract";
import type { UiActionTarget } from "@inhuman.tools/harness-core";
import {
  type ProgrammaticJob,
  type SessionDocument,
  type SessionRoot,
  type SessionTurn,
  type UserAttachmentIdentity,
} from "@inhuman.tools/harness-model";
import { parseVtLines } from "@inhuman.tools/harness-model/vt-text";
import {
  type AttachmentAssetPort,
  type AttachmentPreviewDialogProps,
  AttachmentPreviewModal,
  autoUpdate,
  Button,
  CodeView,
  Disclosure,
  FieldButton,
  fileFace,
  formatAttachmentSize,
  glyph,
  LinkNoticeBlock,
  loadStoredVisual,
  Markdown,
  ModalDialog,
  type OpenFile,
  PicturePreviewModal,
  readListParts,
  searchLabels,
  sessionAttachmentAssetUrl,
  sessionBlobAssetUrl,
  SessionStatusBlock,
  TerminalBlock,
  TranscriptDisclosurePanel,
  useFilePreview,
  useFloatingPosition,
  useLaneLayout,
  useVoice,
  type VisualAssetPort,
  type VoiceCatalog,
} from "@inhuman.tools/harness-ui";
import { UiNodeView } from "@inhuman.tools/harness-ui/blocks/ui-node-view";
import { IconBinaryTree2, IconFile, IconInfoCircle, IconX } from "@tabler/icons-react";
import { observer } from "mobx-react-lite";
import { createPortal } from "react-dom";

import {
  type TranscriptHost,
  type TranscriptProjectRoot,
  type TranscriptSessionGlance,
  useTranscriptHost,
} from "./context.js";
import { DiffView } from "./diff-view.js";
import { naturalName, projectNames, projectSessionStatus, wireName } from "./names.js";
import { Outcome } from "./outcome.js";
import { glanceOf, lookVerbs, lookSentences, sessionBeats } from "./session-beats.js";
import { type AgentSpan, agentSpans, type ModelSpan, modelSpans, stickyBeats, type TapeBeat } from "./tape-beats.js";
import { type BeatBodyShape, beatBodyShape, turnBeat, turnBeatThoughts } from "./tape-live.js";
import {
  type AgentCell,
  agentFace,
  type AgentFaceCopy,
  type AgentState,
  type LookItem,
  type MemoryCell,
  memoryFace,
  type MemoryFaceCopy,
  type SystemToolCellKind,
  type TapeBodyCell,
  type ToolBody,
  userPictureLine,
} from "./tape-read.js";
import { toolLabel } from "./tool-label.js";
import { outcomeOf, schemeHead, schemeSummary, type ToolOutcome } from "./tool-receipt.js";
import { parseUiSlots } from "./ui-slots.js";

export {
  reduceSessionMutations,
  type SessionMutatedFile,
  type SessionMutationLedger,
} from "./session-reducer.js";

const LazyWorkflowGraphBody = lazy(() =>
  import("./workflow/workflow-peek.js").then((mod) => ({ default: mod.WorkflowGraphBody })),
);

export { Outcome } from "./outcome.js";

/** The session whose tape this is. A program's graph is addressed by it. */
const SessionIdContext = createContext("");

/** Measure before paint on the client; a no-op useEffect on the server (no warning). */
const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

function voiceLocales(voice: VoiceCatalog): readonly string[] | undefined {
  if (typeof voice.locale === "string") return [voice.locale];
  if (voice.locale !== undefined) return voice.locale;
  return typeof navigator === "undefined" ? undefined : navigator.languages;
}

function agentStatusCopy(transcript: ReturnType<typeof useVoice>["transcript"]): AgentFaceCopy {
  return {
    defaultName: transcript.agentDefaultName,
    workingStatus: transcript.agentWorkingStatus,
    cancelledStatus: transcript.agentCancelledStatus,
    failedStatus: transcript.agentFailedStatus,
    completedStatus: transcript.agentCompletedStatus,
    askingApprovalStatus: transcript.agentAskingApprovalStatus,
    askingQuestionStatus: transcript.agentAskingQuestionStatus,
  };
}

function memoryStatusCopy(transcript: ReturnType<typeof useVoice>["transcript"]): MemoryFaceCopy {
  return {
    memoryRecallLiveHeading: transcript.memoryRecallLiveHeading,
    memoryRecallHitHeading: transcript.memoryRecallHitHeading,
    memoryRecallMissHeading: transcript.memoryRecallMissHeading,
    memoryRecallFailedHeading: transcript.memoryRecallFailedHeading,
    memoryRecallCancelledHeading: transcript.memoryRecallCancelledHeading,
    memoryOffloadLiveHeading: transcript.memoryOffloadLiveHeading,
    memoryOffloadSavedHeading: transcript.memoryOffloadSavedHeading,
    memoryOffloadEmptyHeading: transcript.memoryOffloadEmptyHeading,
    memoryOffloadFailedHeading: transcript.memoryOffloadFailedHeading,
    memoryOffloadCancelledHeading: transcript.memoryOffloadCancelledHeading,
    askingApprovalStatus: transcript.agentAskingApprovalStatus,
    askingQuestionStatus: transcript.agentAskingQuestionStatus,
  };
}

function memoryToAgentCell(cell: MemoryCell): AgentCell {
  return {
    kind: "agent",
    id: cell.id,
    sessionId: cell.sessionId,
    spec: cell.spec,
    message: cell.prompt,
    background: cell.background,
    ...(cell.call === undefined ? {} : { call: cell.call }),
    outcome: cell.outcome,
    ...(cell.detail === undefined ? {} : { detail: cell.detail }),
  };
}

class CellFence extends Component<
  { readonly children: ReactNode; readonly fallbackText?: string },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return (
        <p className="tool-empty">{this.props.fallbackText ?? "This part of the conversation could not be shown."}</p>
      );
    }
    return this.props.children;
  }
}

function systemSummaryText(
  systemKind: SystemToolCellKind | undefined,
  summary: string,
  transcript: VoiceCatalog["transcript"],
): string {
  switch (systemKind) {
    case "turn-stopped":
      return transcript.turnStoppedSummary;
    case "unreadable-step":
      return transcript.unreadableStepSummary;
    case "model-interrupted":
      return transcript.modelRequestInterruptedSummary;
    case "model-failed":
      return transcript.modelRequestFailedSummary;
    default:
      return summary;
  }
}

/** The verb in words, the object in mono, the wire name on the title. */
function ToolSummary({ summary, systemKind }: { readonly summary: string; readonly systemKind?: SystemToolCellKind }) {
  const voice = useVoice();
  if (systemKind !== undefined) {
    return (
      <span className="tool-summary" title={summary}>
        {systemSummaryText(systemKind, summary, voice.transcript)}
      </span>
    );
  }
  const gap = summary.indexOf(" ");
  const name = gap === -1 ? summary : summary.slice(0, gap);
  const object = gap === -1 ? "" : summary.slice(gap + 1);
  const label = name.toLowerCase() === "scheme_repl" ? voice.transcript.schemeToolLabel : toolLabel(name);
  return (
    <span className="tool-summary" title={name}>
      {label}
      {object === "" ? null : (
        <>
          {" "}
          <span className="mono">{object}</span>
        </>
      )}
    </span>
  );
}

/**
 * A sent user message. With `onCommitEdit` the Edit button opens a field in the
 * block itself: the text is edited where it was written, and confirming cuts
 * the tape and resends. Without it, Edit falls back to the host's draft prefill
 * (the native embed, whose composer lives outside the page).
 */
function UserMessage({
  cell,
  onEdit,
  onCommitEdit,
}: {
  readonly cell: Extract<TapeBodyCell, { kind: "user" }>;
  readonly onEdit?: () => void;
  readonly onCommitEdit?: (prompt: string) => Promise<string | null>;
}) {
  const voice = useVoice();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(cell.text);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const visuals = cell.visuals ?? [];
  const attachments = cell.attachments ?? [];

  // A turn that started running elsewhere takes editing away; the field closes.
  useEffect(() => {
    if (onCommitEdit == null) setEditing(false);
  }, [onCommitEdit]);

  useEffect(() => {
    if (!editing) return;
    const field = fieldRef.current;
    if (field == null) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, [editing]);

  // The field grows with the text instead of scrolling inside a fixed box.
  useIsomorphicLayoutEffect(() => {
    const field = fieldRef.current;
    if (!editing || field == null) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, [editing, text]);

  const start = () => {
    setText(cell.text);
    setStatus("");
    setEditing(true);
  };
  const cancel = () => {
    if (!busy) setEditing(false);
  };
  const commit = async () => {
    if (busy || onCommitEdit == null) return;
    if (text.trim() === "" && visuals.length === 0 && attachments.length === 0) return;
    setBusy(true);
    setStatus("");
    const notice = await onCommitEdit(text);
    setBusy(false);
    if (notice == null) setEditing(false);
    else setStatus(notice);
  };

  if (editing) {
    return (
      <section
        className="tape-message tape-user tape-user-editing"
        aria-label={voice.transcript.editMessageRegionLabel}
      >
        <textarea
          ref={fieldRef}
          className="message-edit-field"
          aria-label={voice.transcript.editMessageInputLabel}
          value={text}
          disabled={busy}
          rows={1}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              cancel();
            } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void commit();
            }
          }}
        />
        {visuals.length === 0 ? null : <UserPictures visuals={visuals} />}
        {attachments.length === 0 ? null : <UserAttachments attachments={attachments} />}
        {status === "" ? null : (
          <p className="message-edit-status" role="status">
            {status}
          </p>
        )}
        <div className="message-edit-actions">
          <Button variant="ghost" type="button" onClick={cancel} disabled={busy}>
            {voice.common.cancel}
          </Button>
          <Button
            type="button"
            className="message-edit-send"
            onClick={() => void commit()}
            disabled={busy || (text.trim() === "" && visuals.length === 0 && attachments.length === 0)}
          >
            {voice.composer.sendLabel}
          </Button>
        </div>
      </section>
    );
  }
  return (
    <section className="tape-message tape-user" aria-label={voice.transcript.userMessageLabel} data-copy={cell.text}>
      {cell.text === "" ? null : <p className="user-text">{cell.text}</p>}
      {visuals.length === 0 ? null : <UserPictures visuals={visuals} />}
      {attachments.length === 0 ? null : <UserAttachments attachments={attachments} />}
      {onCommitEdit == null && onEdit == null ? null : (
        <Button variant="ghost" type="button" className="message-edit" onClick={onCommitEdit == null ? onEdit : start}>
          {voice.transcript.editMessageAction}
        </Button>
      )}
    </section>
  );
}

function CellView({
  cell,
  onOpen,
  onEdit,
  onCommitEdit,
  delegatedBrief = false,
  delegatedBriefText,
}: {
  readonly delegatedBrief?: boolean;
  readonly delegatedBriefText?: string;
  readonly cell: TapeBodyCell;
  readonly onOpen: (file: OpenFile) => void;
  readonly onEdit?: () => void;
  readonly onCommitEdit?: (prompt: string) => Promise<string | null>;
}) {
  const host = useTranscriptHost();
  const voice = useVoice();
  if (cell.kind === "user") {
    if (delegatedBrief) return <DelegatedBrief cell={{ ...cell, text: delegatedBriefText ?? cell.text }} />;
    return <UserMessage cell={cell} onEdit={onEdit} onCommitEdit={onCommitEdit} />;
  }
  if (cell.kind === "speech") {
    return (
      <section
        className="tape-message tape-assistant"
        aria-label={voice.transcript.assistantMessageLabel}
        data-copy={cell.text}
      >
        <div className="assistant-body">{cell.text === "" ? null : <Markdown text={cell.text} />}</div>
      </section>
    );
  }
  if (cell.kind === "reads") return <ReadLine cell={cell} onOpen={onOpen} />;
  if (cell.kind === "revisit") return <RevisitLine cell={cell} />;
  if (cell.kind === "agent") return <AgentList cells={[cell]} />;
  const custom =
    cell.turnStop !== undefined
      ? (host.formatTurnStop?.(cell.turnStop) ?? null)
      : cell.call != null && host.formatToolCall
        ? host.formatToolCall(cell.call)
        : null;
  const body: ToolBody =
    custom?.body ??
    (cell.defaultBodyFallback ? { kind: "text", text: voice.transcript.modelRequestFailedFallback } : cell.body);
  if (host.renderToolDetails !== undefined) {
    const title =
      custom?.title === undefined ? (
        <ToolSummary summary={cell.summary} systemKind={cell.systemKind} />
      ) : (
        <span className="tool-summary">
          {custom.title}
          {custom.subtitle === undefined ? null : <span className="tool-subtitle">{custom.subtitle}</span>}
        </span>
      );
    const hasCustomBody = custom?.body !== undefined;
    const showBody = hasCustomBody || cell.call?.genericBody !== true;
    const resultInBody = hasCustomBody || (cell.call?.genericBody !== true && body.kind !== "empty");
    const children = (close: () => void) => (
      <>
        {cell.program == null ? null : <GraphButton program={cell.program} />}
        {showBody ? (
          <ToolBodyView
            body={body}
            outcome={cell.outcome}
            staticReceipt
            onOpen={(file) => {
              close();
              onOpen(file);
            }}
          />
        ) : null}
        {cell.nested == null || cell.nested.length === 0
          ? null
          : cell.nested
              .filter(
                (inner): inner is TapeBodyCell =>
                  inner.kind !== "round" &&
                  inner.kind !== "progress" &&
                  inner.kind !== "settle" &&
                  inner.kind !== "memory",
              )
              .map((inner) => (
                <CellFence key={inner.id} fallbackText={voice.transcript.cellErrorNotice}>
                  <CellView
                    cell={inner}
                    onOpen={(file) => {
                      close();
                      onOpen(file);
                    }}
                  />
                </CellFence>
              ))}
      </>
    );
    return (
      <div className="tape-tool tool-interaction">
        {title}
        {host.renderToolDetails({
          kind: "tool",
          ...(cell.call === undefined ? {} : { call: cell.call }),
          outcome: cell.outcome,
          running: cell.running ?? (cell.call !== undefined ? !cell.call.completed : cell.outcome === "live"),
          ...(custom?.reason === undefined ? {} : { reason: custom.reason }),
          ...(custom?.detailsLabel === undefined ? {} : { label: custom.detailsLabel }),
          resultInBody,
          children,
        })}
      </div>
    );
  }
  // Decked agents are drawn by the flight deck, not here; BeatSection filters them.
  if (custom == null && (cell.body.kind === "diff" || cell.body.kind === "shell" || cell.body.kind === "fail-line")) {
    return <ToolBodyView body={cell.body} onOpen={onOpen} outcome={cell.outcome} />;
  }
  return (
    <Disclosure className="tape-tool">
      <FieldButton slot="trigger" className="tool-disclosure-trigger">
        {custom?.title === undefined ? (
          <ToolSummary summary={cell.summary} systemKind={cell.systemKind} />
        ) : (
          <span className="tool-summary">
            {custom.title}
            {custom.subtitle === undefined ? null : <span className="tool-subtitle">{custom.subtitle}</span>}
          </span>
        )}
        <Outcome outcome={cell.outcome} />
      </FieldButton>
      <TranscriptDisclosurePanel className="tool-disclosure" data-hidden="until-found">
        {cell.program == null ? null : <GraphButton program={cell.program} />}
        <ToolBodyView body={body} outcome={cell.outcome} onOpen={onOpen} />
        {cell.nested == null || cell.nested.length === 0
          ? null
          : cell.nested
              .filter(
                (inner): inner is TapeBodyCell =>
                  inner.kind !== "round" &&
                  inner.kind !== "progress" &&
                  inner.kind !== "settle" &&
                  inner.kind !== "memory",
              )
              .map((inner) => (
                <CellFence key={inner.id} fallbackText={voice.transcript.cellErrorNotice}>
                  <CellView cell={inner} onOpen={onOpen} />
                </CellFence>
              ))}
      </TranscriptDisclosurePanel>
    </Disclosure>
  );
}

/** Only the initial agent instruction folds; ordinary conversation messages stay in sequence. */
function DelegatedBrief({ cell }: { readonly cell: Extract<TapeBodyCell, { kind: "user" }> }) {
  const voice = useVoice();
  const [copy, setCopy] = useState("");
  return (
    <Disclosure className="agent-brief">
      <FieldButton slot="trigger" className="agent-brief-trigger">
        {voice.transcript.delegatedBriefLabel}
      </FieldButton>
      <TranscriptDisclosurePanel className="agent-brief-panel">
        <Button
          variant="ghost"
          onClick={() => {
            void (async () => {
              try {
                await navigator.clipboard.writeText(cell.text);
                setCopy(voice.transcript.briefCopiedNotice);
              } catch {
                setCopy(voice.transcript.briefCopyErrorNotice);
              }
            })();
          }}
        >
          {voice.transcript.copyBriefLabel}
        </Button>
        <span role="status">{copy}</span>
        <section
          className="tape-message tape-user"
          aria-label={voice.transcript.delegatedBriefLabel}
          data-copy={cell.text}
        >
          <p className="user-text">{cell.text}</p>
          {(cell.visuals?.length ?? 0) === 0 ? null : <UserPictures visuals={cell.visuals!} />}
          {(cell.attachments?.length ?? 0) === 0 ? null : <UserAttachments attachments={cell.attachments!} />}
        </section>
      </TranscriptDisclosurePanel>
    </Disclosure>
  );
}

type UserVisual = NonNullable<Extract<TapeBodyCell, { kind: "user" }>["visuals"]>[number];

function UserPictures({ visuals }: { readonly visuals: readonly UserVisual[] }) {
  return (
    <div className="user-pictures">
      {visuals.map((visual, index) => (
        <UserPicture key={visual.id} visual={visual} index={index} />
      ))}
    </div>
  );
}

function resolveAttachmentSessionId(port: AttachmentAssetPort | null | undefined): string | null {
  if (port == null) return null;
  try {
    const raw = typeof port.sessionId === "function" ? port.sessionId() : port.sessionId;
    return nonEmptyText(raw);
  } catch {
    return null;
  }
}

function triggerAttachmentDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

const TEXT_SNIPPET_KINDS = new Set(["text", "markdown", "csv", "json", "code"]);

function AttachmentBadge({ kind }: { readonly kind: string }) {
  return (
    <span className="user-attachment-badge" aria-hidden>
      <IconFile className="user-attachment-icon" {...glyph} />
      <span className="user-attachment-badge-label">{kind.toUpperCase()}</span>
    </span>
  );
}

function AttachmentThumb({
  attachment,
  sessionId,
  port,
}: {
  readonly attachment: UserAttachmentIdentity;
  readonly sessionId: string | null;
  readonly port: AttachmentAssetPort | null;
}) {
  const preview = attachment.meta?.preview;
  const previewText = attachment.meta?.previewText;
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setThumbUrl(null);
    setFailed(false);
    if (preview === undefined || port == null || sessionId == null) return;
    const fetchImpl = port.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") return;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    const headers = typeof port.headers === "function" ? port.headers() : port.headers;
    const url = sessionBlobAssetUrl(sessionId, preview.blobId, port.baseUrl);
    void fetchImpl(url, {
      method: "GET",
      signal: controller.signal,
      ...(headers === undefined ? {} : { headers }),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = await response.arrayBuffer();
        if (controller.signal.aborted || bytes.byteLength === 0) return;
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: preview.mime }));
        setThumbUrl(objectUrl);
        return undefined;
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });

    return () => {
      controller.abort();
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [port, preview, sessionId]);

  if (preview !== undefined && !failed && thumbUrl !== null) {
    return (
      <span className="user-attachment-thumb-box" aria-hidden>
        <img className="user-attachment-thumb" src={thumbUrl} alt="" />
      </span>
    );
  }
  if (TEXT_SNIPPET_KINDS.has(attachment.kind) && previewText !== undefined && previewText !== "") {
    return (
      <span className="user-attachment-text-thumb" aria-hidden>
        {previewText}
      </span>
    );
  }
  return <AttachmentBadge kind={attachment.kind} />;
}

function resolveAttachmentViewerUrl(
  port: AttachmentAssetPort,
  sessionId: string,
  attachment: UserAttachmentIdentity,
): string | null {
  if (port.viewerUrl === undefined) return null;
  const resolved =
    typeof port.viewerUrl === "function"
      ? port.viewerUrl(sessionId, {
          id: attachment.id,
          name: attachment.name,
          mime: attachment.mime,
          kind: attachment.kind,
        })
      : port.viewerUrl;
  return nonEmptyText(resolved);
}

const UserAttachments = observer(function UserAttachmentsView({
  attachments,
}: {
  readonly attachments: readonly UserAttachmentIdentity[];
}) {
  const host = useTranscriptHost();
  const contextSessionId = useContext(SessionIdContext);
  const [openAttachment, setOpenAttachment] = useState<UserAttachmentIdentity | null>(null);
  if (host.renderUserAttachments !== undefined) {
    return <>{host.renderUserAttachments(attachments)}</>;
  }
  const port = host.attachments ?? null;
  const activeSessionId =
    nonEmptyText(contextSessionId) ?? resolveAttachmentSessionId(port) ?? nonEmptyText(host.session?.root.sessionId);

  const downloadAttachment = async (attachment: UserAttachmentIdentity): Promise<void> => {
    if (port == null || activeSessionId == null) return;
    if (port.downloadAttachment !== undefined) {
      await port.downloadAttachment(activeSessionId, {
        id: attachment.id,
        name: attachment.name,
        mime: attachment.mime,
      });
      return;
    }
    const fetchImpl = port.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") return;
    const headers = typeof port.headers === "function" ? port.headers() : port.headers;
    const url = sessionAttachmentAssetUrl(activeSessionId, attachment.id, port.baseUrl);
    const response = await fetchImpl(url, {
      method: "GET",
      ...(headers === undefined ? {} : { headers }),
    });
    if (!response.ok) return;
    const blob = await response.blob();
    triggerAttachmentDownload(blob, attachment.name);
  };

  const previewDialogProps: AttachmentPreviewDialogProps | null =
    openAttachment !== null && port !== null && activeSessionId !== null
      ? {
          attachment: openAttachment,
          sessionId: activeSessionId,
          assetUrl: sessionAttachmentAssetUrl(activeSessionId, openAttachment.id, port.baseUrl),
          viewerUrl: resolveAttachmentViewerUrl(port, activeSessionId, openAttachment),
          previewUrl: openAttachment.meta?.preview
            ? sessionBlobAssetUrl(activeSessionId, openAttachment.meta.preview.blobId, port.baseUrl)
            : null,
          port,
          onDownload: () => downloadAttachment(openAttachment),
          onClose: () => setOpenAttachment(null),
        }
      : null;

  return (
    <>
      <div className="user-attachments">
        {attachments.map((attachment) => {
          const metaParts = [
            formatAttachmentSize(attachment.size),
            attachment.summary?.trim() || attachment.kind.toUpperCase(),
          ].filter((part) => part !== "");
          const meta = metaParts.join(" · ");
          return (
            <Button
              key={attachment.id}
              variant="ghost"
              type="button"
              className="user-attachment-chip"
              title={`${attachment.name} (${meta})`}
              aria-label={`${attachment.name} (${meta})`}
              disabled={port == null || activeSessionId == null}
              onClick={() => {
                setOpenAttachment(attachment);
              }}
            >
              <AttachmentThumb attachment={attachment} sessionId={activeSessionId} port={port} />
              <span className="user-attachment-info">
                <span className="user-attachment-name">{attachment.name}</span>
                <span className="user-attachment-meta">{meta}</span>
              </span>
            </Button>
          );
        })}
      </div>
      {previewDialogProps === null ? null : host.renderAttachmentPreview !== undefined ? (
        <>{host.renderAttachmentPreview(previewDialogProps)}</>
      ) : (
        <AttachmentPreviewModal {...previewDialogProps} />
      )}
    </>
  );
});

function nonEmptyText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function resolveVisualSessionId(port: VisualAssetPort | null | undefined): string | null {
  if (port == null) return null;
  try {
    const raw = typeof port.sessionId === "function" ? port.sessionId() : port.sessionId;
    return nonEmptyText(raw);
  } catch {
    return null;
  }
}

/** Bytes load over HTTP `GET /assets/sessions/:sessionId/visuals/:id`. The identity line never becomes a remote fetch. */
const UserPicture = observer(function UserPictureView({
  visual,
  index,
}: {
  readonly visual: UserVisual;
  readonly index: number;
}) {
  const host = useTranscriptHost();
  const contextSessionId = useContext(SessionIdContext);
  const voice = useVoice();
  const portRef = useRef(host.visuals);
  portRef.current = host.visuals;
  const portEnabled = host.visuals !== null;
  const portBaseUrl = host.visuals?.baseUrl ?? "";
  const portFetch = host.visuals?.fetch;
  const portLoader = host.visuals?.loadVisual;
  const activeSessionId =
    nonEmptyText(contextSessionId) ??
    resolveVisualSessionId(host.visuals) ??
    nonEmptyText(host.session?.root.sessionId);

  const [bytes, setBytes] = useState<string | null>(null);
  const [mime, setMime] = useState(visual.mime);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);

  const resizedWidth = visual.resizedFrom?.width ?? null;
  const resizedHeight = visual.resizedFrom?.height ?? null;

  useEffect(() => {
    if (!portEnabled || activeSessionId == null) {
      setFailed(true);
      setBytes(null);
      return;
    }
    const controller = new AbortController();
    setFailed(false);
    setBytes(null);
    const snapshot: UserVisual = {
      id: visual.id,
      mime: visual.mime,
      width: visual.width,
      height: visual.height,
      resizedFrom:
        resizedWidth != null && resizedHeight != null ? { width: resizedWidth, height: resizedHeight } : null,
      sourcePath: visual.sourcePath,
    };
    const load = async (): Promise<void> => {
      try {
        const read = await loadStoredVisual(
          snapshot,
          { ...(portRef.current ?? {}), sessionId: activeSessionId },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (read?.id !== snapshot.id) {
          setFailed(true);
          return;
        }
        setMime(read.mime);
        setBytes(read.bytesBase64);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    };
    void load();
    return () => {
      controller.abort();
    };
  }, [
    portEnabled,
    portBaseUrl,
    portFetch,
    portLoader,
    activeSessionId,
    visual.id,
    visual.mime,
    visual.width,
    visual.height,
    resizedWidth,
    resizedHeight,
    visual.sourcePath,
  ]);
  const label = userPictureLine(index, visual, {
    imageNumberPrefix: voice.transcript.imageNumberPrefix,
    imageResizedFromPrefix: voice.transcript.imageResizedFromPrefix,
  });
  const src = bytes == null ? null : `data:${mime};base64,${bytes}`;
  return (
    <figure className="user-picture" title={label}>
      {failed ? <p className="user-picture-miss">{voice.transcript.pictureLoadErrorNotice}</p> : null}
      {src == null ? null : (
        <>
          <Button
            variant="ghost"
            type="button"
            className="user-picture-open"
            aria-label={label}
            onClick={() => setOpen(true)}
          >
            <img alt="" src={src} />
          </Button>
          {open ? <PicturePreviewModal url={src} label={label} onClose={() => setOpen(false)} /> : null}
        </>
      )}
    </figure>
  );
});

/** Quiet ambient line when the model revisits a non-read tool result from an earlier turn. */
function RevisitLine({ cell }: { readonly cell: Extract<TapeBodyCell, { kind: "revisit" }> }) {
  const voice = useVoice();
  return (
    <div className="read-lines">
      <p className="read-line">
        {cell.prompt === "" ? (
          voice.transcript.revisitEarlierTurnFallback
        ) : (
          <>
            {voice.transcript.revisitTurnVerb} “{cell.prompt}”
          </>
        )}
        {cell.outcome === "live" ? (
          <>
            {" "}
            <Outcome outcome="live" />
          </>
        ) : null}
      </p>
    </div>
  );
}

/** A run of read-family calls: one sentence per verb, in call order. Each item opens what it saw. */
function ReadLine({
  cell,
  onOpen,
}: {
  readonly cell: Extract<TapeBodyCell, { kind: "reads" }>;
  readonly onOpen: (file: OpenFile) => void;
}) {
  const host = useTranscriptHost();
  const voice = useVoice();
  const verbs = lookVerbs(voice.transcript);
  const sentences = lookSentences(cell.items);
  if (host.renderToolDetails !== undefined) {
    const receipts = cell.receipts ?? [];
    const running = receipts.some((receipt) =>
      receipt.call !== undefined ? !receipt.call.completed : receipt.outcome === "live",
    );
    const failed = receipts.some((receipt) => receipt.outcome === "failed");
    const outcome: ToolOutcome = failed ? "failed" : running ? "live" : "ok";
    const summary = sentences
      .map((items) => `${verbs[items[0]!.verb]} ${items.map((item) => item.label).join(", ")}`)
      .join("; ");
    const failedReceipt = receipts.find((receipt) => receipt.outcome === "failed");
    const formattedFailure =
      failedReceipt?.call != null && host.formatToolCall ? host.formatToolCall(failedReceipt.call) : null;
    const reason =
      formattedFailure?.reason ?? (failedReceipt?.body.kind === "text" ? failedReceipt.body.text : undefined);
    const children = (close: () => void) => (
      <>
        <div className="read-lines">
          {sentences.map((items) => (
            <LookSentence
              key={items[0]!.id}
              items={items}
              onOpen={(file) => {
                close();
                onOpen(file);
              }}
            />
          ))}
        </div>
        {receipts.map((receipt) => {
          const custom = receipt.call != null && host.formatToolCall ? host.formatToolCall(receipt.call) : null;
          const body = custom?.body ?? receipt.body;
          if (body.kind === "empty") return null;
          return (
            <ToolBodyView
              key={receipt.id}
              body={body}
              outcome={receipt.outcome}
              staticReceipt
              onOpen={(file) => {
                close();
                onOpen(file);
              }}
            />
          );
        })}
      </>
    );
    return (
      <div className="tape-tool tool-interaction">
        <span className="tool-summary">{summary}</span>
        {host.renderToolDetails({
          kind: "reads",
          outcome,
          running,
          ...(reason === undefined ? {} : { reason }),
          children,
        })}
      </div>
    );
  }
  return (
    <div className="read-lines">
      {sentences.map((items) => (
        <LookSentence key={items[0]!.id} items={items} onOpen={onOpen} />
      ))}
    </div>
  );
}

function LookSentence({
  items,
  onOpen,
}: {
  readonly items: readonly LookItem[];
  readonly onOpen: (file: OpenFile) => void;
}) {
  const voice = useVoice();
  const verbs = lookVerbs(voice.transcript);
  const locales = voiceLocales(voice);
  const parts = readListParts(
    items.map((item) => item.label),
    locales,
  );
  let at = -1;
  return (
    <p className="read-line">
      {verbs[items[0]!.verb]}{" "}
      {parts.map((part, index) => {
        if (part.kind === "text") return <span key={index}>{part.text}</span>;
        at += 1;
        const item = items.at(at);
        return item == null ? null : <LookTarget item={item} key={item.id} onOpen={onOpen} />;
      })}
    </p>
  );
}

function LookTarget({ item, onOpen }: { readonly item: LookItem; readonly onOpen: (file: OpenFile) => void }) {
  const voice = useVoice();
  const verbs = lookVerbs(voice.transcript);
  const scope =
    item.scope === undefined ? null : (
      <>
        {` ${voice.transcript.lookInScope} `}
        <span className="mono">{item.scope}</span>
      </>
    );
  const locales = voiceLocales(voice);
  const labels = item.verb === "search" ? searchLabels(item.label) : [item.label];
  const parts = readListParts(labels, locales, "disjunction");
  const binary = item.verb === "read" && fileFace(item.path) === "binary";
  // A file opens from disk without the bytes; a listing or matches exist only as the result.
  const missing = item.text == null && (item.verb !== "read" || item.label.endsWith("/"));
  const noMatches = missing && item.outcome === "ok" && item.verb !== "read";
  return (
    <span className="look-target">
      {parts.map((part, index) => {
        if (part.kind === "text") return <span key={index}>{part.text}</span>;
        if (item.outcome === "failed") {
          return (
            <span key={index} className="read-path" data-failed="">
              {part.label}
            </span>
          );
        }
        if (noMatches)
          return (
            <span key={index} className="mono">
              {part.label}
            </span>
          );
        return (
          <Button
            key={index}
            variant="content"
            className="read-path"
            disabled={binary || missing}
            type="button"
            title={
              binary
                ? `${item.path} ${voice.transcript.lookBinarySuffix}`
                : item.verb === "read"
                  ? item.path
                  : undefined
            }
            onPress={() =>
              onOpen({
                path: item.path,
                label: item.verb === "read" ? item.label : `${verbs[item.verb]} ${item.label}`,
                ...(item.text == null ? {} : { text: item.text }),
              })
            }
          >
            {part.label}
          </Button>
        );
      })}
      {scope}
      {item.outcome === "failed" ? (
        <FailInfo
          label={`${voice.transcript.failWhyPrefix} ${item.label}`}
          detail={item.text ?? voice.transcript.callFailedFallback}
        />
      ) : noMatches ? (
        <span className="look-no-matches"> {voice.transcript.lookNoMatchesSuffix}</span>
      ) : item.outcome === "live" ? (
        <Outcome outcome="live" />
      ) : null}
    </span>
  );
}

const TranscriptSessionStatus = observer(function TranscriptSessionStatusView({
  session,
}: {
  readonly session: SessionRoot | null;
}) {
  const host = useTranscriptHost();
  const voice = useVoice();
  const status = projectSessionStatus(session, host.kernel?.root, voice.transcript);
  return status == null ? null : <SessionStatusBlock {...status} />;
});

function FailLine({
  body,
  onOpen,
}: {
  readonly body: Extract<ToolBody, { kind: "fail-line" }>;
  readonly onOpen?: (file: OpenFile) => void;
}) {
  const voice = useVoice();
  const verbLabel =
    body.verb === "edit"
      ? voice.transcript.failVerbEdit
      : body.verb === "overwrite"
        ? voice.transcript.failVerbOverwrite
        : voice.transcript.failVerbWrite;
  const detail =
    body.detail === "The file could not be updated." ? voice.transcript.fileUpdateFailedFallback : body.detail;
  const path =
    body.label === "" ? null : onOpen == null ? (
      <span className="read-path">{body.label}</span>
    ) : (
      <Button
        variant="content"
        className="read-path"
        type="button"
        title={body.path}
        onPress={() => onOpen({ path: body.path, label: body.label })}
      >
        {body.label}
      </Button>
    );
  return (
    <p className="fail-line">
      {voice.transcript.failLinePrefix} {verbLabel}
      {path == null ? null : <> {path}</>}{" "}
      <FailInfo
        label={`${voice.transcript.failWhyPrefix} ${verbLabel}${body.label === "" ? "" : ` ${body.label}`}`}
        detail={detail}
      />
    </p>
  );
}

/** Why a call failed, one hover, focus, or tap away. A popover, so the tape's scrollport cannot clip it. */
function FailInfo({ label, detail }: { readonly label: string; readonly detail: string }) {
  const tipId = useId();
  const tip = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pinnedRef = useRef(false);
  const [open, setOpen] = useState(false);

  useFloatingPosition({
    triggerRef: trigger,
    floatingRef: tip,
    isOpen: open,
    placement: "bottom-end",
    offset: 6,
  });

  const show = (): void => {
    const node = tip.current;
    if (node?.matches(":popover-open") === false) node.showPopover();
    setOpen(true);
  };

  const close = (): void => {
    pinnedRef.current = false;
    const node = tip.current;
    if (node?.matches(":popover-open") === true) node.hidePopover();
    setOpen(false);
  };

  useEffect(() => {
    // Manual popovers do not get the browser's Escape or light-dismissal.
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || !tip.current?.matches(":popover-open")) return;
      const focusedInsideTip = tip.current.contains(document.activeElement);
      close();
      if (focusedInsideTip) trigger.current?.focus();
      event.preventDefault();
    };
    const pointerDown = (event: PointerEvent): void => {
      if (!open) return;
      const target = event.target;
      if (target instanceof Node && (trigger.current?.contains(target) || tip.current?.contains(target))) return;
      close();
    };
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", pointerDown, true);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", pointerDown, true);
    };
  }, [open]);

  const handleLeave = (event: ReactPointerEvent<HTMLElement>): void => {
    if (pinnedRef.current) return;
    const next = event.relatedTarget;
    if (next instanceof Node && (trigger.current?.contains(next) || tip.current?.contains(next))) return;
    close();
  };

  const handleBlur = (event: ReactFocusEvent<HTMLElement>): void => {
    if (pinnedRef.current) return;
    const next = event.relatedTarget;
    if (next instanceof Node && (trigger.current?.contains(next) || tip.current?.contains(next))) return;
    close();
  };

  return (
    <span className="fail-info">
      <Button
        variant="content"
        ref={trigger}
        className=""
        type="button"
        aria-label={label}
        aria-describedby={tipId}
        onPointerEnter={show}
        onPointerLeave={handleLeave}
        onFocus={show}
        onBlur={handleBlur}
        onPress={() => {
          if (pinnedRef.current) {
            close();
          } else {
            pinnedRef.current = true;
            show();
          }
        }}
      >
        <IconInfoCircle {...glyph} aria-hidden />
      </Button>
      <span
        className="fail-info-bubble"
        id={tipId}
        popover="manual"
        role="tooltip"
        ref={tip}
        onPointerEnter={show}
        onPointerLeave={handleLeave}
        onFocus={show}
        onBlur={handleBlur}
        onToggle={(event) => {
          const isNowOpen = event.newState === "open";
          if (!isNowOpen) pinnedRef.current = false;
          setOpen(isNowOpen);
        }}
      >
        {detail}
      </span>
    </span>
  );
}

/** One receipt renderer for the tape and the approval cover. */
export function ToolBodyView({
  body,
  outcome = "ok",
  onOpen,
  expanded = false,
  staticReceipt = false,
}: {
  readonly body: ToolBody;
  readonly outcome?: ToolOutcome;
  readonly onOpen?: (file: OpenFile) => void;
  readonly expanded?: boolean;
  readonly staticReceipt?: boolean;
}) {
  const voice = useVoice();
  if (body.kind === "fail-line") return <FailLine body={body} onOpen={onOpen} />;
  if (body.kind === "empty") return <p className="tool-empty">{voice.transcript.emptyResultNotice}</p>;
  if (body.kind === "text") {
    return (
      <pre className="tool-body">
        <code>{body.text}</code>
      </pre>
    );
  }
  if (body.kind === "markdown") {
    return (
      <div className="tool-pad">
        <Markdown text={body.text} />
      </div>
    );
  }
  if (body.kind === "code") {
    return (
      <div className="tool-pad">
        <CodeView lang={body.lang} text={body.text} />
      </div>
    );
  }
  if (body.kind === "diff") {
    return (
      <div className="tool-pad">
        <DiffView lineStart={body.lineStart} newText={body.newText} oldText={body.oldText} path={body.path} />
        {outcome === "ok" ? null : <Outcome outcome={outcome} />}
      </div>
    );
  }
  if (body.kind === "shell") {
    return (
      <TerminalBlock
        command={body.command}
        {...(body.directory === undefined ? {} : { directory: body.directory })}
        output={body.output}
        {...(body.exitCode === undefined ? {} : { exitCode: body.exitCode })}
        expanded={expanded}
        staticReceipt={staticReceipt}
        outcome={outcome}
        parseOutput={parseVtLines}
      />
    );
  }
  return (
    <div className="tool-parts">
      {body.parts.map((part, index) =>
        part.kind === "text" ? (
          <pre className="tool-body" key={index}>
            <code>{part.text}</code>
          </pre>
        ) : part.kind === "markdown" ? (
          <Markdown key={index} text={part.text} />
        ) : (
          <CodeView key={index} lang={part.lang} text={part.text} />
        ),
      )}
    </div>
  );
}

/** Leave the compact note untouched and render a separate anchored hover preview.
 * With `tail`, the clamp keeps the end of the content, not its start: the note
 * bottom-anchors inside the clamped box and a leading ellipsis marks the cut. */
function AuxiliaryPreview({ children, tail = false }: { readonly children: ReactNode; readonly tail?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [openPreview, setOpenPreview] = useState(false);
  const [clipped, setClipped] = useState(false);
  const native = typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function";

  // A reverse flex clamp hides its overflow past the top edge, where scrollHeight
  // cannot see it; measure the tail body against the box instead.
  useIsomorphicLayoutEffect(() => {
    if (!tail) return;
    const content = contentRef.current;
    const body = content?.firstElementChild;
    if (!(content instanceof HTMLElement) || !(body instanceof HTMLElement)) return;
    const measure = (): void => {
      setClipped(content.clientHeight > 0 && body.getBoundingClientRect().height > content.clientHeight + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const contentObserver = new ResizeObserver(measure);
    contentObserver.observe(content);
    contentObserver.observe(body);
    return () => contentObserver.disconnect();
  }, [tail]);

  useIsomorphicLayoutEffect(() => {
    if (!openPreview || typeof window === "undefined") return;
    const popup = popupRef.current;
    const host = ref.current;
    if (!popup || !host) return;
    // Promote into the top layer before measuring so sticky side-note stacking cannot bury the popup beneath the composer.
    if (native && popup.isConnected && !popup.matches(":popover-open")) {
      popup.showPopover();
    }
    const timeline = host.closest(".timeline");
    const main = timeline?.querySelector<HTMLElement>(".timeline-main") ?? null;
    const slot = host.closest<HTMLElement>(".annotation-slot");
    const updateBounds = () => {
      const hostRect = host.getBoundingClientRect();
      const mainRect = main?.getBoundingClientRect();
      const slotRect = slot?.getBoundingClientRect();
      // Narrow layouts flatten .timeline-main via display: contents; fall back to .annotation-slot on grid-column 2.
      const columnRect =
        mainRect && mainRect.width > 0 ? mainRect : slotRect && slotRect.width > 0 ? slotRect : undefined;
      const vv = window.visualViewport;
      const vw = vv != null && vv.width > 0 ? vv.width : window.innerWidth > 0 ? window.innerWidth : 1024;
      const vh = vv != null && vv.height > 0 ? vv.height : window.innerHeight > 0 ? window.innerHeight : 768;
      const vx = vv?.offsetLeft ?? 0;
      const vy = vv?.offsetTop ?? 0;
      const margin = 16;
      if (columnRect) {
        popup.style.setProperty("--rt-aux-left", `${Math.round(columnRect.left)}px`);
        popup.style.setProperty("--rt-aux-width", `${Math.round(columnRect.width)}px`);
      } else {
        popup.style.setProperty("--rt-aux-left", `${Math.round(vx + margin)}px`);
        popup.style.setProperty("--rt-aux-width", `${Math.max(240, Math.round(vw - margin * 2))}px`);
      }
      const popupHeight = popup.getBoundingClientRect().height || popup.offsetHeight;
      const minTop = vy + margin;
      const maxTop = Math.max(minTop, vy + vh - margin - popupHeight);
      const clampedTop = Math.max(minTop, Math.min(hostRect.top, maxTop));
      popup.style.setProperty("--rt-aux-top", `${Math.round(clampedTop)}px`);
      popup.style.setProperty("--rt-y", `${Math.round(clampedTop)}px`);
    };
    const cleanupAutoUpdate = autoUpdate(host, popup, updateBounds);
    const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(updateBounds) : null;
    if (main != null) resizeObserver?.observe(main);
    if (slot != null) resizeObserver?.observe(slot);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", updateBounds);
    vv?.addEventListener("scroll", updateBounds);
    return () => {
      cleanupAutoUpdate();
      resizeObserver?.disconnect();
      vv?.removeEventListener("resize", updateBounds);
      vv?.removeEventListener("scroll", updateBounds);
      if (native && popup.matches(":popover-open")) popup.hidePopover();
    };
  }, [openPreview, native, children]);

  useEffect(() => {
    if (!openPreview) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !ref.current?.contains(event.target)) {
        if (closeTimer.current != null) clearTimeout(closeTimer.current);
        setOpenPreview(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [openPreview]);

  const cancelClose = () => {
    if (closeTimer.current != null) clearTimeout(closeTimer.current);
  };
  const open = () => {
    cancelClose();
    document.dispatchEvent(new CustomEvent("auxiliary-preview-enter", { detail: ref.current }));
    const content = ref.current?.querySelector<HTMLElement>(".auxiliary-content");
    // Check nested block/label regions too (without scanning every inline span in large trees).
    // Measure on entry so streamed text and responsive sizing are up to date.
    const regions = content
      ? [
          content,
          ...content.querySelectorAll<HTMLElement>(
            "p, li, h1, h2, h3, h4, h5, h6, pre, table, .code-scroll, .shiki-host, .diff-view, .tape-thought, .agent-note, .agent-task, .agent-status, .truncate",
          ),
        ]
      : [];
    const tailBody = content?.querySelector<HTMLElement>(".auxiliary-tail");
    const tailClipped =
      tailBody != null && content != null && tailBody.getBoundingClientRect().height > content.clientHeight + 1;
    setOpenPreview(
      tailClipped ||
        regions.some(
          (region) =>
            (region.clientHeight > 0 && region.scrollHeight > region.clientHeight + 1) ||
            (region.clientWidth > 0 && region.scrollWidth > region.clientWidth + 1),
        ),
    );
  };
  const close = () => {
    cancelClose();
    // Let the pointer cross the gutter to the full-width preview.
    closeTimer.current = setTimeout(() => {
      if (!ref.current?.contains(document.activeElement)) setOpenPreview(false);
    }, 180);
  };
  useEffect(() => {
    const onOtherPreview = (event: Event) => {
      if ((event as CustomEvent<HTMLElement>).detail === ref.current) return;
      if (closeTimer.current != null) clearTimeout(closeTimer.current);
      setOpenPreview(false);
    };
    document.addEventListener("auxiliary-preview-enter", onOtherPreview);
    return () => {
      document.removeEventListener("auxiliary-preview-enter", onOtherPreview);
      if (closeTimer.current != null) clearTimeout(closeTimer.current);
    };
  }, []);
  // The popup mirrors the source for sighted hover; the source keeps the ids the
  // beat's aria-labelledby points at. Drop the mirror's copies so no id is doubled.
  useIsomorphicLayoutEffect(() => {
    if (!openPreview) return;
    ref.current
      ?.querySelector(".auxiliary-popup")
      ?.querySelectorAll("[id]")
      .forEach((node) => node.removeAttribute("id"));
  }, [openPreview, children]);
  return (
    <div
      ref={ref}
      className="auxiliary-preview"
      tabIndex={0}
      data-tail={tail ? "" : undefined}
      data-preview-open={openPreview ? "" : undefined}
      onMouseEnter={open}
      onMouseLeave={close}
      onFocus={open}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          cancelClose();
          setOpenPreview(false);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && openPreview) {
          event.preventDefault();
          event.stopPropagation();
          cancelClose();
          setOpenPreview(false);
        }
      }}
    >
      {tail && clipped ? (
        <div className="auxiliary-lead" aria-hidden>
          …
        </div>
      ) : null}
      <div className="auxiliary-content" ref={contentRef}>
        {tail ? <div className="auxiliary-tail">{children}</div> : children}
      </div>
      {openPreview ? (
        <div ref={popupRef} popover="manual" data-native-fallback={!native || undefined} className="auxiliary-popup">
          {children}
        </div>
      ) : null}
    </div>
  );
}

function TitleNote({ beat }: { readonly beat: Pick<TapeBeat, "id" | "mark"> }) {
  if (beat.mark == null) return null;
  // A mark with no title, description, or items is an empty lane artifact: a
  // padded, bordered aside with nothing in it. Render nothing instead.
  if (beat.mark.title === "" && beat.mark.description === "" && beat.mark.items.length === 0) return null;
  const titled = beat.mark.title !== "";
  return (
    <aside className="progress-mark side-note">
      <AuxiliaryPreview>
        {titled ? (
          <h3 className="progress-title" id={`${beat.id}-title`}>
            {beat.mark.title}
          </h3>
        ) : null}
        {beat.mark.description === "" ? null : <p className="progress-description">{beat.mark.description}</p>}
        {beat.mark.items.length === 0 ? null : (
          <ul className="progress-items">
            {beat.mark.items.map((item) => (
              <li key={item.id}>
                <span className="progress-item-label">{item.label}</span>
                {item.detail === "" ? null : <span className="progress-item-detail">{item.detail}</span>}
              </li>
            ))}
          </ul>
        )}
      </AuxiliaryPreview>
    </aside>
  );
}

/** The tape's content width at which the right lane folds; the stylesheet's container query uses the same 69rem. */
const LANE_FOLD_REM = 69;

type TapeWidthStore = {
  wide: boolean;
  readonly listeners: Set<(wide: boolean) => void>;
  readonly observer: ResizeObserver | null;
};

const tapeWidthStores = new WeakMap<HTMLElement, TapeWidthStore>();

function measureTapeWide(container: HTMLElement, width?: number): boolean {
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  let contentWidth = width;
  if (contentWidth === undefined) {
    const style = getComputedStyle(container);
    contentWidth = container.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
  }
  return !(contentWidth > 0) || contentWidth >= LANE_FOLD_REM * rem;
}

function subscribeTapeWide(container: HTMLElement, onChange: (wide: boolean) => void): () => void {
  let store = tapeWidthStores.get(container);
  if (store === undefined) {
    const initialWide = measureTapeWide(container);
    const listeners = new Set<(wide: boolean) => void>();
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(([entry]) => {
            if (entry == null || store === undefined) return;
            const next = measureTapeWide(container, entry.contentRect.width);
            if (next === store.wide) return;
            store.wide = next;
            for (const listener of store.listeners) listener(next);
          });
    store = { wide: initialWide, listeners, observer: resizeObserver };
    tapeWidthStores.set(container, store);
    resizeObserver?.observe(container);
  }
  store.listeners.add(onChange);
  onChange(store.wide);
  return () => {
    store.listeners.delete(onChange);
    if (store.listeners.size === 0) {
      store.observer?.disconnect();
      tapeWidthStores.delete(container);
    }
  };
}

function ThoughtNotes({ thoughts }: { readonly thoughts: readonly { readonly id: string; readonly text: string }[] }) {
  const voice = useVoice();
  const ref = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(true);
  useIsomorphicLayoutEffect(() => {
    const container = ref.current?.closest(".tape");
    if (!(container instanceof HTMLElement)) return;
    return subscribeTapeWide(container, setWide);
  }, []);
  const text = thoughts.map((thought) => thought.text).join("\n\n");
  if (!wide) return <ThoughtStrip ref={ref} text={text} />;
  // Beside the lane the reasoning is always laid out; the disclosure never closes here.
  return (
    <Disclosure ref={ref} className="beat-thoughts side-note" isExpanded>
      <FieldButton slot="trigger" className="thoughts-disclosure-trigger">
        {voice.transcript.reasoningLabel}
      </FieldButton>
      <TranscriptDisclosurePanel className="thoughts-disclosure-panel">
        {/* One block for the whole run: reasoning is a single stream in the margin,
            and its newest lines are what the clamp keeps. */}
        <AuxiliaryPreview tail>
          <aside className="tape-thought">
            <Markdown text={text} />
          </aside>
        </AuxiliaryPreview>
      </TranscriptDisclosurePanel>
    </Disclosure>
  );
}

/**
 * Folded reasoning: the note's bar with the text taken away, in the right
 * gutter beside the rounds it ran through. Hover or focus previews it beside
 * the bar; a press opens it whole in a dialog.
 */
function ThoughtStrip({ ref, text }: { readonly ref: Ref<HTMLDivElement>; readonly text: string }) {
  const voice = useVoice();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [reading, setReading] = useState(false);
  const titleId = useId();
  const setRoot = (node: HTMLDivElement | null): void => {
    rootRef.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref != null) (ref as { current: HTMLDivElement | null }).current = node;
  };
  const cancelClose = (): void => {
    if (closeTimer.current != null) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  const open = (): void => {
    cancelClose();
    const root = rootRef.current;
    const tape = root?.closest(".tape");
    if (root == null || tape == null) return;
    // Start at the bar's visible top: the preview sits level with what you are looking at.
    const visibleTop = tape.getBoundingClientRect().top + 16 - root.getBoundingClientRect().top;
    setPreview(Math.max(0, Math.round(visibleTop)));
  };
  const close = (): void => {
    cancelClose();
    // Let the pointer cross the gap from the bar to the preview.
    closeTimer.current = setTimeout(() => setPreview(null), 180);
  };
  useEffect(() => cancelClose, []);
  // As long as the clamped lane note would be: about 48 characters a line, six lines at most.
  const lines = Math.min(6, Math.max(1, Math.ceil(text.length / 48)));
  const style = { "--strip-lines": lines } as Record<string, string | number>;
  if (preview != null) style["--strip-pop-top"] = `${preview}px`;
  return (
    <div
      ref={setRoot}
      className="thoughts-strip"
      data-open={preview == null ? undefined : ""}
      style={style as CSSProperties}
      onMouseEnter={open}
      onMouseLeave={close}
      onKeyDown={(event) => {
        if (event.key === "Escape" && preview != null) {
          event.stopPropagation();
          cancelClose();
          setPreview(null);
        }
      }}
    >
      <button
        type="button"
        className="thoughts-strip-hit"
        aria-label={voice.transcript.reasoningLabel}
        aria-haspopup="dialog"
        onFocus={open}
        onBlur={close}
        onClick={() => {
          cancelClose();
          setPreview(null);
          setReading(true);
        }}
      />
      {preview == null ? null : (
        <div className="thoughts-strip-pop" aria-hidden onMouseEnter={cancelClose}>
          <Markdown text={text} />
        </div>
      )}
      {reading ? (
        <ModalDialog
          isOpen
          onOpenChange={(next) => {
            if (!next) setReading(false);
          }}
          className="agent-peek reasoning-peek"
          overlayClassName="agent-peek-overlay"
          data-state="ok"
          aria-labelledby={titleId}
        >
          <header className="agent-peek-header">
            <div className="agent-peek-title">
              <h2 id={titleId}>{voice.transcript.reasoningLabel}</h2>
            </div>
            <Button
              variant="ghost"
              type="button"
              className="agent-peek-close"
              aria-label={voice.common.close}
              onClick={() => setReading(false)}
            >
              <IconX {...glyph} aria-hidden />
            </Button>
          </header>
          <div className="reasoning-peek-body">
            <Markdown text={text} />
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}

/**
 * A spawned agent, said as its status: who, on which model, doing what, how it
 * is going. The worker's transcript is behind it, not in it.
 */
function AgentNote({ cell, glance }: { readonly cell: AgentCell; readonly glance: TranscriptSessionGlance | null }) {
  const host = useTranscriptHost();
  const voice = useVoice();
  const face = agentFace(cell, glance, agentStatusCopy(voice.transcript));
  const [peeking, setPeeking] = useState(false);
  if (host.renderToolDetails !== undefined) {
    const outcome: ToolOutcome = cell.outcome === "failed" ? "failed" : cell.outcome === "live" ? "live" : "ok";
    const summaryContent = (
      <>
        <span className="agent-name">{face.name}</span>
        {face.model === "" ? null : (
          <>
            {" "}
            <span className="agent-meta">{naturalName(face.model)}</span>
          </>
        )}
        {face.task === "" ? null : ` — ${face.task}`}
        {face.state === "asking" && face.status !== "" ? (
          <>
            {" · "}
            <span className="agent-meta">{face.status}</span>
          </>
        ) : null}
      </>
    );
    return (
      <div className="tape-tool tool-interaction">
        {cell.sessionId === "" ? (
          <span className="tool-summary">{summaryContent}</span>
        ) : (
          <Button
            variant="content"
            type="button"
            className="tool-summary"
            aria-haspopup="dialog"
            onPress={() => setPeeking(true)}
          >
            {summaryContent}
          </Button>
        )}
        {host.renderToolDetails({
          kind: "agent",
          ...(cell.call === undefined ? {} : { call: cell.call }),
          outcome,
          running: cell.outcome === "live",
          ...(cell.outcome === "failed" || cell.outcome === "cancelled"
            ? cell.detail === undefined
              ? {}
              : { reason: cell.detail }
            : {}),
          children: (close) => (
            <>
              {face.status === "" ? null : <p>{face.status}</p>}
              {cell.sessionId === "" ? null : (
                <Button
                  variant="ghost"
                  type="button"
                  onPress={() => {
                    close();
                    setPeeking(true);
                  }}
                >
                  {voice.transcript.openAgentSessionLabel}
                </Button>
              )}
            </>
          ),
        })}
        {peeking ? <AgentPeek cell={cell} onClose={() => setPeeking(false)} /> : null}
      </div>
    );
  }
  return (
    <>
      {/* No hover preview: the note is compact by design, and a click already opens the peek. */}
      <Button
        variant="content"
        type="button"
        className="agent-note"
        data-state={face.state}
        aria-haspopup="dialog"
        // A call the daemon has not interned yet has no session to open.
        disabled={cell.sessionId === ""}
        onPress={() => setPeeking(true)}
      >
        <span className="agent-who">
          <span className="agent-name">{face.name}</span>
          {face.model === "" ? null : <span className="agent-meta">{naturalName(face.model)}</span>}
        </span>
        <span className="agent-task">{face.task}</span>
        {face.status === "" ? null : (
          <span className="agent-status">
            <span>{face.status}</span>
          </span>
        )}
      </Button>
      {/* Out of the lane: a note's slot is a positioned, click-through box, and its anchors are the page's. */}
      {peeking ? <AgentPeek cell={cell} onClose={() => setPeeking(false)} /> : null}
    </>
  );
}

type Peeked = { readonly doc: SessionDocument; readonly controls?: ReactNode } | "failed" | null;

/**
 * The note opened up: a modal that keeps the note's bar down its edge. Leaving plays the exit
 * transition before the owner lets go of whatever it held open.
 */
function PeekDialog({
  className,
  state,
  who,
  title,
  status,
  onClose,
  children,
}: {
  readonly className?: string;
  readonly state: AgentState;
  readonly who: ReactNode;
  readonly title: string;
  readonly status: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const voice = useVoice();
  const whoId = useId();
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(true);
  const closingRef = useRef(false);

  const requestClose = (): void => {
    if (closingRef.current) return;
    closingRef.current = true;
    const animations = typeof dialogRef.current?.getAnimations === "function" ? dialogRef.current.getAnimations() : [];
    if (animations.length === 0) {
      setOpen(false);
      onClose();
      return;
    }
    void (async () => {
      for (const animation of animations) {
        try {
          await animation.finished;
        } catch {
          // A cancelled animation still lets the peek finish closing.
        }
      }
      setOpen(false);
      onClose();
    })();
  };

  return (
    <ModalDialog
      ref={dialogRef}
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) requestClose();
      }}
      className={className === undefined ? "agent-peek" : `agent-peek ${className}`}
      overlayClassName="agent-peek-overlay"
      data-state={state}
      aria-labelledby={`${whoId} ${titleId}`}
    >
      <header className="agent-peek-header">
        <div className="agent-peek-title">
          <p className="agent-peek-who" id={whoId}>
            {who}
          </p>
          <h2 id={titleId}>{title}</h2>
          {status === "" ? null : <p className="agent-peek-status">{status}</p>}
        </div>
        <Button
          variant="ghost"
          type="button"
          className="agent-peek-close"
          aria-label={voice.common.close}
          onClick={requestClose}
        >
          <IconX {...glyph} aria-hidden />
        </Button>
      </header>
      {children}
    </ModalDialog>
  );
}

/** The agent's own session in a modal, read as any transcript is. The room is never seated and has no port. */
const AgentPeek = observer(function AgentPeekView({
  cell,
  onClose,
}: {
  readonly cell: AgentCell;
  readonly onClose: () => void;
}) {
  const host = useTranscriptHost();
  const preview = useFilePreview();
  const voice = useVoice();
  const tape = useRef<HTMLDivElement>(null);
  const [peeked, setPeeked] = useState<Peeked>(null);
  useEffect(() => {
    // The transcript takes focus, not Close: arrows scroll it, Escape still closes.
    tape.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    let release: (() => void) | null = null;
    void (async () => {
      try {
        const opened = await host.peek(cell.sessionId, abort.signal);
        if (abort.signal.aborted) {
          opened.release();
          return;
        }
        release = opened.release;
        setPeeked({ doc: opened.doc, ...(opened.controls === undefined ? {} : { controls: opened.controls }) });
      } catch {
        if (!abort.signal.aborted) setPeeked("failed");
      }
    })();
    return () => {
      abort.abort();
      release?.();
    };
  }, [host, cell.sessionId]);
  const face = agentFace(cell, glanceOf(host, cell.sessionId), agentStatusCopy(voice.transcript));
  const root = peeked == null || peeked === "failed" ? null : peeked.doc.root;
  const beats = root == null ? [] : sessionBeats(root);
  const resultHeading = face.state === "ok" ? voice.transcript.agentResultHeading : voice.transcript.agentReasonHeading;
  return (
    <PeekDialog
      state={face.state}
      who={
        <>
          <span>{face.name}</span>
          {face.model === "" ? null : <span>{naturalName(face.model)}</span>}
        </>
      }
      title={face.task}
      status={
        cell.outcome === "live" && root != null && root.activity.kind !== "idle"
          ? ""
          : cell.outcome === "ok" || cell.detail == null
            ? face.status
            : `${face.status}: ${cell.detail}`
      }
      onClose={onClose}
    >
      <TranscriptSessionStatus session={root} />
      <div ref={tape} className="tape agent-peek-tape" tabIndex={-1}>
        <div className="transcript">
          {cell.detail == null || cell.outcome !== "ok" ? null : (
            <section className="agent-peek-result transcript-column" aria-label={resultHeading}>
              <h3>{resultHeading}</h3>
              <p className="agent-peek-result-text">{cell.detail}</p>
            </section>
          )}
          {peeked === "failed" ? (
            <p className="transcript-empty transcript-column">{voice.transcript.agentOpenFailedNotice}</p>
          ) : root == null ? (
            <p className="transcript-empty transcript-column" role="status">
              {voice.transcript.agentOpeningNotice}
            </p>
          ) : beats.length === 0 ? (
            <p className="transcript-empty transcript-column">{voice.transcript.agentEmptyNotice}</p>
          ) : (
            <SessionTimeline
              beats={beats}
              root={root}
              delegatedBriefId={beats[0] == null ? undefined : `${beats[0].turn.uuid}:user`}
              // The file pane sits behind the modal; close the peek and open the file there.
              onOpen={(file) => {
                onClose();
                preview.open(file);
              }}
            />
          )}
        </div>
        <div className="anchor" />
      </div>
      {peeked == null || peeked === "failed" ? null : peeked.controls}
    </PeekDialog>
  );
});

/** A program's graph is one click inside its disclosure. Not in the summary: that is already a button. */
function GraphButton({ program }: { readonly program: ProgrammaticJob }) {
  const host = useTranscriptHost();
  const voice = useVoice();
  const sessionId = useContext(SessionIdContext);
  const [open, setOpen] = useState(false);
  if (sessionId === "" || (!program.trackMatch && host.workflow === undefined)) return null;
  return (
    <>
      <Button variant="ghost" className="tool-graph" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <IconBinaryTree2 {...glyph} aria-hidden />
        {voice.transcript.graphButtonLabel}
      </Button>
      {open ? <WorkflowPeek program={program} sessionId={sessionId} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** A program's dataflow in a modal: the daemon's graph, each card as the session's own job says it is. An agent card opens that agent. */
function WorkflowPeek({
  program,
  sessionId,
  onClose,
}: {
  readonly program: ProgrammaticJob;
  readonly sessionId: string;
  readonly onClose: () => void;
}) {
  const voice = useVoice();
  const [picked, setPicked] = useState<AgentCell | null>(null);
  const outcome = outcomeOf(program.completed, program.outcomeSnap);
  const statusText =
    outcome === "live"
      ? voice.transcript.workflowStatusRunning
      : outcome === "failed"
        ? voice.transcript.workflowStatusFailed
        : voice.transcript.workflowStatusDone;
  return (
    <PeekDialog
      className="workflow-peek"
      state={outcome}
      who={<span className="label">{voice.transcript.workflowHeading}</span>}
      title={schemeHead(program) || schemeSummary(program)}
      status={statusText}
      onClose={onClose}
    >
      <Suspense
        fallback={
          <p className="transcript-empty transcript-column" role="status">
            {voice.transcript.workflowOpeningNotice}
          </p>
        }
      >
        <LazyWorkflowGraphBody program={program} sessionId={sessionId} onPickAgent={setPicked} />
      </Suspense>
      {picked === null ? null : <AgentPeek cell={picked} onClose={() => setPicked(null)} />}
    </PeekDialog>
  );
}

const MemoryNote = observer(function MemoryNoteView({ cell }: { readonly cell: MemoryCell }) {
  const host = useTranscriptHost();
  const voice = useVoice();
  const glance = glanceOf(host, cell.sessionId);
  const face = memoryFace(cell, glance, memoryStatusCopy(voice.transcript));
  const [peeking, setPeeking] = useState(false);
  const body = (
    <>
      <p className="memory-heading">{face.heading}</p>
      {face.prompt === "" ? null : <p className="memory-prompt">{face.prompt}</p>}
      {face.title === "" ? null : <h3 className="memory-title">{face.title}</h3>}
      {face.description === "" ? null : <p className="memory-description">{face.description}</p>}
    </>
  );
  return (
    <>
      <aside className="memory-note" data-memory-kind={cell.memoryKind} data-state={face.state}>
        <AuxiliaryPreview>
          {cell.sessionId === "" ? (
            body
          ) : (
            <Button
              variant="content"
              type="button"
              className="memory-note-trigger"
              aria-haspopup="dialog"
              onPress={() => setPeeking(true)}
            >
              {body}
            </Button>
          )}
        </AuxiliaryPreview>
      </aside>
      {peeking ? <AgentPeek cell={memoryToAgentCell(cell)} onClose={() => setPeeking(false)} /> : null}
    </>
  );
});

function MemoryNotes({ memories }: { readonly memories: readonly MemoryCell[] }) {
  if (memories.length === 0) return null;
  return (
    <div className="memory-notes side-note">
      {memories.map((cell) => (
        <MemoryNote key={cell.id} cell={cell} />
      ))}
    </div>
  );
}

type BeatPart = "body" | "title" | "thoughts" | "memories";

type TimelineItem = {
  readonly id: string;
  readonly row: number;
  readonly titleEnd: number;
  readonly thoughtsEnd: number;
  readonly mark: TapeBeat["mark"];
  readonly modelSpan: ModelSpan | null;
  readonly thoughts: readonly unknown[];
  readonly memories: readonly MemoryCell[];
  /** A user ask: the strongest context boundary, it breaks any open reasoning run. */
  readonly ask: boolean;
  readonly bodyShape: BeatBodyShape;
  readonly agents: readonly AgentCell[];
  readonly agentSpans: readonly AgentSpan[];
};

/** Which model and connection ran a span of rounds. It rests at the span's end and holds to the bottom. */
function ModelNote({ span, wire }: { readonly span: ModelSpan; readonly wire: string }) {
  return (
    <aside className="model-note side-note">
      <span>{naturalName(span.model)}</span>
      <span className="model-note-wire">{wire}</span>
    </aside>
  );
}

/**
 * The workers a call sent, one list per call. While they are out the flight
 * deck holds this list pinned at the top of the tape; once they answer it rests
 * in the record directly under the call. Each note reads its worker live.
 */
const AgentList = observer(function AgentListView({ cells }: { readonly cells: readonly AgentCell[] }) {
  const host = useTranscriptHost();
  const voice = useVoice();
  return (
    <ol
      className={host.renderToolDetails === undefined ? "agent-list" : "agent-list tool-agent-list"}
      role="list"
      aria-label={voice.transcript.spawnedAgentsLabel}
    >
      {cells.map((cell) => (
        <li key={cell.id}>
          <AgentNote cell={cell} glance={glanceOf(host, cell.sessionId)} />
        </li>
      ))}
    </ol>
  );
});

/**
 * The pane owns annotation order; only the center column sizes the timeline.
 * All auxiliary tracks (progress marks, reasoning thoughts, and settled model
 * spans) live chronologically in the single right track. Reasoning notes that
 * sit directly one after another glue into one block: many thinking rounds
 * beside short answers must not stack a slot each and inflate the scroll.
 */
function TimelineLayout<T extends TimelineItem>({
  beats,
  renderBeat,
  nameWire,
  live,
}: {
  readonly beats: readonly T[];
  readonly renderBeat: (beat: T, part: BeatPart, thoughtRun?: readonly T[]) => ReactNode;
  readonly nameWire: (connection: string) => string;
  /** The composer's selector stands for this span; its note shows only once the choice moves on. */
  readonly live?: { readonly model: string; readonly connection: string };
}) {
  const host = useTranscriptHost();
  const voice = useVoice();
  const timelineRef = useRef<HTMLDivElement>(null);
  const hasVisibleMark = (mark: TapeBeat["mark"]): boolean =>
    mark != null && (mark.title !== "" || mark.description !== "" || mark.items.length > 0);
  const spans = beats.filter((beat) => beat.modelSpan != null);
  const last = spans.at(-1)?.modelSpan;
  const shown =
    live != null && last?.model === live.model && last.connection === live.connection ? spans.slice(0, -1) : spans;
  const modelByEndRow = new Map<number, T[]>();
  for (const beat of shown) {
    const endRow = beat.modelSpan!.lastRow;
    const bucket = modelByEndRow.get(endRow);
    if (bucket != null) bucket.push(beat);
    else modelByEndRow.set(endRow, [beat]);
  }

  let prevProgressRow: number | undefined;
  let prevThoughtsRow: number | undefined;
  const slots: ReactNode[] = [];
  // A run of directly adjacent reasoning notes becomes one slot, anchored at its
  // first round and spanning to the last. Only another annotation or a new ask
  // breaks it; the placeholder keeps the slot at the run's chronological place.
  let thoughtRun: { first: T; beats: T[]; slotIndex: number; prevRow: number | undefined } | null = null;
  const flushThoughts = (): void => {
    if (thoughtRun == null) return;
    const { first, beats: run, slotIndex, prevRow } = thoughtRun;
    const lastBeat = run[run.length - 1]!;
    const content = renderBeat(first, "thoughts", run);
    const rendered = content != null && host.renderAnnotation ? host.renderAnnotation("thoughts", content) : content;
    const endRow = lastBeat.thoughtsEnd <= beats.length ? lastBeat.thoughtsEnd : undefined;
    slots[slotIndex] = (
      <li
        className="annotation-slot side-right"
        key={`${first.id}:thoughts`}
        data-kind="thoughts"
        data-elastic=""
        data-beat-row={first.row}
        data-end-row={endRow}
        data-prev-row={prevRow}
        // The folded strip spans its rounds in the grid: from its first round to the end row, or the tape's end.
        style={
          { "--beat-row": first.row, "--end-row": Math.max(first.row + 1, endRow ?? beats.length) } as CSSProperties
        }
      >
        {rendered}
      </li>
    );
    thoughtRun = null;
  };
  for (const beat of beats) {
    if (hasVisibleMark(beat.mark)) {
      flushThoughts();
      const content = renderBeat(beat, "title");
      const rendered = content != null && host.renderAnnotation ? host.renderAnnotation("progress", content) : content;
      slots.push(
        <li
          className="annotation-slot side-right"
          key={`${beat.id}:progress`}
          data-kind="progress"
          data-beat-row={beat.row}
          data-end-row={beat.titleEnd <= beats.length ? beat.titleEnd : undefined}
          data-prev-row={prevProgressRow}
          style={{ "--beat-row": beat.row } as CSSProperties}
        >
          {rendered}
        </li>,
      );
      prevProgressRow = beat.row;
    }
    if (beat.ask) flushThoughts();
    if (beat.thoughts.length > 0) {
      if (thoughtRun == null) {
        thoughtRun = { first: beat, beats: [beat], slotIndex: slots.length, prevRow: prevThoughtsRow };
        slots.push(null);
        prevThoughtsRow = beat.row;
      } else {
        thoughtRun.beats.push(beat);
      }
    }
    if (beat.memories.length > 0) {
      flushThoughts();
      const content = renderBeat(beat, "memories");
      const rendered = content != null && host.renderAnnotation ? host.renderAnnotation("memory", content) : content;
      slots.push(
        <li
          className="annotation-slot side-right"
          key={`${beat.id}:memory`}
          data-kind="memory"
          data-beat-row={beat.row}
          style={{ "--beat-row": beat.row } as CSSProperties}
        >
          {rendered}
        </li>,
      );
    }
    const endingModels = modelByEndRow.get(beat.row);
    if (endingModels != null) {
      flushThoughts();
      for (const modelBeat of endingModels) {
        const span = modelBeat.modelSpan!;
        slots.push(
          <li
            className="annotation-slot side-right model-slot"
            key={`${modelBeat.id}:model`}
            data-kind="model"
            data-beat-row={modelBeat.row}
            data-model-last-row={span.lastRow}
            style={
              {
                "--beat-row": modelBeat.row,
                "--model-last-row": span.lastRow,
              } as CSSProperties
            }
          >
            <ModelNote span={span} wire={nameWire(span.connection)} />
          </li>,
        );
      }
    }
  }

  flushThoughts();

  const annotationCount = slots.length;
  useLaneLayout({ timelineRef, version: `${beats.length}:${annotationCount}` });

  // Agents still out fly in one deck: it pins from the first spawn and holds
  // until the last answer lands. A settled agent leaves the deck for the record
  // under its call; when none are out, the deck and its flight unmount.
  const deckedKey = beats
    .flatMap((beat) => beat.agentSpans.filter((span) => span.lastRow == null).map((span) => span.id))
    .join("\0");
  const decked = useMemo(() => {
    if (deckedKey === "") return EMPTY_DECKED_AGENTS;
    return new Set(deckedKey.split("\0"));
  }, [deckedKey]);
  const groups = beats
    .map((beat) => beat.agents.filter((agent) => decked.has(agent.id)))
    .filter((cells) => cells.length > 0);
  const firstFlight =
    decked.size === 0 ? -1 : beats.findIndex((beat) => beat.agentSpans.some((span) => span.lastRow == null));
  const flightBeat = firstFlight < 0 ? null : (beats[firstFlight] ?? null);

  type ReadsRunState = { interleaved: boolean };
  const readsRuns: ("flat" | "lane" | undefined)[] = [];
  let activeReadsRun: ReadsRunState | null = null;
  let openThoughtAnchor: number | null = null;
  for (const beat of beats) {
    if (hasVisibleMark(beat.mark) || beat.ask) openThoughtAnchor = null;
    const openedThoughtHere = beat.thoughts.length > 0 && openThoughtAnchor === null;
    if (openedThoughtHere) openThoughtAnchor = beat.row;
    const closedAfterBody = modelByEndRow.has(beat.row) || beat.memories.length > 0;
    if (closedAfterBody) openThoughtAnchor = null;

    if (beat.ask || beat.bodyShape === "other") {
      readsRuns.push(undefined);
      activeReadsRun = null;
      continue;
    }

    const beforeBodyFold = hasVisibleMark(beat.mark) || openedThoughtHere;
    if (beat.bodyShape === "empty") {
      readsRuns.push(undefined);
      if (activeReadsRun !== null && (beforeBodyFold || closedAfterBody)) {
        activeReadsRun.interleaved = true;
      }
      continue;
    }

    if (activeReadsRun === null) {
      readsRuns.push(undefined);
      activeReadsRun = { interleaved: closedAfterBody };
    } else {
      readsRuns.push(activeReadsRun.interleaved || beforeBodyFold ? "lane" : "flat");
      activeReadsRun.interleaved = closedAfterBody;
    }
  }

  const runByBeatId = new Map<string, "flat" | "lane" | undefined>(
    beats.map((beat, index) => [beat.id, readsRuns[index]]),
  );
  const body = (beat: T) => (
    <div className="beat-slot" key={beat.id} data-reads-run={runByBeatId.get(beat.id)}>
      {renderBeat(beat, "body")}
    </div>
  );

  // Agents still out belong to now: when this tape has a composer, the deck
  // lives in its now slot above the field. A tape without one (an agent's peek)
  // keeps the deck pinned in the flight instead.
  const hasFlight = flightBeat != null;
  const [nowHost, setNowHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const tape = timelineRef.current?.closest(".tape");
    setNowHost(tape?.querySelector<HTMLElement>(".composer .composer-agents") ?? null);
  }, [hasFlight]);
  const deck =
    flightBeat == null ? null : (
      <div className="agent-deck" role="region" aria-label={voice.transcript.agentsInFlightLabel}>
        {groups.map((cells) => (
          <CellFence key={cells[0]?.id ?? flightBeat.id}>
            <AgentList cells={cells} />
          </CellFence>
        ))}
      </div>
    );

  return (
    <div className="timeline" ref={timelineRef}>
      <DeckedAgentsContext.Provider value={decked}>
        <div className="timeline-main">
          {flightBeat == null || nowHost != null ? (
            beats.map(body)
          ) : (
            <>
              {beats.slice(0, firstFlight).map(body)}
              <div className="beat-flight">
                {body(flightBeat)}
                {deck}
                {beats.slice(firstFlight + 1).map(body)}
              </div>
            </>
          )}
        </div>
        {deck != null && nowHost != null ? createPortal(deck, nowHost) : null}
      </DeckedAgentsContext.Provider>
      <aside className="side-pane side-right" aria-label={voice.transcript.annotationsLabel}>
        <ol className="side-notes" role="list">
          {slots}
        </ol>
      </aside>
    </div>
  );
}

/** Agents the flight deck holds pinned; their notes are not also drawn in the body. */
const EMPTY_DECKED_AGENTS: ReadonlySet<string> = new Set();
const DeckedAgentsContext = createContext<ReadonlySet<string>>(EMPTY_DECKED_AGENTS);

/** Consecutive settled agents become one list under the call that sent them; everything else keeps its own slot. */
function bodyRuns(cells: readonly TapeBodyCell[]): (TapeBodyCell | AgentCell[])[] {
  const runs: (TapeBodyCell | AgentCell[])[] = [];
  for (const cell of cells) {
    const last = runs.at(-1);
    if (cell.kind === "agent") {
      if (Array.isArray(last)) last.push(cell);
      else runs.push([cell]);
    } else {
      runs.push(cell);
    }
  }
  return runs;
}

function BeatSection({
  beat,
  row,
  onOpen,
  delegatedBriefId,
  delegatedBriefText,
  onEdit,
  onCommitEdit,
}: {
  readonly beat: TapeBeat;
  readonly row: number;
  readonly delegatedBriefId?: string;
  readonly delegatedBriefText?: string;
  readonly onOpen: (file: OpenFile) => void;
  readonly onEdit?: (cellId: string) => void;
  readonly onCommitEdit?: (cellId: string, prompt: string) => Promise<string | null>;
}) {
  const voice = useVoice();
  const decked = useContext(DeckedAgentsContext);
  const cells =
    decked.size === 0 ? beat.cells : beat.cells.filter((cell) => cell.kind !== "agent" || !decked.has(cell.id));
  const cellNode = (cell: TapeBodyCell) => (
    <CellFence key={cell.id} fallbackText={voice.transcript.cellErrorNotice}>
      <CellView
        cell={cell}
        delegatedBrief={cell.id === delegatedBriefId}
        delegatedBriefText={delegatedBriefText}
        onOpen={onOpen}
        {...(onEdit == null || cell.kind !== "user" ? {} : { onEdit: () => onEdit(cell.id) })}
        {...(onCommitEdit == null || cell.kind !== "user"
          ? {}
          : { onCommitEdit: (prompt: string) => onCommitEdit(cell.id, prompt) })}
      />
    </CellFence>
  );
  return (
    <section
      aria-labelledby={beat.mark == null || beat.mark.title === "" ? undefined : `${beat.id}-title`}
      className="beat"
      data-beat-row={row}
      style={{ "--beat-row": row } as CSSProperties}
    >
      <div className="beat-body">
        {bodyRuns(cells).map((run) =>
          Array.isArray(run) ? (
            <CellFence key={run[0].id} fallbackText={voice.transcript.cellErrorNotice}>
              <AgentList cells={run} />
            </CellFence>
          ) : (
            cellNode(run)
          ),
        )}
      </div>
    </section>
  );
}

export function BeatTimeline({
  beats,
  sessionId,
  onOpen,
}: {
  readonly beats: readonly TapeBeat[];
  readonly sessionId?: string;
  readonly onOpen: (file: OpenFile) => void;
}) {
  const decked = new Set<string>();
  const spanned = stickyBeats(
    agentSpans(
      modelSpans(beats).map((beat) => ({
        ...beat,
        ask: beat.cells.some((cell) => cell.kind === "user"),
        agents: beat.agents.map((agent) => ({ ...agent, live: agent.outcome === "live" })),
      })),
    ),
  );
  for (const beat of spanned) {
    for (const span of beat.agentSpans) if (span.lastRow == null) decked.add(span.id);
  }
  const layout = (
    <TimelineLayout
      beats={spanned.map((beat) => ({
        ...beat,
        bodyShape: beatBodyShape(beat.cells, decked),
      }))}
      nameWire={(connection) => connection}
      renderBeat={(beat, part, run) =>
        part === "title" ? (
          <TitleNote beat={beat} />
        ) : part === "thoughts" ? (
          <ThoughtNotes thoughts={(run ?? [beat]).flatMap((item) => item.thoughts)} />
        ) : part === "memories" ? (
          <MemoryNotes memories={beat.memories} />
        ) : (
          <BeatSection beat={beat} row={beat.row} onOpen={onOpen} />
        )
      }
    />
  );
  return sessionId === undefined ? (
    layout
  ) : (
    <SessionIdContext.Provider value={sessionId}>{layout}</SessionIdContext.Provider>
  );
}

const LiveBeat = observer(function LiveBeatView({
  turn,
  projectPath,
  beatId,
  mark,
  memories,
  row,
  part,
  onOpen,
  delegatedBriefId,
  thoughtRun,
}: {
  readonly turn: SessionTurn;
  readonly projectPath: string;
  readonly beatId: string;
  readonly mark: TapeBeat["mark"];
  readonly memories: readonly MemoryCell[];
  readonly row: number;
  readonly part: BeatPart;
  readonly delegatedBriefId?: string;
  readonly onOpen: (file: OpenFile) => void;
  /** The glued reasoning run this note speaks for; absent outside a thoughts part. */
  readonly thoughtRun?: readonly { readonly id: string; readonly turn: SessionTurn }[];
}) {
  if (part === "title") return <TitleNote beat={{ id: beatId, mark }} />;
  if (part === "memories") return <MemoryNotes memories={memories} />;
  if (part === "thoughts") {
    // The outline carries only thought presence; the run's texts come from each round's beats.
    const thoughts = (thoughtRun ?? [{ id: beatId, turn }]).flatMap((item) =>
      turnBeatThoughts(item.turn, projectPath, item.id),
    );
    return thoughts.length === 0 ? null : <ThoughtNotes thoughts={thoughts} />;
  }
  const host = useTranscriptHost();
  const beat = turnBeat(turn, projectPath, beatId);
  const editable = host.canEditMessages?.() ?? false;
  const commit = host.commitMessageEdit;
  const inline = editable && commit != null && (host.canEditMessagesInline?.() ?? false);
  if (beat == null) {
    // A plugin can change before the first completion. Its status-only round
    // still needs a body anchor for the desktop annotation layout.
    return part === "body" && (mark != null || memories.length > 0) ? (
      <section className="beat" data-beat-row={row} style={{ "--beat-row": row } as CSSProperties} />
    ) : null;
  }
  return (
    <BeatSection
      beat={beat}
      delegatedBriefId={delegatedBriefId}
      delegatedBriefText={String(turn.prompt)}
      onOpen={onOpen}
      row={row}
      {...(editable
        ? {
            onEdit: (cellId: string) => {
              if (cellId === `${turn.uuid}:user`) void host.editMessage?.(turn);
            },
          }
        : {})}
      {...(inline && commit != null
        ? {
            onCommitEdit: (cellId: string, prompt: string) =>
              cellId === `${turn.uuid}:user` ? commit(turn, prompt) : Promise.resolve(null),
          }
        : {})}
    />
  );
});

/**
 * The daemon is not up yet. Most connects land before anything shows; past a
 * beat the column draws its first lines where the greeting will sit, and only
 * a long wait says why. CSS alone: no timer outlives the mount.
 */
function Connecting() {
  const voice = useVoice();
  return (
    <section className="transcript-empty transcript-column connecting" role="status">
      <span className="visually-hidden">{voice.transcript.connectingDaemonSrLabel}</span>
      <span className="connecting-lines" aria-hidden>
        <span />
        <span />
        <span />
      </span>
      <p className="connecting-hint">{voice.transcript.connectingDaemonHint}</p>
    </section>
  );
}

/** One session's timeline, live. The open session and a peeked agent read the same way. */
function SessionTimeline({
  beats,
  root,
  live,
  onOpen,
  delegatedBriefId,
}: {
  readonly beats: ReturnType<typeof sessionBeats>;
  readonly root: SessionRoot;
  readonly live?: { readonly model: string; readonly connection: string };
  readonly delegatedBriefId?: string;
  readonly onOpen: (file: OpenFile) => void;
}) {
  const host = useTranscriptHost();
  return (
    <SessionIdContext.Provider value={root.sessionId}>
      <TimelineLayout
        beats={beats}
        nameWire={(connection) => wireName(host.kernel?.root.connections[connection], connection)}
        {...(live == null ? {} : { live })}
        renderBeat={(beat, part, run) => (
          // A beat that cannot render costs that beat, not the session.
          <CellFence>
            <LiveBeat
              delegatedBriefId={delegatedBriefId}
              beatId={beat.id}
              mark={beat.mark}
              memories={beat.memories}
              onOpen={onOpen}
              projectPath={root.path}
              row={beat.row}
              part={part}
              turn={beat.turn}
              {...(run == null ? {} : { thoughtRun: run.map((item) => ({ id: item.id, turn: item.turn })) })}
            />
          </CellFence>
        )}
      />
    </SessionIdContext.Provider>
  );
}

function UiSlotRegion({
  slotId,
  rows,
  onAction,
  className,
  label,
}: {
  readonly slotId: SlotId;
  readonly rows: readonly UiSlotRow[] | undefined;
  readonly onAction?: (target: UiActionTarget) => void;
  readonly className: string;
  readonly label: string;
}) {
  const slots = parseUiSlots(rows, slotId);
  if (slots.length === 0) return null;
  return (
    <section className={`ui-slot-region ${className}`} data-slot-id={slotId} aria-label={label}>
      {slots.map((slot) => (
        <div className="ui-slot-entry" key={slot.id} data-owner-id={slot.ownerId} data-revision={slot.revision}>
          <UiNodeView node={slot.node} onAction={onAction} />
        </div>
      ))}
    </section>
  );
}

export const Tape = observer(function TapeView() {
  const host = useTranscriptHost();
  const voice = useVoice();
  const preview = useFilePreview();
  const root = host.session?.root ?? null;
  const project = host.project?.root ?? null;
  const kvs: Readonly<Record<string, string | undefined>> = root?.kvs ?? {};
  const laid = root == null ? [] : sessionBeats(root);
  const uiSlots = host.uiSlots;
  const onUiAction = host.onUiAction;
  return (
    <div className="transcript">
      {root == null && host.kernel == null ? (
        // Before the first kernel the notice is the page; after it, it sits by the composer.
        host.link == null ? (
          <Connecting />
        ) : (
          <section className="transcript-empty transcript-column">
            {host.renderLinkNotice ? (
              host.renderLinkNotice()
            ) : (
              <LinkNoticeBlock mode="needs" message={voice.transcript.daemonUnavailableNotice} />
            )}
          </section>
        )
      ) : root == null ? (
        <WorkspaceHome host={host} project={project} />
      ) : laid.length === 0 ? (
        // Nothing to title yet. The page names where the work happens; the composer is the rest.
        <>
          <UiSlotRegion
            slotId="session_header"
            rows={uiSlots}
            onAction={onUiAction}
            className="transcript-column transcript-ui-header"
            label="Session header"
          />
          <UiSlotRegion
            slotId="turn_progress"
            rows={uiSlots}
            onAction={onUiAction}
            className="transcript-column transcript-ui-progress"
            label="Turn progress"
          />
          <section className="transcript-fresh transcript-column" aria-label={voice.transcript.newConversationLabel}>
            <h2>
              {root.title.trim() === ""
                ? (projectNames(Object.keys(host.kernel?.root.projects ?? {})).get(root.path) ?? root.path)
                : root.title}
            </h2>
            {/* Break only between segments. `<wbr>` adds no character, so a copied path stays exact. */}
            <p className="mono">
              {root.path.split("/").map((segment, index) => (
                <Fragment key={index}>
                  {index === 0 ? null : (
                    <>
                      /<wbr />
                    </>
                  )}
                  {segment}
                </Fragment>
              ))}
            </p>
          </section>
          <UiSlotRegion
            slotId="transcript_inline"
            rows={uiSlots}
            onAction={onUiAction}
            className="transcript-column transcript-ui-inline"
            label="Inline transcript content"
          />
        </>
      ) : (
        <>
          <UiSlotRegion
            slotId="session_header"
            rows={uiSlots}
            onAction={onUiAction}
            className="transcript-column transcript-ui-header"
            label="Session header"
          />
          <UiSlotRegion
            slotId="turn_progress"
            rows={uiSlots}
            onAction={onUiAction}
            className="transcript-column transcript-ui-progress"
            label="Turn progress"
          />
          <SessionTimeline
            beats={laid}
            live={{ model: kvs.model ?? "", connection: kvs.connection ?? "" }}
            onOpen={preview.open}
            root={root}
          />
          <UiSlotRegion
            slotId="transcript_inline"
            rows={uiSlots}
            onAction={onUiAction}
            className="transcript-column transcript-ui-inline"
            label="Inline transcript content"
          />
        </>
      )}
    </div>
  );
});

/** Overview, or the selected project when no session is open. The route wins over a room that has not committed. */
const WorkspaceHome = observer(function WorkspaceHomeView({
  host,
  project,
}: {
  readonly host: TranscriptHost;
  readonly project: TranscriptProjectRoot | null;
}) {
  const voice = useVoice();
  const routed = host.requestedTarget;
  const routedPath = routed.kind === "project" || routed.kind === "project-session" ? routed.path : null;
  const path = routedPath ?? project?.path ?? null;
  if (path == null) {
    return (
      <section className="transcript-empty transcript-column">
        <h2>{voice.transcript.workspaceEmptyHeading}</h2>
        <p>{voice.transcript.workspacePickProjectHint}</p>
      </section>
    );
  }
  const known = Object.keys(host.kernel?.root.projects ?? {});
  const name = projectNames(known.includes(path) ? known : [...known, path]).get(path) ?? path;
  const sessions =
    project?.path === path
      ? project.sessions
      : (host.projectFor?.(path)?.sessions ?? host.projects.get(path)?.root.sessions ?? {});
  const sessionCount = Array.isArray(sessions) ? sessions.length : Object.keys(sessions).length;
  return (
    <section className="transcript-empty transcript-column">
      <h2>{name}</h2>
      <p className="mono empty-project-path">{path}</p>
      <p>
        {sessionCount === 0
          ? voice.transcript.projectEmptyFirstMessageHint
          : voice.transcript.projectExistingSessionsHint}
      </p>
    </section>
  );
});
