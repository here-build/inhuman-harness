import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { listenWebApp } from "../listen.js";

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("web surface listenWebApp", () => {
  it("serves static SPA, authenticates /file with XSS hardening, and blocks symlink/Host bypass (#03/#04)", async () => {
    const dir = tempDir("web-listen-static-");
    const staticDir = join(dir, "dist");
    const projectDir = join(dir, "project");
    mkdirSync(join(staticDir, "assets"), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>web</title>");
    writeFileSync(join(staticDir, "assets", "app-xyz.js"), "console.log('ok');");
    writeFileSync(join(projectDir, "hello.txt"), "hello world");
    writeFileSync(join(projectDir, "xss.svg"), "<svg onload='alert(1)'/>");
    writeFileSync(join(dir, "outside.txt"), "nope");
    symlinkSync(join(dir, "outside.txt"), join(staticDir, "assets", "escape.js"));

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
    expect(await index.text()).toContain("<title>web</title>");

    const spaRoute = await fetch(`http://127.0.0.1:${app.port}/sessions/123`);
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain("<title>web</title>");

    const asset = await fetch(`http://127.0.0.1:${app.port}/assets/app-xyz.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");

    expect((await fetch(`http://127.0.0.1:${app.port}/favicon.ico`)).status).toBe(204);
    expect((await fetch(`http://127.0.0.1:${app.port}/assets/missing.js`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${app.port}/assets/escape.js`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${app.port}/..%2foutside.txt`)).status).toBe(404);

    // DNS rebinding Host rejected with 403.
    const badHost = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port: app.port, path: "/", headers: { host: `evil.example:${app.port}` } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(badHost).toBe(403);

    // Unauthenticated /file rejected with 401.
    expect(
      (await fetch(`http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "hello.txt"))}`))
        .status,
    ).toBe(401);

    const authHeaders = { authorization: `Bearer ${app.token}` };
    const fileRes = await fetch(
      `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "hello.txt"))}`,
      { headers: authHeaders },
    );
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get("x-harness-file")).toBe("1");
    expect(fileRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fileRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(await fileRes.text()).toBe("hello world");

    const svgRes = await fetch(
      `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "xss.svg"))}`,
      { headers: authHeaders },
    );
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(svgRes.headers.get("content-disposition")).toBe('attachment; filename="xss.svg"');

    const headRes = await fetch(
      `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "hello.txt"))}`,
      { method: "HEAD", headers: authHeaders },
    );
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    expect(
      (
        await fetch(`http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(dir, "outside.txt"))}`, {
          headers: authHeaders,
        })
      ).status,
    ).toBe(404);
    expect((await fetch(`http://127.0.0.1:${app.port}/file`, { method: "POST" })).status).toBe(405);
  });

  it("serves Vite middleware mode while handling /file via session cookie (#03)", async () => {
    const dir = tempDir("web-listen-vite-");
    const viteRoot = join(dir, "app");
    const projectDir = join(dir, "project");
    mkdirSync(viteRoot, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(viteRoot, "index.html"), "<!doctype html><title>vite-dev</title>");
    writeFileSync(join(projectDir, "note.md"), "# note");

    const app = await listenWebApp({
      sockPath: join(dir, "missing.sock"),
      port: 0,
      pages: "vite",
      viteRoot,
      fileRoots: [projectDir],
    });
    onTestFinished(() => app.close());

    const page = await fetch(`http://127.0.0.1:${app.port}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>vite-dev</title>");

    const exchange = await fetch(`http://127.0.0.1:${app.port}/?token=${app.token}`, { redirect: "manual" });
    expect(exchange.status).toBe(302);
    expect(exchange.headers.get("location")).toBe("/");
    const cookieHeader = (exchange.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const fileRes = await fetch(
      `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "note.md"))}`,
      { headers: { cookie: cookieHeader } },
    );
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get("x-harness-file")).toBe("1");
    expect(await fileRes.text()).toBe("# note");
  });

  it("proxies /rpc/* and /assets/sessions/* over UDS with auth, strict CSRF, null bodies on 204/304/HEAD, and SPA /assets/* isolation", async () => {
    const dir = tempDir("web-listen-proxy-");
    const staticDir = join(dir, "dist");
    mkdirSync(join(staticDir, "assets"), { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>web</title>");
    writeFileSync(join(staticDir, "assets", "bundle-abc.js"), "export const v = 1;");

    const sockPath = join(dir, "harness.sock");
    writeFileSync(join(dir, "daemon.token"), "daemon-secret-xyz\n");

    const seen: Array<{
      method: string;
      url: string;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const udsServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const url = req.url ?? "/";
      const method = req.method ?? "GET";
      seen.push({ method, url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });

      if (url === "/rpc/empty") {
        res.statusCode = 204;
        res.end();
        return;
      }
      if (url.startsWith("/assets/sessions/s1/blobs/")) {
        if (req.headers["if-none-match"] === '"etag-1"') {
          res.statusCode = 304;
          res.setHeader("etag", '"etag-1"');
          res.end();
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "text/plain");
        res.setHeader("etag", '"etag-1"');
        if (method === "HEAD") {
          res.setHeader("content-length", "10");
          res.end();
          return;
        }
        res.end("blob-bytes");
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      if (method === "HEAD") {
        res.end();
        return;
      }
      res.end(JSON.stringify({ ok: true, method, url }));
    });
    await new Promise<void>((resolve) => udsServer.listen(sockPath, resolve));
    onTestFinished(() => new Promise<void>((resolve) => udsServer.close(() => resolve())));

    const app = await listenWebApp({
      sockPath,
      port: 0,
      pages: "static",
      staticDir,
      extraOrigins: ["https://relay.example"],
    });
    onTestFinished(() => app.close());

    const authHeaders = {
      authorization: `Bearer ${app.token}`,
      cookie: "harness_web_session=wrong",
      "x-harness-remote": "1",
      "x-harness-client": "evil",
    };

    // Static /assets/* SPA bundle is NOT intercepted by /assets/sessions/*.
    const spaAsset = await fetch(`http://127.0.0.1:${app.port}/assets/bundle-abc.js`);
    expect(spaAsset.status).toBe(200);
    expect(await spaAsset.text()).toBe("export const v = 1;");

    // Unauthenticated /rpc/* and /assets/sessions/* rejected with aligned 401 JSON.
    const unauthRpc = await fetch(`http://127.0.0.1:${app.port}/rpc/status`);
    expect(unauthRpc.status).toBe(401);
    expect(await unauthRpc.json()).toEqual({
      defined: true,
      code: "UNAUTHORIZED",
      status: 401,
      message: "Unauthorized",
    });
    const unauthAsset = await fetch(`http://127.0.0.1:${app.port}/assets/sessions/s1/blobs/abc`);
    expect(unauthAsset.status).toBe(401);
    expect(await unauthAsset.json()).toEqual({
      defined: true,
      code: "UNAUTHORIZED",
      status: 401,
      message: "Unauthorized",
    });

    // Mutating /rpc/* requires explicit Origin matching allowed loopback/extra origin (403 on missing or wrong Origin).
    expect(
      (
        await fetch(`http://127.0.0.1:${app.port}/rpc/control/kernel/config`, {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`http://127.0.0.1:${app.port}/rpc/control/kernel/config`, {
          method: "PATCH",
          headers: { ...authHeaders, origin: "https://evil.example", "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`http://127.0.0.1:${app.port}/rpc/control/kernel/config`, {
          method: "DELETE",
          headers: authHeaders,
        })
      ).status,
    ).toBe(403);

    // Valid loopback origin succeeds, strips proxy headers, and injects daemon bearer token.
    const rpcPost = await fetch(`http://127.0.0.1:${app.port}/rpc/control/kernel/config`, {
      method: "POST",
      headers: {
        ...authHeaders,
        origin: `http://127.0.0.1:${app.port}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(rpcPost.status).toBe(200);
    expect(await rpcPost.json()).toEqual({ ok: true, method: "POST", url: "/rpc/control/kernel/config" });
    expect(seen.at(-1)?.headers.authorization).toBe("Bearer daemon-secret-xyz");
    expect(seen.at(-1)?.headers.cookie).toBeUndefined();
    expect(seen.at(-1)?.headers["x-harness-remote"]).toBeUndefined();
    expect(seen.at(-1)?.headers["x-harness-client"]).toBeUndefined();
    expect(seen.at(-1)?.body).toBe('{"hello":"world"}');

    // Extra origin succeeds on PUT.
    const rpcPut = await fetch(`http://127.0.0.1:${app.port}/rpc/control/skills/foo`, {
      method: "PUT",
      headers: { ...authHeaders, origin: "https://relay.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(rpcPut.status).toBe(200);

    // 204 and HEAD responses handle null body cleanly.
    const res204 = await fetch(`http://127.0.0.1:${app.port}/rpc/empty`, { headers: authHeaders });
    expect(res204.status).toBe(204);
    expect(await res204.text()).toBe("");

    const resHeadRpc = await fetch(`http://127.0.0.1:${app.port}/rpc/status`, {
      method: "HEAD",
      headers: authHeaders,
    });
    expect(resHeadRpc.status).toBe(200);

    // /assets/sessions/* proxies GET, HEAD, and 304 cleanly and rejects POST.
    const assetGet = await fetch(`http://127.0.0.1:${app.port}/assets/sessions/s1/blobs/abc`, { headers: authHeaders });
    expect(assetGet.status).toBe(200);
    expect(await assetGet.text()).toBe("blob-bytes");

    const assetHead = await fetch(`http://127.0.0.1:${app.port}/assets/sessions/s1/blobs/abc`, {
      method: "HEAD",
      headers: authHeaders,
    });
    expect(assetHead.status).toBe(200);
    expect(assetHead.headers.get("content-length")).toBe("10");

    const asset304 = await fetch(`http://127.0.0.1:${app.port}/assets/sessions/s1/blobs/abc`, {
      headers: { ...authHeaders, "if-none-match": '"etag-1"' },
    });
    expect(asset304.status).toBe(304);
    expect(asset304.headers.get("etag")).toBe('"etag-1"');

    const assetPost = await fetch(`http://127.0.0.1:${app.port}/assets/sessions/s1/blobs/abc`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(assetPost.status).toBe(405);
  });

  it("rejects cross-port localhost Origin and same-site Sec-Fetch-Site CSRF on /rpc/* and /file with session cookie", async () => {
    const dir = tempDir("web-listen-csrf-");
    const projectDir = join(dir, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "secret.txt"), "top-secret");

    const sockPath = join(dir, "harness.sock");
    const udsServer = createServer((req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
    });
    await new Promise<void>((resolve) => udsServer.listen(sockPath, resolve));
    onTestFinished(() => new Promise<void>((resolve) => udsServer.close(() => resolve())));

    const app = await listenWebApp({
      sockPath,
      port: 0,
      pages: "none",
      fileRoots: [projectDir],
    });
    onTestFinished(() => app.close());

    const exchange = await fetch(`http://127.0.0.1:${app.port}/?token=${app.token}`, { redirect: "manual" });
    expect(exchange.status).toBe(302);
    const cookie = (exchange.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const otherPort = app.port === 65534 ? 65533 : app.port + 1;

    // Cross-port POST to /rpc/* with valid session cookie -> 403
    expect(
      (
        await fetch(`http://127.0.0.1:${app.port}/rpc/control/kernel/config`, {
          method: "POST",
          headers: {
            cookie,
            origin: `http://127.0.0.1:${otherPort}`,
            "sec-fetch-site": "same-site",
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`http://127.0.0.1:${app.port}/rpc/control/kernel/config`, {
          method: "POST",
          headers: {
            cookie,
            origin: `http://localhost:${otherPort}`,
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    // Spoofed/mismatched Sec-Fetch-Site even with matching Origin -> 403
    expect(
      (
        await fetch(`http://127.0.0.1:${app.port}/rpc/control/kernel/config`, {
          method: "POST",
          headers: {
            cookie,
            origin: `http://127.0.0.1:${app.port}`,
            "sec-fetch-site": "same-site",
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);

    // Same-origin POST to /rpc/* with session cookie -> 200
    expect(
      (
        await fetch(`http://127.0.0.1:${app.port}/rpc/control/kernel/config`, {
          method: "POST",
          headers: {
            cookie,
            origin: `http://127.0.0.1:${app.port}`,
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(200);

    // Cross-port GET to /file with valid session cookie -> 403
    const fileUrl = `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(projectDir, "secret.txt"))}`;
    expect(
      (
        await fetch(fileUrl, {
          headers: { cookie, origin: `http://127.0.0.1:${otherPort}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(fileUrl, {
          headers: { cookie, "sec-fetch-site": "same-site" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(fileUrl, {
          headers: { cookie, "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).toBe(403);

    // Same-origin GET to /file with session cookie -> 200
    const okFile = await fetch(fileUrl, {
      headers: { cookie, origin: `http://127.0.0.1:${app.port}`, "sec-fetch-site": "same-origin" },
    });
    expect(okFile.status).toBe(200);
    expect(await okFile.text()).toBe("top-secret");
  });
});
