import {
  SHA256_HEX,
  type UserAttachmentIdentity,
  type UserAttachmentKind,
  type UserAttachmentMeta,
} from "@inhuman.tools/harness-model";

export const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const DEFAULT_INLINE_TEXT_MAX_BYTES = 16 * 1024;

const BLOB_ATTACHMENT_ID = /^([0-9a-f]{64})-[\w-]+$/;

export type AttachmentPreviewBinary = {
  readonly bytes: Uint8Array;
  readonly mime: "image/webp" | "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
};

export type AttachmentEnrichResult = {
  readonly kind?: UserAttachmentKind;
  readonly mime?: string;
  readonly summary?: string;
  readonly meta?: UserAttachmentMeta;
  readonly preview?: AttachmentPreviewBinary;
};

export type AttachmentEnricher = (input: {
  readonly sessionId: string;
  readonly name: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
}) => Promise<AttachmentEnrichResult | null> | AttachmentEnrichResult | null;

export interface SessionAttachmentHostPort {
  resolveAttachment(sessionId: string, id: string): Promise<UserAttachmentIdentity | null>;
  readAttachmentBytes(
    sessionId: string,
    id: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly mime: string; readonly name?: string } | null>;
  readAttachmentBytesSync?(sessionId: string, id: string): Uint8Array | null;
  listSessionAttachments?(sessionId: string): Promise<readonly UserAttachmentIdentity[]>;
}

const DANGEROUS_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".xhtml",
  ".svg",
  ".svgz",
  ".exe",
  ".dll",
  ".bat",
  ".cmd",
  ".com",
  ".msi",
  ".scr",
  ".vbs",
  ".ps1",
  ".app",
]);

const TEXT_INLINE_KINDS = new Set<UserAttachmentKind>(["text", "markdown", "csv", "json", "code"]);

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rb",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".conf",
  ".scm",
  ".css",
  ".scss",
]);

const ZIP_MIME_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel.sheet.binary.macroenabled.12",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
]);

const ZIP_EXTENSIONS = new Set([".zip", ".xlsx", ".xlsb", ".docx", ".odt", ".ods"]);

const OLE_MIME_TYPES = new Set(["application/msword", "application/vnd.ms-excel"]);
const OLE_EXTENSIONS = new Set([".doc", ".xls"]);

function looksLikeLatin1Utf8Mojibake(input: string): boolean {
  let hasHighLatin1 = false;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code > 0xff) return false;
    if (code >= 0x80) hasHighLatin1 = true;
  }
  return hasHighLatin1;
}

/** Normalize an uploaded filename (repair latin1-utf8 mojibake, strip path, scrub control chars, NFC). */
export function normalizeAttachmentName(rawName: string): string {
  let decoded = rawName;
  if (looksLikeLatin1Utf8Mojibake(decoded)) {
    const candidate = Buffer.from(decoded, "latin1").toString("utf8");
    if (!candidate.includes("\ufffd")) {
      decoded = candidate;
    }
  }
  const base = decoded.replaceAll("\\", "/").split("/").pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .normalize("NFC");
  return cleaned === "" ? "attachment.bin" : cleaned;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function looksLikeHtmlPayload(bytes: Uint8Array, declaredMime: string): boolean {
  const cleanMime = declaredMime.toLowerCase().split(";")[0]?.trim() ?? "";
  if (cleanMime === "text/html" || cleanMime === "application/xhtml+xml" || cleanMime === "image/svg+xml") {
    return true;
  }
  const head = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, 1024))
    .replace(/^\ufeff/, "")
    .trimStart()
    .toLowerCase();
  return (
    head.startsWith("<!doctype html") ||
    head.startsWith("<html") ||
    head.startsWith("<head") ||
    head.startsWith("<body") ||
    head.startsWith("<svg")
  );
}

type MagicMime =
  | "application/pdf"
  | "application/zip"
  | "application/x-ole-storage"
  | "application/rtf"
  | "application/gzip"
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp"
  | null;

