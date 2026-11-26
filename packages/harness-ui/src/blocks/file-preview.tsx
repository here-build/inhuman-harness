import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { CodeBlock } from "./code-block.js";
import { langFromPath } from "./lang.js";
import { MarkdownBlock } from "./markdown-block.js";
import { fileFace, looksBinary, type FileFace } from "./read-line.js";
import { InspectorDrawer } from "../compositions/inspector-drawer.js";
import { Button } from "../primitives/button.js";
import { useVoice } from "../voice/index.js";

/** File descriptor opened in the workspace preview sidebar. */
export interface OpenFile {
  readonly path: string;
  readonly label: string;
  /** Preloaded UTF-8 text supplied when available without a separate fetch. */
  readonly text?: string;
}

export type LoadedFileContent = { readonly kind: "text"; readonly text: string } | { readonly kind: "binary" };

export type FileContentLoader = (absolutePath: string, signal: AbortSignal) => Promise<LoadedFileContent>;

/** Active file preview selection and resolver configuration. */
export interface FilePreviewContextValue {
  readonly file: OpenFile | null;
  readonly resolveFileUrl: (absolutePath: string) => string;
  readonly loadFile?: FileContentLoader;
  open(file: OpenFile): void;
  close(): void;
}

const defaultResolveUrl = (absolutePath: string): string => absolutePath;

const FilePreviewContext = createContext<FilePreviewContextValue | null>(null);

export interface FilePreviewProviderProps {
  readonly children?: ReactNode;
  readonly resetKey: string | null;
  /** Maps an absolute workspace file path to an HTTP endpoint for fetching or media display. */
  readonly resolveFileUrl?: (absolutePath: string) => string;
  /** Optional custom loader decoupling preview fetches from HTTP response header conventions. */
  readonly loadFile?: FileContentLoader;
  /** Optional host handler taking over file opening instead of mounting the built-in preview drawer. */
  readonly onOpen?: (file: OpenFile) => void;
}

/** Manages the open file preview drawer state across session/workspace switches. */
export function FilePreviewProvider({
  children,
  resetKey,
  resolveFileUrl = defaultResolveUrl,
  loadFile,
  onOpen,
}: FilePreviewProviderProps) {
  const [file, setFile] = useState<OpenFile | null>(null);
  useEffect(() => {
    setFile(null);
  }, [resetKey]);
  return (
    <FilePreviewContext.Provider
      value={{
        file,
        resolveFileUrl,
        ...(loadFile === undefined ? {} : { loadFile }),
        open: (next) => {
          if (onOpen !== undefined) {
            onOpen(next);
            return;
          }
          if (fileFace(next.path) === "binary") return;
          setFile(next);
        },
        close: () => setFile(null),
      }}
    >
      {children}
    </FilePreviewContext.Provider>
  );
}

/** Reads the nearest {@link FilePreviewProvider} state. */
export function useFilePreview(): FilePreviewContextValue {
  const value = useContext(FilePreviewContext);
  if (value == null) throw new Error("FilePreviewProvider missing");
  return value;
}

export interface FilePreviewPaneProps {
  readonly projectPath: string;
  readonly resolveFileUrl?: (absolutePath: string) => string;
  readonly loadFile?: FileContentLoader;
}

/** Renders the active file sidebar whenever a preview file is selected inside a workspace. */
export function FilePreviewPane({ projectPath, resolveFileUrl, loadFile }: FilePreviewPaneProps) {
  const { file, close, resolveFileUrl: contextResolver, loadFile: contextLoader } = useFilePreview();
  if (file == null || projectPath === "") return null;
  const loader = loadFile ?? contextLoader;
  return (
    <FilePreviewPanel
      file={file}
      onClose={close}
      projectPath={projectPath}
      resolveFileUrl={resolveFileUrl ?? contextResolver}
      {...(loader === undefined ? {} : { loadFile: loader })}
    />
  );
}

type Load =
  | { readonly path: string; readonly kind: "pending" }
  | { readonly path: string; readonly kind: "error"; readonly message: string }
  | { readonly path: string; readonly kind: "binary" }
  | { readonly path: string; readonly kind: "text"; readonly text: string };

export interface FilePreviewPanelProps {
  readonly file: OpenFile;
  readonly projectPath: string;
  readonly resolveFileUrl?: (absolutePath: string) => string;
  readonly loadFile?: FileContentLoader;
  readonly onClose: () => void;
  readonly className?: string;
}

