/**
 * R3: the retention clock. Deep horizons expire against `at`, which only moves
 * at a step, so between steps the projected prefix is byte-stable and only the
 * tail grows. The live inputs (wall clock, prior `warmUntilMs`, estimated
 * savings) are read once here and recorded; the projection reads only `at`.
 */
import { CompletionExpectation, latestCompactCutoff, owningTurn } from "@inhuman.tools/harness-model/session";

import { type HistoryMessage, projectModelHistory } from "../history.js";
import type { StepConfig } from "./schema.js";
import { parseClock, policyOfTurn, type ClockReason, type RetentionClock } from "./view.js";

export type StepFacts = {
  readonly self: string;
  readonly step: StepConfig;
  /** Prior completion on the spine: its recorded clock target, and when its cache lapses. */
  readonly prior: { readonly at: string | null; readonly warmUntilMs: number | null } | null;
  readonly turnFirstRound: boolean;
  readonly afterCutoff: boolean;
  /** Rounds between the prior clock target and this completion. */
  readonly roundsSinceAt: number;
  readonly now: number;
  /** Estimated tokens a step would free. Lazy: walks the spine. */
  readonly freedTokens: () => number;
};

/** Pure: the order is compaction, turn, cold, every, freed, else hold. */
export function decideRetentionStep(f: StepFacts): RetentionClock {
  const step = (reason: ClockReason, extra: Partial<RetentionClock> = {}): RetentionClock => ({
    at: f.self,
    reason,
    ...extra,
  });
  if (f.afterCutoff && f.step.atCompaction) return step("compaction");
  const priorAt = f.prior?.at ?? null;
  if (priorAt === null) return step("turn");
  if (f.turnFirstRound && f.step.turnBoundary) return step("turn");
  const warm = f.prior?.warmUntilMs ?? null;
  if (f.step.whenCacheCold && warm !== null && f.now > warm) return step("cold", { coldByMs: f.now - warm });
  if (f.step.everyRounds !== null && f.roundsSinceAt >= f.step.everyRounds) return step("every");
  if (f.step.minFreedTokens > 0) {
    const freed = f.freedTokens();
    if (freed >= f.step.minFreedTokens) return step("freed", { freedTokens: freed });
  }
  return { at: priorAt, reason: "hold" };
}

function rowJsonLength(row: HistoryMessage): number {
  if (typeof row.content === "string" || row.content === null) {
    return JSON.stringify(row).length;
  }
  return JSON.stringify(row, (_key, value) => (value instanceof Uint8Array ? value.length : value)).length;
}

function historyMessageEqual(a: HistoryMessage, b: HistoryMessage): boolean {
  if (a === b) return true;
  if (
    a.role !== b.role ||
    a.toolCallId !== b.toolCallId ||
    a.thought !== b.thought ||
    a.thoughtEncrypted !== b.thoughtEncrypted
  ) {
    return false;
  }
  if (a.content !== b.content) {
    if (typeof a.content === "string" || a.content === null || typeof b.content === "string" || b.content === null) {
      return false;
    }
    if (a.content.length !== b.content.length) return false;
    for (let i = 0; i < a.content.length; i++) {
      const pa = a.content[i]!;
      const pb = b.content[i]!;
      if (pa === pb) continue;
      if (pa.type !== pb.type) return false;
      if (pa.type === "text" && pb.type === "text") {
        if (pa.text !== pb.text) return false;
      } else {
        return false;
      }
    }
  }
  if (a.toolCalls !== b.toolCalls) {
    if (a.toolCalls === undefined || b.toolCalls === undefined || a.toolCalls.length !== b.toolCalls.length) {
      return false;
    }
    for (let i = 0; i < a.toolCalls.length; i++) {
      const ca = a.toolCalls[i]!;
      const cb = b.toolCalls[i]!;
      if (
        ca.id !== cb.id ||
        ca.name !== cb.name ||
        ca.argsJson !== cb.argsJson ||
        ca.thoughtSignature !== cb.thoughtSignature
      ) {
        return false;
      }
    }
  }
  return true;
}

function estimateFreedTokens(beforeRows: readonly HistoryMessage[], afterRows: readonly HistoryMessage[]): number {
  let prefix = 0;
  const minLen = Math.min(beforeRows.length, afterRows.length);
  while (prefix < minLen && historyMessageEqual(beforeRows[prefix]!, afterRows[prefix]!)) {
    prefix++;
  }
  if (prefix === beforeRows.length && prefix === afterRows.length) return 0;

  let beforeEnd = beforeRows.length;
  let afterEnd = afterRows.length;
  while (
    beforeEnd > prefix &&
    afterEnd > prefix &&
    historyMessageEqual(beforeRows[beforeEnd - 1]!, afterRows[afterEnd - 1]!)
  ) {
    beforeEnd--;
    afterEnd--;
  }

  let beforeChars = 0;
  let afterChars = 0;
  if (beforeEnd - prefix === afterEnd - prefix) {
    for (let i = prefix; i < beforeEnd; i++) {
      const bRow = beforeRows[i]!;
      const aRow = afterRows[i]!;
      if (historyMessageEqual(bRow, aRow)) continue;
      beforeChars += rowJsonLength(bRow);
      afterChars += rowJsonLength(aRow);
    }
  } else {
    for (let i = prefix; i < beforeEnd; i++) beforeChars += rowJsonLength(beforeRows[i]!);
    for (let i = prefix; i < afterEnd; i++) afterChars += rowJsonLength(afterRows[i]!);
  }
  return Math.max(0, Math.ceil(beforeChars / 4) - Math.ceil(afterChars / 4));
}

/**
 * Stamp `tip.retentionClockJson` when its round opens. Call once the
 * completion is on its turn's tape (it must be reachable from its turn).
 */
export function stampRetentionClock(tip: CompletionExpectation, now: number = Date.now()): RetentionClock {
  const turn = owningTurn(tip);
  const policy = policyOfTurn(turn);
  const spine = tip.spine();
  const index = spine.indexOf(tip);
  const prior = index > 0 ? spine[index - 1]! : null;
  const priorAt = prior === null ? null : (parseClock(prior.retentionClockJson)?.at ?? null);
  const priorPos = priorAt === null ? -1 : spine.findIndex((c) => c.uuid === priorAt);
  let warmPrior: CompletionExpectation | null = prior;
  for (let i = index - 1; i >= 0; i--) {
    const candidate = spine[i]!;
    if (candidate.warmUntilMs !== null) {
      warmPrior = candidate;
      break;
    }
  }
  const hasTransientSystemNote = (tip.systemNote?.trim() ?? "") !== "";
  const step = hasTransientSystemNote ? { ...policy.step, everyRounds: null, minFreedTokens: 0 } : policy.step;
  const clock = decideRetentionStep({
    self: tip.uuid,
    step,
    prior: prior === null ? null : { at: priorPos < 0 ? null : priorAt, warmUntilMs: warmPrior?.warmUntilMs ?? null },
    turnFirstRound: prior === null || (owningTurn(prior) !== turn && prior.outcome !== "failed"),
    afterCutoff: prior === null && turn !== null && latestCompactCutoff(turn) !== null,
    roundsSinceAt: priorPos < 0 ? 0 : index - priorPos,
    now,
    freedTokens: () => {
      const held = spine[priorPos];
      if (held === undefined || held === tip) return 0;
      const beforeRows = [...projectModelHistory(tip, { clockAt: held })];
      const afterRows = [...projectModelHistory(tip, { clockAt: tip })];
      return estimateFreedTokens(beforeRows, afterRows);
    },
  });
  tip.retentionClockJson = JSON.stringify(clock);
  return clock;
}
