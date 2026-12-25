import { rowPairId } from "@inhuman.tools/harness-contract/schema";
import { DocumentContainer, Model, model, state } from "@inhuman.tools/model";
import { autorun } from "mobx";
import { describe, expect, it } from "vitest";

import {
  commitScopeNodesInBatch,
  commitSessionNodesInBatch,
  loadScopeNodesFromKv,
  loadSessionDocumentFromKv,
  upsertSessionEffectInBatch,
} from "../document-kv.js";
import { MemoryKvStore } from "../kv-store.js";
import { applyNodeShapeDelta, createLocalShapeTransport, LiveShape } from "../live-shape.js";
import { CommitDiffShapeSource } from "../shape-source.js";

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for predicate");
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

@model("test:kv:normalized-node")
class Node extends Model {
  @state accessor text = "";
  @state.ref accessor tail: Node | null = null;
}

@model("test:kv:session")
class SessionModel extends Model {
  @state accessor sessionId = "";
  @state accessor kernelId = "local";
  @state accessor projectId = "";
  @state accessor title = "";
  @state accessor running = false;
  @state accessor lastActiveAtMs = 0;

  applyRow(row: Record<string, unknown>): void {
    this.sessionId = String(row["sessionId"] ?? "");
    this.kernelId = String(row["kernelId"] ?? "local");
    this.projectId = String(row["projectId"] ?? "");
    this.title = String(row["title"] ?? "");
    this.running = row["running"] === true;
    this.lastActiveAtMs = Number(row["lastActiveAtMs"] ?? 0);
  }
}

