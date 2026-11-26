import { useEffect, useState, type ReactNode, type RefObject } from "react";
import type { TurnVisualInput } from "@inhuman.tools/rpc-core/schemas";
import { IconX } from "@tabler/icons-react";

import { Button } from "../primitives/button.js";
import { glyph } from "../primitives/glyph.js";
import { ModalDialog } from "../primitives/index.js";
import { useVoice } from "../voice/index.js";

/** One unsent picture. Bytes are standard base64, with no `data:` prefix. */
export interface DraftPicture {
  readonly key: string;
  readonly mime: string;
  readonly bytesBase64: string;
  /** Null until the image has been measured. */
  readonly width: number | null;
  readonly height: number | null;
  /** A file name, or the path a reopened turn already stored. Never invented. */
  readonly sourcePath: string | null;
}

/** What `runtime.turns.start` accepts. `sourcePath` is omitted when the chip has no name. */
export type TurnVisualPayload = TurnVisualInput;

/** Synced metadata describing one picture attached to a user turn. */
export interface VisualIdentity {
  readonly id: string;
  readonly mime: string;
  readonly width: number;
  readonly height: number;
  readonly resizedFrom: { readonly width: number; readonly height: number } | null;
  readonly sourcePath: string | null;
}

/** One picture hydrated from HTTP `GET /assets/sessions/:sessionId/visuals/:id`. */
export interface StoredVisual extends VisualIdentity {
  readonly bytesBase64: string;
}

export type VisualAssetFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type VisualAssetHeaders = NonNullable<RequestInit["headers"]>;

export type VisualAssetLoader = (sessionId: string, visualId: string) => Promise<Uint8Array | null>;

/** HTTP asset loader configuration for reading session visuals over `/assets/sessions/:sessionId/visuals/:id`. */
export interface VisualAssetPort {
  /** Base HTTP URL of the daemon (e.g. `http://127.0.0.1:3000` or `/m/<machineId>`). Defaults to `""`. */
  readonly baseUrl?: string;
  /** Session ID owning requested visuals, or a dynamic getter returning the active session ID. */
  readonly sessionId?: string | (() => string | null | undefined);
  /** Custom HTTP-backed byte loader; overrides `fetch` against `/assets/sessions/{sessionId}/visuals/{visualId}`. */
  readonly loadVisual?: VisualAssetLoader;
  /** Fetch implementation used when `loadVisual` is not supplied (defaults to `globalThis.fetch`). */
  readonly fetch?: VisualAssetFetch;
  /** Optional headers (or dynamic supplier) attached to HTTP asset requests. */
  readonly headers?: VisualAssetHeaders | (() => VisualAssetHeaders | undefined);
}

export type WindowDropPhase = "idle" | "over" | "hot";

const PICKED_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

interface PictureDraftState {
  pictures: DraftPicture[];
  revision: number;
  status: string;
}

/** Files riding a drag. A drag with no files is not an add-image gesture. */
export function dragCarriesFiles(data: DataTransfer | null): boolean {
  if (data == null) return false;
  if (data.types.includes("Files")) return true;
  return [...data.items].some((item) => item.kind === "file");
}

/**
 * Window-level file drag. Entering the window is "over"; entering `hot` is
 * "hot". Leaving the hot target returns to "over" until the drag leaves the
 * window or ends. `relatedTarget` null is the window edge.
 */
