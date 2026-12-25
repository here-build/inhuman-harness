import { createContext, useContext, type ReactNode } from "react";
import type { RegionGraph } from "@here.build/arrival-provenance";
import type { UiSlotRow } from "@inhuman.tools/harness-contract";
import type { UiActionTarget } from "@inhuman.tools/harness-core";
import type {
  SessionDocument,
  SessionRoot,
  SessionTurn,
  ToolCallJob,
  UserAttachmentIdentity,
} from "@inhuman.tools/harness-model";
import type { AttachmentAssetPort, AttachmentPreviewDialogProps, VisualAssetPort } from "@inhuman.tools/harness-ui";

import type { AutoModeConnectionSource, AutoModeKernelSource, WireNameSource } from "./names.js";
import type { ToolBody, ToolOutcome } from "./tool-receipt.js";

export type { AttachmentAssetPort, AttachmentPreviewDialogProps, VisualAssetPort } from "@inhuman.tools/harness-ui";

/** Minimal read-only session glance accepted by transcript notes (satisfied by `SessionOverview` and `SessionSummaryRow`). */
export interface TranscriptSessionGlance {
  readonly title?: string;
  readonly lastPrompt?: string;
  readonly lastMessageAt?: number | null;
  readonly lastActiveAtMs?: number | null;
  readonly status?: string;
  readonly model?: string;
  readonly specName?: string;
  readonly openTurn?: boolean;
  readonly running?: boolean;
  readonly asking?: boolean;
  readonly unfinished?: string;
  readonly askLine?: string;
  readonly questionLine?: string;
  readonly oneShot?: boolean;
}

/** Minimal read-only kernel view accepted by the transcript tape (satisfied by `KernelProjectionView` and `KernelRoot`). */
export interface TranscriptKernelRoot extends AutoModeKernelSource {
  readonly projects: Readonly<Record<string, unknown>>;
  readonly connections: Readonly<Record<string, (AutoModeConnectionSource & WireNameSource) | undefined>>;
  readonly sessions?: Readonly<Record<string, TranscriptSessionGlance | undefined>>;
  readonly sessionsById?: Readonly<Record<string, TranscriptSessionGlance | undefined>>;
  pluginTool(
    wireName: string,
  ):
    | { readonly question?: string | null; readonly effect?: string | null; readonly caption?: string | null }
    | undefined;
}

/** Project directory summary read by workspace home and navigation fallbacks. */
export interface TranscriptProjectRoot {
  readonly path: string;
  readonly sessions: Readonly<Record<string, string>> | readonly { readonly sessionId: string }[];
}

/** Host-provided presentation override for a single tool invocation row. */
export interface ToolCallPresentation {
  readonly title?: ReactNode;
  readonly subtitle?: ReactNode;
  readonly reason?: string;
  readonly detailsLabel?: string;
  readonly body?: ToolBody;
}

/** Props passed to {@link TranscriptHost.renderToolDetails} when a host supplies custom row details chrome. */
export interface ToolDetailsRenderProps {
  readonly kind: "tool" | "reads" | "agent";
  readonly call?: ToolCallDescriptor;
  readonly outcome: ToolOutcome;
  readonly running: boolean;
  readonly reason?: string;
  readonly label?: string;
  readonly resultInBody?: boolean;
  readonly children?: ReactNode | ((close: () => void) => ReactNode);
}

/** Normalized metadata for formatting a tool call cell via {@link TranscriptHost.formatToolCall}. */
export interface ToolCallDescriptor {
  readonly name: string;
  readonly args: unknown;
  readonly completed: boolean;
  readonly outcome: ToolOutcome;
  readonly outcomeSnap: ToolCallJob["outcomeSnap"];
  readonly genericBody: boolean;
  readonly connectionKey?: string;
  readonly serverToolName?: string;
  readonly existed?: boolean;
}

/** Reactive host adapter connecting the transcript tape to a runtime/client transport. */
export interface TranscriptHost {
  readonly session: { readonly root: SessionRoot } | null;
  readonly project: { readonly root: TranscriptProjectRoot } | null;
  readonly kernel: { readonly root: TranscriptKernelRoot } | null;
  readonly link: unknown;
  readonly attaching: boolean;
  readonly requestedTarget: { readonly kind: string; readonly path?: string; readonly sessionId?: string };
  readonly projects: ReadonlyMap<string, { readonly root: TranscriptProjectRoot }>;
  /** Optional direct project lookup for projection-backed hosts that hold no project rooms. */
  projectFor?(pathOrId: string): TranscriptProjectRoot | null;
  /** HTTP asset loader for session visuals (`/assets/sessions/:sessionId/visuals/:id`). */
  readonly visuals?: VisualAssetPort | null;
  /** HTTP asset loader / downloader for session file attachments (`/assets/sessions/:sessionId/attachments/:id`). */
  readonly attachments?: AttachmentAssetPort | null;
  /** Declarative plugin UI slot rows for the active session. */
  readonly uiSlots?: readonly UiSlotRow[];
  /** Dispatches typed interactive actions emitted by `UiNodeView`. */
  onUiAction?(target: UiActionTarget): void;
  peek(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ doc: SessionDocument; release(): void; controls?: ReactNode }>;
  workflow?(
    sessionId: string,
    jobUuid: string,
    onFrame: (graph: RegionGraph | null, done: boolean) => void,
    signal: AbortSignal,
  ): void;
  canEditMessages?(): boolean;
  /** Inline editing belongs to the page that owns its send path; the native embed keeps the draft hand-off. */
  canEditMessagesInline?(): boolean;
  editMessage?(turn: SessionTurn): Promise<void>;
  /** Commits an inline edit; resolves to a notice for the block, or null when the send landed. */
  commitMessageEdit?(turn: SessionTurn, prompt: string): Promise<string | null>;
  renderLinkNotice?(): ReactNode;
  formatToolCall?(call: ToolCallDescriptor): ToolCallPresentation | null | undefined;
  formatTurnStop?(detail: string): ToolCallPresentation | null | undefined;
  renderToolDetails?(details: ToolDetailsRenderProps): ReactNode;
  renderAnnotation?(kind: "progress" | "thoughts" | "memory", content: ReactNode): ReactNode;
  renderUserAttachments?(attachments: readonly UserAttachmentIdentity[]): ReactNode;
  /** Optional host override for the file attachment preview dialog opened when clicking an attachment chip. */
  renderAttachmentPreview?(props: AttachmentPreviewDialogProps): ReactNode;
}

const disconnectedHost: TranscriptHost = {
  session: null,
  project: null,
  kernel: null,
  link: null,
  attaching: false,
  requestedTarget: { kind: "kernel" },
  projects: new Map(),
  visuals: null,
  attachments: null,
  peek: async () => {
    throw new Error("TranscriptHost peek unavailable");
  },
};

const TranscriptHostContext = createContext<TranscriptHost>(disconnectedHost);

export interface TranscriptProviderProps {
  /** Host runtime adapter providing active session, kernel directory, visual asset loading, and modal peek access. */
  readonly host: TranscriptHost;
  readonly children?: ReactNode;
}

/** Seats a runtime {@link TranscriptHost} for descendant transcript and workflow components. */
export function TranscriptProvider({ host, children }: TranscriptProviderProps) {
  return <TranscriptHostContext.Provider value={host}>{children}</TranscriptHostContext.Provider>;
}

/** Reads the seated {@link TranscriptHost} from {@link TranscriptProvider}. */
export function useTranscriptHost(): TranscriptHost {
  return useContext(TranscriptHostContext);
}