/** Pure white-label file inspector sidebar for source code, Markdown, images, and PDFs. */
export function FilePreviewPanel({
  file,
  projectPath,
  resolveFileUrl = defaultResolveUrl,
  loadFile,
  onClose,
  className,
}: FilePreviewPanelProps) {
  const voice = useVoice();
  const face = fileFace(file.path);
  const [retry, setRetry] = useState(0);
  const absolute = file.path.startsWith("/") ? file.path : `${projectPath.replace(/\/$/, "")}/${file.path}`;
  const [load, setLoad] = useState<Load>(
    file.text != null ? { path: file.path, kind: "text", text: file.text } : { path: file.path, kind: "pending" },
  );

  useEffect(() => {
    if (face !== "text") return;
    if (file.text != null) {
      setLoad({ path: file.path, kind: "text", text: file.text });
      return;
    }
    const controller = new AbortController();
    let live = true;
    setLoad({ path: file.path, kind: "pending" });
    const pendingLoad: Promise<Load> =
      loadFile !== undefined
        ? loadFile(absolute, controller.signal).then((result) => ({ path: file.path, ...result }))
        : fetch(resolveFileUrl(absolute), { signal: controller.signal }).then(async (response) => {
            if (!response.ok) {
              throw new Error(response.status === 404 ? voice.workspace.fileNotFound : voice.workspace.fileOpenError);
            }
            const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
            if (contentType.includes("text/html") && response.headers.get("x-harness-file") !== "1") {
              throw new Error(voice.workspace.fileOpenError);
            }
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (looksBinary(bytes)) return { path: file.path, kind: "binary" as const };
            return { path: file.path, kind: "text" as const, text: new TextDecoder().decode(bytes) };
          });
    void pendingLoad
      .then((next) => {
        if (live) setLoad(next);
        return undefined;
      })
      .catch((error: unknown) => {
        if (!live || (error instanceof DOMException && error.name === "AbortError")) return;
        const message = error instanceof Error ? error.message : voice.workspace.fileOpenError;
        setLoad({ path: file.path, kind: "error", message });
      });
    return () => {
      live = false;
      controller.abort();
    };
  }, [
    absolute,
    face,
    file.path,
    file.text,
    loadFile,
    resolveFileUrl,
    retry,
    voice.workspace.fileNotFound,
    voice.workspace.fileOpenError,
  ]);

  const current = load.path === file.path ? load : { path: file.path, kind: "pending" as const };
  const src = resolveFileUrl(absolute);

  return (
    <InspectorDrawer
      title={file.label}
      titleTooltip={file.path}
      ariaLabel={voice.workspace.fileLabel}
      closeAriaLabel={voice.workspace.closeFileLabel}
      closeLabel={voice.common.close}
      busy={face === "text" && current.kind === "pending"}
      className={className}
      onClose={onClose}
    >
      <FileBody
        face={face}
        src={src}
        load={current}
        path={file.path}
        loadingLabel={voice.transcript.openingLabel}
        retryLabel={voice.common.tryAgain}
        onRetry={() => setRetry((count) => count + 1)}
      />
    </InspectorDrawer>
  );
}

/** Alias kept for reference shell compatibility. */
export const FileSidebar = FilePreviewPanel;

function FileBody({
  face,
  src,
  load,
  path,
  loadingLabel,
  retryLabel,
  onRetry,
}: {
  readonly face: FileFace;
  readonly src: string;
  readonly load: Load;
  readonly path: string;
  readonly loadingLabel: string;
  readonly retryLabel: string;
  readonly onRetry: () => void;
}) {
  if (face === "image") return <img className="file-image" alt={path} src={src} />;
  if (face === "pdf") return <iframe className="file-pdf" title={path} src={src} />;
  if (face === "binary" || load.kind === "binary") return null;
  if (load.kind === "pending") {
    return (
      <p className="tool-empty" role="status">
        {loadingLabel}
      </p>
    );
  }
  if (load.kind === "error") {
    return (
      <div className="tool-empty file-preview-error">
        <p role="alert">{load.message}</p>
        <Button variant="secondary" onClick={onRetry}>
          {retryLabel}
        </Button>
      </div>
    );
  }
  const lang = langFromPath(path);
  if (lang === "markdown") return <MarkdownBlock text={load.text} />;
  if (lang === undefined || lang === "text") {
    return (
      <pre className="tool-body">
        <code>{load.text}</code>
      </pre>
    );
  }
  return <CodeBlock lang={lang} text={load.text} />;
}