export function bindWindowFileDrop(options: {
  readonly hot: () => Element | null;
  readonly onPhase: (phase: WindowDropPhase) => void;
  readonly onDrop: (files: readonly File[]) => void;
}): () => void {
  const root = document.documentElement;
  let phase: WindowDropPhase = "idle";
  let insideHot = false;

  const paint = (next: WindowDropPhase): void => {
    if (phase === next) return;
    phase = next;
    options.onPhase(next);
  };

  const enteredHot = (event: DragEvent): boolean => {
    const target = options.hot();
    return target != null && event.target instanceof Node && target.contains(event.target);
  };

  const onEnter = (event: DragEvent): void => {
    if (!dragCarriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (enteredHot(event)) insideHot = true;
    paint(insideHot ? "hot" : "over");
  };

  const onOver = (event: DragEvent): void => {
    if (!dragCarriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer != null) event.dataTransfer.dropEffect = "copy";
    const nextInside = enteredHot(event);
    if (nextInside === insideHot && phase !== "idle") return;
    insideHot = nextInside;
    paint(insideHot ? "hot" : "over");
  };

  const onLeave = (event: DragEvent): void => {
    if (phase === "idle") return;
    const next = event.relatedTarget;
    if (next instanceof Node && root.contains(next)) return;
    insideHot = false;
    paint("idle");
  };

  const finish = (): void => {
    insideHot = false;
    paint("idle");
  };

  const onDrop = (event: DragEvent): void => {
    if (!dragCarriesFiles(event.dataTransfer)) {
      finish();
      return;
    }
    event.preventDefault();
    const files = event.dataTransfer == null ? [] : [...event.dataTransfer.files];
    finish();
    if (files.length > 0) options.onDrop(files);
  };

  root.addEventListener("dragenter", onEnter);
  root.addEventListener("dragover", onOver);
  root.addEventListener("dragleave", onLeave);
  root.addEventListener("drop", onDrop);
  window.addEventListener("drop", finish);
  window.addEventListener("dragend", finish);

  return () => {
    root.removeEventListener("dragenter", onEnter);
    root.removeEventListener("dragover", onOver);
    root.removeEventListener("dragleave", onLeave);
    root.removeEventListener("drop", onDrop);
    window.removeEventListener("drop", finish);
    window.removeEventListener("dragend", finish);
    finish();
  };
}

export function chipLabel(picture: DraftPicture): string {
  const name = picture.sourcePath?.trim() ?? "";
  const size = picture.width == null || picture.height == null ? "" : `${picture.width}×${picture.height}`;
  if (name !== "" && size !== "") return `${name} · ${picture.mime} · ${size}`;
  if (name !== "") return `${name} · ${picture.mime}`;
  if (size === "") return picture.mime;
  return `${picture.mime} · ${size}`;
}

/** A data URL the chip can paint. Remote bytes are not a preview. */
export function picturePreviewUrl(picture: DraftPicture): string | null {
  if (!picture.mime.startsWith("image/")) return null;
  if (picture.bytesBase64.trim() === "") return null;
  if (remote(picture.bytesBase64) || remote(picture.mime)) return null;
  return `data:${picture.mime};base64,${picture.bytesBase64}`;
}

export function turnVisualPayload(pictures: readonly DraftPicture[]): TurnVisualPayload[] {
  const visuals: TurnVisualPayload[] = [];
  for (const picture of pictures) {
    if (picture.mime.trim() === "" || picture.bytesBase64.trim() === "") continue;
    const source = picture.sourcePath;
    if (source != null && source.trim() !== "") {
      visuals.push({ mime: picture.mime, bytesBase64: picture.bytesBase64, sourcePath: source });
    } else {
      visuals.push({ mime: picture.mime, bytesBase64: picture.bytesBase64 });
    }
  }
  return visuals;
}

export function draftFromStored(visual: StoredVisual): DraftPicture {
  return {
    key: visual.id,
    mime: visual.mime,
    bytesBase64: visual.bytesBase64,
    width: visual.width,
    height: visual.height,
    sourcePath: visual.sourcePath,
  };
}

/** Clipboard images only. A file name on a paste is not a source path. */
export function clipboardImageFiles(data: DataTransfer | null): File[] {
  if (data == null) return [];
  const files: File[] = [];
  for (const item of data.items) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file != null) files.push(file);
  }
  return files;
}

/**
 * `named` is the file input: the chip's source path is the file name, not a path.
 * A paste leaves `sourcePath` empty.
 */
export async function readDraftPictures(files: readonly File[], named: boolean): Promise<DraftPicture[]> {
  const pictures: DraftPicture[] = [];
  for (const file of files) {
    const picture = await readOne(file, named);
    if (picture != null) pictures.push(picture);
  }
  return pictures;
}

export async function adoptPictureFiles(
  state: PictureDraftState,
  files: readonly File[],
  named: boolean,
  refresh: () => void,
): Promise<void> {
  const wanted = files.filter((file) => (named ? PICKED_MIMES.has(file.type) : file.type.startsWith("image/")));
  if (wanted.length === 0) return;
  const added = await readDraftPictures(wanted, named);
  if (added.length === 0) {
    state.status = "The picture could not be read.";
    refresh();
    return;
  }
  state.pictures = [...state.pictures, ...added];
  state.revision += 1;
  state.status = "";
  refresh();
  void measurePictures(state, added, refresh);
}

/** Build the canonical immutable HTTP asset URL for a session visual. */
export function sessionVisualAssetUrl(sessionId: string, visualId: string, baseUrl = ""): string {
  const root = baseUrl.replace(/\/+$/, "");
  return `${root}/assets/sessions/${encodeURIComponent(sessionId)}/visuals/${encodeURIComponent(visualId)}`;
}

