import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chdir } from "node:process";

import { isRpcContractError } from "@inhuman.tools/harness-peer/client";
import type { ConnectionRow, SessionRow } from "@inhuman.tools/harness-contract/schema";
import { KERNEL_DOC_GUID, SessionDocument } from "@inhuman.tools/harness-model";
import { destroyRoomConnection, RoomConnection, waitForSync } from "@inhuman.tools/harness-peer";
import { authorizedUnixWebSocket, Client, createUnixRpc, RestoreNotFound } from "@inhuman.tools/harness-tui/sdk";
import { daemonSocketPath, readDaemonTokenForSocket } from "@inhuman.tools/harness-commons/paths";
import { LiveShape } from "@inhuman.tools/scope-plane";
import { readJson } from "fs-extra";
import { when } from "mobx";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { HarnessDaemon } from "../daemon/server/HarnessDaemon.js";
import { listenCompat } from "../testkit/compat-server.js";
import { sequenceReply } from "../testkit/sequence-provider.js";

const REPLICA_MS = 5_000;

describe("Client", () => {
  it("Client lifecycle: start/connect/restore/kernel/rpc, createUnixRpc, LiveShape lanes, reconnect, catalog, restart", async () => {
    const kernel = realpathSync(mkdtempSync(join(tmpdir(), "harness-client-kernel-")));
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "harness-client-workspace-")));
    const other = realpathSync(mkdtempSync(join(tmpdir(), "harness-client-restore-o-")));
    const here = process.cwd();
    const compat = await listenCompat({ models: [{ id: "m1" }], reply: sequenceReply });
    const daemon = new HarnessDaemon(kernel);
    await daemon.listen();
    const started = await Client.start(kernel, workspace);
    try {
      expect({
        sessionPath: started.sessionRoot.path,
        sessionRootId: started.sessionRoot.sessionId,
        projectPath: started.projectDoc.root.path,
        kernelGuid: started.kernelDoc.guid,
        minted: started.sessionId.length > 0,
      }).toEqual({
        sessionPath: workspace,
        sessionRootId: started.sessionId,
        projectPath: workspace,
        kernelGuid: KERNEL_DOC_GUID,
        minted: true,
      });

      const project = await daemon.project(workspace);
      const session = project.sessions[started.sessionId];
      if (session === undefined) throw new Error("missing session");
      expect({
        viaProject: session.project === project,
        viaKernel: session.kernel === (await daemon.kernel()),
        guid: started.sessionDoc.guid,
        uuid: started.sessionDoc.root.uuid,
      }).toEqual({
        viaProject: true,
        viaKernel: true,
        guid: session.doc.guid,
        uuid: session.doc.root.uuid,
      });

      {
        await using connected = await Client.connect(kernel, workspace, started.sessionId);
        expect({ id: connected.sessionId, path: connected.sessionRoot.path }).toEqual({
          id: started.sessionId,
          path: workspace,
        });

        const provider = started.sessionProvider;
        if (provider === null) throw new Error("missing session provider");
        expect({
          sessionId: provider.params.sessionId,
          sessions: Object.keys(project.sessions),
        }).toEqual({
          sessionId: started.sessionId,
          sessions: [started.sessionId],
        });

        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("reconnect sync timeout")), 10_000);
          const onSync = (state: boolean): void => {
            if (!state) return;
            provider.off("sync", onSync);
            clearTimeout(timer);
            resolve();
          };
          provider.on("sync", onSync);
          provider.disconnect();
          provider.connect();
        });
        expect({ sessions: Object.keys(project.sessions) }).toEqual({ sessions: [started.sessionId] });

        await expect(started.patchSettings({ context: "after-1" })).resolves.toEqual({ ok: true });
        await when(
          () => started.sessionRoot.kvs.context === "after-1" && started.kernelView?.kvs.context === "after-1",
          { timeout: REPLICA_MS },
        );
        expect({
          owner: session.root.kvs.context,
          replica: started.sessionRoot.kvs.context,
          kernel: started.kernelView?.kvs.context,
        }).toEqual({ owner: "after-1", replica: "after-1", kernel: "after-1" });

        session.root.applyKvs([{ form: "kv-set", key: "from-owner", value: "yes" }]);
        await when(() => started.sessionRoot.kvs["from-owner"] === "yes", { timeout: REPLICA_MS });
        expect({ replica: started.sessionRoot.kvs["from-owner"] }).toEqual({ replica: "yes" });

        const missingErr = await started.runtime.sessions
          .rename({ sessionId: "nope", title: "x" })
          .catch((error: unknown) => error);
        expect(isRpcContractError(missingErr)).toBe(true);
        expect(missingErr).toMatchObject({ code: "NOT_FOUND" });

        const adopted = await started.control.connections.create({
          source: { kind: "driver", driver: "openai-compat" },
          name: "Work",
          settings: { baseUrl: "http://127.0.0.1:1234/v1" },
          secrets: { apiKey: "k-work" },
        });
        expect(adopted).toEqual({ status: "done", result: { connectionId: "work" } });

        await using kernelHandle = await Client.kernel(kernel);
        const connectionsShape = new LiveShape<string, ConnectionRow>(
          "connections",
          {},
          "id",
          undefined,
          {
            subscribe: (frame, onDelta) =>
              kernelHandle.subscribeLane(
                {
                  subscriptionId: frame.subscriptionId,
                  lane: "connections",
                  params: {},
                  ...(frame.offset === undefined ? {} : { offset: frame.offset }),
                },
                onDelta,
              ),
          },
          { onDelta: () => undefined },
        );
        const recentShape = new LiveShape<string, SessionRow>(
          "recent_sessions",
          { limit: 20 },
          "sessionId",
          undefined,
          {
            subscribe: (frame, onDelta) =>
              kernelHandle.subscribeLane(
                {
                  subscriptionId: frame.subscriptionId,
                  lane: "recent_sessions",
                  params: { limit: 20 },
                  ...(frame.offset === undefined ? {} : { offset: frame.offset }),
                },
                onDelta,
              ),
          },
          { onDelta: () => undefined },
        );
        try {
          await Promise.all([connectionsShape.ready(), recentShape.ready()]);
          const findWorkConn = () => connectionsShape.list.find((row) => row.connectionId === "work");
          await when(() => findWorkConn() !== undefined && recentShape.has(started.sessionId), {
            timeout: REPLICA_MS,
          });
          await when(
            () =>
              kernelHandle.kernelView?.sessionsById[started.sessionId] != null &&
              kernelHandle.kernelView.connections.work?.name === "Work",
            { timeout: REPLICA_MS },
          );
          expect({
            adopted,
            file: await readJson(join(kernel, "config.json")),
            laneConn: findWorkConn(),
            replicaName: kernelHandle.kernelView?.connections.work?.name,
            glanced: kernelHandle.kernelView?.sessionsById[started.sessionId] != null,
            recentSession: recentShape.get(started.sessionId)?.sessionId,
          }).toMatchObject({
            adopted: { status: "done", result: { connectionId: "work" } },
            file: { connections: { work: { driver: "openai-compat", name: "Work" } } },
            laneConn: { connectionId: "work", name: "Work", driver: "openai-compat" },
            replicaName: "Work",
            glanced: true,
            recentSession: started.sessionId,
          });
        } finally {
          connectionsShape.dispose();
          recentShape.dispose();
        }

        // Client.rpc and createUnixRpc execute HTTP oRPC v2 without opening any WebSocket room.
        const socketPath = daemonSocketPath(kernel);
        await using rpcOnly = await Client.rpc(kernel);
        const unixRpc = createUnixRpc(socketPath);
        await expect(rpcOnly.control.kernel.patchConfig({ hideFloorTools: true })).resolves.toEqual({ ok: true });
        await expect(
          unixRpc.runtime.sessions.rename({ sessionId: started.sessionId, title: "via-unix-rpc" }),
        ).resolves.toEqual({ title: "via-unix-rpc" });
        await when(() => started.sessionRoot.title === "via-unix-rpc", { timeout: REPLICA_MS });
        expect((await rpcOnly.fetchAsset(started.sessionId, "blobs", "0".repeat(64))).status).toBe(404);

        const sessionId = started.sessionId;
        const unknownId = randomUUID();
        const attachedDoc = SessionDocument.create({ sessionId });
        const attachedProvider = new RoomConnection(`ws+unix://${socketPath}:`, "session", attachedDoc, {
          WebSocketPolyfill: authorizedUnixWebSocket(socketPath) as unknown as typeof globalThis.WebSocket,
          params: { sessionId },
        });
        await waitForSync(attachedProvider, "session", 8000);
        try {
          const token = readDaemonTokenForSocket(socketPath);
          const ghost = new WebSocket(`ws+unix://${socketPath}:/session?sessionId=${unknownId}`, {
            headers: { authorization: `Bearer ${token}` },
          });
          await expect(
            new Promise<void>((resolve, reject) => {
              ghost.once("open", () => resolve());
              ghost.once("error", (error) => reject(error));
            }),
          ).rejects.toThrow();
          ghost.close();
          const replica = attachedDoc;
          const host = await daemon.kernel();
          expect({
            path: replica.root.path,
            id: replica.root.sessionId,
            guid: replica.guid,
            restored: (await daemon.attachSession(sessionId))?.sessionId,
            unknownLive: host.sessionDoc(unknownId) != null,
            sessions: Object.keys(project.sessions),
            membership: unknownId in project.root.sessions,
          }).toEqual({
            path: workspace,
            id: sessionId,
            guid: `harness:session:${sessionId}`,
            restored: sessionId,
            unknownLive: false,
            sessions: [sessionId],
            membership: false,
          });
        } finally {
          destroyRoomConnection(attachedProvider);
          attachedDoc.destroy();
        }

        expect({
          known: await Client.sessionExists(kernel, sessionId),
          unknown: await Client.sessionExists(kernel, randomUUID()),
        }).toEqual({ known: true, unknown: false });

        chdir(other);
        try {
          await using restored = await Client.restore(kernel, sessionId);
          expect({
            id: restored.sessionId,
            path: restored.sessionRoot.path,
            project: restored.projectPath,
          }).toEqual({
            id: sessionId,
            path: workspace,
            project: workspace,
          });

          const ghost = randomUUID();
          await expect(Client.restore(kernel, ghost)).rejects.toBeInstanceOf(RestoreNotFound);
          expect({ exists: await Client.sessionExists(kernel, ghost) }).toEqual({ exists: false });

          await using minted = await Client.connect(kernel, workspace, ghost);
          expect({
            id: minted.sessionId,
            membership: ghost in project.root.sessions,
          }).toEqual({ id: ghost, membership: true });
        } finally {
          chdir(here);
        }

        await using b = await Client.start(kernel, workspace);
        await started.control.connections.create({
          source: { kind: "driver", driver: "openai-compat" },
          name: "Catalog",
          settings: { baseUrl: compat.baseUrl },
          secrets: { apiKey: "k-cat" },
        });
        const catalogSession = project.sessions[started.sessionId];
        if (catalogSession === undefined) throw new Error("missing session");
        void catalogSession.orchestrator.ensure("catalog");
        const owner = await daemon.kernel();
        await when(() => owner.doc.root.connections.catalog?.live.models?.[0] === "m1", { timeout: REPLICA_MS });
        const catalogModelsOf = (client: Client): unknown => client.kernelView?.connections.catalog?.live.models;
        await when(
          () => Array.isArray(catalogModelsOf(started)) && (catalogModelsOf(started) as unknown[])[0] === "m1",
          { timeout: REPLICA_MS },
        );
        await when(() => Array.isArray(catalogModelsOf(b)) && (catalogModelsOf(b) as unknown[])[0] === "m1", {
          timeout: REPLICA_MS,
        });
        expect({
          a: catalogModelsOf(started),
          b: catalogModelsOf(b),
        }).toEqual({ a: ["m1"], b: ["m1"] });
      }

      await daemon[Symbol.asyncDispose]();
      const again = new HarnessDaemon(kernel);
      await again.listen();
      try {
        await expect(started.patchSettings({ context: "restart-2" })).resolves.toEqual({ ok: true });
        await when(() => started.sessionRoot.kvs.context === "restart-2", { timeout: 10_000 });
        expect({ after: started.sessionRoot.kvs.context }).toEqual({ after: "restart-2" });
      } finally {
        await again[Symbol.asyncDispose]();
      }
    } finally {
      await started[Symbol.asyncDispose]();
      await compat.close();
      chdir(here);
      rmSync(kernel, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  }, 60_000);
});
