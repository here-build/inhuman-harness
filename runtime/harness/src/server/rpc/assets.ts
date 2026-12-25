import { SHA256_HEX } from "@inhuman.tools/harness-model";

import { blobKeyOf } from "../blobs/bucket.js";
import type { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { formatAttachmentContentDisposition } from "../daemon/session/attachment-host.js";
import { ACTIVE_CONTENT_TYPE, SAFE_FILE_CSP } from "../web-app-routes.js";

const ASSET_PATH_RE = /^\/assets\/sessions\/([^/]+)\/(blobs|visuals|attachments)\/([^/]+)$/;

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function etagMatches(headerValue: string | null, expectedEtag: string): boolean {
  if (headerValue === null || headerValue.trim() === "") return false;
  if (headerValue.trim() === "*") return true;
  return headerValue
    .split(",")
    .map((part) => part.trim().replace(/^W\//, ""))
    .includes(expectedEtag);
}

function assetResponse(
  method: "GET" | "HEAD",
  request: Request,
  bytes: Uint8Array,
  mime: string,
  etag: string,
  options?: { readonly forceAttachmentName?: string },
): Response {
  const active = ACTIVE_CONTENT_TYPE.test(mime.trim());
  const disposition =
    options?.forceAttachmentName !== undefined
      ? formatAttachmentContentDisposition(options.forceAttachmentName)
      : active
        ? "attachment"
        : undefined;
  const headers: Record<string, string> = {
    "content-type": active ? "text/plain; charset=utf-8" : mime,
    "content-length": String(bytes.byteLength),
    etag,
    "cache-control": "private, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "content-security-policy": SAFE_FILE_CSP,
    ...(disposition === undefined ? {} : { "content-disposition": disposition }),
  };
  if (etagMatches(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(method === "HEAD" ? null : Uint8Array.from(bytes), {
    status: 200,
    headers,
  });
}

/**
 * Serve immutable session binary assets (`blobs`, `visuals`, & `attachments`) over HTTP `GET`/`HEAD`
 * with kernel/session membership verification and immutable ETag caching.
 */
export async function handleAssetRequest(kernel: KernelDaemon, request: Request): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return jsonError(405, "method not allowed");
  }
  const pathname = new URL(request.url, "http://harness.local").pathname;
  const match = ASSET_PATH_RE.exec(pathname);
  if (match === null) {
    return jsonError(404, "not found");
  }

  let sessionId: string;
  let assetId: string;
  const kind = match[2] as "blobs" | "visuals" | "attachments";
  try {
    sessionId = decodeURIComponent(match[1]!);
    assetId = decodeURIComponent(match[3]!);
  } catch {
    return jsonError(400, "invalid asset path encoding");
  }
  if (sessionId === "" || assetId === "") {
    return jsonError(404, "not found");
  }

  if (kind === "blobs") {
    if (!SHA256_HEX.test(assetId)) {
      return jsonError(404, "unknown blob");
    }
    if (!(await kernel.hasSessionBlob(sessionId, assetId))) {
      return jsonError(404, "unknown blob");
    }
    let blob = kernel.blobs.readSync(assetId);
    if (blob === null) {
      await kernel.blobs.warm([blobKeyOf(assetId)]);
      blob = kernel.blobs.readSync(assetId);
    }
    if (blob === null) {
      return jsonError(404, "unknown blob");
    }
    return assetResponse(method, request, blob.bytes, blob.mime, `"sha256-${assetId}"`);
  }

  if (kind === "attachments") {
    const attachment = await kernel.readSessionAttachmentAsset(sessionId, assetId);
    if (attachment === null) {
      return jsonError(404, "unknown attachment");
    }
    return assetResponse(
      method,
      request,
      attachment.bytes,
      attachment.mime,
      `"attachment-${encodeURIComponent(assetId)}"`,
      { forceAttachmentName: attachment.name },
    );
  }

  const visual = await kernel.readSessionVisualAsset(sessionId, assetId);
  if (visual === null) {
    return jsonError(404, "unknown picture");
  }
  return assetResponse(method, request, visual.bytes, visual.mime, `"visual-${encodeURIComponent(assetId)}"`);
}
