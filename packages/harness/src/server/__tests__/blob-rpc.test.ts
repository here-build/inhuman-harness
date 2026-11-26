/* eslint-disable security/detect-non-literal-fs-filename -- temp dirs */
/**
 * Session blobs over HTTP `/assets/sessions/:sessionId/blobs/:sha256`: GET, HEAD,
 * ETag/If-None-Match -> 304, session membership 404/403, and tamper rejection.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseStoredBlob } from "@inhuman.tools/harness-model";
import { externalizePrior } from "@inhuman.tools/turn/tool-runtime";
import { describe, expect, it, onTestFinished } from "vitest";

import { createKernelTestClients } from "./rpc-test-helper.js";
import { AsyncCachedBlobBucket, MemoryAsyncBlobBucket } from "../blobs/async-cached-bucket.js";
import { FsBlobBucket } from "../blobs/fs-bucket.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../daemon/project/ProjectDaemon.js";
import { SAFE_FILE_CSP } from "../web-app-routes.js";

async function open() {
  const kernelRoot = await realpath(await mkdtemp(join(tmpdir(), "harness-blob-k-")));
  const projectPath = await realpath(await mkdtemp(join(tmpdir(), "harness-blob-p-")));
  const kernel = new KernelDaemon(kernelRoot);
  await kernel.ready;
  const project = new ProjectDaemon(kernel, projectPath);
  await project.ready;
  const session = await project.session("s1");
  const clients = createKernelTestClients(kernel);
  onTestFinished(() => {
    clients.dispose();
    session[Symbol.dispose]();
    project[Symbol.dispose]();
    kernel[Symbol.dispose]();
    rmSync(projectPath, { recursive: true, force: true });
    rmSync(kernelRoot, { recursive: true, force: true });
  });
  return { session, kernel, clients };
}

const PRIOR = "export const answer = 42; // a line of prior text\n".repeat(400);

/** Stamps a prior the way admit does, through the kernel's store context for `sessionId`, and returns the hash it names. */
function stamp(kernel: KernelDaemon, text: string, sessionId = "s1"): string {
  const stamped = kernel.runInStoreContext(() => externalizePrior(text), sessionId);
  const blob = parseStoredBlob("priorBlobJson" in stamped ? stamped.priorBlobJson : null);
  if (blob === null) throw new Error("the prior stayed inline");
  return blob.sha256;
}