/**
 * Fetch and hydrate a stored visual over HTTP `GET /assets/sessions/:sessionId/visuals/:id`.
 * Never fetches `identity.sourcePath` or non-image responses.
 */
export async function loadStoredVisual(
  identity: VisualIdentity,
  port: VisualAssetPort,
  signal?: AbortSignal,
): Promise<StoredVisual | null> {
  if (identity.id.trim() === "") return null;
  if (!usableMime(identity.mime) || !identity.mime.toLowerCase().startsWith("image/") || remote(identity.mime)) {
    return null;
  }
  if (
    !Number.isInteger(identity.width) ||
    identity.width <= 0 ||
    !Number.isInteger(identity.height) ||
    identity.height <= 0
  ) {
    return null;
  }

  let rawSessionId: string | null | undefined;
  try {
    rawSessionId = typeof port.sessionId === "function" ? port.sessionId() : port.sessionId;
  } catch {
    return null;
  }
  if (typeof rawSessionId !== "string") return null;
  const sessionId = rawSessionId.trim();
  if (sessionId === "") return null;

  if (port.loadVisual !== undefined) {
    const bytes = await port.loadVisual(sessionId, identity.id);
    if (signal?.aborted === true || !isUint8ArrayLike(bytes) || bytes.byteLength === 0) return null;
    return {
      id: identity.id,
      mime: identity.mime,
      bytesBase64: bytesToBase64(bytes),
      width: identity.width,
      height: identity.height,
      resizedFrom: identity.resizedFrom,
      sourcePath: identity.sourcePath,
    };
  }

  const fetchImpl = port.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return null;
  const headers = typeof port.headers === "function" ? port.headers() : port.headers;
  const url = sessionVisualAssetUrl(sessionId, identity.id, port.baseUrl);
  const init: RequestInit = {
    method: "GET",
    ...(headers === undefined ? {} : { headers }),
    ...(signal === undefined ? {} : { signal }),
  };
  const response = await fetchImpl(url, init);
  if (!response.ok) return null;

  const rawContentType = response.headers.get("content-type");
  const responseMime = rawContentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    responseMime !== "" &&
    (!responseMime.startsWith("image/") || !usableMime(responseMime) || remote(responseMime))
  ) {
    return null;
  }
  const mime = responseMime !== "" ? responseMime : identity.mime;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (signal?.aborted === true || bytes.byteLength === 0) return null;

  return {
    id: identity.id,
    mime,
    bytesBase64: bytesToBase64(bytes),
    width: identity.width,
    height: identity.height,
    resizedFrom: identity.resizedFrom,
    sourcePath: identity.sourcePath,
  };
}

export interface PictureChipsBlockProps {
  readonly pictures: readonly DraftPicture[];
  readonly onRemove: (key: string) => void;
  readonly onPick: (files: readonly File[]) => void;
  readonly disabled?: boolean;
  readonly inputRef?: RefObject<HTMLInputElement | null>;
}

