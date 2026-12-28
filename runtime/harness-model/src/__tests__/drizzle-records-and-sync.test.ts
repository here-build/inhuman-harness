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

      expect({
        distinctDoc: replica !== server,
        distinctRoot: replica.root !== server.root,
        sessionId: replica.root.sessionId,
        path: replica.root.path,
      }).toEqual({
        distinctDoc: true,
        distinctRoot: true,
        sessionId: server.root.sessionId,
        path: server.root.path,
      });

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

      const viewSession = (doc: SessionDocument) => {
        const call = doc.root.head?.doneWork[0] as AgentCallJob | undefined;
        return {
          sessionId: doc.root.sessionId,
          manualTitle: doc.root.manualTitle,
          permissionMode: doc.root.permissionMode,
          headUuid: doc.root.head?.uuid,
          headPrompt: doc.root.head?.prompt,
          call: call && {
            uuid: call.uuid,
            name: call.name,
            toolCallId: call.toolCallId,
            background: call.background,
          },
          title: doc.root.title,
          openTurn: doc.root.openTurn,
          midMotion: doc.root.midMotion,
          unfinished: doc.root.unfinished,
        };
      };

      expect({
        emittedBatches: batches.length > 0,
        replica: viewSession(replica),
      }).toEqual({
        emittedBatches: true,
        replica: viewSession(server),
      });

      const serverCall = server.root.head?.doneWork[0] as AgentCallJob;
      const replicaCall = replica.root.head?.doneWork[0] as AgentCallJob;

      server.transact(() => {
        serverCall.notifications.push(new AgentCallNotification({ message: "Task 50% done" }));
        serverCall.settleResult(new SuccessfulOutcome({ valueJson: JSON.stringify({ ok: true }) }));
        server.root.head!.reducerExited = true;
      });

      expect({
        completed: replicaCall.completed,
        isSuccessfulOutcome: replicaCall.outcome instanceof SuccessfulOutcome,
        outcomeValue: (replicaCall.outcome as SuccessfulOutcome | undefined)?.value,
        notificationCount: replicaCall.notifications.length,
        firstNotificationMessage: replicaCall.notifications[0]?.message,
        secondNotificationResult: replicaCall.notifications[1]?.result,
        notificationMessages: replicaCall.notifications.map((n) => n.message),
        reducerExited: replica.root.head?.reducerExited,
        openTurn: replica.root.openTurn,
        midMotion: replica.root.midMotion,
        unfinished: replica.root.unfinished,
      }).toEqual({
        completed: true,
        isSuccessfulOutcome: true,
        outcomeValue: { ok: true },
        notificationCount: 2,
        firstNotificationMessage: "Task 50% done",
        secondNotificationResult: true,
        notificationMessages: serverCall.notifications.map((n) => n.message),
        reducerExited: true,
        openTurn: server.root.openTurn,
        midMotion: server.root.midMotion,
        unfinished: server.root.unfinished,
      });

      server.destroy();
      replica.destroy();
    });

    it("unifies SessionRoot.mode to agentic, normalizes legacy act images, and exposes typed SessionOverview.lifecyclePhase", () => {
      const fresh = new SessionRoot({ sessionId: "s-fresh", path: "/tmp/fresh" });
      const legacyRoot = new SessionRoot({ sessionId: "s-legacy", path: "/tmp/legacy", mode: "act" });
      const legacyDoc = new SessionDocument(legacyRoot, { guid: "harness:session:s-legacy" });
      const hydrated = SessionDocument.fromNodeRows(legacyDoc.toNodeRows(), {
        rootId: legacyDoc.root.uuid,
        sessionId: "s-legacy",
        revision: legacyDoc.revision,
      });

      expect({
        freshMode: fresh.mode,
        normalized: {
          act: normalizeSessionMode("act"),
          agentic: normalizeSessionMode("agentic"),
          plan: normalizeSessionMode("plan"),
          assistant: normalizeSessionMode("assistant"),
        },
        hydratedLegacyMode: hydrated.root.mode,
      }).toEqual({
        freshMode: "agentic",
        normalized: {
          act: "agentic",
          agentic: "agentic",
          plan: "assistant",
          assistant: "assistant",
        },
        hydratedLegacyMode: "agentic",
      });

      const overview = new SessionOverview({});
      const initialPhase = overview.lifecyclePhase;
      overview.openTurn = true;
      const openTurnPhase = overview.lifecyclePhase;
      overview.asking = true;
      const askingPhase = overview.lifecyclePhase;

      expect({
        overviewPhases: [initialPhase, openTurnPhase, askingPhase],
        derived: {
          nullInput: sessionLifecyclePhaseOf(null),
          openCall: sessionLifecyclePhaseOf(undefined, { openCall: true }),
          questionExcluded: sessionLifecyclePhaseOf({ unfinished: "question" }),
          questionIncluded: sessionLifecyclePhaseOf({ unfinished: "question" }, { includeQuestion: true }),
          nanToolCount: sessionLifecyclePhaseOf({ openToolCount: Number.NaN }),
          openCallbacks: sessionLifecyclePhaseOf({ openCallbackCount: 2 }),
        },
      }).toEqual({
        overviewPhases: ["idle", "active", "blocked"],
        derived: {
          nullInput: "idle",
          openCall: "active",
          questionExcluded: "idle",
          questionIncluded: "blocked",
          nanToolCount: "idle",
          openCallbacks: "active",
        },
      });
    });
  });
});
