import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import { Server } from "node:http";

import { createAdaptorServer } from "@hono/node-server";
import { DEFAULT_MAX_BATCH_BYTES } from "@inhuman.tools/chunked-websocket";
import { AsyncDisposableClass, disposableGuard } from "@inhuman.tools/harness-commons";
import { fail, step } from "@inhuman.tools/harness-commons/diagnostics";
import { daemonSocketPath, daemonTokenPath } from "@inhuman.tools/harness-commons/paths";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { WebSocketServer } from "ws";

import type { HarnessDaemon } from "./HarnessDaemon.js";
import { handleUhpRequest } from "../../rpc/uhp-routes.js";
import type { PlaneHost } from "../../transport/plane-host.js";
import { classifyPublicUpgrade, UPGRADE_NOT_FOUND, UPGRADE_ROUTE_FAILED } from "../../transport/routes.js";
import { errnoCode } from "../../util/errno.js";
import type { KernelDaemon } from "../kernel/KernelDaemon.js";

const MAX_RPC_BODY_BYTES = 24 * 1024 * 1024;
const MAX_ATTACHMENT_UPLOAD_BODY_BYTES = 52 * 1024 * 1024;
const ATTACHMENT_UPLOAD_PATH_RE = /^\/rpc\/runtime\/sessions\/[^/]+\/attachments$/;

function createUpgradeHttpServer(
  isLocalBearer: (token: string | undefined) => boolean,
  isRemoteBearer: (token: string | undefined) => boolean,
  getKernel: () => Promise<KernelDaemon>,
): Server {
  const app = new Hono();
  app.use(
    "/rpc/*",
    bodyLimit({
      maxSize: MAX_ATTACHMENT_UPLOAD_BODY_BYTES,
      onError: (c) => c.json({ error: "request body exceeds limit" }, 413),
    }),
    async (c, next) => {
      if (ATTACHMENT_UPLOAD_PATH_RE.test(c.req.path)) {
        await next();
        return;
      }
      return bodyLimit({
        maxSize: MAX_RPC_BODY_BYTES,
        onError: (ctx) => ctx.json({ error: "request body exceeds limit" }, 413),
      })(c, next);
    },
  );
  app.all("/rpc/*", async (c) => {
    const presented = bearerTokenOf(c.req.header("authorization"));
    const isLocal = isLocalBearer(presented);
    const isRemote = !isLocal && isRemoteBearer(presented);
    if (!isLocal && !isRemote) {
      return c.json({ defined: true, code: "UNAUTHORIZED", status: 401, message: "Unauthorized" }, 401);
    }
    const kernel = await getKernel();
    const response = await kernel.handleRpcRequest(c.req.raw, {
      requestId: randomUUID(),
      contour: "local",
      remote: isRemote,
      principal: { tenantId: "local", kernelId: kernel.kernelId, role: "operator" },
    });
    return response ?? c.json({ error: "not found" }, 404);
  });
  app.use(
    "/uhp/v1/*",
    bodyLimit({
      maxSize: MAX_RPC_BODY_BYTES,
      onError: (c) => c.json({ error: "request body exceeds limit" }, 413),
    }),
  );
  app.all("/uhp/v1/*", async (c) => {
    const presented = bearerTokenOf(c.req.header("authorization"));
    const isLocal = isLocalBearer(presented);
    const isRemote = !isLocal && isRemoteBearer(presented);
    if (!isLocal && !isRemote) {
      return c.json({ defined: true, code: "UNAUTHORIZED", status: 401, message: "Unauthorized" }, 401);
    }
    const kernel = await getKernel();
    return await handleUhpRequest(kernel, c.req.raw, {
      requestId: randomUUID(),
      contour: "local",
      remote: isRemote,
      principal: { tenantId: "local", kernelId: kernel.kernelId, role: "operator" },
    });
  });
  app.on(["GET", "HEAD"], "/assets/*", async (c) => {
    const presented = bearerTokenOf(c.req.header("authorization"));
    if (!isLocalBearer(presented) && !isRemoteBearer(presented)) {
      return c.json({ defined: true, code: "UNAUTHORIZED", status: 401, message: "Unauthorized" }, 401);
    }
    const kernel = await getKernel();
    return await kernel.handleAssetRequest(c.req.raw);
  });
  app.all("*", (c) => c.text("upgrade required", 426));
  const server = createAdaptorServer({ fetch: app.fetch, hostname: "localhost" });
  if (!(server instanceof Server)) {
    throw new TypeError("Expected HTTP/1.1 Server from createAdaptorServer");
  }
  return server;
}

