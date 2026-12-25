/**
 * Shared OAuth/OIDC refresh lifecycle primitives: single-flight refresh mutex,
 * MobX freshness watch reaction, and secret-box storage helpers.
 */
import { type IReactionDisposer, reaction } from "mobx";

export type SecretBagHandle = {
  get(field: string): unknown;
  all?: () => Readonly<Record<string, unknown>> | undefined;
  replace?: (next: Record<string, string>) => void;
};

/** Coalesce concurrent refresh callers onto a single in-flight promise. */
export class RefreshGate<T = void> {
  #inflight: Promise<T> | null = null;

  run(task: () => Promise<T>): Promise<T> {
    if (this.#inflight !== null) return this.#inflight;
    const pending = task().finally(() => {
      if (this.#inflight === pending) this.#inflight = null;
    });
    this.#inflight = pending;
    return pending;
  }
}

/**
 * Standing MobX reaction that triggers `onEligible` when `isEligible()` is true.
 * Tracks `nowMs()` so clock ticks re-fire while eligibility remains true.
 */
export function startFreshnessWatch(opts: {
  readonly isEligible: () => boolean;
  readonly nowMs: () => number;
  readonly onEligible: () => void;
}): IReactionDisposer {
  return reaction(
    () => (opts.isEligible() ? opts.nowMs() : 0),
    (whenMs) => {
      if (whenMs !== 0) opts.onEligible();
    },
    { fireImmediately: true },
  );
}

export function readSecretBag(secrets: SecretBagHandle): Record<string, string> {
  const bag: Record<string, string> = {};
  const current = secrets.all?.() ?? {};
  for (const [key, value] of Object.entries(current)) {
    if (typeof value === "string" && value.length > 0) bag[key] = value;
  }
  return bag;
}

export function mergeSecretBag(secrets: SecretBagHandle, next: Readonly<Record<string, string>>): SecretBagHandle {
  const bag = readSecretBag(secrets);
  for (const [key, value] of Object.entries(next)) {
    if (value.length > 0) bag[key] = value;
  }
  if (secrets.replace === undefined) {
    return { get: (field) => bag[field], all: () => bag };
  }
  secrets.replace(bag);
  return secrets;
}