/** The file input and the attachment chips that sit inside the composer pill. */
export function PictureChipsBlock({ pictures, onRemove, onPick, disabled = false, inputRef }: PictureChipsBlockProps) {
  const voice = useVoice();
  const [openKey, setOpenKey] = useState<string | null>(null);
  const open = pictures.find((picture) => picture.key === openKey) ?? null;
  const openPreview = open == null ? null : picturePreviewUrl(open);

  return (
    <>
      <input
        ref={inputRef}
        className="composer-file visually-hidden"
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        aria-hidden="true"
        tabIndex={-1}
        multiple
        disabled={disabled}
        onChange={(event) => {
          const chosen = event.currentTarget.files;
          const files = chosen == null ? [] : [...chosen];
          event.currentTarget.value = "";
          if (files.length > 0) onPick(files);
        }}
      />
      {pictures.length === 0 ? null : (
        <ul className="composer-chips" aria-label={voice.composer.attachmentsLabel}>
          {pictures.map((picture) => {
            const preview = picturePreviewUrl(picture);
            const label = chipLabel(picture);
            return (
              <li key={picture.key} className="composer-chip" title={label}>
                <Button
                  variant="ghost"
                  className="composer-chip-open"
                  aria-label={label}
                  disabled={disabled || preview == null}
                  onClick={() => setOpenKey(picture.key)}
                >
                  {preview == null ? null : <img className="composer-chip-preview" src={preview} alt="" />}
                </Button>
                <Button
                  variant="ghost"
                  className="composer-chip-remove"
                  aria-label={`${voice.common.remove} ${label}`}
                  disabled={disabled}
                  onClick={() => onRemove(picture.key)}
                >
                  <IconX {...glyph} aria-hidden />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {open == null || openPreview == null ? null : (
        <PicturePreviewModal url={openPreview} label={chipLabel(open)} onClose={() => setOpenKey(null)} />
      )}
    </>
  );
}

export interface PicturePreviewModalProps {
  readonly url: string;
  readonly label: string;
  readonly onClose: () => void;
}

/** Modal lightbox dialog displaying a full-size picture preview. */
export function PicturePreviewModal({ url, label, onClose }: PicturePreviewModalProps) {
  return (
    <ModalDialog
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      className="picture-preview"
      overlayClassName="picture-preview-overlay"
      aria-label={label}
    >
      <img src={url} alt={label} />
    </ModalDialog>
  );
}

export interface PictureDropSurfaceProps {
  readonly fieldRef: RefObject<HTMLDivElement | null>;
  readonly enabled: boolean;
  readonly onDrop: (files: readonly File[]) => void;
  readonly children: ReactNode;
}

/** Drop zone container wrapping the composer input pill for window-wide file drops. */
export function PictureDropSurface({ fieldRef, enabled, onDrop, children }: PictureDropSurfaceProps) {
  const voice = useVoice();
  const [phase, setPhase] = useState<WindowDropPhase>("idle");

  useEffect(() => {
    if (!enabled) return;
    return bindWindowFileDrop({
      hot: () => fieldRef.current,
      onPhase: setPhase,
      onDrop,
    });
  }, [enabled, fieldRef, onDrop]);

  useEffect(() => {
    if (enabled) return;
    setPhase("idle");
  }, [enabled]);

  return (
    <div ref={fieldRef} className="composer-pill" data-drop={phase === "idle" ? undefined : phase}>
      {children}
      {phase === "idle" ? null : (
        <div className="composer-drop label" aria-hidden="true">
          {voice.composer.dropHint}
        </div>
      )}
    </div>
  );
}

async function readOne(file: File, named: boolean): Promise<DraftPicture | null> {
  const mime = file.type;
  if (named) {
    if (!PICKED_MIMES.has(mime)) return null;
  } else if (!mime.startsWith("image/")) return null;
  try {
    const bytesBase64 = await blobBase64(file);
    if (bytesBase64.trim() === "") return null;
    const name = named ? fileName(file.name) : "";
    return {
      key: crypto.randomUUID(),
      mime,
      bytesBase64,
      width: null,
      height: null,
      sourcePath: name === "" ? null : name,
    };
  } catch {
    return null;
  }
}

function fileName(name: string): string {
  const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  const base = slash === -1 ? name : name.slice(slash + 1);
  return base.trim();
}

/** Encodes raw image bytes into standard base64 without a `data:` prefix. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const size = 0x8000;
  for (let index = 0; index < bytes.length; index += size) {
    const chunk = bytes.subarray(index, index + size);
    let piece = "";
    for (const byte of chunk) piece += String.fromCodePoint(byte);
    binary += piece;
  }
  return btoa(binary);
}

async function blobBase64(blob: Blob): Promise<string> {
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

async function measurePictures(
  state: PictureDraftState,
  added: readonly DraftPicture[],
  refresh: () => void,
): Promise<void> {
  for (const picture of added) {
    const size = await pictureSize(picture.mime, picture.bytesBase64);
    if (size == null) continue;
    if (!state.pictures.some((item) => item.key === picture.key)) continue;
    state.pictures = state.pictures.map((item) =>
      item.key === picture.key ? { ...item, width: size.width, height: size.height } : item,
    );
    refresh();
  }
}

async function pictureSize(mime: string, bytesBase64: string): Promise<{ width: number; height: number } | null> {
  if (remote(bytesBase64) || remote(mime)) return null;
  const image = new Image();
  image.src = `data:${mime};base64,${bytesBase64}`;
  try {
    await image.decode();
  } catch {
    return null;
  }
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  return width > 0 && height > 0 ? { width, height } : null;
}

function isUint8ArrayLike(value: unknown): value is Uint8Array {
  return value !== null && typeof value === "object" && Object.prototype.toString.call(value) === "[object Uint8Array]";
}

function usableMime(mime: string): boolean {
  if (mime.trim() === "" || mime !== mime.trim()) return false;
  return !mime.includes(" ") && !mime.includes(";");
}

function remote(value: string): boolean {
  const head = value.trim().toLowerCase();
  return head.startsWith("http://") || head.startsWith("https://");
}
