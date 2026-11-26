/**
 * Process-local actor phase. Distinct from the durable WorkExpectation lifecycle.
 *
 * minted ──START──► running ──SETTLE|CRASH──► resolved (final)
 *    │                 │
 *    ├──ABORT──► aborted ──SETTLE|CRASH──────────┘
 *    └──RELEASE────────┴──RELEASE──────────► released (final)
 *
 * ENDINGS ARE OBSERVED. RELEASE fires from the actor's done reaction on the
 * durable entity — never from a control-flow wrapper. `resolved` is
 * settlement/crash; `released` is abort without a settlement.
 */
export type ActorPhase = "minted" | "running" | "aborted" | "resolved" | "released";

export type ActorPhaseEventType = "START" | "SETTLE" | "CRASH" | "ABORT" | "RELEASE";

export type ActorPhaseEvent = { readonly type: ActorPhaseEventType };

const TRANSITIONS: Record<ActorPhase, Partial<Record<ActorPhaseEventType, ActorPhase>>> = {
  minted: { START: "running", ABORT: "aborted", RELEASE: "released" },
  running: { SETTLE: "resolved", CRASH: "resolved", ABORT: "aborted", RELEASE: "released" },
  aborted: { SETTLE: "resolved", CRASH: "resolved", RELEASE: "released" },
  resolved: {},
  released: {},
};

export interface ActorPhaseMachine {
  readonly phase: ActorPhase;
  readonly done: boolean;
  matches(phase: ActorPhase): boolean;
  can(type: ActorPhaseEventType): boolean;
  send(type: ActorPhaseEventType): boolean;
}

export function createActorPhaseMachine(): ActorPhaseMachine {
  let current: ActorPhase = "minted";
  return {
    get phase() {
      return current;
    },
    get done() {
      return current === "resolved" || current === "released";
    },
    matches(phase: ActorPhase) {
      return current === phase;
    },
    can(type: ActorPhaseEventType) {
      return TRANSITIONS[current][type] !== undefined;
    },
    send(type: ActorPhaseEventType) {
      const next = TRANSITIONS[current][type];
      if (next === undefined) return false;
      current = next;
      return true;
    },
  };
}
