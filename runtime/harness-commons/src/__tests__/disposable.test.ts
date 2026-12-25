import { describe, expect, it } from "vitest";

import { AsyncDisposableClass, DisposableClass, disposableGuard } from "../disposable.js";

class SyncResource extends DisposableClass {
  calls = 0;

  @disposableGuard
  ping(): string {
    return "pong";
  }

  @disposableGuard
  async pingAsync(): Promise<string> {
    return "pong";
  }

  @disposableGuard
  echo<T>(value: T): T {
    return value;
  }

  markNow(): boolean {
    if (this._disposed) return false;
    this._disposed = true;
    return true;
  }

  protected dispose(): void {
    this.calls += 1;
  }
}

class AsyncResource extends AsyncDisposableClass {
  calls = 0;
  sawDisposingSync = false;
  sawClosedSync = false;
  readonly release: () => void;
  readonly #gate: Promise<void>;

  constructor() {
    super();
    let settle!: () => void;
    this.#gate = new Promise<void>((_resolve) => {
      settle = _resolve;
    });
    this.release = settle;
  }

  @disposableGuard
  ping(): string {
    return "pong";
  }

  @disposableGuard
  async pingAsync(): Promise<string> {
    return "pong";
  }

  @disposableGuard
  async echoAsync<T>(value: T): Promise<T> {
    return value;
  }

  markNow(): boolean {
    if (this._disposed) return false;
    this._disposed = true;
    return true;
  }

  protected async disposeAsync(): Promise<void> {
    this.sawDisposingSync = this.disposing;
    this.sawClosedSync = this.closed;
    this.calls += 1;
    await this.#gate;
  }
}

describe("DisposableClass and AsyncDisposableClass", () => {
  it("guards sync methods and makes Symbol.dispose idempotent", () => {
    const resource = new SyncResource();
    expect(resource.ping()).toBe("pong");
    expect(resource.disposed).toBe(false);

    resource[Symbol.dispose]();
    resource[Symbol.dispose]();

    expect(resource.disposed).toBe(true);
    expect(resource.calls).toBe(1);
    expect(() => resource.ping()).toThrow("ping: disposed");
  });

  it("protected _disposed allows sync subclasses to mark disposed directly without re-running dispose", () => {
    const resource = new SyncResource();
    expect(resource.markNow()).toBe(true);
    expect(resource.markNow()).toBe(false);
    expect(resource.disposed).toBe(true);
    resource[Symbol.dispose]();
    expect(resource.calls).toBe(0);
  });

  it("coalesces concurrent Symbol.asyncDispose callers and transitions disposing -> disposed", async () => {
    const resource = new AsyncResource();
    expect(resource.ping()).toBe("pong");
    expect(resource.disposing).toBe(false);
    expect(resource.disposed).toBe(false);

    const p1 = resource[Symbol.asyncDispose]();
    const p2 = resource[Symbol.asyncDispose]();
    expect(p1).toBe(p2);
    expect(resource.disposing).toBe(true);
    expect(resource.closed).toBe(true);
    expect(resource.sawDisposingSync).toBe(true);
    expect(resource.sawClosedSync).toBe(true);
    expect(resource.disposed).toBe(false);
    expect(resource.calls).toBe(1);
    expect(() => resource.ping()).toThrow("ping: disposed");
    await expect(resource.pingAsync()).rejects.toThrow("pingAsync: disposed");

    resource.release();
    await Promise.all([p1, p2]);

    expect(resource.disposing).toBe(false);
    expect(resource.closed).toBe(true);
    expect(resource.disposed).toBe(true);
    expect(() => resource.ping()).toThrow("ping: disposed");
    await expect(resource.pingAsync()).rejects.toThrow("pingAsync: disposed");

    await resource[Symbol.asyncDispose]();
    expect(resource.calls).toBe(1);
    await expect(resource[Symbol.asyncDispose]()).resolves.toBeUndefined();
  });

  it("supports @disposableGuard on generic sync and async methods", async () => {
    const sync = new SyncResource();
    expect(sync.echo(42)).toBe(42);
    sync[Symbol.dispose]();
    expect(() => sync.echo(42)).toThrow("echo: disposed");

    const asyncRes = new AsyncResource();
    expect(await asyncRes.echoAsync({ ok: true })).toEqual({ ok: true });
    asyncRes.release();
    await asyncRes[Symbol.asyncDispose]();
    await expect(asyncRes.echoAsync({ ok: true })).rejects.toThrow("echoAsync: disposed");
  });

  it("protected _disposed allows subclasses to mark disposed synchronously without running disposeAsync afterwards", async () => {
    const resource = new AsyncResource();
    expect(resource.markNow()).toBe(true);
    expect(resource.markNow()).toBe(false);
    expect(resource.disposed).toBe(true);
    await resource[Symbol.asyncDispose]();
    expect(resource.calls).toBe(0);
  });
});
