import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { daemonSocketPath, daemonTokenPath } from "@inhuman.tools/harness-sdk/paths";
import { SqliteKvStore } from "@inhuman.tools/scope-plane-sqlite";
import { describe, expect, it, onTestFinished } from "vitest";
import { WebSocket } from "ws";

import { createTestExtraRpcPlanes } from "./rpc-test-helper.js";
import { HarnessDaemon } from "../daemon/server/HarnessDaemon.js";
import { listenWebApp } from "../listen.js";
import { createPortableHarnessServer, MultiKernelRegistry } from "../portable-server.js";

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Hono HTTP server edges", () => {
  it("enforces portable server body limits, /assets/* validation, oRPC JSON/404s, and HTTP prepareRequest rewrites", async () => {
    const dir = tempDir("hono-portable-edge-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    const registry = new MultiKernelRegistry({ db, ownsDb: true });

    const lease = await registry.acquire("k1");
    const blobBytes = Buffer.from("portable-blob-content", "utf8");
    const blobRef = lease.kernel.blobs.write(blobBytes, "text/plain");
    lease.kernel.recordSessionBlob("s1", blobRef.sha256, blobBytes.byteLength);
    lease[Symbol.dispose]();

    const server = createPortableHarnessServer({
      registry,
      authenticate: (req) =>
        req.headers.authorization === "Bearer tok" ? { tenantId: "t1", kernelId: "k1", role: "operator" } : null,
      prepareRequest({ kind, req }) {
        if (kind !== "http") return;
        if (req.url === "/alias-asset") req.url = `/assets/sessions/s1/blobs/${blobRef.sha256}`;
        if (req.url === "/alias-rpc") req.url = "/rpc/control/kernel/config";
      },
    });
    onTestFinished(() => server[Symbol.asyncDispose]());

    const addr = await server.listen(0, "127.0.0.1");
    const headers = { authorization: "Bearer tok" };

    // Unknown and removed legacy routes return 404
    expect((await fetch(`${addr.url}/unknown`, { headers })).status).toBe(404);
    expect((await fetch(`${addr.url}/sessions`, { headers })).status).toBe(404);
    expect((await fetch(`${addr.url}/sessions/s1`, { headers })).status).toBe(404);
    expect(
      (
        await fetch(`${addr.url}/rpc/kernel/connect/list`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(404);

    // /assets/* path & encoding validation
    expect((await fetch(`${addr.url}/assets/sessions/%ZZ/blobs/${blobRef.sha256}`, { headers })).status).toBe(400);
    expect((await fetch(`${addr.url}/assets/sessions/a%2Fb/blobs/${blobRef.sha256}`, { headers })).status).toBe(404);
    expect((await fetch(`${addr.url}/assets/sessions/`, { headers })).status).toBe(404);
    expect(
      (await fetch(`${addr.url}/assets/sessions/s1/blobs/${blobRef.sha256}`, { method: "POST", headers })).status,
    ).toBe(404);

    // prepareRequest URL rewrite for /assets/*
    const aliasedAsset = await fetch(`${addr.url}/alias-asset`, { headers });
    expect(aliasedAsset.status).toBe(200);
    expect(aliasedAsset.headers.get("etag")).toBe(`"sha256-${blobRef.sha256}"`);
    expect(await aliasedAsset.text()).toBe("portable-blob-content");

    const notModifiedAsset = await fetch(`${addr.url}/alias-asset`, {
      headers: { ...headers, "if-none-match": `"sha256-${blobRef.sha256}"` },
    });
    expect(notModifiedAsset.status).toBe(304);

    // prepareRequest URL rewrite for v2 HTTP oRPC
    const aliasedRpc = await fetch(`${addr.url}/alias-rpc`, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ defaultPermissionMode: "auto" }),
    });
    expect(aliasedRpc.status).toBe(200);
    expect(await aliasedRpc.json()).toEqual({ ok: true });

    // Malformed JSON -> 400
    const badJson = await fetch(`${addr.url}/rpc/control/kernel/config`, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);

    // Unknown oRPC procedure -> 404
    const unknownProc = await fetch(`${addr.url}/rpc/control/unknown/method`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{}",
    });
    expect(unknownProc.status).toBe(404);

    // Body size limit -> 413
    const tooLarge = await fetch(`${addr.url}/rpc/runtime/sessions`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "x".repeat(24 * 1024 * 1024 + 64),
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ error: "request body exceeds limit" });
  });

  it("returns 426 upgrade required for non-RPC plain HTTP on daemon UDS and enforces HTTP/WS auth", async () => {
    const root = tempDir("hono-daemon-uds-");
    const daemon = new HarnessDaemon(root, { extraRpcPlanes: createTestExtraRpcPlanes() });
    await daemon.listen();
    onTestFinished(() => daemon[Symbol.asyncDispose]());

    const sockPath = daemonSocketPath(root);
    const res = await new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
      const req = httpRequest({ socketPath: sockPath, path: "/healthz", method: "GET" }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (c: Buffer) => chunks.push(c));
        response.on("end", () => {
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      });
      req.on("error", reject);
      req.end();
    });
    expect(res).toEqual({ status: 426, body: "upgrade required" });
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(sockPath).mode & 0o777).toBe(0o600);
    expect(statSync(daemonTokenPath(root)).mode & 0o777).toBe(0o600);

    const unixHttp = (
      path: string,
      method: string,
      headers: Record<string, string> = {},
      body?: string,
    ): Promise<{ readonly status: number; readonly body: string }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest({ socketPath: sockPath, path, method, headers }, (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (c: Buffer) => chunks.push(c));
          response.on("end", () => {
            resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
          });
        });
        req.on("error", reject);
        if (body !== undefined) req.write(body);
        req.end();
      });

    // Unauthenticated /rpc/* and /assets/* return 401
    expect(
      (await unixHttp("/rpc/control/kernel/config", "PATCH", { "content-type": "application/json" }, "{}")).status,
    ).toBe(401);
    expect((await unixHttp(`/assets/sessions/s1/blobs/${"a".repeat(64)}`, "GET")).status).toBe(401);

    // Local bearer can call control RPCs; remote bearer is forbidden from local plane (403)
    const okRpc = await unixHttp(
      "/rpc/control/kernel/config",
      "PATCH",
      { authorization: `Bearer ${daemon.server.localToken}`, "content-type": "application/json" },
      JSON.stringify({ defaultPermissionMode: "auto" }),
    );
    expect(okRpc.status).toBe(200);
    expect(JSON.parse(okRpc.body)).toEqual({ ok: true });

    const remoteLocalRpc = await unixHttp(
      "/rpc/local/daemon/shutdown",
      "POST",
      { authorization: `Bearer ${daemon.server.remoteToken}`, "content-type": "application/json" },
      "{}",
    );
    expect(remoteLocalRpc.status).toBe(403);

    // Unauthenticated upgrade is rejected with 401 (#03).
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws+unix://${sockPath}:/kernel`);
      ws.on("error", () => undefined);
      ws.once("unexpected-response", (_req, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
        ws.terminate();
      });
      ws.once("open", () => reject(new Error("unexpected unauthenticated open")));
    });
    expect(unauthStatus).toBe(401);

    // Spoofing x-harness-remote with localToken keeps remote=false; remoteToken enables remote gating.
    const unregisteredProject = tempDir("hono-unregistered-proj-");
    const remoteRejected = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws+unix://${sockPath}:/project?path=${encodeURIComponent(unregisteredProject)}`, {
        headers: { authorization: `Bearer ${daemon.server.remoteToken}` },
      });
      ws.on("error", () => undefined);
      ws.once("unexpected-response", (_req, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
        ws.terminate();
      });
      ws.once("open", () => reject(new Error("expected remote unregistered project 404")));
    });
    expect(remoteRejected).toBe(404);

    const localAllowedEvenWithSpoofHeader = await new Promise<boolean>((resolve, reject) => {
      const ws = new WebSocket(`ws+unix://${sockPath}:/project?path=${encodeURIComponent(unregisteredProject)}`, {
        headers: {
          authorization: `Bearer ${daemon.server.localToken}`,
          "x-harness-remote": "1",
        },
      });
      ws.once("open", () => {
        ws.close();
        resolve(true);
      });
      ws.once("unexpected-response", (_req, response) => {
        response.resume();
        reject(new Error(`unexpected status ${response.statusCode}`));
      });
    });
    expect(localAllowedEvenWithSpoofHeader).toBe(true);
  });

  it("serves static SPA, hashed assets, authenticated /file with XSS hardening, and rejects Host rebinding (#03/#04)", async () => {
    const dir = tempDir("hono-listen-static-");
    const staticDir = join(dir, "dist");
    const assetsDir = join(staticDir, "assets");
    const projectDir = join(dir, "project");
    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<title>harness-spa</title>");
    writeFileSync(join(assetsDir, "main-123.js"), "export default 1;");
    writeFileSync(join(dir, "secret.txt"), "top-secret");
    symlinkSync(join(dir, "secret.txt"), join(assetsDir, "evil.js"));
    writeFileSync(join(projectDir, "xss.html"), "<script>alert(1)</script>");
    writeFileSync(join(projectDir, "icon.svg"), "<svg onload='alert(1)'/>");
    writeFileSync(join(projectDir, "notes.txt"), "plain");

    const app = await listenWebApp({
      sockPath: join(dir, "missing.sock"),
      port: 0,
      pages: "static",
      staticDir,
      fileRoots: [projectDir],
    });
    onTestFinished(() => app.close());

    const index = await fetch(`http://127.0.0.1:${app.port}/`);
    expect(index.status).toBe(200);
    expect(await index.text()).toBe("<title>harness-spa</title>");

    const spa = await fetch(`http://127.0.0.1:${app.port}/sessions/s1`);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toBe("<title>harness-spa</title>");

    const asset = await fetch(`http://127.0.0.1:${app.port}/assets/main-123.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");

    expect((await fetch(`http://127.0.0.1:${app.port}/assets/missing.js`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${app.port}/assets/evil.js`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${app.port}/..%2fsecret.txt`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${app.port}/file`, { method: "POST" })).status).toBe(405);

    // Unauthenticated /rpc/* proxy request is refused (401)
    expect(
      (
        await fetch(`http://127.0.0.1:${app.port}/rpc/control/kernel/config`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(401);

    // DNS rebinding Host header rejected with 403.
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port: app.port, path: "/", headers: { host: `evil.example:${app.port}` } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(badHostStatus).toBe(403);

    // Unauthenticated /file is refused (401).
    const unauthFile = await fetch(
      `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "notes.txt"))}`,
    );
    expect(unauthFile.status).toBe(401);

    // Exchange ?token= for HttpOnly SameSite=Strict cookie + 302 redirect stripping token.
    const exchange = await fetch(`http://127.0.0.1:${app.port}/sessions/s1?token=${app.token}&keep=1`, {
      redirect: "manual",
    });
    expect(exchange.status).toBe(302);
    expect(exchange.headers.get("location")).toBe("/sessions/s1?keep=1");
    const setCookie = exchange.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`harness_web_session=${app.token}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const cookieHeader = setCookie.split(";")[0] ?? "";

    // Cookie unlocks /file and neutralizes active HTML/SVG payloads (#04).
    const htmlFile = await fetch(
      `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "xss.html"))}`,
      { headers: { cookie: cookieHeader } },
    );
    expect(htmlFile.status).toBe(200);
    expect(htmlFile.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(htmlFile.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlFile.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(htmlFile.headers.get("content-disposition")).toBe('attachment; filename="xss.html"');
    expect(await htmlFile.text()).toBe("<script>alert(1)</script>");

    const svgFile = await fetch(
      `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "icon.svg"))}`,
      { headers: { authorization: `Bearer ${app.token}` } },
    );
    expect(svgFile.status).toBe(200);
    expect(svgFile.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(svgFile.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgFile.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(svgFile.headers.get("content-disposition")).toBe('attachment; filename="icon.svg"');
  });
});
