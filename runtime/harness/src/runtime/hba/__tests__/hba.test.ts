import { DisposableClass } from "@inhuman.tools/harness-commons";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AsyncIntent, asyncIntent, DisposableBag, KeyedHandles } from "../index.js";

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
