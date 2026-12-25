import { describe, expect, it } from "vitest";

import {
  classifyJobRecovery,
  decideRound,
  evaluateCompact,
  isHarnessCoreWasmReady,
  planRoundLanes,
  projectRoundFacts,
  stepSession,
  validateUiSlot,
  type SessionControlState,
} from "../index.js";

function hydratedState(): SessionControlState {
  return {
    sessionId: "s1",
    incarnation: "inc1",
    lifecycle: { phase: "hydrated" },
    revision: 0,
    lastCommittedRevision: 0,
    blockedCheckpoint: null,
    compactionHold: null,
    turns: {},
    commands: {},
    effects: {},
    callbacks: {},
  };
}

describe("@inhuman.tools/harness-core wasm parity", () => {
  it("auto-initializes synchronously on Node >=22", () => {
    expect(isHarnessCoreWasmReady()).toBe(true);
  });

  it("steps session lifecycle from hydrated -> ready -> active and rejects stale incarnations", () => {
    const recovered = stepSession(hydratedState(), {
      type: "recover",
      incarnation: "inc1",
      policy: "resume",
    });
    expect(recovered.state.lifecycle).toEqual({ phase: "ready" });
    expect(recovered.commands).toEqual([]);

    const activated = stepSession(recovered.state, {
      type: "activate",
      incarnation: "inc1",
    });
    expect(activated.state.lifecycle).toEqual({ phase: "active" });

    const admitted = stepSession(activated.state, {
      type: "admit_command",
      incarnation: "inc1",
      command_id: "cmd-1",
      input_digest: "sha256:abc",
      command: { kind: "start_turn", turn_id: "t1", result_json: '{"ok":true}' },
    });
    expect(admitted.state.turns.t1?.status).toEqual({ kind: "running" });
    expect(admitted.commands[0]?.type).toBe("persist_checkpoint");

    const stale = stepSession(activated.state, {
      type: "park",
      incarnation: "stale-inc",
      reason: "host_park",
    });
    expect(stale.commands).toEqual([
      {
        type: "reject",
        error: {
          code: "incarnation_mismatch",
          expected: "inc1",
          got: "stale-inc",
        },
      },
    ]);
  });

  it("arbitrates round continuations, exhaustion, awaiting-user, and gates", () => {
    const advance = decideRound({
      candidates: [
        {
          cause: { kind: "observation", sources: ["call-1"] },
          budget: { used: 0, limit: 2 },
        },
      ],
      gate: null,
      intent: { verdict: "seal", status: "judged", detail: "done" },
    });
    expect(advance.kind).toBe("advance");
    expect(advance.causes).toEqual([{ kind: "observation", sources: ["call-1"] }]);

    const exhausted = decideRound({
      candidates: [
        {
          cause: { kind: "call-repair", sources: ["call-2"] },
          budget: { used: 2, limit: 2 },
        },
      ],
    });
    expect(exhausted).toMatchObject({ kind: "halt", reason: "trigger-budget" });

    const blocked = decideRound({
      candidates: [{ cause: { kind: "user", sources: ["u1"] } }],
      gate: { reason: "content-filter", detail: "blocked" },
    });
    expect(blocked).toMatchObject({ kind: "blocked", reason: "content-filter", detail: "blocked" });

    const question = decideRound({
      candidates: [],
      intent: { verdict: "question", status: "judged", detail: "Which branch?" },
    });
    expect(question).toMatchObject({
      kind: "halt",
      reason: "awaiting-user",
      detail: "Which branch?",
    });
  });

  it("classifies job recovery exhaustively", () => {
    expect(
      classifyJobRecovery({
        subject: { kind: "session-turn", cancel_requested: true },
        state: "completed",
        orchestrated: false,
        unknownRecovery: "resume-inner",
      }),
    ).toBe("cancel");

    expect(
      classifyJobRecovery({
        subject: { kind: "receipted", has_receipt: false, in_flight_attempt: true },
        state: "open",
        orchestrated: false,
        unknownRecovery: "unknown-no-replay",
      }),
    ).toBe("unknown");

    expect(
      classifyJobRecovery({
        subject: { kind: "generic" },
        state: "open",
        orchestrated: false,
        unknownRecovery: "resume-queued",
      }),
    ).toBe("dispatch");
  });

  it("schedules effect lanes with mutation-only tainting and concurrent reads", () => {
    const plan = planRoundLanes([
      {
        tool: "write_file",
        lane: { kind: "local_path", value: ["/", "repo", "src"] },
        access: "mutate",
        failedOrDenied: true,
      },
      {
        tool: "edit_file",
        lane: { kind: "local_path", value: ["/", "repo", "src", "a.ts"] },
        access: "destructive",
      },
      {
        tool: "read_file",
        lane: { kind: "local_path", value: ["/", "repo", "src", "a.ts"] },
        access: "read",
      },
      {
        tool: "read_file",
        lane: { kind: "local_path", value: ["/", "repo", "src", "b.ts"] },
        access: "read",
      },
    ]);

    expect(plan[0]).toEqual({ index: 0, decision: "run", deps: [] });
    expect(plan[1]).toEqual({
      index: 1,
      decision: "lane_tainted",
      tainted_by_index: 0,
      tainted_by_tool: "write_file",
      tainted_by_lane: { kind: "local_path", value: ["/", "repo", "src"] },
    });
    expect(plan[2]).toEqual({ index: 2, decision: "run", deps: [0] });
    expect(plan[3]).toEqual({ index: 3, decision: "run", deps: [0] });
  });

  it("projects round facts and preserves prior values on failed completions", () => {
    const facts = projectRoundFacts({
      finishReason: "stop",
      responseCalls: [
        {
          name: "update_metadata",
          argsJson: JSON.stringify({
            current_turn_title: "Hello",
            current_turn_description: "World",
          }),
        },
        {
          name: "context_need",
          argsJson: JSON.stringify({
            min_remaining_tokens: 20_000,
            preserve: { user_turns: 2 },
            focus: "keep test failures",
          }),
        },
      ],
      declaredFacts: [],
      prior: { metadata: null, contextNeed: null },
    });
    expect(facts.metadata).toEqual({ title: "Hello", description: "World" });
    expect(facts.contextNeed).toEqual({
      min_remaining_tokens: 20_000,
      preserve: { user_turns: 2 },
      focus: "keep test failures",
    });

    const kept = projectRoundFacts({
      completionFailed: true,
      responseCalls: [
        {
          name: "update_metadata",
          argsJson: JSON.stringify({ current_turn_title: "Ignored" }),
        },
      ],
      prior: facts,
    });
    expect(kept).toEqual(facts);
  });

  it("evaluates compaction thresholds, zone slices, and ambient decisions", () => {
    const decision = evaluateCompact({
      usedTokens: 95_000,
      limitTokens: 100_000,
      softRatio: 0.75,
      hardRatio: 0.9,
      roundHasUserInput: [true, false, true],
      contextNeed: {
        min_remaining_tokens: 20_000,
        focus: "active edit",
      },
    });
    expect(decision.softDue).toBe(true);
    expect(decision.hardDue).toBe(true);
    expect(decision.needDeficit).toBe(true);
    expect(decision.tailCandidate).toBe("overflow");
    expect(decision.ambientDecision).toEqual({ focus: "active edit" });
  });

  it("validates closed semantic UI slot payloads and surfaces structured errors", () => {
    expect(
      validateUiSlot({
        slot: "statusline_left",
        node: {
          type: "stack",
          direction: "horizontal",
          gap: "tight",
          children: [
            { type: "badge", label: "ready", tone: "success" },
            { type: "text", content: "idle" },
          ],
        },
        maxDepth: 2,
        maxNodes: 4,
      }),
    ).toEqual({ ok: true });

    expect(
      validateUiSlot({
        slot: "approval_card",
        node: {
          type: "action",
          label: "Approve",
          target: {
            type: "approval_decide",
            approval_id: "",
            decision: "allow_once",
          },
        },
        maxDepth: 2,
        maxNodes: 4,
      }),
    ).toEqual({
      ok: false,
      error: { code: "empty_action_field", field: "approval_id" },
    });

    expect(
      validateUiSlot({
        slot: "sidebar_panel",
        node: {
          type: "action",
          label: "Run",
          target: {
            type: "plugin_invoke",
            plugin: "demo",
            action: "run",
            args_json: "{bad",
          },
        },
        maxDepth: 2,
        maxNodes: 4,
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "invalid_action_args_json" },
    });
  });
});
