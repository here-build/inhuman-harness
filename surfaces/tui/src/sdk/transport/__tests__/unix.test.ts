import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KERNEL_SCOPE_ID, projectScopeId } from "@inhuman.tools/harness-contract/schema";
import { KernelDocument, KernelRoot, ProjectDocument } from "@inhuman.tools/harness-model/kernel";
import { SessionDocument } from "@inhuman.tools/harness-model/session";
import {
  decodePlaneFrame,
  detachLocalPresence,
  destroyRoomConnection,
  encodeLocalAwarenessFrame,
  encodePlaneFrame,
  encodePresenceState,
  RoomConnection,
} from "@inhuman.tools/harness-peer";
import {
  CommitDiffShapeSource,
  commitScopeNodesInBatch,
  commitSessionNodesInBatch,
  MemoryKvStore,
} from "@inhuman.tools/scope-plane";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { daemonSocketPath, daemonTokenPath } from "@inhuman.tools/harness-commons/paths";
import { authorizedUnixWebSocket, harnessUpgradePath, openUnixRoom, RoomNotFound, type UnixRoomName } from "../unix.js";

describe("unix transport", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  it("clears default local state so presence query does not advertise an empty entry", () => {
    const doc = KernelDocument.create();
    const connection = new RoomConnection("ws://127.0.0.1:1", "kernel", doc, { connect: false });
    connection.awareness.setLocalState({ init: true });
    expect(encodeLocalAwarenessFrame(connection.awareness)).not.toBeNull();
    detachLocalPresence(connection);
    expect(connection.awareness.getLocalState()).toBeNull();
    expect(encodeLocalAwarenessFrame(connection.awareness)).toBeNull();
    connection.destroy();
    doc.destroy();
  });

  it("builds upgrade paths matching server routes without implicit create", () => {
    expect(harnessUpgradePath({ host: "kernel" })).toBe("/kernel");
    expect(harnessUpgradePath({ host: "project", path: "/tmp/work dir" })).toBe("/project?path=%2Ftmp%2Fwork+dir");
    expect(harnessUpgradePath({ host: "session", sessionId: "s-1" })).toBe("/session?sessionId=s-1");
    expect(harnessUpgradePath({ host: "session", sessionId: "s-1", path: "/tmp/p" })).toBe(
      "/session?sessionId=s-1&path=%2Ftmp%2Fp",
    );

    // @ts-expect-error "create" target was removed from UnixRoomName
    const legacyTarget: UnixRoomName = "create";
    expect(legacyTarget).toBe("create");
  });

  it("rejects invalid or removed room targets before dialing", async () => {
    const doc = KernelDocument.create();
    cleanups.push(() => doc.destroy());

    await expect(openUnixRoom("/tmp/missing.sock", "create" as unknown as UnixRoomName, {}, doc)).rejects.toThrow(
      /unsupported room target "create"/,
    );
    await expect(openUnixRoom("/tmp/missing.sock", "project", {}, doc)).rejects.toThrow(
      /openUnixRoom\(project\): path is required/,
    );
    await expect(openUnixRoom("/tmp/missing.sock", "session", {}, doc)).rejects.toThrow(
      /openUnixRoom\(session\): sessionId is required/,
    );
  });

  it("syncs kernel, project, and session rooms over pure WS with bearer auth and maps 404 to RoomNotFound", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-sdk-unix-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const socketPath = daemonSocketPath(root);
    const token = "unix-room-secret";
    writeFileSync(daemonTokenPath(root), `${token}\n`, { encoding: "utf8", mode: 0o600 });

    const kv = new MemoryKvStore();
    const shapeSource = new CommitDiffShapeSource(kv);
    cleanups.push(() => shapeSource[Symbol.dispose]());

    const kernelAuthor = KernelDocument.create(new KernelRoot({ kvs: { marker: "gpt-test" } }));
    const projectPath = join(root, "workspace");
    const projectAuthor = ProjectDocument.create(projectPath);
    const sessionAuthor = SessionDocument.create({ sessionId: "s-known", path: projectPath });
    cleanups.push(() => {
      kernelAuthor.destroy();
      projectAuthor.destroy();
      sessionAuthor.destroy();
    });

    await kv.batch((tx) => {
      commitScopeNodesInBatch(tx, KERNEL_SCOPE_ID, {
        rootId: kernelAuthor.root.uuid,
        revision: kernelAuthor.revision,
        upserts: kernelAuthor.toNodeRows(),
        replaceAll: true,
      });
      commitScopeNodesInBatch(tx, projectScopeId(projectPath), {
        rootId: projectAuthor.root.uuid,
        revision: projectAuthor.revision,
        upserts: projectAuthor.toNodeRows(),
        replaceAll: true,
      });
      commitSessionNodesInBatch(tx, "s-known", {
        rootId: sessionAuthor.root.uuid,
        revision: sessionAuthor.revision,
        upserts: sessionAuthor.toNodeRows(),
        replaceAll: true,
      });
    });

    const upgradeUrls: string[] = [];
    const seenFrames: Array<{ url: string; kind: string }> = [];
    const wss = new WebSocketServer({ noServer: true });
    wss.on("connection", (ws, req) => {
      const clientId = randomUUID();
      const reqUrl = req.url ?? "/";
      ws.on("message", (raw) => {
        const text = typeof raw === "string" ? raw : raw.toString();
        const frame = decodePlaneFrame(text);
        if (frame === null) return;
        seenFrames.push({ url: reqUrl, kind: frame.kind });
        switch (frame.kind) {
          case "shape/subscribe":
            shapeSource.subscribe(
              frame,
              (delta) => {
                if (ws.readyState === 1) ws.send(encodePlaneFrame(delta));
              },
              clientId,
            );
            break;
          case "shape/unsubscribe":
            shapeSource.unsubscribe(frame.subscriptionId, clientId);
            break;
          case "presence/query":
            ws.send(encodePresenceState([]));
            break;
          case "ping":
            ws.send(encodePlaneFrame({ kind: "pong", ts: frame.ts }));
            break;
          case "pong":
          case "presence/state":
          case "presence/update":
          case "shape/delta":
            break;
        }
      });
      ws.on("close", () => shapeSource.unsubscribeClient(clientId));
    });

    const server = createServer();
    server.on("upgrade", (req, socket, head) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const reqUrl = req.url ?? "/";
      upgradeUrls.push(reqUrl);
      const parsed = new URL(reqUrl, "http://localhost");
      if (parsed.pathname === "/session" && parsed.searchParams.get("sessionId") !== "s-known") {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const ws of wss.clients) ws.terminate();
          wss.close(() => server.close(() => resolve()));
        }),
    );

    const kDoc = KernelDocument.create();
    const kConn = await openUnixRoom(socketPath, "kernel", {}, kDoc);
    cleanups.push(() => {
      destroyRoomConnection(kConn);
      kDoc.destroy();
    });
    expect(kDoc.root.kvs.marker).toBe("gpt-test");

    const pDoc = ProjectDocument.create(projectPath);
    const pConn = await openUnixRoom(socketPath, "project", { path: projectPath }, pDoc);
    cleanups.push(() => {
      destroyRoomConnection(pConn);
      pDoc.destroy();
    });
    expect(pDoc.root.path).toBe(projectPath);

    const sDoc = SessionDocument.create({ sessionId: "s-known" });
    const sConn = await openUnixRoom(socketPath, "session", { sessionId: "s-known", path: projectPath }, sDoc);
    cleanups.push(() => {
      destroyRoomConnection(sConn);
      sDoc.destroy();
    });
    expect(sDoc.root.sessionId).toBe("s-known");
    expect(sDoc.root.path).toBe(projectPath);

    const missingDoc = SessionDocument.create({ sessionId: "s-missing" });
    cleanups.push(() => missingDoc.destroy());
    await expect(
      openUnixRoom(socketPath, "session", { sessionId: "s-missing" }, missingDoc, { reconnect: false }),
    ).rejects.toBeInstanceOf(RoomNotFound);

    expect(upgradeUrls).toEqual([
      harnessUpgradePath({ host: "kernel" }),
      harnessUpgradePath({ host: "project", path: projectPath }),
      harnessUpgradePath({ host: "session", sessionId: "s-known", path: projectPath }),
      harnessUpgradePath({ host: "session", sessionId: "s-missing" }),
    ]);
    expect(seenFrames.some((f) => f.kind === "shape/subscribe")).toBe(true);

    // Explicit token override on authorizedUnixWebSocket fails when wrong.
    const badStatus = await new Promise<number>((resolve, reject) => {
      const Ctor = authorizedUnixWebSocket(socketPath, (status) => resolve(status), "wrong-token");
      const ws = Ctor(`ws+unix://${socketPath}:/kernel`);
      ws.once("open", () => reject(new Error("expected 401 rejection")));
      ws.once("error", () => undefined);
    });
    expect(badStatus).toBe(401);
  });
});