function bearerTokenOf(header: string | undefined): string | undefined {
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function safeEqualToken(candidate: string | undefined, expected: string): boolean {
  if (candidate === undefined || candidate === "") return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class HTTPServer extends AsyncDisposableClass {
  private readonly server: Server;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: DEFAULT_MAX_BATCH_BYTES });
  readonly #localToken = randomBytes(32).toString("hex");
  readonly #remoteToken = randomBytes(32).toString("hex");
  #tokenPath: string | null = null;
  #listening = false;

  get localToken(): string {
    return this.#localToken;
  }

  get remoteToken(): string {
    return this.#remoteToken;
  }

  constructor(private readonly harnessDaemon: HarnessDaemon) {
    super();
    this.server = createUpgradeHttpServer(
      (token) => safeEqualToken(token, this.#localToken),
      (token) => safeEqualToken(token, this.#remoteToken),
      () => this.harnessDaemon.kernel(),
    );
    this.server.on("upgrade", async (request, socket, head) => {
      const url = request.url ?? "/";
      let gone = false;
      socket.on("error", () => {
        gone = true;
      });
      socket.once("close", () => {
        gone = true;
      });

      const refuse = (status: number, reason: string): void => {
        if (gone || socket.destroyed) return;
        socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      };

      try {
        const presented = bearerTokenOf(request.headers.authorization);
        const isLocal = safeEqualToken(presented, this.#localToken);
        const isRemote = !isLocal && safeEqualToken(presented, this.#remoteToken);
        if (!isLocal && !isRemote) {
          refuse(401, "Unauthorized");
          return;
        }
        const remote = isRemote;
        const classified = classifyPublicUpgrade(url);
        switch (classified.action) {
          case "refuse":
            refuse(classified.status, classified.reason);
            break;
          case "open": {
            // Existing identity: this process attaches the LiveShape / presence plane.
            const key = classified.key;
            let host: PlaneHost | undefined;
            if (key.kind === "kernel") {
              host = await this.harnessDaemon.kernel();
            } else if (key.kind === "projects") {
              if (remote && !(await this.harnessDaemon.kernel()).hasProject(key.id)) {
                refuse(UPGRADE_NOT_FOUND, "not found");
                break;
              }
              host = await this.harnessDaemon.project(key.id);
            } else {
              host = await this.harnessDaemon.attachSession(key.id);
            }
            if (host == null) {
              refuse(UPGRADE_NOT_FOUND, "not found");
              break;
            }
            if (gone || socket.destroyed) break;
            host.accept(socket, request, head, this.wss, { remote });
            break;
          }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : "route failed";
        step(`upgrade failed ${url} ${reason}`);
        refuse(UPGRADE_ROUTE_FAILED, reason);
      }
    });
  }

  /** Bound unix path. An address object would mean TCP, which this server does not bind. */
  endpoint(): string | null {
    const address = this.server.address();
    return typeof address === "string" ? address : null;
  }

  @disposableGuard
  async listen(): Promise<void> {
    if (this.#listening) {
      return;
    }
    this.#listening = true;
    await mkdir(this.harnessDaemon.root, { recursive: true, mode: 0o700 });
    const rootDir = await realpath(this.harnessDaemon.root);
    await chmod(rootDir, 0o700);
    const tokenPath = daemonTokenPath(rootDir);
    await writeFile(tokenPath, `${this.#localToken}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(tokenPath, 0o600);
    this.#tokenPath = tokenPath;
    const path = daemonSocketPath(rootDir);
    const maxSocketBytes = process.platform === "darwin" ? 103 : 107;
    const socketBytes = Buffer.byteLength(path);
    if (socketBytes > maxSocketBytes) {
      throw new Error(
        `daemon socket path exceeds ${maxSocketBytes}-byte OS limit (${socketBytes} bytes): ${path}; pass --kernel with a shorter path`,
      );
    }
    try {
      await unlink(path);
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw error;
    }

    step(`sock bind ${path}`);
    await new Promise<void>((resolve, reject) => {
      const onListenError = (error: Error): void => {
        reject(error);
      };
      this.server.once("error", onListenError);
      this.server.listen(path, () => {
        this.server.off("error", onListenError);
        resolve();
      });
    });
    // The socket peer is the approval authority: restrict it to the owning
    // user immediately after bind, before any client can attach.
    await chmod(path, 0o600);
    step(`sock ready ${path}`);

    this.server.on("error", (error) => {
      fail("sock", error);
      void this[Symbol.asyncDispose]();
    });
  }

  protected override async disposeAsync(): Promise<void> {
    const wasListening = this.#listening;
    this.#listening = false;
    const tokenPath = this.#tokenPath;
    this.#tokenPath = null;
    if (tokenPath !== null) {
      await unlink(tokenPath).catch(() => undefined);
    }
    if (!wasListening && !this.server.listening) return;
    await new Promise<void>((resolve) => {
      for (const client of this.wss.clients) client.terminate();
      this.wss.close(() => {
        if (this.server.listening) {
          this.server.close(() => resolve());
          this.server.closeAllConnections?.();
        } else {
          resolve();
        }
      });
    });
  }
}
