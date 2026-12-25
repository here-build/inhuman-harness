/**
 * SQLite/runtime durability integration: node checkpoints (delayed-ack deltas,
 * detached-node reattachment, overlapping flushSession / stale checkpoints),
 * cold-to-warm restore, read-only failure retention, multi-runtime isolation,
 * and pending_approvals projection.
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prompt } from "@inhuman.tools/harness-commons";
import {
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  SkillSpec,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import {
  commitSessionNodesInBatch,
  loadSessionNodesFromKv,
  loadSessionRuntimeMetaFromKv,
} from "@inhuman.tools/scope-plane";
import { createSharedPgliteKvStore } from "@inhuman.tools/scope-plane-postgres/pglite";
import { SessionRuntime } from "@inhuman.tools/turn/session-runtime";
import { runInAction } from "mobx";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { KernelDaemon } from "../kernel/KernelDaemon.js";
import { ProjectDaemon } from "../project/ProjectDaemon.js";

async function tempDir(label: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), `harness-i1-${label}-`)));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("local SQLite/runtime integration", () => {
  it("defers catalog activation, round-trips sessions/overviews through SQLite, retains dirty nodes on failed flush, and tears down awareness", async () => {
    const system = await tempDir("lifecycle-k");
    const workspace = await tempDir("lifecycle-p");

    const kernel = new KernelDaemon(system);
    const beforeReady = {
      activated: kernel.runtime.activated,
      host: kernel.catalog.connectionHost,
    };
    await kernel.ready;
    const afterReady = {
      activated: kernel.runtime.activated,
      host: kernel.catalog.connectionHost === undefined ? "missing" : "bound",
    };

    const project = new ProjectDaemon(kernel, workspace);
    await project.ready;
    const session = await project.session("s1");
    await session.park();
    session.root.applyKvs([{ form: "kv-set", key: "mark", value: "hello" }]);
    const seated = await project.session("seated");
    seated.root.agent.spec.resident = true;
    await kernel.flushSession(session.doc);
    await kernel.flushSession(seated.doc);
    await kernel.flushKernel();
    const overviewBeforeDispose = kernel.doc.root.sessions.seated?.resident;

    // Failed flush on read-only DB throws, leaves PGlite at "hello", and keeps dirty nodes uncommitted so later flush recovers them.
    const lockSpy = vi.spyOn(kernel.db, "batch").mockRejectedValue(new Error("database is read-only"));
    session.root.applyKvs([{ form: "kv-set", key: "mark", value: "dirty" }]);
    const failedFlush = await kernel.flushSession(session.doc).then(
      () => false,
      () => true,
    );
    const loadedWhileReadOnly = await loadSessionNodesFromKv(kernel.db, "s1");
    const persistedDuringFailure =
      loadedWhileReadOnly === undefined
        ? undefined
        : (() => {
            const snap = SessionDocument.fromNodeRows(loadedWhileReadOnly.rows, {
              rootId: loadedWhileReadOnly.rootId,
              sessionId: "s1",
              revision: loadedWhileReadOnly.revision,
            });
            const value = snap.root.kvs.mark;
            snap.destroy();
            return value;
          })();
    lockSpy.mockRestore();
    const dirtyState = {
      failedFlush,
      persistedDuringFailure,
      mark: session.root.kvs.mark,
      loaded: kernel.sessionDoc("s1") === session.doc,
      dirty: session.doc.peekNodeDelta().upserts.length > 0,
    };

    // Dropping ProjectDaemon keeps awareness pinned until KernelDaemon teardown stops it.
    const awareness = project.doc.awareness;
    const doc = project.doc;
    let awarenessStopped = false;
    awareness.on("destroy", () => {
      awarenessStopped = true;
    });
    project[Symbol.dispose]();
    const afterProjectDispose = { awarenessDoc: awareness.doc === doc, stopped: awarenessStopped };
    await kernel[Symbol.asyncDispose]();
    const afterKernelDispose = awarenessStopped;

    // Cold restore: sessionDoc does not intern cold session; acquireSession hydrates persisted snapshot without SessionDaemon.
    const restored = new KernelDaemon(system);
    onTestFinished(() => restored[Symbol.dispose]());
    await restored.ready;
    const beforeAcquire = {
      doc: restored.sessionDoc("s1"),
      live: restored.liveSession("s1"),
      overviewResident: restored.doc.root.sessions.seated?.resident,
      overviewIds: Object.keys(restored.doc.root.sessions).toSorted(),
    };
    const acquired = await restored.acquireSession("s1");

    expect({
      beforeReady,
      afterReady,
      overviewBeforeDispose,
      dirtyState,
      afterProjectDispose,
      afterKernelDispose,
      beforeAcquire,
      acquired: {
        id: acquired?.root.sessionId,
        mark: acquired?.root.kvs.mark,
        live: restored.liveSession("s1"),
        loaded: restored.sessionDoc("s1") === acquired,
      },
    }).toEqual({
      beforeReady: { activated: false, host: undefined },
      afterReady: { activated: true, host: "bound" },
      overviewBeforeDispose: true,
      dirtyState: {
        failedFlush: true,
        persistedDuringFailure: "hello",
        mark: "dirty",
        loaded: true,
        dirty: true,
      },
      afterProjectDispose: { awarenessDoc: true, stopped: false },
      afterKernelDispose: true,
      beforeAcquire: { doc: undefined, live: undefined, overviewResident: true, overviewIds: ["s1", "seated"] },
      acquired: { id: "s1", mark: "dirty", live: undefined, loaded: true },
    });
  });

  it("keeps two KernelDaemon runtime instances fully isolated", async () => {
    const workspace = await tempDir("shared-ws");
    const k1 = new KernelDaemon(await tempDir("iso-a"));
    const k2 = new KernelDaemon(await tempDir("iso-b"));
    onTestFinished(() => {
      k1[Symbol.dispose]();
      k2[Symbol.dispose]();
    });
    await Promise.all([k1.ready, k2.ready]);
    const p1 = new ProjectDaemon(k1, workspace);
    const p2 = new ProjectDaemon(k2, workspace);
    await Promise.all([p1.ready, p2.ready]);
    const s1 = await p1.session("same");
    const s2 = await p2.session("same");
    s1.root.applyKvs([{ form: "kv-set", key: "mark", value: "left" }]);
    s2.root.applyKvs([{ form: "kv-set", key: "mark", value: "right" }]);
    expect({
      sameDoc: s1.doc === s2.doc,
      k1SeesK2: k1.sessionDoc("same") === s2.doc,
      k2SeesK1: k2.sessionDoc("same") === s1.doc,
      loadedSameDoc: k1.sessionDoc("same") === k2.sessionDoc("same"),
      marks: [s1.root.kvs.mark, s2.root.kvs.mark],
      dbs: k1.db === k2.db,
    }).toEqual({
      sameDoc: false,
      k1SeesK2: false,
      k2SeesK1: false,
      loadedSameDoc: false,
      marks: ["left", "right"],
      dbs: false,
    });
  });

  it("preserves checkpoint deltas across delayed acks, detached-node reattachment, overlapping flushSession, and stale checkpoints", async () => {
    // 1. SessionRuntime delayed-ack checkpoint delta + detached-node reattachment.
    const memDb = await createSharedPgliteKvStore("doc_runtime_mem");
    onTestFinished(() => memDb.close());
    await memDb.set("sessions", { sessionId: "sql-delta", workspacePath: "", createdAtMs: 1, lastActiveAtMs: 1 });
    const ackEntered = Promise.withResolvers<void>();
    const ackRelease = Promise.withResolvers<void>();
    let firstCommit = true;
    const runtime = SessionRuntime.create("sql-delta", {
      kind: "durable",
      async commit(checkpoint) {
        await memDb.batch((tx) => {
          commitSessionNodesInBatch(tx, checkpoint.sessionId, {
            rootId: checkpoint.rootNodeId,
            revision: checkpoint.revision,
            upserts: checkpoint.upsertedNodes,
            deletes: checkpoint.deletedNodeIds,
          });
        });
        if (firstCommit) {
          firstCommit = false;
          ackEntered.resolve();
          await ackRelease.promise;
        }
        return { sessionId: checkpoint.sessionId, incarnation: checkpoint.incarnation, revision: checkpoint.revision };
      },
    });
    runtime.recover();
    runtime.activate();
    onTestFinished(async () => {
      ackRelease.resolve();
      await runtime[Symbol.asyncDispose]();
      runtime.session.destroy();
    });

    const skill = new SkillSpec({ name: "remembered", description: "versioned definition" });
    runtime.root.skills.push(skill);
    runtime.root.kvs.before = "first";
    const pendingAck = runtime.flush();
    await ackEntered.promise;
    runtime.root.kvs.during = "second";
    ackRelease.resolve();
    await pendingAck;

    const deltaLoaded = await loadSessionNodesFromKv(memDb, "sql-delta");
    if (deltaLoaded === undefined) throw new Error("missing checkpoint");
    const restoredRuntime = SessionRuntime.restore(
      "sql-delta",
      {
        rootId: deltaLoaded.rootId,
        revision: deltaLoaded.revision,
        rows: deltaLoaded.rows,
        meta: await loadSessionRuntimeMetaFromKv(memDb, "sql-delta"),
      },
      { kind: "memory" },
    );
    const duringValue = restoredRuntime.root.kvs.during;
    await restoredRuntime[Symbol.asyncDispose]();
    restoredRuntime.session.destroy();

    runtime.root.skills.splice(0);
    await runtime.flush();
    runtime.root.skills.push(skill);
    await runtime.flush();
    const reattached = await loadSessionNodesFromKv(memDb, "sql-delta");
    const reattachedSkillName = reattached?.rows.find((row) => row.uuid === skill.uuid)?.state.name;

    // 2. Overlapping flushSession + stale checkpoint commit never regress humanApprove or pending_approvals.
    const kernel = new KernelDaemon(await tempDir("race-k"));
    onTestFinished(() => kernel[Symbol.dispose]());
    await kernel.ready;
    const project = new ProjectDaemon(kernel, await tempDir("race-p"));
    await project.ready;
    const session = await project.session("race");

    const leaf = new SystemToolJob({
      toolCallId: "race-call-1",
      name: "write_file",
      argsJson: JSON.stringify({ path: "src/a.ts", content: "x" }),
    });
    runInAction(() => {
      session.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`go`,
        queue: [leaf],
      });
      leaf.stampPolicy("ask", null, null, {
        classesJson: '["workspace-write"]',
        votesJson: JSON.stringify([
          { disposition: "ask", class: "workspace-write", ruleId: "w", path: { cluster: "write", path: "src/a.ts" } },
        ]),
      });
    });
    await kernel.flushSession(session.doc);

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let gateArmed = true;
    const originalBatch = kernel.db.batch.bind(kernel.db);
    vi.spyOn(kernel.db, "batch").mockImplementation(async (fn) => {
      if (gateArmed) {
        gateArmed = false;
        entered.resolve();
        await release.promise;
      }
      return originalBatch(fn);
    });

    session.root.applyKvs([{ form: "kv-set", key: "step", value: "1" }]);
    const flush1 = kernel.flushSession(session.doc);
    await entered.promise;

    session.root.applyKvs([{ form: "kv-set", key: "step", value: "2" }]);
    const flush2 = kernel.flushSession(session.doc);
    const staleCheckpoint = session.sessionRuntime.checkpoint();
    runInAction(() => {
      leaf.humanApprove = true;
    });

    release.resolve();
    await Promise.all([flush1, flush2]);
    await kernel.flushSession(session.doc, { checkpoint: staleCheckpoint });

    const pendingApprovals = await kernel.db.scan("pending_approvals", { where: { sessionId: "race" } });
    const loaded = await loadSessionNodesFromKv(kernel.db, "race");
    if (loaded === undefined) throw new Error("missing session rows");
    const restored = SessionDocument.fromNodeRows(loaded.rows, {
      rootId: loaded.rootId,
      sessionId: "race",
      revision: loaded.revision,
    });
    onTestFinished(() => restored.destroy());
    const restoredLeaf = restored.getNode(leaf.uuid);

    expect({
      duringValue,
      reattachedSkillName,
      pendingApprovals,
      humanApprove: restoredLeaf instanceof SystemToolJob ? restoredLeaf.humanApprove : undefined,
      approvalHead: restored.root.findRunningTurn()?.approvalHead ?? null,
    }).toEqual({
      duringValue: "second",
      reattachedSkillName: "remembered",
      pendingApprovals: [],
      humanApprove: true,
      approvalHead: null,
    });
  });

  it("collectPendingApprovals / flushSession publishes soft-deny leaves and judge-escalated asks while excluding blocks", async () => {
    const kernel = new KernelDaemon(await tempDir("soft-deny-k"));
    onTestFinished(() => kernel[Symbol.dispose]());
    await kernel.ready;
    const project = new ProjectDaemon(kernel, await tempDir("soft-deny-p"));
    await project.ready;
    const session = await project.session("soft-deny-sess");

    const softDenyLeaf = new SystemToolJob({
      toolCallId: "sd-call-1",
      name: "shell",
      argsJson: JSON.stringify({ command: "rm -rf tmp" }),
    });
    const blockLeaf = new SystemToolJob({
      toolCallId: "block-call-1",
      name: "shell",
      argsJson: JSON.stringify({ command: "cat .env" }),
    });
    const grantedAskLeaf = new SystemToolJob({
      toolCallId: "granted-ask-call-1",
      name: "write_file",
      argsJson: JSON.stringify({ path: "src/b.ts", content: "x" }),
    });
    const judgeAskLeaf = new SystemToolJob({
      toolCallId: "judge-ask-call-1",
      name: "write_file",
      argsJson: JSON.stringify({ path: "src/c.ts", content: "y" }),
    });

    runInAction(() => {
      session.root.standingPermissionMode = "auto";
      session.root.authorizationUserJson = JSON.stringify({
        version: 2,
        auto: {
          default: {
            "soft-deny": "human",
            ask: { judge: {}, onDeny: "human", onFail: "human" },
          },
        },
      });
      session.root.head = new SessionTurn({
        turnTail: new SessionSystemPrompt(),
        prompt: prompt.user`run cleanup`,
        queue: [softDenyLeaf, blockLeaf, grantedAskLeaf, judgeAskLeaf],
      });
      softDenyLeaf.stampPolicy("deny", "Needs explicit human approval", null, {
        classesJson: '["workspace-write"]',
        votesJson: JSON.stringify([{ disposition: "deny", class: "workspace-write", ruleId: "soft-deny" }]),
      });
      blockLeaf.stampPolicy("block", "Blocked secret read", null, {
        classesJson: '["workspace-read"]',
        votesJson: JSON.stringify([{ disposition: "block", class: "workspace-read", ruleId: "block" }]),
      });
      grantedAskLeaf.stampPolicy("ask", null, null, {
        classesJson: '["workspace-write"]',
        votesJson: JSON.stringify([{ disposition: "ask", class: "workspace-write", ruleId: "write" }]),
        grantedBy: "grant-1",
      });
      judgeAskLeaf.stampPolicy("ask", null, null, {
        classesJson: '["workspace-write"]',
        votesJson: JSON.stringify([{ disposition: "ask", class: "workspace-write", ruleId: "write" }]),
      });
    });

    await kernel.flushSession(session.doc);
    const initialPending = (await kernel.db.scan("pending_approvals", { where: { sessionId: "soft-deny-sess" } })).map(
      (row) => ({ approvalId: row.approvalId, kind: row.kind }),
    );

    runInAction(() => {
      judgeAskLeaf.classifierResult = "deny";
    });
    await kernel.flushSession(session.doc);
    const escalatedIds = (await kernel.db.scan("pending_approvals", { where: { sessionId: "soft-deny-sess" } }))
      .map((row) => row.approvalId)
      .toSorted();

    runInAction(() => {
      softDenyLeaf.humanApprove = true;
      judgeAskLeaf.humanApprove = false;
    });
    await kernel.flushSession(session.doc);
    const cleared = await kernel.db.scan("pending_approvals", { where: { sessionId: "soft-deny-sess" } });

    expect({ initialPending, escalatedIds, cleared }).toEqual({
      initialPending: [{ approvalId: softDenyLeaf.uuid, kind: "ask" }],
      escalatedIds: [judgeAskLeaf.uuid, softDenyLeaf.uuid].toSorted(),
      cleared: [],
    });
  });
});
