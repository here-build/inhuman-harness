/* eslint-disable security/detect-non-literal-fs-filename -- paths are request input, confined to staticDir / fileRoots */
import { createReadStream, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

import { createStreamBody } from "@hono/node-server/utils/stream";
import { type Context, type Env, type Handler, Hono } from "hono";

const CHUNK_BYTES = 256 * 1024;
export const SAFE_FILE_CSP = "default-src 'none'; sandbox";

const ACTIVE_FILE_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".xhtml",
  ".svg",
  ".svgz",
  ".xml",
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".swf",
]);

export const ACTIVE_CONTENT_TYPE =
  /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/css|application\/x-shockwave-flash)(?:;|$)/i;

function safeAttachmentName(filePath: string): string {
  const clean = basename(filePath).replaceAll(/[^\w.-]/g, "_");
  return clean === "" ? "download" : clean;
}

/** Force active web payloads (HTML/SVG/XML/JS/CSS) onto inert `text/plain` + attachment + sandbox CSP (#04). */
export function safeFileResponseSpec(
  filePath: string,
  detectedContentType: string,
): { readonly contentType: string; readonly headers: ReadonlyArray<readonly [string, string]> } {
  const active =
    ACTIVE_FILE_EXTENSIONS.has(extname(filePath).toLowerCase()) || ACTIVE_CONTENT_TYPE.test(detectedContentType.trim());
  return {
    contentType: active ? "text/plain; charset=utf-8" : detectedContentType,
    headers: [
      ["x-content-type-options", "nosniff"],
      ["content-security-policy", SAFE_FILE_CSP],
      ...(active ? ([["content-disposition", `attachment; filename="${safeAttachmentName(filePath)}"`]] as const) : []),
    ],
  };
}

export const STATIC_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export const FILE_MIME_TYPES: Record<string, string> = {
  ...STATIC_MIME_TYPES,
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
};

/** Lexical containment, then realpath. A symlink that leaves the root is refused. */
export function fileInsideRoots(roots: readonly string[], asked: string): string | null {
  if (asked.trim() === "" || !isAbsolute(asked)) return null;
  const candidate = normalize(asked);
  for (const root of roots) {
    if (!contained(root, candidate)) continue;
    try {
      const realRoot = realpathSync(root);
      const realFile = realpathSync(candidate);
      if (!contained(realRoot, realFile) || !statSync(realFile).isFile()) return null;
      return realFile;
    } catch {
      return null;
    }
  }
  return null;
}

function contained(root: string, file: string): boolean {
  const from = relative(resolve(root), resolve(file));
  return from !== "" && from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function sendFileResponse(
  c: Context,
  file: string,
  contentType: string,
  extraHeaders: ReadonlyArray<readonly [string, string]> = [],
): Response {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return c.text("not found", 404);
  }
  c.header("content-type", contentType);
  c.header("content-length", String(size));
  for (const [name, value] of extraHeaders) {
    c.header(name, value);
  }
  if (c.req.method === "HEAD") {
    return c.body(null, 200);
  }
  const stream = createStreamBody(createReadStream(file, { highWaterMark: CHUNK_BYTES, signal: c.req.raw.signal }));
  return c.body(stream, 200);
}

export function registerFileRoute<E extends Env>(app: Hono<E>, getRoots: () => readonly string[]): void {
  app.get("/file", (c) => {
    const file = fileInsideRoots(getRoots(), c.req.query("path") ?? "");
    if (file === null) {
      return c.text("not found", 404);
    }
    const detected = FILE_MIME_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    const safe = safeFileResponseSpec(file, detected);
    return sendFileResponse(c, file, safe.contentType, [["x-harness-file", "1"], ...safe.headers]);
  });
}

export type StaticSpaOptions = {
  readonly staticDir?: string | (() => string | undefined);
  readonly basePath?: string;
  readonly setCacheControl?: boolean;
};

export function createStaticSpaHandler<E extends Env = Env>(options: StaticSpaOptions): Handler<E> {
  const { staticDir, basePath = "", setCacheControl = true } = options;
  return (c) => {
    const resolvedStaticDir = typeof staticDir === "function" ? staticDir() : staticDir;
    if (resolvedStaticDir === undefined || resolvedStaticDir === "") {
      return c.text("the web app is not available: the daemon was started without a static directory", 404);
    }
    const rawPathname = new URL(c.req.url).pathname;
    const rest = basePath !== "" && rawPathname.startsWith(basePath) ? rawPathname.slice(basePath.length) : rawPathname;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      return c.text("bad path", 400);
    }
    const root = resolve(resolvedStaticDir);
    const wanted = decoded === "" || decoded === "/" ? "index.html" : normalize(decoded).replace(/^[/\\]+/, "");
    let file = resolve(root, wanted);
    if (!contained(root, file)) {
      return c.text("not found", 404);
    }
    if (!isFile(file)) {
      // SPA fallback for client routes; a missing asset (has an extension) stays 404.
      if (extname(wanted) !== "") {
        return c.text("not found", 404);
      }
      file = join(root, "index.html");
      if (!isFile(file)) {
        return c.text("the web app is not built: index.html is missing", 404);
      }
    }
    let realRoot: string;
    let realFile: string;
    try {
      realRoot = realpathSync(root);
      realFile = realpathSync(file);
    } catch {
      return c.text("not found", 404);
    }
    if (!contained(realRoot, realFile) || !isFile(realFile)) {
      return c.text("not found", 404);
    }
    const hashed = /(?:^|[/\\])assets[/\\]/.test(relative(realRoot, realFile));
    const extraHeaders: Array<readonly [string, string]> = [
      ...(setCacheControl
        ? ([["cache-control", hashed ? "public, max-age=31536000, immutable" : "no-cache"]] as const)
        : []),
      ...(hashed ? ([["access-control-allow-origin", "*"]] as const) : []),
    ];
    const contentType = STATIC_MIME_TYPES[extname(realFile).toLowerCase()] ?? "application/octet-stream";
    return sendFileResponse(c, realFile, contentType, extraHeaders);
  };
}

/** Rejects non-loopback Host headers to prevent DNS rebinding against localhost (#03). */
export function hostAllowed(hostHeader: string | undefined, port: number): boolean {
  if (typeof hostHeader !== "string" || port <= 0) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}` || normalized === `[::1]:${port}`;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * Browsers do not apply the same-origin policy to WebSockets, so a page on any site could reach the
 * daemon through this proxy. A native client sends no Origin; a browser always does. The literal
 * `null` (sandboxed frames, file pages) is never allowed.
 */
export function originAllowed(origin: string | undefined, allowed: ReadonlySet<string>): boolean {
  if (origin === undefined) return true;
  return allowed.has(normalizeOrigin(origin));
}
