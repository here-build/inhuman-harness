import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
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
import { classifyPublicUpgrade } from "../transport/routes.js";

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function wsUpgradeStatus(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, headers === undefined ? undefined : { headers });
    ws.on("error", () => undefined);
    ws.once("unexpected-response", (_req, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
      ws.terminate();
    });
    ws.once("open", () => {
      ws.terminate();
      reject(new Error(`expected upgrade refusal for ${url}`));
    });
  });
}

describe("Hono HTTP server edges", () => {
  it("enforces portable server routing, body limits, hook throw resilience, upgrade routes, and graceful shutdown", async () => {
    expect({
      kernel: classifyPublicUpgrade("/kernel"),
      project: classifyPublicUpgrade("/project?path=%2Ftmp%2Fp"),
      missingProjectPath: classifyPublicUpgrade("/project"),
      restore: classifyPublicUpgrade("/session?sessionId=s1"),
      sessionWithPath: classifyPublicUpgrade("/session?path=%2Ftmp%2Fp&sessionId=s1"),
      missingSessionId: classifyPublicUpgrade("/session"),
      pathOnlySession: classifyPublicUpgrade("/session?path=%2Ftmp%2Fp"),
      missing: classifyPublicUpgrade("/unknown"),
    }).toEqual({
      kernel: { action: "open", key: { kind: "kernel" } },
      project: { action: "open", key: { kind: "projects", id: "/tmp/p" } },
      missingProjectPath: { action: "refuse", status: 400, reason: "missing path" },
      restore: { action: "open", key: { kind: "sessions", id: "s1" } },
      sessionWithPath: { action: "open", key: { kind: "sessions", id: "s1" } },
      missingSessionId: { action: "refuse", status: 400, reason: "missing sessionId" },
      pathOnlySession: { action: "refuse", status: 400, reason: "missing sessionId" },
      missing: { action: "refuse", status: 404, reason: "not found" },
    });

    const dir = tempDir("hono-portable-edge-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    const registry = new MultiKernelRegistry({ db, ownsDb: true, idleEvictMs: 0 });

    const lease = await registry.acquire("k1");
    const blobBytes = Buffer.from("portable-blob-content", "utf8");
    const blobRef = lease.kernel.blobs.write(blobBytes, "text/plain");
    lease.kernel.recordSessionBlob("s1", blobRef.sha256, blobBytes.byteLength);
    lease[Symbol.dispose]();

    const holdEntered = Promise.withResolvers<void>();
    const holdRelease = Promise.withResolvers<void>();

    const server = createPortableHarnessServer({
      registry,
      authenticate: (req) => {
        if (req.headers.authorization === "Bearer throw-auth") {
          throw new Error("auth backend unavailable");
        }
        return req.headers.authorization === "Bearer tok" ? { tenantId: "t1", kernelId: "k1", role: "operator" } : null;
      },
      async prepareRequest({ kind, req }) {
        if (req.headers["x-throw-prepare"] === "1") {
          throw new Error(`prepare boom (${kind})`);
        }
        if (kind !== "http") return;
        if (req.url === "/hold-inflight") {
          holdEntered.resolve();
          await holdRelease.promise;
          req.url = "/rpc/control/kernel/config";
          return;
        }
        if (req.url === "/alias-asset") req.url = `/assets/sessions/s1/blobs/${blobRef.sha256}`;
        if (req.url === "/alias-rpc") req.url = "/rpc/control/kernel/config";
      },
    });
    onTestFinished(() => server[Symbol.asyncDispose]());

    const addr = await server.listen(0, "127.0.0.1");
    const headers = { authorization: "Bearer tok" };

    // Unknown, removed legacy, and malformed /assets/* routes
    const routeStatuses = {
      unknown: (await fetch(`${addr.url}/unknown`, { headers })).status,
      legacySessions: (await fetch(`${addr.url}/sessions`, { headers })).status,
      legacySessionById: (await fetch(`${addr.url}/sessions/s1`, { headers })).status,
      legacyRpc: (
        await fetch(`${addr.url}/rpc/kernel/connect/list`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
      badPercentAsset: (await fetch(`${addr.url}/assets/sessions/%ZZ/blobs/${blobRef.sha256}`, { headers })).status,
      encodedSlashAsset: (await fetch(`${addr.url}/assets/sessions/a%2Fb/blobs/${blobRef.sha256}`, { headers })).status,
      incompleteAsset: (await fetch(`${addr.url}/assets/sessions/`, { headers })).status,
      postAsset: (await fetch(`${addr.url}/assets/sessions/s1/blobs/${blobRef.sha256}`, { method: "POST", headers }))
        .status,
      badJson: (
        await fetch(`${addr.url}/rpc/control/kernel/config`, {
          method: "PATCH",
          headers: { ...headers, "content-type": "application/json" },
          body: "{not-json",
        })
      ).status,
      unknownProc: (
        await fetch(`${addr.url}/rpc/control/unknown/method`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    };
    expect(routeStatuses).toEqual({
      unknown: 404,
      legacySessions: 404,
      legacySessionById: 404,
      legacyRpc: 404,
      badPercentAsset: 400,
      encodedSlashAsset: 404,
      incompleteAsset: 404,
      postAsset: 404,
      badJson: 400,
      unknownProc: 404,
    });

    // prepareRequest rewrites + ETag 304 + 24 MiB body limit
    const aliasedAsset = await fetch(`${addr.url}/alias-asset`, { headers });
    const notModifiedAsset = await fetch(`${addr.url}/alias-asset`, {
      headers: { ...headers, "if-none-match": `"sha256-${blobRef.sha256}"` },
    });
    const aliasedRpc = await fetch(`${addr.url}/alias-rpc`, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ defaultPermissionMode: "auto" }),
    });
    const tooLarge = await fetch(`${addr.url}/rpc/runtime/sessions`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "x".repeat(24 * 1024 * 1024 + 64),
    });
    expect({
      assetStatus: aliasedAsset.status,
      assetEtag: aliasedAsset.headers.get("etag"),
      assetBody: await aliasedAsset.text(),
      notModifiedStatus: notModifiedAsset.status,
      rpcStatus: aliasedRpc.status,
      rpcBody: await aliasedRpc.json(),
      tooLargeStatus: tooLarge.status,
      tooLargeBody: await tooLarge.json(),
    }).toEqual({
      assetStatus: 200,
      assetEtag: `"sha256-${blobRef.sha256}"`,
      assetBody: "portable-blob-content",
      notModifiedStatus: 304,
      rpcStatus: 200,
      rpcBody: { ok: true },
      tooLargeStatus: 413,
      tooLargeBody: { error: "request body exceeds limit" },
    });

    // Hook throw resilience: authenticate() -> 401, prepareRequest() -> 500, and zero leaked kernel leases.
    const authThrowHttp = await fetch(`${addr.url}/rpc/control/kernel/config`, {
      method: "PATCH",
      headers: { authorization: "Bearer throw-auth", "content-type": "application/json" },
      body: "{}",
    });
    const authThrowWs = await wsUpgradeStatus(`${addr.wsUrl}/kernel`, { authorization: "Bearer throw-auth" });
    const prepareThrowHttp = await fetch(`${addr.url}/rpc/control/kernel/config`, {
      method: "PATCH",
      headers: { ...headers, "x-throw-prepare": "1", "content-type": "application/json" },
      body: "{}",
    });
    const prepareThrowWs = await wsUpgradeStatus(`${addr.wsUrl}/kernel`, { ...headers, "x-throw-prepare": "1" });
    const evictedAfterErrors = await registry.evict("k1");
    expect({
      authThrowHttp: authThrowHttp.status,
      authThrowWs,
      prepareThrowHttp: prepareThrowHttp.status,
      prepareThrowWs,
      evictedAfterErrors,
    }).toEqual({
      authThrowHttp: 401,
      authThrowWs: 401,
      prepareThrowHttp: 500,
      prepareThrowWs: 500,
      evictedAfterErrors: true,
    });

    // Graceful shutdown: in-flight request completes before dispose finishes, pre-connected HTTP/WS
    // requests arriving once disposed receive 503, and listen() after dispose throws.
    const inflightPromise = fetch(`${addr.url}/hold-inflight`, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ defaultPermissionMode: "manual" }),
    });
    await holdEntered.promise;

    const rawHttp = netConnect(addr.port, addr.host);
    const rawWs = netConnect(addr.port, addr.host);
    onTestFinished(() => {
      rawHttp.destroy();
      rawWs.destroy();
    });
    await Promise.all([
      new Promise<void>((resolve) => rawHttp.once("connect", resolve)),
      new Promise<void>((resolve) => rawWs.once("connect", resolve)),
    ]);
    // Begin partial request headers so Node does not treat these sockets as idle before dispose().
    rawHttp.write("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n");
    rawWs.write(
      "GET /kernel HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 15));

    let disposeCompleted = false;
    const disposePromise = (async () => {
      await server[Symbol.asyncDispose]();
      disposeCompleted = true;
    })();

    const readRawResponse = (sock: ReturnType<typeof netConnect>): Promise<string> =>
      new Promise((resolve) => {
        const chunks: Buffer[] = [];
        sock.on("data", (chunk: Buffer) => chunks.push(chunk));
        sock.on("error", () => resolve(Buffer.concat(chunks).toString("utf8")));
        sock.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        sock.once("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });

    const rawHttpResponsePromise = readRawResponse(rawHttp);
    const rawWsResponsePromise = readRawResponse(rawWs);
    rawHttp.write("Connection: close\r\n\r\n");
    rawWs.write("\r\n");

    const [rawHttpResp, rawWsResp] = await Promise.all([rawHttpResponsePromise, rawWsResponsePromise]);
    const stillWaitingForInflight = !disposeCompleted;

    holdRelease.resolve();
    const inflightRes = await inflightPromise;
    await disposePromise;

    expect({
      stillWaitingForInflight,
      inflightStatus: inflightRes.status,
      inflightBody: await inflightRes.json(),
      http503: rawHttpResp.startsWith("HTTP/1.1 503"),
      http503Body: rawHttpResp.includes("server shutting down"),
      ws503: rawWsResp.startsWith("HTTP/1.1 503"),
      registryDisposed: registry.disposed,
    }).toEqual({
      stillWaitingForInflight: true,
      inflightStatus: 200,
      inflightBody: { ok: true },
      http503: true,
      http503Body: true,
      ws503: true,
      registryDisposed: true,
    });
    await expect(server.listen(0, "127.0.0.1")).rejects.toThrow(/disposed/);
  });

  it("returns 426 upgrade required for non-RPC plain HTTP on daemon UDS and enforces HTTP/WS auth", async () => {
    const root = tempDir("hono-daemon-uds-");
    const daemon = new HarnessDaemon(root, { extraRpcPlanes: createTestExtraRpcPlanes() });
    await daemon.listen();
    onTestFinished(() => daemon[Symbol.asyncDispose]());

    const sockPath = daemonSocketPath(root);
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

    const plainHealth = await unixHttp("/healthz", "GET");
    const unauthRpc = await unixHttp(
      "/rpc/control/kernel/config",
      "PATCH",
      { "content-type": "application/json" },
      "{}",
    );
    const unauthAsset = await unixHttp(`/assets/sessions/s1/blobs/${"a".repeat(64)}`, "GET");
    const okRpc = await unixHttp(
      "/rpc/control/kernel/config",
      "PATCH",
      { authorization: `Bearer ${daemon.server.localToken}`, "content-type": "application/json" },
      JSON.stringify({ defaultPermissionMode: "auto" }),
    );
    const remoteLocalRpc = await unixHttp(
      "/rpc/local/daemon/shutdown",
      "POST",
      { authorization: `Bearer ${daemon.server.remoteToken}`, "content-type": "application/json" },
      "{}",
    );

    const unregisteredProject = tempDir("hono-unregistered-proj-");
    const unauthWs = await wsUpgradeStatus(`ws+unix://${sockPath}:/kernel`);
    const remoteRejectedWs = await wsUpgradeStatus(
      `ws+unix://${sockPath}:/project?path=${encodeURIComponent(unregisteredProject)}`,
      { authorization: `Bearer ${daemon.server.remoteToken}` },
    );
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

    expect({
      plainHealth,
      modes: {
        root: statSync(root).mode & 0o777,
        sock: statSync(sockPath).mode & 0o777,
        token: statSync(daemonTokenPath(root)).mode & 0o777,
      },
      unauthRpc: unauthRpc.status,
      unauthAsset: unauthAsset.status,
      okRpcStatus: okRpc.status,
      okRpcBody: JSON.parse(okRpc.body),
      remoteLocalRpc: remoteLocalRpc.status,
      unauthWs,
      remoteRejectedWs,
      localAllowedEvenWithSpoofHeader,
    }).toEqual({
      plainHealth: { status: 426, body: "upgrade required" },
      modes: { root: 0o700, sock: 0o600, token: 0o600 },
      unauthRpc: 401,
      unauthAsset: 401,
      okRpcStatus: 200,
      okRpcBody: { ok: true },
      remoteLocalRpc: 403,
      unauthWs: 401,
      remoteRejectedWs: 404,
      localAllowedEvenWithSpoofHeader: true,
    });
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
    const spa = await fetch(`http://127.0.0.1:${app.port}/sessions/s1`);
    const asset = await fetch(`http://127.0.0.1:${app.port}/assets/main-123.js`);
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

    expect({
      indexStatus: index.status,
      indexBody: await index.text(),
      spaStatus: spa.status,
      spaBody: await spa.text(),
      assetStatus: asset.status,
      assetImmutable: asset.headers.get("cache-control")?.includes("immutable") ?? false,
      missingAsset: (await fetch(`http://127.0.0.1:${app.port}/assets/missing.js`)).status,
      symlinkAsset: (await fetch(`http://127.0.0.1:${app.port}/assets/evil.js`)).status,
      traversal: (await fetch(`http://127.0.0.1:${app.port}/..%2fsecret.txt`)).status,
      postFile: (await fetch(`http://127.0.0.1:${app.port}/file`, { method: "POST" })).status,
      unauthRpc: (
        await fetch(`http://127.0.0.1:${app.port}/rpc/control/kernel/config`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
      badHostStatus,
      unauthFile: (
        await fetch(`http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "notes.txt"))}`)
      ).status,
    }).toEqual({
      indexStatus: 200,
      indexBody: "<title>harness-spa</title>",
      spaStatus: 200,
      spaBody: "<title>harness-spa</title>",
      assetStatus: 200,
      assetImmutable: true,
      missingAsset: 404,
      symlinkAsset: 404,
      traversal: 404,
      postFile: 405,
      unauthRpc: 401,
      badHostStatus: 403,
      unauthFile: 401,
    });

    const exchange = await fetch(`http://127.0.0.1:${app.port}/sessions/s1?token=${app.token}&keep=1`, {
      redirect: "manual",
    });
    const setCookie = exchange.headers.get("set-cookie") ?? "";
    const cookieHeader = setCookie.split(";")[0] ?? "";

    const htmlFile = await fetch(
      `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "xss.html"))}`,
      { headers: { cookie: cookieHeader } },
    );
    const svgFile = await fetch(
      `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "icon.svg"))}`,
      { headers: { authorization: `Bearer ${app.token}` } },
    );

    expect({
      exchangeStatus: exchange.status,
      exchangeLocation: exchange.headers.get("location"),
      cookieHasToken: setCookie.includes(`harness_web_session=${app.token}`),
      cookieHttpOnly: setCookie.includes("HttpOnly"),
      cookieSameSite: setCookie.includes("SameSite=Strict"),
      html: {
        status: htmlFile.status,
        contentType: htmlFile.headers.get("content-type"),
        nosniff: htmlFile.headers.get("x-content-type-options"),
        csp: htmlFile.headers.get("content-security-policy"),
        disposition: htmlFile.headers.get("content-disposition"),
        body: await htmlFile.text(),
      },
      svg: {
        status: svgFile.status,
        contentType: svgFile.headers.get("content-type"),
        nosniff: svgFile.headers.get("x-content-type-options"),
        csp: svgFile.headers.get("content-security-policy"),
        disposition: svgFile.headers.get("content-disposition"),
      },
    }).toEqual({
      exchangeStatus: 302,
      exchangeLocation: "/sessions/s1?keep=1",
      cookieHasToken: true,
      cookieHttpOnly: true,
      cookieSameSite: true,
      html: {
        status: 200,
        contentType: "text/plain; charset=utf-8",
        nosniff: "nosniff",
        csp: "default-src 'none'; sandbox",
        disposition: 'attachment; filename="xss.html"',
        body: "<script>alert(1)</script>",
      },
      svg: {
        status: 200,
        contentType: "text/plain; charset=utf-8",
        nosniff: "nosniff",
        csp: "default-src 'none'; sandbox",
        disposition: 'attachment; filename="icon.svg"',
      },
    });
  });
});
