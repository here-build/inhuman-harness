import { SessionDocument, SessionSystemPrompt, SessionTurn } from "@inhuman.tools/harness-model";
import { describe, expect, it, onTestFinished } from "vitest";

import { SessionCoreFsm } from "../session-core-fsm.js";

describe("SessionCoreFsm (harness-core stepSession adapter)", () => {
  it("drives lifecycle, turn admission, cancel, rewind, callback receipts, and park through WASM stepSession", () => {
    const doc = SessionDocument.create("fsm-test", "/tmp/fsm-test");
    onTestFinished(() => doc.destroy());
    const t0 = new SessionTurn({ turnTail: new SessionSystemPrompt(), queue: [], reducerExited: false });
    doc.root.head = t0;

    const fsm = new SessionCoreFsm(doc, "inc-1");
    expect(fsm.phase).toBe("hydrated");
    expect(fsm.recovered).toBe(false);
    expect(fsm.hasTurn(t0.uuid)).toBe(true);

    fsm.recover("resume");
    expect(fsm.phase).toBe("ready");
    expect(fsm.recovered).toBe(true);

    fsm.activate();
    expect(fsm.phase).toBe("active");
    expect(fsm.activated).toBe(true);

    const admitted = fsm.admitCommand("cmd-1", "sha256:aaa", {
      kind: "start_turn",
      turn_id: "t1",
      result_json: '{"turnId":"t1"}',
    });
    expect(admitted.checkpoint?.purpose).toEqual({ kind: "command", command_id: "cmd-1" });
    expect(fsm.admissionHeld).toBe(true);

    const conflict = fsm.admitCommand("cmd-1", "sha256:bbb", {
      kind: "start_turn",
      turn_id: "t2",
      result_json: '{"turnId":"t2"}',
    });
    expect(conflict.rejected?.code).toBe("command_id_conflict");

    fsm.ackCheckpoint(admitted.checkpoint);
    expect(fsm.admissionHeld).toBe(false);

    fsm.registerCallback("cb-1", "t1", "worker-1");
    expect(fsm.releaseCallback("cb-1").rejected?.code).toBe("callback_missing_parent_receipt");
    const delivered = fsm.callbackDelivered("cb-1");
    expect(delivered.checkpoint?.purpose).toEqual({ kind: "callback_parent", callback_id: "cb-1" });
    fsm.ackCheckpoint(delivered.checkpoint);
    expect(fsm.releaseCallback("cb-1").commands).toEqual([
      { type: "release_callback", callback_id: "cb-1", worker_id: "worker-1" },
    ]);

    const cancelled = fsm.requestCancel("t1", "user");
    expect(cancelled.commands.some((cmd) => cmd.type === "abort_interpreter")).toBe(true);
    fsm.ackCheckpoint(cancelled.checkpoint);
    expect(fsm.state.turns.t1?.status).toEqual({ kind: "settled", outcome: { kind: "cancelled", reason: "user" } });

    const finished = fsm.finishTurn(t0.uuid, { kind: "completed" });
    expect(finished.commands.some((cmd) => cmd.type === "record_turn_end")).toBe(true);
    expect(fsm.admissionHeld).toBe(false);

    const parked = fsm.park("host_park");
    expect(fsm.parked).toBe(true);
    expect(fsm.activated).toBe(true);
    expect(parked.commands).toEqual([{ type: "abort_interpreter", reason: { park: "host_park" } }]);

    fsm.dispose();
    expect(fsm.phase).toBe("disposed");
  });
});
