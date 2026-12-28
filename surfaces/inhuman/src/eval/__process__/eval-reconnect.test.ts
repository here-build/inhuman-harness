import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { evalProgramOf, findEvalTurnByRequestId } from "@inhuman.tools/harness-model";
import { Client } from "@inhuman.tools/harness-tui/sdk";
import { when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { openWorld } from "../__tests__/world.js";

const TIMEOUT = 20_000;

describe("eval CLI reconnect", () => {
  it(
    "reconnects mid-flight to the same program and does not admit another",
    async () => {
      const { kernel, workspace } = await openWorld();
      execFileSync("mkfifo", [join(workspace, "hang.fifo")]);
      const client = await Client.start(kernel, workspace);
      const admitted = await client.control.sessions.eval({
        sessionId: client.sessionId,
        requestId: "req-mid",
        expr: '(read_file "hang.fifo")',
        policy: "yolo",
      });
      if (!admitted.ok) throw new Error(`expected admitted eval, got ${admitted.code}: ${admitted.text}`);
      await when(
        () => {
          const found = findEvalTurnByRequestId(client.sessionRoot, "req-mid");
          return found != null && evalProgramOf(found) != null;
        },
        {
          timeout: TIMEOUT,
        },
      );
      const sessionId = client.sessionId;
      await client[Symbol.asyncDispose]();
      const again = await Client.connect(kernel, workspace, sessionId);
      onTestFinished(async () => {
        await again[Symbol.asyncDispose]();
      });
      const turn = findEvalTurnByRequestId(again.sessionRoot, "req-mid");
      const program = evalProgramOf(turn!);
      const reused = await again.control.sessions.eval({
        sessionId: again.sessionId,
        requestId: "req-mid",
        expr: '(read_file "hang.fifo")',
        policy: "yolo",
      });
      expect({
        completed: program?.completed ?? true,
        programId: program?.uuid,
        reused,
      }).toEqual({
        completed: false,
        programId: admitted.programId,
        reused: { ok: true, turnId: admitted.turnId, programId: admitted.programId },
      });
      await again.control.sessions.cancelEval({ sessionId: again.sessionId, requestId: "req-mid" });
    },
    TIMEOUT,
  );
});
