/**
 * Canonical effect-lane helpers live in `@inhuman.tools/harness-model`.
 * Re-exported here so `harness-scheme` and `turn` share one classifier.
 */
export {
  effectLaneOf,
  isReadOnlyShellCommand,
  laneTaintedError,
  type EffectLane,
  type LaneToolEntry,
  type TaintedLane,
} from "@inhuman.tools/harness-model";
