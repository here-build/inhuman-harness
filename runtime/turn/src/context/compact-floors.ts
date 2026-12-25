/**
 * Keep floors. The dial is `compactKeepTurns`; a ContextNeed preserve and the
 * session kv only raise it. Empty is never valid — 0 orphans the in-flight
 * exchange — so the mode default stands in when nothing is set.
 */
import { evaluateCompact, type ContextNeed as CoreContextNeed } from "@inhuman.tools/harness-core";
import type { CompactJob, ContextNeed } from "@inhuman.tools/harness-model/session";

/**
 * Minimum recent rounds kept when the floors are otherwise empty. 0 replaces the
 * whole eat — the in-flight exchange is orphaned and the model re-does work.
 * Mid-turn keeps the current round; explicit `/compact` keeps a little more
 * thread when the user opted in. A config dial >= 1 replaces both.
 */
export const DEFAULT_COMPACT_KEEP_TURNS = {
  midTurn: 1,
  explicit: 2,
} as const;

/** Session kv `compact.keep-turns` as a positive integer; 0 when unset or invalid. */
export function kvKeepTurnsOf(kv: Readonly<Record<string, string>> = {}): number {
  const raw = kv["compact.keep-turns"] ?? kv[":compact.keep-turns"];
  const parsed = raw == null ? Number.NaN : Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 0;
}

/**
 * Record on the job the settings its cut is computed from (F8). Call once, when
 * the job is minted. After this the job's boundaries come from these stamped
 * values only: a later change to `compactKeepTurns` or session kv
 * `compact.keep-turns` moves neither this cutoff nor any earlier one, so a
 * round is neither lost nor shown twice. The ContextNeed `preserve` widths are
 * the other input; they are facts on the tape and read from there.
 */
export function stampCompactInputs(
  job: CompactJob,
  configFloor: number,
  kv: Readonly<Record<string, string>> = {},
): void {
  job.keepTurns = Math.max(Number.isInteger(configFloor) ? configFloor : 1, 1);
  job.kvKeepTurns = kvKeepTurnsOf(kv);
}

/**
 * Floors for a job's cut. A stamped job reads only its own stamps; the live
 * `kv` and `configFloor` apply to a job that was never stamped.
 */
export function keepFloorsOfJob(
  job: CompactJob,
  need: ContextNeed | null,
  live: { readonly kv: Readonly<Record<string, string>>; readonly configFloor: number },
): { readonly userTurns: number; readonly rounds: number } {
  if (job.keepTurns == null || job.keepTurns < 1) {
    return keepFloors(need, live.kv, job.reason === "user", live.configFloor);
  }
  const kv: Record<string, string> = job.kvKeepTurns >= 1 ? { "compact.keep-turns": String(job.kvKeepTurns) } : {};
  return keepFloors(need, kv, job.reason === "user", job.keepTurns);
}

export function keepFloors(
  need: ContextNeed | null,
  kv: Readonly<Record<string, string>> = {},
  forced = false,
  configFloor = 0,
): { readonly userTurns: number; readonly rounds: number } {
  const fromConfig = Number.isInteger(configFloor) && configFloor >= 1 ? configFloor : 0;
  const contextNeed: CoreContextNeed | null =
    need == null
      ? null
      : {
          ...(need.min_remaining_tokens === undefined ? {} : { min_remaining_tokens: need.min_remaining_tokens }),
          ...(need.preserve === undefined
            ? {}
            : {
                preserve: {
                  ...(need.preserve.user_turns === undefined ? {} : { user_turns: need.preserve.user_turns }),
                  ...(need.preserve.rounds === undefined ? {} : { rounds: need.preserve.rounds }),
                },
              }),
          ...(need.focus === undefined ? {} : { focus: need.focus }),
          ...(need.current_phase_settled === undefined ? {} : { current_phase_settled: need.current_phase_settled }),
        };
  return evaluateCompact({
    usedTokens: 0,
    limitTokens: 0,
    explicitUserRequest: forced,
    configFloor: fromConfig,
    kvKeepTurns: kvKeepTurnsOf(kv),
    contextNeed,
  }).floors;
}