function sniffMagicMime(bytes: Uint8Array): MagicMime {
  if (hasPrefix(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]) || Buffer.from(bytes.subarray(0, 1024)).includes("%PDF-")) {
    return "application/pdf";
  }
  if (hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (hasPrefix(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  const headAscii = new TextDecoder("ascii").decode(bytes.subarray(0, 12));
  if (headAscii.startsWith("GIF87a") || headAscii.startsWith("GIF89a")) return "image/gif";
  if (headAscii.startsWith("RIFF") && headAscii.slice(8, 12) === "WEBP") return "image/webp";
  if (hasPrefix(bytes, [0x50, 0x4b, 0x03, 0x04]) || hasPrefix(bytes, [0x50, 0x4b, 0x05, 0x06])) return "application/zip";
  if (hasPrefix(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return "application/x-ole-storage";
  if (/^\s*\{\\rtf/.test(new TextDecoder("latin1").decode(bytes.subarray(0, 64)))) return "application/rtf";
  if (hasPrefix(bytes, [0x1f, 0x8b])) return "application/gzip";
  return null;
}

function isValidUtf8Text(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts a short multi-line plain-text snippet (up to `maxLines` non-empty lines, `maxChars` total)
 * from the head of a UTF-8 attachment for stylized chip previews.
 */
export function extractAttachmentPreviewText(
  bytes: Uint8Array,
  maxLines = 3,
  maxChars = 220,
): string | undefined {
  const head = bytes.subarray(0, Math.min(bytes.byteLength, 4096));
  if (head.byteLength === 0 || head.includes(0)) return undefined;
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(head).replace(/^\ufeff/, "");
  const lines: string[] = [];
  for (const rawLine of decoded.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;
    lines.push(trimmed);
    if (lines.length >= maxLines) break;
  }
  if (lines.length === 0) return undefined;
  const joined = lines.join("\n").slice(0, maxChars).trim();
  return joined === "" ? undefined : joined;
}

function resolveKindAndMime(
  ext: string,
  cleanDeclared: string,
  magic: MagicMime,
  bytes: Uint8Array,
): { readonly kind: UserAttachmentKind; readonly mime: string } {
  if (magic === "application/pdf" || ext === ".pdf") {
    return { kind: "pdf", mime: "application/pdf" };
  }
  if (magic === "application/rtf" || ext === ".rtf") {
    return { kind: "rtf", mime: "application/rtf" };
  }
  if (ext === ".docx") {
    return { kind: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
  }
  if (ext === ".xlsx") {
    return { kind: "xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
  }
  if (ext === ".xlsb") {
    return { kind: "xls", mime: "application/vnd.ms-excel.sheet.binary.macroenabled.12" };
  }
  if (ext === ".odt") {
    return { kind: "odt", mime: "application/vnd.oasis.opendocument.text" };
  }
  if (ext === ".ods") {
    return { kind: "ods", mime: "application/vnd.oasis.opendocument.spreadsheet" };
  }
  if (ext === ".zip" || magic === "application/zip") {
    return { kind: "zip", mime: "application/zip" };
  }
  if (ext === ".doc") {
    return { kind: "doc", mime: "application/msword" };
  }
  if (ext === ".xls" || magic === "application/x-ole-storage") {
    return {
      kind: cleanDeclared === "application/msword" ? "doc" : "xls",
      mime: cleanDeclared === "application/msword" ? "application/msword" : "application/vnd.ms-excel",
    };
  }
  if (ext === ".md" || ext === ".markdown" || cleanDeclared === "text/markdown") {
    return { kind: "markdown", mime: "text/markdown" };
  }
  if (ext === ".csv" || ext === ".tsv" || cleanDeclared === "text/csv" || cleanDeclared === "text/tab-separated-values") {
    return { kind: "csv", mime: ext === ".tsv" ? "text/tab-separated-values" : "text/csv" };
  }
  if (ext === ".json" || ext === ".jsonl" || cleanDeclared === "application/json") {
    return { kind: "json", mime: "application/json" };
  }
  if (CODE_EXTENSIONS.has(ext)) {
    return { kind: "code", mime: cleanDeclared || "text/plain" };
  }
  if (ext === ".txt" || ext === ".log" || cleanDeclared.startsWith("text/")) {
    return { kind: "text", mime: cleanDeclared || "text/plain" };
  }
  if (magic === null && isValidUtf8Text(bytes)) {
    return { kind: "text", mime: cleanDeclared || "text/plain" };
  }
  return { kind: "binary", mime: magic ?? (cleanDeclared || "application/octet-stream") };
}

export type ValidateAttachmentResult =
  | {
      readonly ok: true;
      readonly name: string;
      readonly kind: UserAttachmentKind;
      readonly mime: string;
      readonly meta?: UserAttachmentMeta;
    }
  | { readonly ok: false; readonly reason: string };

/** Validate upload bounds, reject active/executable/spoofed payloads, classify kind/mime, and tag inlineable UTF-8 text. */
export function validateAndClassifyAttachment(input: {
  readonly name: string;
  readonly declaredMime: string;
  readonly bytes: Uint8Array;
  readonly maxBytes: number;
  readonly inlineTextMaxBytes: number;
}): ValidateAttachmentResult {
  const name = normalizeAttachmentName(input.name);
  if (input.bytes.byteLength === 0) {
    return { ok: false, reason: "attachment is empty" };
  }
  if (input.bytes.byteLength > input.maxBytes) {
    return { ok: false, reason: `attachment exceeds maximum allowed size (${input.maxBytes} bytes)` };
  }
  const ext = extensionOf(name);
  if (DANGEROUS_EXTENSIONS.has(ext)) {
    return { ok: false, reason: `attachment extension ${ext} is not allowed` };
  }
  const cleanDeclared = input.declaredMime.toLowerCase().split(";")[0]?.trim() ?? "";
  if (looksLikeHtmlPayload(input.bytes, cleanDeclared)) {
    return { ok: false, reason: "HTML/SVG payloads are not allowed as attachments" };
  }

  const magic = sniffMagicMime(input.bytes);
  const claimsPdf = cleanDeclared === "application/pdf" || cleanDeclared === "application/x-pdf" || ext === ".pdf";
  if (claimsPdf && magic !== "application/pdf") {
    return { ok: false, reason: "attachment content does not match PDF (%PDF-)" };
  }
  const claimsZip = ZIP_MIME_TYPES.has(cleanDeclared) || ZIP_EXTENSIONS.has(ext);
  if (claimsZip && magic !== "application/zip") {
    return { ok: false, reason: `attachment content does not match ZIP/Office container for ${ext || cleanDeclared}` };
  }
  const claimsOle = OLE_MIME_TYPES.has(cleanDeclared) || OLE_EXTENSIONS.has(ext);
  if (claimsOle && magic !== "application/x-ole-storage") {
    return { ok: false, reason: `attachment content does not match OLE2 container for ${ext || cleanDeclared}` };
  }
  const claimsRtf = cleanDeclared === "application/rtf" || cleanDeclared === "text/rtf" || ext === ".rtf";
  if (claimsRtf && magic !== "application/rtf") {
    return { ok: false, reason: "attachment content does not match RTF header" };
  }

  const { kind, mime } = resolveKindAndMime(ext, cleanDeclared, magic, input.bytes);
  const inlineable =
    TEXT_INLINE_KINDS.has(kind) &&
    input.bytes.byteLength <= input.inlineTextMaxBytes &&
    isValidUtf8Text(input.bytes);
  const previewText = TEXT_INLINE_KINDS.has(kind) ? extractAttachmentPreviewText(input.bytes) : undefined;
  const meta: UserAttachmentMeta | undefined =
    inlineable || previewText !== undefined
      ? {
          ...(inlineable ? { encoding: "utf-8", inlined: true } : {}),
          ...(previewText !== undefined ? { previewText } : {}),
        }
      : undefined;

  return {
    ok: true,
    name,
    kind,
    mime,
    ...(meta !== undefined ? { meta } : {}),
  };
}

export function formatBlobAttachmentId(sha256: string, suffix: string): string {
  return `${sha256}-${suffix}`;
}

export function extractAttachmentSha256(id: string): string | null {
  if (SHA256_HEX.test(id)) return id;
  const matched = BLOB_ATTACHMENT_ID.exec(id);
  return matched?.[1] ?? null;
}

/** Format an RFC 5987 safe `Content-Disposition: attachment` header preserving UTF-8 names. */
export function formatAttachmentContentDisposition(filename: string): string {
  const clean = normalizeAttachmentName(filename);
  const asciiFallback = clean.replaceAll(/[^\x20-\x7e]/g, "_").replaceAll(/["\\;]/g, "_") || "attachment";
  const encoded = encodeURIComponent(clean).replaceAll(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}
