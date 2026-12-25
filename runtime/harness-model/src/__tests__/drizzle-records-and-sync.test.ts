import { prompt } from "@inhuman.tools/harness-commons";
import { type ModelPatchBatch } from "@inhuman.tools/model";
import { describe, expect, it } from "vitest";

import {
  AgentCallJob,
  AgentCallNotification,
  SessionDocument,
  SessionOverview,
  SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
  SuccessfulOutcome,
  normalizeSessionMode,
  sessionLifecyclePhaseOf,
} from "../index.js";

describe("DocumentContainer synchronization and replica convergence", () => {
  describe("SessionDocument Mutation, Patch Emission & Replica Convergence", () => {
    it("mutating SessionRoot, SessionTurn, and AgentCallJob inside an action emits node deltas that converge an independent replica", () => {
      const server = SessionDocument.create("session-sync-test", "/tmp/sync-test");
      const initialDelta = server.takeNodeDelta();
      const replica = SessionDocument.fromNodeRows(initialDelta.upserts, {
        rootId: initialDelta.rootId,
        sessionId: server.root.sessionId,
        revision: initialDelta.revision,
      });

      expect(replica).not.toBe(server);
      expect(replica.root).not.toBe(server.root);
      expect(replica.root.sessionId).toBe(server.root.sessionId);
      expect(replica.root.path).toBe(server.root.path);

      const batches: ModelPatchBatch[] = [];
      server.onPatch((batch) => {
        batches.push(batch);
        const delta = server.takeNodeDelta();
        replica.applyNodeRows(delta);
      });

      server.transact(() => {
        server.root.permissionMode = "yolo";
        server.root.manualTitle = "Synchronized Session";

        const turn = new SessionTurn({
          turnTail: new SessionSystemPrompt(),
          prompt: prompt.user`Run migration and sync`,
          queue: [],
        });

        const callJob = new AgentCallJob({
          toolCallId: "call-1",
          name: "agent__send",
          argsJson: JSON.stringify({ target: "worker-1", message: "execute" }),
          background: true,
        });

        turn.pushChild(callJob);
        turn.doneWork.push(callJob);
        server.root.head = turn;
      });

      expect(batches.length).toBeGreaterThan(0);

      expect(replica.root.sessionId).toBe(server.root.sessionId);
      expect(replica.root.manualTitle).toBe(server.root.manualTitle);
      expect(replica.root.permissionMode).toBe(server.root.permissionMode);
      expect(replica.root.head?.uuid).toBe(server.root.head?.uuid);
      expect(replica.root.head?.prompt).toBe(server.root.head?.prompt);

      const serverCall = server.root.head?.doneWork[0] as AgentCallJob;
      const replicaCall = replica.root.head?.doneWork[0] as AgentCallJob;
      expect(replicaCall.uuid).toBe(serverCall.uuid);
      expect(replicaCall.name).toBe(serverCall.name);
      expect(replicaCall.toolCallId).toBe(serverCall.toolCallId);
      expect(replicaCall.background).toBe(serverCall.background);

      expect(replica.root.title).toBe(server.root.title);
      expect(replica.root.openTurn).toBe(server.root.openTurn);
      expect(replica.root.midMotion).toBe(server.root.midMotion);
      expect(replica.root.unfinished).toBe(server.root.unfinished);

      server.transact(() => {
        serverCall.notifications.push(new AgentCallNotification({ message: "Task 50% done" }));
        serverCall.settleResult(new SuccessfulOutcome({ valueJson: JSON.stringify({ ok: true }) }));
        server.root.head!.reducerExited = true;
      });

      expect(replicaCall.completed).toBe(true);
      expect(replicaCall.outcome instanceof SuccessfulOutcome).toBe(true);
      expect((replicaCall.outcome as SuccessfulOutcome).value).toEqual({ ok: true });
      expect(replicaCall.notifications).toHaveLength(2);
      expect(replicaCall.notifications[0].message).toBe("Task 50% done");
      expect(replicaCall.notifications[1].result).toBe(true);
      expect(replicaCall.notifications.map((n) => n.message)).toEqual(serverCall.notifications.map((n) => n.message));
      expect(replica.root.head?.reducerExited).toBe(true);

      expect(replica.root.openTurn).toBe(server.root.openTurn);
      expect(replica.root.midMotion).toBe(server.root.midMotion);
      expect(replica.root.unfinished).toBe(server.root.unfinished);

      server.destroy();
      replica.destroy();
    });

    it("unifies SessionRoot.mode to agentic, normalizes legacy act images, and exposes typed SessionOverview.lifecyclePhase", () => {
      const fresh = new SessionRoot({ sessionId: "s-fresh", path: "/tmp/fresh" });
      expect(fresh.mode).toBe("agentic");
      expect(normalizeSessionMode("act")).toBe("agentic");
      expect(normalizeSessionMode("agentic")).toBe("agentic");
      expect(normalizeSessionMode("plan")).toBe("assistant");
      expect(normalizeSessionMode("assistant")).toBe("assistant");

      const legacyRoot = new SessionRoot({ sessionId: "s-legacy", path: "/tmp/legacy", mode: "act" });
      const legacyDoc = new SessionDocument(legacyRoot, { guid: "harness:session:s-legacy" });
      const hydrated = SessionDocument.fromNodeRows(legacyDoc.toNodeRows(), {
        rootId: legacyDoc.root.uuid,
        sessionId: "s-legacy",
        revision: legacyDoc.revision,
      });
      expect(hydrated.root.mode).toBe("agentic");

      const overview = new SessionOverview({});
      expect(overview.lifecyclePhase).toBe("idle");
      overview.openTurn = true;
      expect(overview.lifecyclePhase).toBe("active");
      overview.asking = true;
      expect(overview.lifecyclePhase).toBe("blocked");

      expect(sessionLifecyclePhaseOf(null)).toBe("idle");
      expect(sessionLifecyclePhaseOf(undefined, { openCall: true })).toBe("active");
      expect(sessionLifecyclePhaseOf({ unfinished: "question" })).toBe("idle");
      expect(sessionLifecyclePhaseOf({ unfinished: "question" }, { includeQuestion: true })).toBe("blocked");
      expect(sessionLifecyclePhaseOf({ openToolCount: Number.NaN })).toBe("idle");
      expect(sessionLifecyclePhaseOf({ openCallbackCount: 2 })).toBe("active");
    });
  });
});
