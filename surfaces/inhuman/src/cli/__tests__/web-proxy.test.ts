import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HarnessDaemon } from "@inhuman.tools/harness/testkit";
import { KERNEL_DOC_GUID, KernelDocument } from "@inhuman.tools/harness-model";
import "@inhuman.tools/harness-model/register";
import { createDoc, detachLocalPresence, RoomConnection, waitForSync } from "@inhuman.tools/harness-peer";
import { authorizedUnixWebSocket, Client } from "@inhuman.tools/harness-tui/sdk";
import { daemonSocketPath } from "@inhuman.tools/harness-commons/paths";
import { listenWebApp } from "@inhuman.tools/harness-web-app/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 15_000, hookTimeout: 15_000 });

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("web-app proxy", () => {
  it("syncs the kernel through loopback and leaves the daemon on a unix socket", async () => {
    const kernel = realpathSync(mkdtempSync(join(tmpdir(), "harness-web-proxy-")));
    temps.push(kernel);
    const daemon = new HarnessDaemon(kernel);
    await daemon.listen();
    const app = await listenWebApp({ sockPath: daemonSocketPath(kernel), port: 0 });
    const container = createDoc({ guid: KERNEL_DOC_GUID });
    const connection = new RoomConnection(`ws://127.0.0.1:${app.port}`, "kernel", container, {
      WebSocketPolyfill: authorizedUnixWebSocket("", undefined, app.token) as unknown as typeof globalThis.WebSocket,
      shouldReconnect: () => false,
    });
    detachLocalPresence(connection);
    try {
      await waitForSync(connection, "kernel", 8000);
      const doc = KernelDocument.connect(container);
      expect(doc.guid).toBe(KERNEL_DOC_GUID);
      expect(daemon.server.endpoint()).toMatch(/daemon\.sock$/);
      await using unix = await Client.kernel(kernel);
      expect(unix.doc.guid).toBe(KERNEL_DOC_GUID);
      doc.destroy();

      // Cookie obtained from /?token= authenticates subsequent WebSocket upgrades (#03).
      const exchange = await fetch(`http://127.0.0.1:${app.port}/?token=${app.token}`, { redirect: "manual" });
      expect(exchange.status).toBe(302);
      const cookieHeader = (exchange.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const { request } = await import("node:http");
      const cookieUpgraded = await new Promise<boolean>((resolve) => {
        const req = request({
          host: "127.0.0.1",
          port: app.port,
          path: "/kernel",
          headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            Cookie: cookieHeader,
          },
        });
        req.on("upgrade", (_res, socket) => {
          socket.destroy();
          resolve(true);
        });
        req.on("response", (res) => {
          res.resume();
          resolve(false);
        });
        req.on("error", () => resolve(false));
        req.end();
      });
      expect(cookieUpgraded).toBe(true);
    } finally {
      connection.destroy();
      container.destroy();
      await app.close();
      await daemon[Symbol.asyncDispose]();
    }
  });

  it("serves a project file with auth and XSS protection and refuses paths leaving the root (#03/#04)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-web-file-")));
    temps.push(root);
    writeFileSync(join(root, "note.txt"), "hello");
    writeFileSync(join(root, "view.html"), "<h1>xss</h1>");
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "harness-web-outside-")));
    temps.push(outside);
    writeFileSync(join(outside, "secret.txt"), "nope");
    symlinkSync(join(outside, "secret.txt"), join(root, "linked.txt"));
    const app = await listenWebApp({ sockPath: join(root, "missing.sock"), port: 0, fileRoots: [root] });
    try {
      const unauth = await fetch(
        `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(root, "note.txt"))}`,
      );
      expect(unauth.status).toBe(401);

      const authHeaders = { authorization: `Bearer ${app.token}` };
      const ok = await fetch(`http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(root, "note.txt"))}`, {
        headers: authHeaders,
      });
      expect(ok.headers.get("x-harness-file")).toBe("1");
      expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
      expect(ok.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(await ok.text()).toBe("hello");

      const html = await fetch(
        `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(root, "view.html"))}`,
        {
          headers: authHeaders,
        },
      );
      expect(html.status).toBe(200);
      expect(html.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(html.headers.get("content-disposition")).toBe('attachment; filename="view.html"');
      expect(await html.text()).toBe("<h1>xss</h1>");

      const escaped = await fetch(
        `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(outside, "secret.txt"))}`,
        { headers: authHeaders },
      );
      expect(escaped.status).toBe(404);
      const linked = await fetch(
        `http://127.0.0.1:${app.port}/file?path=${encodeURIComponent(join(root, "linked.txt"))}`,
        { headers: authHeaders },
      );
      expect(linked.status).toBe(404);
      const relative = await fetch(`http://127.0.0.1:${app.port}/file?path=note.txt`, { headers: authHeaders });
      expect(relative.status).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("refuses foreign origins (403), unauthenticated upgrades (401), and DNS rebinding hosts (403) (#03)", async () => {
    const { request } = await import("node:http");
    const upgrade = (port: number, origin: string | undefined, token?: string, hostHeader?: string): Promise<string> =>
      new Promise((resolve) => {
        const headers: Record<string, string> = {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        };
        if (origin !== undefined) headers["Origin"] = origin;
        if (token !== undefined) headers["Authorization"] = `Bearer ${token}`;
        if (hostHeader !== undefined) headers["Host"] = hostHeader;
        const req = request({ host: "127.0.0.1", port, path: "/kernel", headers });
        req.on("upgrade", (_res, socket) => {
          socket.destroy();
          resolve("upgraded");
        });
        req.on("response", (res) => {
          resolve(String(res.statusCode));
          res.resume();
        });
        req.on("error", () => resolve("error"));
        req.end();
      });
    const missing = join(tmpdir(), `harness-web-origin-${Date.now()}.sock`);
    const app = await listenWebApp({ sockPath: missing, port: 0, extraOrigins: ["https://ok.example"] });
    try {
      expect(await upgrade(app.port, undefined)).toBe("401");
      expect(await upgrade(app.port, undefined, app.token, `evil.example:${app.port}`)).toBe("403");
      expect(await upgrade(app.port, undefined, app.token)).not.toBe("403");
      expect(await upgrade(app.port, `http://127.0.0.1:${app.port}`, app.token)).not.toBe("403");
      expect(await upgrade(app.port, `http://localhost:${app.port}`, app.token)).not.toBe("403");
      expect(await upgrade(app.port, "https://ok.example", app.token)).not.toBe("403");
      expect(await upgrade(app.port, "https://evil.example", app.token)).toBe("403");
      expect(await upgrade(app.port, "null", app.token)).toBe("403");
      expect(await upgrade(app.port, `http://127.0.0.1:${app.port + 1}`, app.token)).toBe("403");
    } finally {
      await app.close();
    }
  });

  it("fails the upgrade when the daemon socket is missing", async () => {
    const missing = join(tmpdir(), `harness-web-missing-${Date.now()}.sock`);
    const app = await listenWebApp({ sockPath: missing, port: 0 });
    const socket = new WebSocket(`ws://127.0.0.1:${app.port}/kernel`);
    const outcome = await new Promise<string>((resolve) => {
      socket.addEventListener("open", () => resolve("open"));
      socket.addEventListener("error", () => resolve("error"));
      socket.addEventListener("close", () => resolve("close"));
    });
    socket.close();
    await app.close();
    expect(outcome).not.toBe("open");
  });
});