describe("HTTP /assets/sessions/:sessionId/blobs/:sha256", () => {
  it("returns a prior stamped through the kernel's writer as text with ETag and 304/HEAD support", async () => {
    const { kernel, clients } = await open();
    const sha256 = stamp(kernel, PRIOR);
    const assetPath = `/assets/sessions/s1/blobs/${sha256}`;

    const res = await clients.fetchAsset(assetPath);
    expect({
      status: res.status,
      contentType: res.headers.get("content-type"),
      contentLength: res.headers.get("content-length"),
      etag: res.headers.get("etag"),
      cacheControl: res.headers.get("cache-control"),
      nosniff: res.headers.get("x-content-type-options"),
      csp: res.headers.get("content-security-policy"),
      disposition: res.headers.get("content-disposition"),
      text: await res.text(),
      onDisk: existsSync(join(kernel.root, "blobs", "sha256", sha256.slice(0, 2), sha256)),
    }).toEqual({
      status: 200,
      contentType: "text/plain",
      contentLength: String(Buffer.byteLength(PRIOR, "utf8")),
      etag: `"sha256-${sha256}"`,
      cacheControl: "private, max-age=31536000, immutable",
      nosniff: "nosniff",
      csp: SAFE_FILE_CSP,
      disposition: null,
      text: PRIOR,
      onDisk: true,
    });

    const headRes = await clients.fetchAsset(assetPath, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("etag")).toBe(`"sha256-${sha256}"`);
    expect(await headRes.text()).toBe("");

    const notModified = await clients.fetchAsset(assetPath, {
      headers: { "if-none-match": `"sha256-${sha256}"` },
    });
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");
  });

  it("keeps a byte-order mark and multi-byte text exactly", async () => {
    const { kernel, clients } = await open();
    const text = `\uFEFF${"héllo wörld 😀\n".repeat(700)}`;
    const sha256 = stamp(kernel, text);
    const res = await clients.fetchAsset(`/assets/sessions/s1/blobs/${sha256}`);
    expect(res.status).toBe(200);
    const decoded = Buffer.from(await res.arrayBuffer()).toString("utf8");
    expect(decoded === text).toBe(true);
  });

  it("returns binary bytes cleanly", async () => {
    const { kernel, clients } = await open();
    const body = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255, 254]);
    const { sha256 } = new FsBlobBucket(kernel.root).putSync(body, "image/png");
    kernel.recordSessionBlob("s1", sha256, body.byteLength);

    const res = await clients.fetchAsset(`/assets/sessions/s1/blobs/${sha256}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-length")).toBe("9");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(body);
  });

  it("enforces session membership (404 for other sessions), neutralizes active HTML/SVG MIME types, and rejects unknown hashes", async () => {
    const { kernel, clients } = await open();
    const sha256 = stamp(kernel, PRIOR, "s1");

    const otherSession = await clients.fetchAsset(`/assets/sessions/other-session/blobs/${sha256}`);
    const unknown = await clients.fetchAsset(`/assets/sessions/s1/blobs/${"0".repeat(64)}`);

    // Active web MIME payloads served from a remote/cached bucket must be neutralized against stored XSS.
    const kernelRoot = await realpath(await mkdtemp(join(tmpdir(), "harness-blob-xss-")));
    const remote = new MemoryAsyncBlobBucket();
    const bucket = new AsyncCachedBlobBucket({ remote, maxCacheBytes: 1024 * 1024 });
    const xssKernel = new KernelDaemon({ root: kernelRoot, blobBucket: bucket });
    await xssKernel.ready;
    const xssClients = createKernelTestClients(xssKernel);
    onTestFinished(async () => {
      xssClients.dispose();
      await xssKernel[Symbol.asyncDispose]();
      remote[Symbol.dispose]();
      rmSync(kernelRoot, { recursive: true, force: true });
    });

    const htmlBytes = Buffer.from("<script>alert(1)</script>", "utf8");
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', "utf8");
    const htmlRef = xssKernel.blobs.write(htmlBytes, "text/html");
    const svgRef = xssKernel.blobs.write(svgBytes, "image/svg+xml");
    xssKernel.recordSessionBlob("s-xss", htmlRef.sha256, htmlBytes.byteLength);
    xssKernel.recordSessionBlob("s-xss", svgRef.sha256, svgBytes.byteLength);

    const htmlRes = await xssClients.fetchAsset(`/assets/sessions/s-xss/blobs/${htmlRef.sha256}`);
    const svgRes = await xssClients.fetchAsset(`/assets/sessions/s-xss/blobs/${svgRef.sha256}`);

    expect({
      otherSession: { status: otherSession.status, body: await otherSession.json() },
      unknown: { status: unknown.status, body: await unknown.json() },
      html: {
        status: htmlRes.status,
        contentType: htmlRes.headers.get("content-type"),
        nosniff: htmlRes.headers.get("x-content-type-options"),
        csp: htmlRes.headers.get("content-security-policy"),
        disposition: htmlRes.headers.get("content-disposition"),
        body: await htmlRes.text(),
      },
      svg: {
        status: svgRes.status,
        contentType: svgRes.headers.get("content-type"),
        nosniff: svgRes.headers.get("x-content-type-options"),
        csp: svgRes.headers.get("content-security-policy"),
        disposition: svgRes.headers.get("content-disposition"),
        body: await svgRes.text(),
      },
    }).toEqual({
      otherSession: { status: 404, body: { error: "unknown blob" } },
      unknown: { status: 404, body: { error: "unknown blob" } },
      html: {
        status: 200,
        contentType: "text/plain; charset=utf-8",
        nosniff: "nosniff",
        csp: SAFE_FILE_CSP,
        disposition: "attachment",
        body: "<script>alert(1)</script>",
      },
      svg: {
        status: 200,
        contentType: "text/plain; charset=utf-8",
        nosniff: "nosniff",
        csp: SAFE_FILE_CSP,
        disposition: "attachment",
        body: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
      },
    });
  });

  it("a blob whose file was edited on disk is unknown, not another fact", async () => {
    const { kernel, clients } = await open();
    const sha256 = stamp(kernel, PRIOR);
    writeFileSync(join(kernel.root, "blobs", "sha256", sha256.slice(0, 2), sha256), "tampered");
    const res = await clients.fetchAsset(`/assets/sessions/s1/blobs/${sha256}`);
    expect(res.status).toBe(404);
  });

  it("a malformed hash or unsupported method is refused", async () => {
    const { clients } = await open();
    for (const sha256 of ["nope", "../../etc/passwd", "A".repeat(64), "a".repeat(63)]) {
      const res = await clients.fetchAsset(`/assets/sessions/s1/blobs/${sha256}`);
      expect(res.status).toBe(404);
    }
    const postRes = await clients.fetchAsset(`/assets/sessions/s1/blobs/${"a".repeat(64)}`, { method: "POST" });
    expect(postRes.status).toBe(405);
  });
});
