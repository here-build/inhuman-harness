import { DisposableClass } from "@inhuman.tools/harness-commons";
import { autorun, observable, runInAction } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AsyncIntent,
  asyncIntent,
  createPluginPool,
  DisposableBag,
  externalSignal,
  HostModel,
  KeyedHandles,
  PluginModel,
  shallowEqual,
  steppedIntent,
  structuralEqual,
} from "../index.js";

class TrackedDisposable extends DisposableClass {
  calls = 0;

  protected override dispose(): void {
    this.calls += 1;
  }
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

describe("DisposableBag", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("disposes resources in LIFO order and is idempotent", () => {
    const order: string[] = [];
    const bag = new DisposableBag();
    bag.add(() => order.push("first"));
    bag.add({ dispose: () => order.push("second") });
    bag.add({ [Symbol.dispose]: () => order.push("third") });

    expect(bag.size).toBe(3);
    bag.dispose();
    bag.dispose();
    bag[Symbol.dispose]();

    expect(order).toEqual(["third", "second", "first"]);
    expect(bag.disposed).toBe(true);
    expect(bag.size).toBe(0);
  });

  it("invokes [Symbol.dispose]() on DisposableClass subclasses without bypassing _disposed", () => {
    const bag = new DisposableBag();
    const resource = new TrackedDisposable();
    bag.add(resource);

    bag[Symbol.dispose]();
    resource[Symbol.dispose]();

    expect(resource.disposed).toBe(true);
    expect(resource.calls).toBe(1);
  });

  it("immediately disposes resources added after disposal", () => {
    const bag = new DisposableBag();
    bag.dispose();

    const resource = new TrackedDisposable();
    const onLate = vi.fn();
    bag.add(resource);
    bag.add(onLate);

    expect(resource.disposed).toBe(true);
    expect(resource.calls).toBe(1);
    expect(onLate).toHaveBeenCalledTimes(1);
  });

  it("supports early removal and cancels scheduled timeouts", () => {
    vi.useFakeTimers();
    const bag = new DisposableBag();
    const early = vi.fn();
    const remove = bag.add(early);
    remove();
    remove();
    expect(early).toHaveBeenCalledTimes(1);
    expect(bag.size).toBe(0);

    const timerFn = vi.fn();
    bag.setTimeout(timerFn, 50, { unref: true });
    bag.dispose();
    vi.advanceTimersByTime(100);
    expect(timerFn).not.toHaveBeenCalled();

    const first = vi.fn();
    const second = vi.fn();
    const handles = new KeyedHandles<string, () => void>(() => () => {});
    handles.set("a", first);
    handles.set("a", second);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    handles.delete("a");
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("rethrows a single error directly and wraps multiple errors in AggregateError", () => {
    const single = new DisposableBag();
    const boom = new Error("single");
    single.add(() => {
      throw boom;
    });
    expect(() => single.dispose()).toThrow(boom);

    const multi = new DisposableBag();
    const errA = new Error("a");
    const errB = new Error("b");
    multi.add(() => {
      throw errA;
    });
    multi.add(() => {
      throw errB;
    });
    let caught: unknown;
    try {
      multi.dispose();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toEqual([errB, errA]);
  });
});

describe("AsyncIntent", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("enforces latest-wins stale-run fencing (@invariant HBA-LATEST)", async () => {
    const d1 = new Deferred<string>();
    const d2 = new Deferred<string>();
    const aborted: number[] = [];
    const cleaned: number[] = [];
    const successes: string[] = [];

    const intent = asyncIntent(
      async (ctx, id: number) => {
        ctx.signal.addEventListener("abort", () => aborted.push(id), { once: true });
        ctx.acquire(() => cleaned.push(id));
        return id === 1 ? d1.promise : d2.promise;
      },
      {
        strategy: "latest",
        onSuccess: (value) => successes.push(value),
      },
    );

    const p1 = intent.run(1);
    const p2 = intent.run(2);

    expect(aborted).toEqual([1]);
    expect(cleaned).toEqual([1]);

    d2.resolve("fresh");
    expect(await p2).toBe("fresh");

    d1.resolve("stale");
    expect(await p1).toBeUndefined();

    expect(intent.data).toBe("fresh");
    expect(intent.phase).toBe("success");
    expect(successes).toEqual(["fresh"]);

    intent[Symbol.dispose]();
    expect(cleaned).toEqual([1, 2]);
  });

  it("supports drop and queue strategies", async () => {
    const first = new Deferred<string>();
    const dropIntent = asyncIntent(async () => first.promise, { strategy: "drop" });
    const p1 = dropIntent.run();
    const p2 = dropIntent.run();
    expect(await p2).toBeUndefined();
    expect(dropIntent.runCount).toBe(1);
    first.resolve("only");
    expect(await p1).toBe("only");

    const order: string[] = [];
    const gate = new Deferred<void>();
    const queueIntent = asyncIntent(
      async (_ctx, label: string) => {
        order.push(`start:${label}`);
        if (label === "a") await gate.promise;
        order.push(`end:${label}`);
        return label;
      },
      { strategy: "queue" },
    );

    const qa = queueIntent.run("a");
    const qb = queueIntent.run("b");
    await Promise.resolve();
    expect(order).toEqual(["start:a"]);
    gate.resolve();
    expect(await Promise.all([qa, qb])).toEqual(["a", "b"]);
    expect(order).toEqual(["start:a", "end:a", "start:b", "end:b"]);
  });

  it("supports debounceMs coalescing", async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    const intent = asyncIntent(
      async (_ctx, value: string) => {
        seen.push(value);
        return value;
      },
      { debounceMs: 40 },
    );

    const p1 = intent.run("a");
    const p2 = intent.run("b");
    expect(await p1).toBeUndefined();
    vi.advanceTimersByTime(40);
    expect(await p2).toBe("b");
    expect(seen).toEqual(["b"]);
  });

  it("works natively with ES #private fields (no Proxy over this)", async () => {
    class PrivateCounter {
      #secret = 41;
      readonly fetch = new AsyncIntent(async (ctx, delta: number) => {
        ctx.signal.throwIfAborted();
        this.#secret += delta;
        return this.#secret;
      });
    }

    const counter = new PrivateCounter();
    expect(await counter.fetch.run(1)).toBe(42);
    expect(counter.fetch.data).toBe(42);
  });

  it("allows reuse after cancel() and permanently stops after dispose()", async () => {
    const first = new Deferred<string>();
    const intent = asyncIntent(async (_ctx, value: string) => {
      if (value === "slow") return first.promise;
      return value;
    });

    const pSlow = intent.run("slow");
    intent.cancel();
    expect(intent.phase).toBe("idle");
    first.resolve("late");
    expect(await pSlow).toBeUndefined();

    expect(await intent.run("next")).toBe("next");
    intent.dispose();
    expect(intent.disposed).toBe(true);
    expect(await intent.run("after")).toBeUndefined();
  });
});

describe("SteppedIntent", () => {
  it("tracks named steps, progress, skip, and ES #private field access", async () => {
    class Workflow {
      #token = "ok";
      readonly runFlow = steppedIntent({
        steps: ["auth", "skip-me", "commit"],
        run: async (ctx) => {
          const auth = await ctx.step("auth", () => this.#token);
          ctx.skip("skip-me");
          const result = await ctx.step("commit", () => `${auth}:done`);
          return result;
        },
      });
    }

    const workflow = new Workflow();
    const observedProgress: number[] = [];
    const stop = autorun(() => {
      observedProgress.push(workflow.runFlow.progress);
    });

    expect(await workflow.runFlow.run()).toBe("ok:done");
    stop();

    expect(workflow.runFlow.phase).toBe("success");
    expect(workflow.runFlow.progress).toBe(1);
    expect(workflow.runFlow.stepState("auth").status).toBe("done");
    expect(workflow.runFlow.stepState("skip-me").status).toBe("skipped");
    expect(workflow.runFlow.stepState("commit").status).toBe("done");
    expect(observedProgress.at(-1)).toBe(1);
  });

  it("aborts cleanly when cancelled mid-step", async () => {
    const gate = new Deferred<string>();
    const flow = steppedIntent({
      steps: ["load", "save"],
      run: async (ctx) => {
        const value = await ctx.step("load", () => gate.promise);
        return ctx.step("save", () => value);
      },
    });

    const pending = flow.run();
    await Promise.resolve();
    expect(flow.currentStep).toBe("load");
    flow.cancel();
    gate.resolve("ignored");

    expect(await pending).toBeUndefined();
    expect(flow.phase).toBe("idle");
    expect(flow.currentStep).toBeUndefined();
    expect(flow.stepState("save").status).toBe("pending");
  });
});

describe("KeyedHandles", () => {
  it("memoizes handles, peeks with has(), and disposes evicted keys on retain()", () => {
    const disposed: string[] = [];
    const handles = new KeyedHandles((key: string) => ({
      key,
      dispose: () => disposed.push(key),
    }));

    expect(handles.has("a")).toBe(false);
    const a1 = handles.get("a");
    const a2 = handles.get("a");
    expect(a1).toBe(a2);
    expect(handles.has("a")).toBe(true);

    handles.get("b");
    handles.get("c");
    handles.retain(["b"]);

    expect(handles.size).toBe(1);
    expect(handles.has("b")).toBe(true);
    expect(disposed).toEqual(["a", "c"]);

    handles[Symbol.dispose]();
    expect(disposed).toEqual(["a", "c", "b"]);
  });

  it("disposes evicted DisposableClass handles via [Symbol.dispose]()", () => {
    const handles = new KeyedHandles((_key: string) => new TrackedDisposable());
    const a = handles.get("a");
    handles.get("b");
    handles.retain(["b"]);

    expect(a.disposed).toBe(true);
    expect(a.calls).toBe(1);
  });
});

describe("ExternalSignal", () => {
  it("deduplicates equal values and cleans up on stop/dispose", () => {
    let listener: ((next: { count: number }) => void) | undefined;
    let snapshot = { count: 1 };
    const stopSpy = vi.fn();

    const sig = externalSignal(
      (emit) => {
        listener = emit;
        return stopSpy;
      },
      () => snapshot,
      { equals: structuralEqual },
    );

    expect(shallowEqual({ a: 1 }, { a: 1 })).toBe(true);

    const seen: number[] = [];
    const stopAutorun = autorun(() => seen.push(sig.current.count));
    const stopSignal = sig.start();

    expect(sig.emit({ count: 1 })).toBe(false);
    listener?.({ count: 1 });
    expect(seen).toEqual([1]);

    expect(sig.emit({ count: 2 })).toBe(true);
    snapshot = { count: 3 };
    expect(sig.refresh()).toBe(true);
    expect(seen).toEqual([1, 2, 3]);

    stopSignal();
    stopAutorun();
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });
});

describe("HostModel and PluginModel", () => {
  it("supports repeatable mount/unmount cycles without bricking and permanently destroys on dispose()", async () => {
    const events: string[] = [];

    class SampleHost extends HostModel {
      @observable accessor value = 0;
      readonly intent = this.ownIntent(
        asyncIntent(async (_ctx, gate: Deferred<string>) => {
          events.push("intent:start");
          return gate.promise;
        }),
      );

      constructor() {
        super();
        this.onPhase(() => {
          events.push("phase:up");
          return () => events.push("phase:down");
        });
        this.onSignal(
          () => this.value,
          (next) => {
            events.push(`sig:${next}`);
            return () => events.push(`sig-clean:${next}`);
          },
          { fireImmediately: true },
        );
      }

      protected override onMount(): void {
        this.onPhase(() => {
          events.push("onMount-phase:up");
          return () => events.push("onMount-phase:down");
        });
      }
    }

    const host = new SampleHost();
    const mountedStates: boolean[] = [];
    const stopObs = autorun(() => mountedStates.push(host.isMounted));

    const unmount1 = host.mount();
    expect(host.isMounted).toBe(true);
    const gate1 = new Deferred<string>();
    const p1 = host.intent.run(gate1);
    runInAction(() => {
      host.value = 1;
    });
    unmount1();
    gate1.resolve("cancelled");

    expect(host.isMounted).toBe(false);
    expect(host.intent.disposed).toBe(false);

    // Remount works cleanly without duplicating onMount-registered phases.
    host.mount();
    expect(events.filter((e) => e === "onMount-phase:up")).toHaveLength(2);
    host[Symbol.dispose]();
    stopObs();

    expect(host.disposed).toBe(true);
    expect(host.intent.disposed).toBe(true);
    host.mount();
    expect(host.isMounted).toBe(false);
    expect(mountedStates).toEqual([false, true, false, true, false]);
    expect(await p1).toBeUndefined();
  });

  it("wraps plugin instances with PluginModel and pools them via KeyedHandles", () => {
    const released: string[] = [];
    const pool = createPluginPool(
      (name: string) =>
        new PluginModel(name, {
          create: () => ({ name }),
          onRelease: (inst) => released.push(inst.name),
        }),
    );

    const alpha = pool.get("alpha");
    const beta = pool.get("beta");
    alpha.bindMembrane(() => () => released.push("alpha:membrane"));
    alpha.mount();
    beta.mount();
    expect(alpha.instance).toEqual({ name: "alpha" });

    pool.retain(["beta"]);
    expect(alpha.disposed).toBe(true);
    expect(alpha.instance).toBeUndefined();
    expect(released).toEqual(["alpha:membrane", "alpha"]);

    pool.dispose();
    expect(beta.disposed).toBe(true);
    expect(released).toEqual(["alpha:membrane", "alpha", "beta"]);
  });
});
