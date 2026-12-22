import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { DocumentDigest } from "../types.js";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_LINE_BYTES = 64 * 1024 * 1024;

type Refable = { ref?: () => void; unref?: () => void };

type PendingCall = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

let resolvedBinCache: string | null | undefined;

export function resolveDocEngineBinary(): string | null {
  if (resolvedBinCache !== undefined) return resolvedBinCache;

  const envOverride = process.env.INHUMAN_DOC_ENGINE_BIN;
  if (envOverride && existsSync(envOverride)) {
    resolvedBinCache = envOverride;
    return resolvedBinCache;
  }

  const platform = `${process.platform}-${process.arch}`;
  const binName = process.platform === "win32" ? "doc-engine.exe" : "doc-engine";

  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve(`@inhuman.tools/doc-engine-${platform}/package.json`);
    const candidate = path.join(path.dirname(pkgPath), binName);
    if (existsSync(candidate)) {
      resolvedBinCache = candidate;
      return resolvedBinCache;
    }
  } catch {
    // optional platform package not installed
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../bin", `${binName}-${platform}`),
    path.resolve(here, "../../rust/doc-engine/target/release", binName),
    path.resolve(here, "../../rust/target/release", binName),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      resolvedBinCache = candidate;
      return resolvedBinCache;
    }
  }

  resolvedBinCache = null;
  return null;
}

class DocEngineSidecar {
  readonly #child: ChildProcess;
  readonly #pending = new Map<number, PendingCall>();
  readonly #onFatal: () => void;
  #nextId = 1;
  #buffer = "";
  #closed = false;

  constructor(binaryPath: string, onFatal: () => void) {
    this.#onFatal = onFatal;
    this.#child = spawn(binaryPath, [], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });

    const stdout = this.#child.stdout;
    const stdin = this.#child.stdin;
    if (stdout == null || stdin == null) {
      this.#failAll(new Error("doc-engine stdio unavailable"));
      return;
    }

    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => this.#onData(chunk));
    this.#child.on("error", (err) => this.#failAll(err instanceof Error ? err : new Error(String(err))));
    this.#child.on("exit", (code, sig) => this.#failAll(new Error(`doc-engine exited (${sig ?? code ?? "unknown"})`)));
    this.#setKeepAlive(false);
  }

  get closed(): boolean {
    return this.#closed;
  }

  call(method: string, params: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("doc-engine sidecar is closed"));
    const stdin = this.#child.stdin;
    if (stdin == null || stdin.destroyed) return Promise.reject(new Error("doc-engine stdin closed"));

    const id = this.#nextId++;
    this.#setKeepAlive(true);

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.#pending.get(id);
        if (entry === undefined) return;
        this.#pending.delete(id);
        const err = new Error(`doc-engine ${method} timed out after ${timeoutMs}ms`);
        reject(err);
        this.#failAll(err);
      }, timeoutMs);
      timer.unref();

      this.#pending.set(id, { resolve, reject, timer });

      try {
        stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        const err = error instanceof Error ? error : new Error(String(error));
        reject(err);
        this.#failAll(err);
      }
    });
  }

  dispose(): void {
    if (this.#closed) return;
    this.#failAll(new Error("doc-engine disposed"));
  }

  #setKeepAlive(active: boolean): void {
    const method = active ? "ref" : "unref";
    this.#child[method]();
    (this.#child.stdin as unknown as Refable | null)?.[method]?.();
    (this.#child.stdout as unknown as Refable | null)?.[method]?.();
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    if (Buffer.byteLength(this.#buffer, "utf8") > MAX_LINE_BYTES) {
      this.#failAll(new Error("doc-engine output exceeded max line bytes"));
      return;
    }
    let nl = this.#buffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.#buffer.slice(0, nl).trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      if (line.length > 0) this.#handleLine(line);
      if (this.#closed) return;
      nl = this.#buffer.indexOf("\n");
    }
  }

  #handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.#failAll(new Error("doc-engine emitted invalid JSON"));
      return;
    }
    if (typeof parsed !== "object" || parsed === null || !("id" in parsed)) return;
    const msg = parsed as { id?: unknown; result?: unknown; error?: string };
    if (typeof msg.id !== "number") return;
    const entry = this.#pending.get(msg.id);
    if (entry === undefined) return;
    this.#pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (this.#pending.size === 0 && !this.#closed) {
      this.#setKeepAlive(false);
    }
    if (msg.error !== undefined) {
      entry.reject(new Error(msg.error));
      return;
    }
    entry.resolve(msg.result);
  }

  #failAll(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#onFatal();
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.#pending.clear();
    try {
      this.#child.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
}

