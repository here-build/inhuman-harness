import type { EvalTrace } from "@here.build/arrival-provenance";

type EnterFn = EvalTrace["enter"];
type ExitFn = EvalTrace["exit"];

interface TraceObserverState {
  readonly listeners: Set<() => void>;
  readonly origEnter: EnterFn;
  readonly origExit: ExitFn;
}

const observedTraces = new WeakMap<EvalTrace, TraceObserverState>();

function notifyListeners(listeners: Set<() => void>): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

/**
 * Subscribe to `EvalTrace` activity via its `enter`/`exit` hooks (arrival 0.11
 * removed the public MobX-observable `entries` box). Calls `onUpdate` immediately
 * and on every subsequent `enter`/`exit`, preserving `exit`'s stamped return value.
 */
export function observeTrace(trace: EvalTrace, onUpdate: () => void): () => void {
  let state = observedTraces.get(trace);
  if (!state) {
    const listeners = new Set<() => void>();
    const origEnter: EnterFn = trace.enter;
    const origExit: ExitFn = trace.exit;
    state = { listeners, origEnter, origExit };
    observedTraces.set(trace, state);
    trace.enter = (...args: Parameters<EnterFn>): ReturnType<EnterFn> => {
      const inv = origEnter(...args);
      notifyListeners(listeners);
      return inv;
    };
    trace.exit = (...args: Parameters<ExitFn>): ReturnType<ExitFn> => {
      const stamped = origExit(...args);
      notifyListeners(listeners);
      return stamped;
    };
  }
  state.listeners.add(onUpdate);
  onUpdate();
  return () => {
    state.listeners.delete(onUpdate);
    if (state.listeners.size === 0) {
      trace.enter = state.origEnter;
      trace.exit = state.origExit;
      observedTraces.delete(trace);
    }
  };
}