describe("normalized KV documents, Electric folding, and CommitDiffShapeSource", () => {
  it("stores self-contained session_nodes, restores graph + runtime meta, and cascades deletes", async () => {
    const store = new MemoryKvStore();
    const text = "self-contained body ".repeat(50);

    for (const sessionId of ["a", "b"]) {
      let tail: Node | null = null;
      let rootNode: Node | null = null;
      for (let n = 0; n < 10; n++) {
        rootNode = new Node({ text, tail });
        tail = rootNode;
      }
      const doc = new DocumentContainer(rootNode!);
      const delta = doc.takeNodeDelta();
      await store.batch((tx) => {
        tx.set("sessions", { sessionId, createdAtMs: 1, lastActiveAtMs: 1 });
        commitSessionNodesInBatch(tx, sessionId, { ...delta, replaceAll: true });
      });
      doc.destroy();
    }

    const initialCount = await store.count("session_nodes");
    await store.batch((tx) => {
      upsertSessionEffectInBatch(tx, {
        sessionId: "a",
        effectKey: "cmd-1",
        kind: "command",
        phase: "committed",
        inputHash: "sha256:abc",
        outcomeJson: JSON.stringify({ ok: true, action: "mint", turnId: "t-1" }),
        revision: 1,
        createdAtMs: 2,
      });
    });

    const snapshot = await loadSessionDocumentFromKv(store, "a");
    if (snapshot === undefined) throw new Error("missing document");
    const restored = DocumentContainer.fromSnapshot<Node>(snapshot);

    await store.delete("sessions", "a");
    const afterDeleteA = await store.count("session_nodes");
    await store.delete("sessions", "b");
    const afterDeleteB = await store.count("session_nodes");

    expect({
      initialCount,
      restored: {
        textMatches: restored.root.text === text,
        tailMatches: restored.root.tail?.text === text,
        registrySize: restored.registry.size,
        cmdInputHash: (
          restored.getMetaMap("harness:session-commands").get("cmd-1") as { inputHash?: string } | undefined
        )?.inputHash,
      },
      afterDeleteA,
      afterDeleteB,
    }).toEqual({
      initialCount: 20,
      restored: { textMatches: true, tailMatches: true, registrySize: 10, cmdInputHash: "sha256:abc" },
      afterDeleteA: 10,
      afterDeleteB: 0,
    });

    restored.destroy();
    await store.close();
  });

  it("prunes detached entities in O(delta), folds reset/incremental deltas, and isolates multi-tenant subscriptions", async () => {
    const store = new MemoryKvStore();
    const hub = new CommitDiffShapeSource(store);

    const prior = new Node({ text: "old" });
    const current = new Node({ text: "new", tail: prior });
    const doc = new DocumentContainer(current);
    await store.batch((tx) => {
      tx.set("sessions", { sessionId: "s1", createdAtMs: 1, lastActiveAtMs: 1 });
      commitSessionNodesInBatch(tx, "s1", doc.takeNodeDelta());
    });
    const nodesBeforePrune = await store.count("session_nodes");

    const replica = new DocumentContainer(new Node());
    const replicaShell = replica.root;
    const shape = new LiveShape(
      "session_nodes",
      { sessionId: "s1" },
      "id",
      undefined,
      createLocalShapeTransport(hub, "client-1"),
      {
        onDelta: (delta) => applyNodeShapeDelta(replica, delta),
      },
    );
    await shape.ready();
    const initialReplica = {
      sameShell: replica.root === replicaShell,
      text: replica.root.text,
      tail: replica.root.tail?.text,
    };

    const clientAEvents: number[] = [];
    const clientBEvents: number[] = [];
    const unsubA = hub.subscribe(
      { kind: "shape/subscribe", subscriptionId: "shared-sub-id", lane: "scope_nodes", params: { scopeId: "kernel" } },
      (d) => clientAEvents.push(d.upserts.length),
      "client-a",
    );
    const unsubB = hub.subscribe(
      { kind: "shape/subscribe", subscriptionId: "shared-sub-id", lane: "scope_nodes", params: { scopeId: "kernel" } },
      (d) => clientBEvents.push(d.upserts.length),
      "client-b",
    );
    await waitFor(() => clientAEvents.length === 1 && clientBEvents.length === 1);
    const activeSubs = hub.subscriptionCount;

    const kernelDoc = new DocumentContainer(new Node({ text: "kernel-root" }));
    await store.batch((tx) => commitScopeNodesInBatch(tx, "kernel", kernelDoc.takeNodeDelta()));
    await waitFor(() => clientAEvents.length === 2 && clientBEvents.length === 2);

    current.tail = null;
    await store.batch((tx) => commitSessionNodesInBatch(tx, "s1", doc.takeNodeDelta()));
    await waitFor(() => replica.root.tail === null);
    const nodesAfterPrune = await store.count("session_nodes");

    // Manual reset & incremental shape/delta frame application into LiveShape + DocumentContainer.
    const manualSource = new DocumentContainer(new Node({ text: "electric-v1", tail: new Node({ text: "child-v1" }) }));
    const manualInitial = manualSource.takeNodeDelta();
    const manualReplica = new DocumentContainer(new Node());
    const manualShape = new LiveShape<string, Record<string, unknown>>((row) => row.id, {
      onDelta: (delta) => applyNodeShapeDelta(manualReplica, delta),
    });
    const readyPromise = manualShape.ready();
    const upToDateBefore = manualShape.upToDate;
    manualShape.applyFrame({
      kind: "shape/delta",
      subscriptionId: manualShape.subscriptionId,
      offset: 1,
      reset: true,
      upserts: manualInitial.upserts.map((row) => ({
        id: rowPairId("sess-e", row.uuid),
        sessionId: "sess-e",
        nodeId: row.uuid,
        tag: row.tag,
        isRoot: row.uuid === manualInitial.rootId,
        revision: manualInitial.revision,
        rowJson: JSON.stringify(row),
      })),
      deletes: [],
    });
    await readyPromise;
    const manualV1 = {
      upToDate: manualShape.upToDate,
      text: manualReplica.root.text,
      tail: manualReplica.root.tail?.text,
    };

    manualSource.root.tail = null;
    manualSource.root.text = "electric-v2";
    const manualUpdated = manualSource.takeNodeDelta();
    manualShape.applyFrame({
      kind: "shape/delta",
      subscriptionId: manualShape.subscriptionId,
      offset: 2,
      reset: true,
      upserts: [
        {
          id: rowPairId("sess-e", manualUpdated.upserts[0]!.uuid),
          sessionId: "sess-e",
          nodeId: manualUpdated.upserts[0]!.uuid,
          tag: manualUpdated.upserts[0]!.tag,
          isRoot: true,
          revision: manualUpdated.revision,
          rowJson: JSON.stringify(manualUpdated.upserts[0]!),
        },
      ],
      deletes: [],
    });

    // Multi-tenant active_sessions + scope_nodes isolation.
    await store.batch((tx) => {
      tx.set("sessions", {
        sessionId: "ta-p1",
        kernelId: "tenant-a",
        projectId: "proj-1",
        running: true,
        createdAtMs: 1,
        lastActiveAtMs: 100,
      });
      tx.set("sessions", {
        sessionId: "tb-p1",
        kernelId: "tenant-b",
        projectId: "proj-1",
        running: true,
        createdAtMs: 1,
        lastActiveAtMs: 100,
      });
      commitScopeNodesInBatch(
        tx,
        "kernel",
        {
          rootId: "r-a",
          revision: 1,
          upserts: [
            {
              uuid: "r-a",
              tag: "KernelRoot",
              columns: {},
              state: { model: "alpha" },
              refs: {},
              refLists: {},
              children: {},
              childLists: {},
              childRecords: {},
            },
          ],
          replaceAll: true,
        },
        "tenant-a",
      );
    });
    const tenantShape = new LiveShape(
      "active_sessions",
      { kernelId: "tenant-a", projectId: "proj-1" },
      "sessionId",
      SessionModel,
      createLocalShapeTransport(hub),
    );
    const stopAutorun = autorun(() => {
      void tenantShape.list;
    });
    await tenantShape.ready();
    const initialActive = tenantShape.list.map((s) => s.sessionId);

    await store.set("sessions", {
      sessionId: "ta-p1-ask",
      kernelId: "tenant-a",
      projectId: "proj-1",
      running: false,
      createdAtMs: 2,
      lastActiveAtMs: 200,
    });
    await store.set("pending_approvals", {
      approvalId: "ask-1",
      kernelId: "tenant-a",
      sessionId: "ta-p1-ask",
      turnId: "t1",
      kind: "ask",
      object: "tool",
      summary: "approve",
      createdAtMs: 201,
    });
    await waitFor(() => tenantShape.rows.has("ta-p1-ask"));

    expect({
      pruningAndSubs: {
        nodesBeforePrune,
        initialReplica,
        activeSubs,
        clientAEvents,
        clientBEvents,
        nodesAfterPrune,
        replicaSizeAfterPrune: replica.registry.size,
      },
      manualFolding: {
        upToDateBefore,
        manualV1,
        v2Rows: manualShape.rows.size,
        v2Text: manualReplica.root.text,
        v2Tail: manualReplica.root.tail,
        v2RegistrySize: manualReplica.registry.size,
      },
      multiTenant: {
        initialActive,
        includesAskSession: tenantShape.rows.has("ta-p1-ask"),
        leaksTenantB: tenantShape.rows.has("tb-p1"),
        tenantAScopeRoot: (await loadScopeNodesFromKv(store, "kernel", "tenant-a"))?.rootId,
        tenantBScopeRoot: await loadScopeNodesFromKv(store, "kernel", "tenant-b"),
      },
    }).toEqual({
      pruningAndSubs: {
        nodesBeforePrune: 2,
        initialReplica: { sameShell: true, text: "new", tail: "old" },
        activeSubs: 3,
        clientAEvents: [0, 1],
        clientBEvents: [0, 1],
        nodesAfterPrune: 1,
        replicaSizeAfterPrune: 1,
      },
      manualFolding: {
        upToDateBefore: false,
        manualV1: { upToDate: true, text: "electric-v1", tail: "child-v1" },
        v2Rows: 1,
        v2Text: "electric-v2",
        v2Tail: null,
        v2RegistrySize: 1,
      },
      multiTenant: {
        initialActive: ["ta-p1"],
        includesAskSession: true,
        leaksTenantB: false,
        tenantAScopeRoot: "r-a",
        tenantBScopeRoot: undefined,
      },
    });

    stopAutorun();
    tenantShape.dispose();
    manualShape.dispose();
    manualReplica.destroy();
    manualSource.destroy();
    unsubA();
    unsubB();
    shape.dispose();
    replica.destroy();
    kernelDoc.destroy();
    doc.destroy();
    hub[Symbol.dispose]();
    await store.close();
  });
});