let activeSidecar: DocEngineSidecar | undefined;
let exitHookRegistered = false;

function getSidecar(): DocEngineSidecar | null {
  if (activeSidecar !== undefined && !activeSidecar.closed) return activeSidecar;
  const binary = resolveDocEngineBinary();
  if (binary === null) return null;
  const sidecar = new DocEngineSidecar(binary, () => {
    if (activeSidecar === sidecar) activeSidecar = undefined;
  });
  activeSidecar = sidecar;
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", () => {
      activeSidecar?.dispose();
      activeSidecar = undefined;
    });
  }
  return sidecar;
}

export function disposeDocEngineSidecar(): void {
  activeSidecar?.dispose();
  activeSidecar = undefined;
}

export type NativeSpreadsheetOutcome =
  | { readonly status: "ok"; readonly digest: DocumentDigest }
  | { readonly status: "error"; readonly code: string; readonly error: string }
  | { readonly status: "fallback" };

export async function tryParseSpreadsheetNative(params: {
  readonly kind: "xlsx" | "xls" | "xlsb" | "ods";
  readonly bytes: Uint8Array;
  readonly fileId?: string;
  readonly maxUnpackedBytes: number;
  readonly includeHidden: boolean;
  readonly timeoutMs?: number;
}): Promise<NativeSpreadsheetOutcome> {
  const sidecar = getSidecar();
  if (sidecar === null) return { status: "fallback" };

  try {
    const raw = await sidecar.call(
      "parse_spreadsheet",
      {
        kind: params.kind,
        bytesBase64: Buffer.from(params.bytes.buffer, params.bytes.byteOffset, params.bytes.byteLength).toString(
          "base64",
        ),
        ...(params.fileId ? { fileId: params.fileId } : {}),
        maxUnpackedBytes: params.maxUnpackedBytes,
        includeHidden: params.includeHidden,
      },
      params.timeoutMs ?? REQUEST_TIMEOUT_MS,
    );
    if (typeof raw !== "object" || raw === null) return { status: "fallback" };
    const obj = raw as Record<string, unknown>;
    if (obj.ok === true && typeof obj.digest === "object" && obj.digest !== null) {
      return { status: "ok", digest: obj.digest as DocumentDigest };
    }
    if (typeof obj.errorCode === "string" && typeof obj.error === "string") {
      return { status: "error", code: obj.errorCode, error: obj.error };
    }
    return { status: "fallback" };
  } catch {
    return { status: "fallback" };
  }
}

export type NativePdfPageRenderOutcome =
  | {
      readonly status: "ok";
      readonly pageCount: number;
      readonly format: "rgba";
      readonly width: number;
      readonly height: number;
      readonly channels: 4;
      readonly rgba: Buffer;
    }
  | {
      readonly status: "ok";
      readonly pageCount: number;
      readonly format: "png";
      readonly png: Buffer;
    }
  | { readonly status: "error"; readonly code: string; readonly error: string }
  | { readonly status: "fallback" };

export async function tryRenderPdfPageNative(params: {
  readonly bytes: Uint8Array;
  readonly page: number;
  readonly dpi: number;
  readonly maxWidth: number;
  readonly timeoutMs?: number;
}): Promise<NativePdfPageRenderOutcome> {
  const sidecar = getSidecar();
  if (sidecar === null) return { status: "fallback" };

  try {
    const raw = await sidecar.call(
      "render_pdf_page",
      {
        bytesBase64: Buffer.from(params.bytes.buffer, params.bytes.byteOffset, params.bytes.byteLength).toString(
          "base64",
        ),
        page: params.page,
        dpi: params.dpi,
        maxWidth: params.maxWidth,
      },
      params.timeoutMs ?? REQUEST_TIMEOUT_MS,
    );
    if (typeof raw !== "object" || raw === null) return { status: "fallback" };
    const obj = raw as Record<string, unknown>;
    if (obj.ok === true && typeof obj.pageCount === "number") {
      if (typeof obj.pngBase64 === "string") {
        return {
          status: "ok",
          pageCount: obj.pageCount,
          format: "png",
          png: Buffer.from(obj.pngBase64, "base64"),
        };
      }
      if (typeof obj.width === "number" && typeof obj.height === "number" && typeof obj.rgbaBase64 === "string") {
        return {
          status: "ok",
          pageCount: obj.pageCount,
          format: "rgba",
          width: obj.width,
          height: obj.height,
          channels: 4,
          rgba: Buffer.from(obj.rgbaBase64, "base64"),
        };
      }
    }
    if (typeof obj.errorCode === "string" && typeof obj.error === "string") {
      return { status: "error", code: obj.errorCode, error: obj.error };
    }
    return { status: "fallback" };
  } catch {
    return { status: "fallback" };
  }
}

export type NativePdfCropRegionsOutcome =
  | {
      readonly status: "ok";
      readonly pageCount: number;
      readonly items: ReadonlyArray<{ readonly page: number; readonly png: Buffer }>;
    }
  | { readonly status: "error"; readonly code: string; readonly error: string }
  | { readonly status: "fallback" };

export async function tryCropPdfRegionsNative(params: {
  readonly bytes: Uint8Array;
  readonly dpi: number;
  readonly paddingRatio: number;
  readonly regions: ReadonlyArray<{ readonly page: number; readonly bbox: readonly [number, number, number, number] }>;
  readonly timeoutMs?: number;
}): Promise<NativePdfCropRegionsOutcome> {
  const sidecar = getSidecar();
  if (sidecar === null) return { status: "fallback" };

  try {
    const raw = await sidecar.call(
      "crop_pdf_regions",
      {
        bytesBase64: Buffer.from(params.bytes.buffer, params.bytes.byteOffset, params.bytes.byteLength).toString(
          "base64",
        ),
        dpi: params.dpi,
        paddingRatio: params.paddingRatio,
        regions: params.regions,
      },
      params.timeoutMs ?? REQUEST_TIMEOUT_MS,
    );
    if (typeof raw !== "object" || raw === null) return { status: "fallback" };
    const obj = raw as Record<string, unknown>;
    if (obj.ok === true && typeof obj.pageCount === "number" && Array.isArray(obj.items)) {
      const items: Array<{ readonly page: number; readonly png: Buffer }> = [];
      for (const item of obj.items) {
        if (
          typeof item !== "object" ||
          item === null ||
          typeof (item as { page?: unknown }).page !== "number" ||
          typeof (item as { pngBase64?: unknown }).pngBase64 !== "string"
        ) {
          return { status: "fallback" };
        }
        items.push({
          page: (item as { page: number }).page,
          png: Buffer.from((item as { pngBase64: string }).pngBase64, "base64"),
        });
      }
      return { status: "ok", pageCount: obj.pageCount, items };
    }
    if (typeof obj.errorCode === "string" && typeof obj.error === "string") {
      return { status: "error", code: obj.errorCode, error: obj.error };
    }
    return { status: "fallback" };
  } catch {
    return { status: "fallback" };
  }
}
